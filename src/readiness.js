/**
 * Dream readiness for dsh-cc-dream-memory.
 *
 * `dreamReadiness` is the single source of truth for "why is the dream not
 * running?". The status service, the scheduler and the Web UI call it directly,
 * so it must never throw and the shape must stay stable. It is synchronous
 * (cheap local file reads), so it is safe on every status render. Dream results
 * wait for the human: nothing expires them.
 */
import fs from 'node:fs';
import { isProcessAlive } from './lock.js';

const DEFAULT_MIN_HOURS = 24;
const DEFAULT_MIN_SESSIONS = 5;
const DEFAULT_THROTTLE_MS = 600_000;
const DEFAULT_LOCK_TTL_MS = 3_600_000;
const BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;

function warn(scope, error) {
  try {
    // eslint-disable-next-line no-console
    console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
  } catch {
    /* logging must never break a status render */
  }
}

function positiveNumber(value, fallback) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function toTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function safeSnapshot(state) {
  try {
    const snapshot = state?.snapshot();
    return snapshot && typeof snapshot === 'object' ? snapshot : {};
  } catch {
    return {};
  }
}

function configOf(pctx, options) {
  if (options && options.config && typeof options.config === 'object') return options.config;
  if (pctx && pctx.config && typeof pctx.config === 'object') return pctx.config;
  return {};
}

function pathsOf(pctx) {
  return pctx && typeof pctx === 'object' && pctx.paths && typeof pctx.paths === 'object' ? pctx.paths : {};
}

/** Exponential backoff for consecutive dream failures, capped at 6 hours. */
function failureBackoffMs(config, failures) {
  const base = Math.max(60_000, Number(config?.scanThrottleMs) || DEFAULT_THROTTLE_MS);
  return Math.min(base * 2 ** Math.min(failures, 6), BACKOFF_CAP_MS);
}

function sessionActivity(snapshot) {
  const sessions = Array.isArray(snapshot.sessionsSince) ? snapshot.sessionsSince : [];
  const deferred = new Set((snapshot.dreamDeferredSessions ?? []).map(({ id }) => id));
  const seen = new Map();
  for (const entry of sessions) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    if (typeof id !== 'string' || id === '' || deferred.has(id) || snapshot.sessionFlags?.[id]?.learn === false) continue;
    const turns = Math.max(1, Math.trunc(Number(entry?.turns) || 1));
    seen.set(id, Math.max(seen.get(id) ?? 0, turns));
  }
  let turns = 0;
  for (const count of seen.values()) turns += count;
  return { sessions: seen.size, turns };
}

/** One lock file's age, without throwing when it is missing. */
function lockInfo(paths, config, now) {
  const ttlMs = positiveNumber(config?.lockTtlMs, DEFAULT_LOCK_TTL_MS);
  const file = typeof paths?.lockFile === 'string' ? paths.lockFile : '';
  if (file === '') return { held: false, ageMs: 0, stale: false, mtimeMs: 0, ttlMs };
  try {
    const stat = fs.statSync(file);
    const ageMs = Math.max(0, now - stat.mtimeMs);
    let pid;
    try {
      pid = JSON.parse(fs.readFileSync(file, 'utf8'))?.pid;
    } catch {
      // A just-created lock can be empty until its owner writes metadata.
    }
    const stale = (ageMs >= ttlMs || (Number.isInteger(pid) && pid > 0)) && !isProcessAlive(pid);
    return { held: !stale, ageMs, stale, mtimeMs: stat.mtimeMs, ttlMs };
  } catch (error) {
    if (error && error.code !== 'ENOENT') warn('lock stat', error);
    return { held: false, ageMs: 0, stale: false, mtimeMs: 0, ttlMs };
  }
}

/**
 * Why is (or isn't) an automatic dream eligible right now?
 *
 * @param {object} pctx project context (`{workspaceDir, paths, store, state, identity?}`).
 * @param {{config?:object, now?:number, checkLock?:boolean}} [options]
 * @returns {{
 *   eligible:boolean,
 *   nextEligibleAt:number|null,
 *   reasons:Array<{code:string, message:string}>,
 *   gates:{
 *     auto:boolean,
 *     minHours:{ok:boolean, remainingMs:number},
 *     minSessions:{ok:boolean, current:number, required:number},
 *     throttleMs:number,
 *     pendingSwitch:object|false,
 *     lock:false|{held:true, ageMs:number, stale:boolean},
 *   },
 * }}
 */
export function dreamReadiness(pctx, options = {}) {
  const config = configOf(pctx, options);
  const now = Number.isFinite(options?.now) ? Number(options.now) : Date.now();
  const snapshot = safeSnapshot(pctx?.state);
  const paths = pathsOf(pctx);

  const minHours = positiveNumber(config.minHours, DEFAULT_MIN_HOURS);
  const minSessions = Math.max(1, Math.trunc(positiveNumber(config.minSessions, DEFAULT_MIN_SESSIONS)));
  const throttleWindowMs = positiveNumber(config.scanThrottleMs, DEFAULT_THROTTLE_MS);

  const lastDreamAt = toTimestamp(snapshot.lastDialogueDreamAt ?? snapshot.lastDreamAt);
  const lastScanAt = toTimestamp(snapshot.lastScanAt);
  const lastAttemptAt = toTimestamp(snapshot.lastDreamAttemptAt);
  const lastAutoCancelAt = toTimestamp(snapshot.lastAutoCancelAt);
  const failures = Math.max(0, Math.trunc(positiveNumber(snapshot.consecutiveFailures, 0)));
  // One pending copy at a time: the human switches to it or discards it. It
  // never expires on its own, because discarding it is their decision.
  const pendingSwitch = snapshot.shadowPending && typeof snapshot.shadowPending === 'object'
    && typeof snapshot.shadowPending.dir === 'string' && snapshot.shadowPending.dir !== ''
    ? snapshot.shadowPending
    : false;
  const lock = options.checkLock === false ? { held: false } : lockInfo(paths, config, now);

  const minHoursRemaining = lastDreamAt > 0
    ? Math.max(0, lastDreamAt + minHours * 60 * 60 * 1000 - now)
    : 0;
  const cancelCooldownRemaining = lastAutoCancelAt > 0
    ? Math.max(0, lastAutoCancelAt + minHours * 60 * 60 * 1000 - now)
    : 0;
  const { sessions: sessionCount, turns: turnCount } = sessionActivity(snapshot);
  const requiredTurns = minSessions > 1 ? minSessions * 4 : 1;
  const throttleRemaining = lastScanAt > 0
    ? Math.max(0, lastScanAt + throttleWindowMs - now)
    : 0;
  const backoffMs = failures > 0 && lastAttemptAt > 0
    ? Math.max(0, lastAttemptAt + failureBackoffMs(config, failures) - now)
    : 0;

  const auto = config.enabled !== false
    && config.autoMemoryEnabled !== false
    && config.autoDreamEnabled === true;
  const gates = {
    auto,
    minHours: { ok: minHoursRemaining === 0, remainingMs: minHoursRemaining },
    minSessions: {
      ok: sessionCount >= minSessions || (minSessions > 1 && turnCount >= requiredTurns),
      current: sessionCount,
      required: minSessions,
      turns: turnCount,
      requiredTurns,
    },
    throttleMs: throttleRemaining,
    pendingSwitch,
    lock: lock.held
      ? { held: true, ageMs: Math.round(lock.ageMs), stale: lock.stale }
      : false,
  };

  const reasons = [];
  const timeTargets = [];
  if (config.enabled === false) {
    reasons.push({ code: 'disabled', message: 'the plugin is disabled (enabled: false)' });
  } else if (!auto) {
    reasons.push({ code: 'auto-dream-off', message: 'auto dream is off (enable it in the Memory panel or plugin config)' });
  } else {
    if (!gates.minHours.ok) {
      timeTargets.push(lastDreamAt + minHours * 60 * 60 * 1000);
      reasons.push({
        code: 'min-hours',
        message: `waiting for the regular dialogue Dream interval (${(minHoursRemaining / 3_600_000).toFixed(1)}h left)`,
      });
    }
    if (cancelCooldownRemaining > 0) {
      timeTargets.push(lastAutoCancelAt + minHours * 60 * 60 * 1000);
      reasons.push({
        code: 'cancel-cooldown',
        message: `cooling down after a cancelled automatic dream (${(cancelCooldownRemaining / 3_600_000).toFixed(1)}h left)`,
      });
    }
    if (!gates.minSessions.ok) {
      reasons.push({
        code: 'min-sessions',
        message: `regular dialogue scan count: ${sessionCount} of ${minSessions}; focused work can qualify earlier`,
      });
    }
    if (throttleRemaining > 0) {
      timeTargets.push(lastScanAt + throttleWindowMs);
      reasons.push({
        code: 'throttle',
        message: `scan throttle is active (${Math.ceil(throttleRemaining / 1000)}s left)`,
      });
    }
    if (backoffMs > 0) {
      timeTargets.push(lastAttemptAt + failureBackoffMs(config, failures));
      reasons.push({
        code: 'backoff',
        message: `backing off after ${failures} consecutive failure(s) (${Math.ceil(backoffMs / 1000)}s left)`,
      });
    }
    if (pendingSwitch !== false) {
      reasons.push({
        code: 'pending-switch',
        message: 'a dream result is waiting for the human to switch to it or discard it',
      });
    }
    if (lock.held) {
      timeTargets.push(lock.mtimeMs + lock.ttlMs);
      reasons.push({
        code: 'lock',
        message: `another dream holds the consolidation lock (${Math.ceil(lock.ageMs / 1000)}s old)`,
      });
    }
  }

  const eligible = reasons.length === 0;
  let nextEligibleAt = null;
  if (!eligible && timeTargets.length > 0) {
    const target = Math.max(...timeTargets);
    if (Number.isFinite(target) && target > now) nextEligibleAt = Math.round(target);
  }

  return { eligible, nextEligibleAt, reasons, gates };
}

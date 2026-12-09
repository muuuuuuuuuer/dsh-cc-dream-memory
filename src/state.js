/**
 * Durable per-project dream state.
 *
 * A single JSON file beside the memory directory tracks dream cadence, the
 * sessions touched since the last dream, and the last outcome. Writes are
 * serialized and atomic (temp file + rename) so a crash cannot leave a torn
 * state file.
 *
 * v6: state is shared by every Host process pointed at the same project, so
 * each mutation re-reads the file under a cross-process lock and merges into
 * the fresh copy instead of overwriting it with a stale in-memory snapshot.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withFileLock } from './lock.js';
import { renameWithRetry } from './store.js';

const STATE_VERSION = 1;
const MAX_SESSIONS = 200;
/** Notes corrected since the last Dream. */
const MAX_CORRECTED = 200;
const MAX_MAINTENANCE = 200;
const MAX_AGENT_NOTES = 1000;
/** Rejected Dream proposals kept so the same fact is not proposed again. */
const MAX_REJECTED = 2000;
const LOCK_TTL_MS = 10_000;
const LOCK_MAX_WAIT_MS = 3_000;
const EXTRACT_DAILY_FIELDS = ['attempts', 'maxTurns', 'maxTurnsWithoutWrites', 'explicitRequests', 'explicitOpen'];
const EXTRACT_DAILY_LIMIT = 30;
const MAX_RECALL_OUTCOMES = 200;
const MAX_RECALL_RECEIPTS = 512;
const MAX_RECALL_EXPOSURE_SESSIONS = 32;
const MAX_RECALL_EXPOSURES_PER_SESSION = 2;

const RECALL_ENVIRONMENTS = ['staging', 'production', 'preview', 'local'];
const recordString = (value, limit = 300) => typeof value === 'string' ? value.slice(0, limit) : '';

function normalizeRecordStep(step) {
  const command = recordString(step?.command);
  const output = recordString(step?.output, 160);
  return command ? { command, exitCode: Number.isSafeInteger(step.exitCode) ? step.exitCode : null, ...(output ? { output } : {}) } : undefined;
}

function normalizeRecallObservations(items, rowRevision) {
  const groups = new Map();
  const kept = [];
  for (const item of (Array.isArray(items) ? items : []).slice(-40).reverse()) {
    if (!['helped', 'failed', 'contradicted'].includes(item?.kind) || typeof item.sessionId !== 'string' || !item.sessionId
      || !Number.isSafeInteger(item.seq) || item.seq < 0) continue;
    const revision = typeof item.revision === 'string' && item.revision ? item.revision : rowRevision;
    // An earlier version's observation stays only until Dream has reviewed it.
    if (revision !== rowRevision && (item.reviewed === true || item.kind === 'helped')) continue;
    const environment = RECALL_ENVIRONMENTS.includes(item.environment) ? item.environment : '';
    const key = `${item.kind}/${environment}`;
    const observations = groups.get(key) ?? [];
    if (observations.length >= 2 || observations.some(({ sessionId }) => sessionId === item.sessionId)) continue;
    const steps = Object.fromEntries(['baseline', 'action', 'verification']
      .map((name) => [name, normalizeRecordStep(item[name])]).filter(([, step]) => step));
    const correction = recordString(item.correction);
    const observation = { kind: item.kind, environment, sessionId: item.sessionId, seq: item.seq,
      ...(revision ? { revision } : {}), ...steps, ...(correction ? { correction } : {}),
      ...(item.reviewed === true ? { reviewed: true } : {}) };
    observations.push(observation);
    kept.push(observation);
    groups.set(key, observations);
  }
  return kept.reverse();
}

function normalizeRecallOutcomes(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(([file, row]) => typeof file === 'string' && file.endsWith('.md') && row && typeof row === 'object')
      .map(([file, row]) => [file, {
        helped: extractionCount(row.helped),
        contradicted: extractionCount(row.contradicted),
        lastAt: Number(row.lastAt) || 0,
        ...(typeof row.revision === 'string' && row.revision ? {
          revision: row.revision,
          failed: extractionCount(row.failed),
          executed: extractionCount(row.executed),
          ...(row.observations?.length ? { observations: normalizeRecallObservations(row.observations, row.revision) } : {}),
          ...(typeof row.evidence?.sessionId === 'string' && Number.isSafeInteger(row.evidence.seq)
            ? { evidence: { sessionId: row.evidence.sessionId, seq: row.evidence.seq } } : {}),
          ...(Array.isArray(row.verifiedReviewed) && row.verifiedReviewed.length ? { verifiedReviewed: [...new Set(row.verifiedReviewed
            .filter((name) => name === '' || RECALL_ENVIRONMENTS.includes(name)))] } : {}),
        } : {}),
      }])
      .filter(([, row]) => row.helped > 0 || row.contradicted > 0 || row.failed > 0 || row.executed > 0 || row.observations?.length > 0)
      .sort((a, b) => b[1].lastAt - a[1].lastAt || a[0].localeCompare(b[0]))
      .slice(0, MAX_RECALL_OUTCOMES),
  );
}

function extractionCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function normalizeExtractDays(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.keys(value).filter((day) => /^\d{4}-\d{2}-\d{2}$/u.test(day))
    .sort().slice(-EXTRACT_DAILY_LIMIT).map((day) => [day, Object.fromEntries(EXTRACT_DAILY_FIELDS
      .map((key) => [key, extractionCount(value[day]?.[key])]))]));
}
function emptyState() {
  return {
    version: STATE_VERSION,
    lastDreamAt: 0,
    lastDialogueDreamAt: 0,
    lastDreamAttemptAt: 0,
    lastAutoCancelAt: 0,
    lastScanAt: 0,
    lastDreamSessions: 0,
    lastDreamOps: 0,
    lastDreamSummary: '',
    lastError: '',
    sessionsSince: [],
    // v0.10.8: sessions already consumed by a successful dream; the corpus
    // fallback must not re-read them unless they became active again.
    dreamProcessedSessions: [],
    // `agent:<preset>/<file>` -> content hash of the subagent note Dream last reviewed.
    dreamAgentNotes: {},
    // Scheduling only. A deferred review has not consumed any source events.
    dreamDeferredSessions: [],
    counters: { dreams: 0, skipped: 0, failures: 0 },
    // The pending memory copy a finished dream produced. `null` means no
    // switch is waiting; the human either switches to the copy or discards it.
    shadowPending: null,
    dreamPending: [],
    dreamRunOutcomes: [],
    lastDreamDecision: null,
    // Keys of Dream proposals the human did not pass (claim keys and
    // `retire:<file>`). Merge skips them, so they are never proposed again.
    dreamRejected: [],
    consecutiveFailures: 0,
    lastExtractAt: 0,
    lastExtractReason: '',
    lastExtractWritten: 0,
    lastExtractIncomplete: false,
    extractDaily: {},
    recallOutcomes: {},
    recallOutcomeReceipts: [],
    // Recent recall exposures per session (bounded) so outcome attribution
    // survives plugin reload or host restart mid-conversation.
    recallExposures: {},
    legacyDreamTriggerSeqs: {},
    // Per-session extraction cursors survive a Host restart. The in-memory
    // runtime map is only the fast path.
    extractSeqs: {},
    extractOffsets: {},
    extractIncomplete: {},
    // Sessions where auto-extract actually wrote or updated at least one note.
    extractWrittenSessions: {},
    // Explicit user corrections that auto-extract skipped or could not write.
    correctionQueue: [],
    settledCorrections: [],
    dreamSwitchReceipt: '',
    recallSourceChecks: {},
    // v0.24: note files whose body the user corrected in a live session since
    // the last Dream switch; the automatic Dream's focus list.
    correctedFiles: [],
    correctionVersions: {},
    // Latest explicit correction of each source, kept after ordinary Dream settlement.
    wikiCorrections: {},
    // Input fingerprint of the last completed automatic no-op review per note.
    dreamMaintenance: {},
    // v0.24: why the last automatic Dream did not start ('no-focus', ...).
    lastDreamSkipReason: '',
    // Per-session switches; only the off values are kept,
    // `{ [sessionId]: { use?: false, learn?: false, isolate?: true, revoke?: true } }`.
    // In memory only: they persist in `.session-flags.json` (see ProjectState),
    // so resetting this file never drops a learn-off or isolate. An old state
    // file may still carry them; they are moved over once.
    sessionFlags: {},
    // Set when an unreadable state file was replaced by a fresh one:
    // `{ at, backup }` names the content-addressed copy of the old file.
    stateRecovery: null,
    // Files excluded from automatic recall by the user, keyed by session ID.
    recallDismissals: {},
  };
}

/** Only the off values are kept; an id with no off value has no record. */
function normalizeSessionFlags(value) {
  return Object.fromEntries(
    Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
      .map(([id, flags]) => [id, {
        ...(flags?.use === false ? { use: false } : {}),
        ...(flags?.learn === false ? { learn: false } : {}),
        ...(flags?.isolate === true ? { isolate: true } : {}),
        ...(flags?.revoke === true ? { revoke: true } : {}),
      }])
      .filter(([id, flags]) => id !== '' && Object.keys(flags).length > 0),
  );
}

/** Console warning that never throws. */
function warn(scope, error) {
  try {
    console.warn(`[cc-memory] ${scope}: ${error?.message ?? error}`);
  } catch {
    // stderr may be unavailable
  }
}

/** Read a text file; `undefined` when it is missing. A transient lock error is retried, then thrown. */
async function readTextRetry(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined;
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error?.code) || attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

/** Corrupt files already warned about in this process: one warning per backup. */
const warnedCorrupt = new Set();

/**
 * Keep a copy of an unreadable file named by its content (retries against the
 * same bytes share one copy), warn once, and describe the recovery.
 * @returns {Promise<{at:number, backup:string}>}
 */
async function backupUnreadable(file, text, reason, action = 'starting fresh') {
  const backup = `${file}.corrupt-${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
  try {
    await fs.writeFile(backup, text, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') warn('state backup', error);
  }
  if (!warnedCorrupt.has(backup)) {
    warnedCorrupt.add(backup);
    warn('state', `${path.basename(file)} was unreadable (${reason}); ${action}, the old content is kept in ${backup}`);
  }
  return { at: Date.now(), backup };
}

function normalize(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  const state = { ...base };
  for (const key of Object.keys(base)) {
    if (key !== 'version' && Object.hasOwn(raw, key)) state[key] = raw[key];
  }
  state.sessionsSince = Array.isArray(raw.sessionsSince)
    ? raw.sessionsSince
        .filter((entry) => entry && typeof entry.id === 'string' && entry.id !== '')
        .slice(-MAX_SESSIONS)
        .map((entry) => ({ id: entry.id, at: Number(entry.at) || 0,
          ...(entry.lastActivityAt ? { lastActivityAt: Number(entry.lastActivityAt) || 0 } : {}),
          ...(Number(entry.turns) > 0 ? { turns: Math.max(1, Math.trunc(Number(entry.turns))) } : {}) }))
    : [];
  state.dreamProcessedSessions = Array.isArray(raw.dreamProcessedSessions)
    ? raw.dreamProcessedSessions
        .filter((entry) => entry && typeof entry.id === 'string' && entry.id !== '')
        .slice(-MAX_SESSIONS)
        .map((entry) => ({
          id: entry.id,
          at: Number(entry.at) || 0,
          seq: Math.max(0, Math.trunc(Number(entry.seq) || 0)),
          ...([1, 2].includes(entry.coverageVersion) ? { coverageVersion: entry.coverageVersion } : {}),
          ...(entry.partial === true ? { partial: true } : {}),
        }))
    : [];
  state.dreamAgentNotes = Object.fromEntries(Object.entries(raw.dreamAgentNotes && typeof raw.dreamAgentNotes === 'object' ? raw.dreamAgentNotes : {})
    .filter(([name, hash]) => name.startsWith('agent:') && typeof hash === 'string' && hash !== '')
    .slice(-MAX_AGENT_NOTES));
  state.counters = { ...base.counters, ...(raw.counters && typeof raw.counters === 'object' ? raw.counters : {}) };
  state.dreamDeferredSessions = Array.isArray(raw.dreamDeferredSessions)
    ? raw.dreamDeferredSessions.filter((item) => typeof item?.id === 'string' && Number.isFinite(item.at)).slice(-MAX_SESSIONS)
    : [];
  state.consecutiveFailures = Math.max(0, Math.trunc(Number(state.consecutiveFailures) || 0));
  for (const key of [
    'lastDreamAt',
    'lastDreamAttemptAt',
    'lastAutoCancelAt',
    'lastScanAt',
    'lastDreamSessions',
    'lastDreamOps',
    'lastExtractAt',
    'lastExtractWritten',
  ]) {
    state[key] = Number(state[key]) || 0;
  }
  state.lastExtractIncomplete = raw.lastExtractIncomplete === true;
  state.extractDaily = normalizeExtractDays(raw.extractDaily);
  state.recallOutcomes = normalizeRecallOutcomes(raw.recallOutcomes);
  state.recallOutcomeReceipts = (Array.isArray(raw.recallOutcomeReceipts) ? raw.recallOutcomeReceipts : [])
    .filter((key) => typeof key === 'string').slice(-MAX_RECALL_RECEIPTS);
  // Avoid re-triggering a previously reviewed excerpt without counting it as full session coverage.
  state.legacyDreamTriggerSeqs = Object.fromEntries(Object.entries(raw.legacyDreamTriggerSeqs ?? raw.microDreamSeqs ?? {})
    .filter(([id, seq]) => id && Number.isSafeInteger(seq) && seq >= 0).slice(-MAX_SESSIONS));
  state.lastDialogueDreamAt = Number(raw.lastDialogueDreamAt ?? state.lastDreamAt) || 0;
  for (const key of [
    'lastDreamSummary',
    'lastError',
    'lastExtractReason',
  ]) {
    state[key] = typeof state[key] === 'string' ? state[key] : '';
  }
  state.correctedFiles = Array.isArray(raw.correctedFiles)
    ? [...new Set(raw.correctedFiles.filter((file) => typeof file === 'string' && file !== ''))].slice(-MAX_CORRECTED)
    : [];
  state.correctionVersions = Object.fromEntries(state.correctedFiles.flatMap((file) => {
    const version = raw.correctionVersions?.[file];
    return typeof version === 'string' && version !== '' ? [[file, version]] : [];
  }));
  state.wikiCorrections = Object.fromEntries(Object.entries(raw.wikiCorrections ?? {})
    .filter(([file, version]) => file.endsWith('.md') && typeof version === 'string' && /^[a-f0-9-]{36}$/u.test(version))
    .slice(-500));
  state.dreamMaintenance = Object.fromEntries(Object.entries(raw.dreamMaintenance ?? {})
    .filter(([file, key]) => file.endsWith('.md') && typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key))
    .slice(-MAX_MAINTENANCE));
  state.lastDreamSkipReason = typeof raw.lastDreamSkipReason === 'string' ? raw.lastDreamSkipReason : '';
  const allSessionFlags = normalizeSessionFlags(raw.sessionFlags);
  const flagEntries = Object.entries(allSessionFlags);
  if (flagEntries.length > 1000) {
    // Always retain privacy-critical revoke/isolate entries plus the newest ordinary flags.
    const critical = flagEntries.filter(([, value]) => value.revoke === true || value.isolate === true);
    const ordinary = flagEntries.filter(([, value]) => value.revoke !== true && value.isolate !== true).slice(-500);
    state.sessionFlags = Object.fromEntries([...critical, ...ordinary]);
  } else {
    state.sessionFlags = allSessionFlags;
  }
  state.stateRecovery = typeof raw.stateRecovery?.backup === 'string' && Number.isFinite(Number(raw.stateRecovery.at))
    ? { at: Number(raw.stateRecovery.at), backup: raw.stateRecovery.backup } : null;
  state.recallDismissals = Object.fromEntries(
    Object.entries(raw.recallDismissals ?? {})
      .filter(([id, files]) => id !== '' && Array.isArray(files))
      .slice(-500)
      .map(([id, files]) => [id, [...new Set(files.filter((file) => typeof file === 'string'))]]),
  );
  state.dreamRejected = Array.isArray(raw.dreamRejected)
    ? raw.dreamRejected.filter((key) => typeof key === 'string' && key !== '').slice(-MAX_REJECTED)
    : [];
  state.extractSeqs = raw.extractSeqs && typeof raw.extractSeqs === 'object' && !Array.isArray(raw.extractSeqs)
    ? Object.fromEntries(
      Object.entries(raw.extractSeqs)
        .filter(([id, seq]) => id !== '' && Number.isFinite(Number(seq)) && Number(seq) >= 0)
        .slice(-MAX_SESSIONS)
        .map(([id, seq]) => [id, Math.max(0, Math.trunc(Number(seq)))]),
    )
    : {};
  state.extractIncomplete = Object.fromEntries(Object.entries(raw.extractIncomplete ?? {}).filter(([id, seq]) =>
    id !== '' && Number.isSafeInteger(seq) && seq >= 0).slice(-MAX_SESSIONS));
  state.extractOffsets = Object.fromEntries(Object.entries(raw.extractOffsets ?? {}).filter(([id, position]) =>
    Object.hasOwn(state.extractSeqs, id) && Number.isSafeInteger(position?.seq)
      && position.seq > state.extractSeqs[id] && Number.isSafeInteger(position.offset) && position.offset > 0));
  state.extractWrittenSessions = raw.extractWrittenSessions && typeof raw.extractWrittenSessions === 'object' && !Array.isArray(raw.extractWrittenSessions)
    ? Object.fromEntries(
      Object.entries(raw.extractWrittenSessions)
        .filter(([id, info]) => id !== '' && info && typeof info === 'object' && Number(info.count) > 0)
        .slice(-MAX_SESSIONS)
        .map(([id, info]) => [id, {
          count: Math.max(1, Math.trunc(Number(info.count) || 1)),
          lastSeq: Math.max(0, Math.trunc(Number(info.lastSeq) || 0)),
          files: Array.isArray(info.files) ? info.files.filter((f) => typeof f === 'string').slice(0, 20) : [],
        }]),
    )
    : {};
  state.correctionQueue = Array.isArray(raw.correctionQueue)
    ? raw.correctionQueue
      .filter((item) => item && typeof item === 'object' && typeof item.sessionId === 'string' && item.sessionId !== '')
      .slice(-100)
    : [];
  state.settledCorrections = Array.isArray(raw.settledCorrections)
    ? raw.settledCorrections.filter((item) => typeof item?.id === 'string' && Number.isFinite(item.at)).slice(-100) : [];
  state.recallSourceChecks = Object.fromEntries(Object.entries(raw.recallSourceChecks ?? {})
    .filter(([file, revision]) => file.endsWith('.md') && typeof revision === 'string').slice(-MAX_MAINTENANCE));
  const pending = Array.isArray(raw.dreamPending) ? raw.dreamPending : [raw.shadowPending];
  setDreamQueue(state, pending.filter((item) => typeof item?.dir === 'string' && item.dir !== ''));
  state.dreamRunOutcomes = Array.isArray(raw.dreamRunOutcomes)
    ? raw.dreamRunOutcomes.filter((item) => typeof item?.runId === 'string' && ['ready', 'done', 'failed'].includes(item.status)).slice(-20)
    : [];
  return state;
}

function setDreamQueue(state, queue) {
  state.dreamPending = queue;
  state.shadowPending = queue[0] ?? null;
}

function applyDreamCoverage(state, drop, reads) {
  const processed = Array.isArray(state.dreamProcessedSessions) ? state.dreamProcessedSessions : [];
  const captured = new Map();
  for (const read of reads) {
    if (typeof read?.id !== 'string' || read.id === '') continue;
    if (read.agentNote === true) {
      // A reviewed subagent note, not a session: remember the content Dream saw.
      state.dreamAgentNotes = Object.fromEntries(Object.entries({ ...state.dreamAgentNotes, [read.id]: read.hash }).slice(-MAX_AGENT_NOTES));
      continue;
    }
    const seq = Math.max(0, Math.trunc(Number(read.seq) || 0));
    const partial = read.complete !== true;
    const coverageVersion = read.capturedAt ? (read.coverageVersion === 2 ? 2 : 1) : undefined;
    const existing = processed.find((item) => item.id === read.id);
    if (existing) {
      existing.seq = coverageVersion && ![1, 2].includes(existing.coverageVersion) ? seq : Math.max(Number(existing.seq) || 0, seq);
      if (coverageVersion) existing.coverageVersion = Math.max(coverageVersion, existing.coverageVersion || 0);
      existing.at = Date.now();
      if (partial) existing.partial = true;
      else delete existing.partial;
    } else {
      processed.push({ id: read.id, at: Date.now(), seq, ...(partial ? { partial: true } : {}),
        ...(coverageVersion ? { coverageVersion } : {}) });
    }
    if (read.capturedAt) captured.set(read.id, read.capturedAt);
    drop.add(read.id);
  }
  state.dreamProcessedSessions = processed.slice(-MAX_SESSIONS);
  state.dreamDeferredSessions = state.dreamDeferredSessions.filter((item) => !drop.has(item.id));
  state.sessionsSince = state.sessionsSince.filter((entry) =>
    !drop.has(entry.id) || (captured.has(entry.id) && (entry.lastActivityAt || entry.at) >= captured.get(entry.id)));
}

function recordRunOutcome(state, outcome) {
  state.dreamRunOutcomes = [...state.dreamRunOutcomes.filter((item) => item.runId !== outcome.runId), outcome].slice(-20);
}

function recordDreamMaintenance(state, maintenance) {
  if (maintenance.length === 0) return;
  const recent = new Map(Object.entries(state.dreamMaintenance));
  for (const { file, key } of maintenance) {
    recent.delete(file);
    recent.set(file, key);
  }
  state.dreamMaintenance = Object.fromEntries([...recent].slice(-MAX_MAINTENANCE));
}

function recordRunDecision(state, runId, decision) {
  if (!runId) return;
  const prior = state.dreamRunOutcomes.find((item) => item.runId === runId);
  recordRunOutcome(state, { ...prior, runId, status: 'done', decision,
    applied: decision === 'applied' || decision === 'partially-applied' });
}

function mergeExposure(previous, patch) {
  const merged = { ...(previous ?? {}), ...(patch ?? {}) };
  if (Array.isArray(previous?.opening) || Array.isArray(patch?.opening)) {
    const seen = new Set();
    const combined = [];
    for (const item of [...(previous?.opening ?? []), ...(patch?.opening ?? [])]) {
      if (!item || typeof item !== 'object') continue;
      const id = `${item.scope ?? 'project'}:${item.file ?? ''}:${item.revision ?? ''}`;
      if (seen.has(id)) continue;
      seen.add(id);
      combined.push(item);
    }
    merged.opening = combined;
  }
  return merged;
}

export class ProjectState {
  /** @param {{stateFile:string}} paths */
  constructor(paths) {
    this.paths = paths;
    this.stateFile = paths.stateFile;
    this.lockFile = `${paths.stateFile}.lock`;
    // Per-session privacy flags live beside the state file, so resetting the
    // (busy, rebuildable) scheduling state never drops a learn-off or isolate.
    this.flagsFile = path.join(path.dirname(paths.stateFile), '.session-flags.json');
    this.flagsBackupFile = `${this.flagsFile}.backup`;
    this.flagsLockFile = `${this.flagsFile}.lock`;
    this.flagsUnavailable = false;
    this.flagsMirrored = false;
    this.flagsRevision = 0;
    this.state = emptyState();
    this.loaded = false;
    this.saving = Promise.resolve();
  }

  async load() {
    if (this.loaded) return this.state;
    this.loaded = true;
    return this.read();
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  /** Read the authoritative state and session flags from disk (used by mutations and callers). */
  async read() {
    let raw;
    let stateError;
    try {
      raw = await this._readForMutation();
    } catch (error) {
      stateError = error;
      // Transient read error: keep the in-memory state (first writer wins).
    }
    await this._refreshFlags(raw?.sessionFlags, stateError).catch(() => {});
    // Scheduling state does not own the independently persisted flags.
    if (raw !== undefined) this.state = { ...normalize(raw), sessionFlags: this.state.sessionFlags };
    this.loaded = true;
    return this.state;
  }

  /** Atomically replace `file` with `value` as JSON; the data is synced before the rename. */
  async _writeJson(file, value) {
    const payload = JSON.stringify(value, null, 2);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      // fsync before the rename: after a power loss the target is the old file
      // or the complete new one, never an empty file.
      const handle = await fs.open(tmp, 'w');
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameWithRetry(tmp, file);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async _writeState(state, { keepFlags = false } = {}) {
    const { sessionFlags, ...persisted } = state;
    // Until the flags file holds them, an old state file's flags stay where they are.
    await this._writeJson(this.stateFile, keepFlags ? state : persisted);
  }

  /** Mutate the latest persisted state under a cross-process lock. */
  async _mutate(mutator) {
    return withFileLock(this.lockFile, async () => {
      const raw = await this._readForMutation();
      const fresh = normalize(raw);
      // The flags are not part of this file; refresh them from their own file.
      // An old state file's flags are moved over before this write drops them.
      let flagsMoved = true;
      fresh.sessionFlags = await this._refreshFlags(raw?.sessionFlags).catch(() => {
        flagsMoved = false;
        return normalizeSessionFlags(raw?.sessionFlags ?? this.state.sessionFlags);
      });
      await mutator(fresh);
      await this._writeState(fresh, { keepFlags: !flagsMoved });
      fresh.sessionFlags = this.state.sessionFlags;
      this.state = fresh;
      this.loaded = true;
      return fresh;
    }, { ttlMs: LOCK_TTL_MS, waitMs: LOCK_MAX_WAIT_MS, strict: true, reclaimDeadOwner: true });
  }

  /**
   * Read the persisted state for a mutation. A missing file means fresh state.
   * A transient lock error (EBUSY, EPERM, EACCES) is retried and then thrown, so
   * nothing is written over state that could not be read. A file that is
   * readable but not a JSON object (for example zero bytes after a power loss)
   * is copied aside under a content-named backup and replaced by a fresh state
   * that records the recovery, so one bad file cannot block every later write.
   */
  async _readForMutation() {
    const raw = await readTextRetry(this.stateFile);
    if (raw === undefined) return undefined;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return { stateRecovery: await backupUnreadable(this.stateFile, raw, error.message) };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { stateRecovery: await backupUnreadable(this.stateFile, raw, 'not a JSON object') };
    }
    return parsed;
  }

  async _readFlagCopy(file) {
    const raw = await readTextRetry(file);
    if (raw === undefined) return undefined;
    try {
      const flags = JSON.parse(raw)?.sessionFlags;
      if (!flags || typeof flags !== 'object' || Array.isArray(flags)
        || Object.values(flags).some((value) => !value || typeof value !== 'object' || Array.isArray(value)
          || ['use', 'learn', 'isolate', 'revoke'].some((key) => Object.hasOwn(value, key) && typeof value[key] !== 'boolean'))) {
        throw new Error('invalid session flags');
      }
      return normalizeSessionFlags(flags);
    } catch (error) {
      await backupUnreadable(file, raw, error.message, 'preserving privacy settings');
      throw Object.assign(new Error('Unreadable session privacy settings: ' + file), { code: 'SESSION_FLAGS_CORRUPT' });
    }
  }

  async _readFlags() {
    let corrupt;
    try {
      const primary = await this._readFlagCopy(this.flagsFile);
      if (primary !== undefined) return primary;
    } catch (error) {
      if (error.code !== 'SESSION_FLAGS_CORRUPT') throw error;
      corrupt = error;
    }
    const backup = await this._readFlagCopy(this.flagsBackupFile);
    if (backup === undefined && corrupt) throw corrupt;
    return backup;
  }

  /**
   * The session flags to use. When the flags file is missing, the flags an
   * older state file carried (`legacy`) are moved over once.
   */
  async _syncFlags(legacy, stateError) {
    let stored = await this._readFlags();
    if (stored === undefined) {
      if (stateError) throw stateError;
      const moved = normalizeSessionFlags(legacy);
      stored = Object.keys(moved).length > 0 ? await this._mutateFlags(() => {}) : moved;
    } else if (!this.flagsMirrored) {
      const backup = await this._readFlagCopy(this.flagsBackupFile).catch(() => undefined);
      if (backup === undefined) stored = await this._mutateFlags(() => {});
      this.flagsMirrored = true;
    }
    return stored;
  }

  async _refreshFlags(legacy, stateError) {
    const revision = this.flagsRevision;
    try {
      const flags = await this._syncFlags(legacy, stateError);
      // A local edit can finish while a read is still returning older bytes.
      if (this.flagsRevision === revision) {
        this.state.sessionFlags = flags;
        this.flagsUnavailable = false;
      }
      return this.state.sessionFlags;
    } catch (error) {
      if (this.flagsRevision !== revision) return this.state.sessionFlags;
      this.flagsUnavailable = true;
      throw error;
    }
  }

  /** Change the flags under their own cross-process lock; same discipline as the state file. */
  async _mutateFlags(mutator) {
    return withFileLock(this.flagsLockFile, async () => {
      let flags = await this._readFlags();
      if (flags === undefined) {
        flags = normalizeSessionFlags((await this._readForMutation())?.sessionFlags);
      }
      const before = { ...flags };
      mutator(flags);
      flags = normalizeSessionFlags(flags);
      const record = (sessionFlags) => ({ version: STATE_VERSION, sessionFlags });
      // An interruption between replacements may keep extra restrictions, but
      // the fallback must never lose one present before or during the change.
      const ids = new Set([...Object.keys(before), ...Object.keys(flags)]);
      const protectedFlags = Object.fromEntries([...ids].map((id) => [id, { ...before[id], ...flags[id] }]));
      await this._writeJson(this.flagsBackupFile, record(protectedFlags));
      await this._writeJson(this.flagsFile, record(flags));
      await this._writeJson(this.flagsBackupFile, record(flags)).catch((error) => warn('privacy settings backup', error));
      this.flagsRevision += 1;
      this.state.sessionFlags = flags;
      this.flagsUnavailable = false;
      this.flagsMirrored = true;
      return flags;
    }, { ttlMs: LOCK_TTL_MS, waitMs: LOCK_MAX_WAIT_MS, strict: true, reclaimDeadOwner: true });
  }

  /** Write the current in-memory state (kept for callers that need an explicit flush). */
  async save() {
    const write = async () => {
      await this._mutate(() => {});
      return this.state;
    };
    this.saving = this.saving.then(write, write);
    return this.saving;
  }

  /** Record that a session produced a turn; distinct ids only. */
  async ensureSession(sessionId, at = Date.now()) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    await this._mutate((state) => {
      state.dreamDeferredSessions = state.dreamDeferredSessions.filter((item) => item.id !== sessionId || item.at > at);
      const prior = state.sessionsSince.find((entry) => entry.id === sessionId);
      if (prior) {
        prior.lastActivityAt = Math.max(prior.lastActivityAt || prior.at, Number(at) || Date.now());
        prior.turns = (Number(prior.turns) || 1) + 1;
        return;
      }
      state.sessionsSince.push({ id: sessionId, at: Number(at) || Date.now(), turns: 1 });
      if (state.sessionsSince.length > MAX_SESSIONS) {
        state.sessionsSince = state.sessionsSince.slice(-MAX_SESSIONS);
      }
    });
  }

  /** Undo restores session eligibility: remove processed watermarks from a batch. */
  async restoreDreamProcessed(ids, { runId, ranges, pendingRunId } = {}) {
    const restore = new Set((ids ?? []).filter((id) => typeof id === 'string'));
    const reviewed = new Map((ranges ?? []).map((item) => [item.id, item]));
    if (restore.size === 0 && !runId && !pendingRunId) return;
    await this._mutate((state) => {
      state.dreamProcessedSessions = (Array.isArray(state.dreamProcessedSessions) ? state.dreamProcessedSessions : [])
        .filter((entry) => !restore.has(entry.id) || (reviewed.has(entry.id) && entry.seq > reviewed.get(entry.id).seq));
      state.dreamAgentNotes = Object.fromEntries(Object.entries(state.dreamAgentNotes ?? {}).filter(([name, hash]) =>
        !restore.has(name) || (reviewed.has(name) && hash !== reviewed.get(name).hash)));
      if (pendingRunId) setDreamQueue(state, state.dreamPending.map((item) =>
        item.runId === pendingRunId ? { ...item, appliedSome: false } : item));
      recordRunDecision(state, runId, 'undone');
    });
  }

  /** A successful dry-run is not a failure; drop a stale error from an earlier attempt. */
  async clearDreamError() {
    await this._mutate((state) => {
      state.lastError = '';
    });
  }

  async markDreamStart() {
    await this._mutate((state) => {
      state.lastDreamAttemptAt = Date.now();
      state.lastDreamSkipReason = '';
    });
  }

  async markDreamDone({
    sessions = 0,
    ops = 0,
    summary = '',
    dialogue = true,
  } = {}) {
    await this._mutate((state) => {
      state.lastDreamAt = Date.now();
      if (dialogue) state.lastDialogueDreamAt = state.lastDreamAt;
      state.lastAutoCancelAt = 0;
      state.lastDreamSessions = Number(sessions) || 0;
      state.lastDreamOps = Number(ops) || 0;
      state.lastDreamSummary = String(summary ?? '').slice(0, 2000);
      state.lastError = '';
      state.consecutiveFailures = 0;
      state.counters.dreams = (Number(state.counters.dreams) || 0) + 1;
    });
  }

  /** Record a user-cancelled or aborted automatic Dream so it cools down instead of re-firing on the next turn. */
  async markAutoDreamCancelled() {
    await this._mutate((state) => {
      const now = Date.now();
      state.lastAutoCancelAt = now;
      state.lastScanAt = now;
      state.lastError = '';
    });
  }

  async markDreamFailed(reason) {
    await this._mutate((state) => {
      state.lastError = String(reason?.message ?? reason ?? 'dream failed').slice(0, 2000);
      state.counters.failures = (Number(state.counters.failures) || 0) + 1;
      state.consecutiveFailures = Math.max(0, Number(state.consecutiveFailures) || 0) + 1;
    });
  }

  async markExtractResult({ ok = false, reason = '', written = 0, incomplete = false, extraction } = {}) {
    await this._mutate((state) => {
      state.lastExtractReason = String(reason).slice(0, 200);
      state.lastExtractWritten = Math.max(0, Math.trunc(Number(written) || 0));
      state.lastExtractIncomplete = incomplete === true;
      const now = new Date();
      if (ok || state.lastExtractWritten > 0) state.lastExtractAt = now.getTime();
      if (!extraction) return;
      const day = now.toISOString().slice(0, 10);
      const daily = state.extractDaily[day] ?? Object.fromEntries(EXTRACT_DAILY_FIELDS.map((key) => [key, 0]));
      daily.attempts++;
      if (extraction.stopped === 'max-turns') {
        daily.maxTurns++;
        if (state.lastExtractWritten === 0) daily.maxTurnsWithoutWrites++;
      }
      daily.explicitRequests += extractionCount(extraction.explicitRequests);
      daily.explicitOpen += Math.min(extractionCount(extraction.explicitOpen), extractionCount(extraction.explicitRequests));
      state.extractDaily[day] = daily;
      state.extractDaily = normalizeExtractDays(state.extractDaily);
    });
  }

  /**
   * Persist a revision-bound outcome once. Keep legacy rows readable.
   * `revision` is the note's current version, `observedRevision` the one the outcome was seen on.
   * An outcome seen on an earlier version is kept only as a failure or correction awaiting Dream.
   */
  async recordRecallOutcomeSignal(files, kind, now = Date.now(), { revision, observedRevision = revision, receipt, evidence, environment, record } = {}) {
    if (!['helped', 'contradicted', ...(revision ? ['executed', 'failed'] : [])].includes(kind)) return;
    const earlier = Boolean(revision) && observedRevision !== revision;
    if (earlier && !(observedRevision && evidence && (kind === 'failed' || kind === 'contradicted'))) return;
    const names = [...new Set((Array.isArray(files) ? files : [])
      .map((file) => String(file ?? '').trim())
      .filter((file) => file.endsWith('.md') && !/[/\\]/u.test(file)))];
    if (names.length === 0) return;
    await this._mutate((state) => {
      state.recallOutcomes = normalizeRecallOutcomes(state.recallOutcomes);
      for (const file of names) {
        const prior = state.recallOutcomes[file];
        if (!revision && prior?.revision) continue;
        const key = receipt && JSON.stringify([file, observedRevision, receipt]);
        if (key && state.recallOutcomeReceipts.includes(key)) continue;
        // Counts start over on a new revision; failures Dream has not reviewed carry over.
        const carried = revision && prior?.revision && prior.revision !== revision
          ? (prior.observations ?? []).filter((item) => item.kind !== 'helped' && !item.reviewed)
            .map((item) => ({ ...item, revision: item.revision ?? prior.revision }))
          : [];
        const row = prior?.revision === revision && prior ? prior : { helped: 0, contradicted: 0, lastAt: 0,
          ...(revision ? { revision } : {}), ...(carried.length ? { observations: carried } : {}) };
        // Counts belong to the current version; an earlier version's failure is an observation only.
        if (!earlier) row[kind] = (row[kind] ?? 0) + 1;
        row.lastAt = Math.max(row.lastAt, Number(now) || Date.now());
        if (!earlier && evidence && (kind === 'failed' || kind === 'contradicted')) row.evidence = evidence;
        if (revision && evidence && kind !== 'executed') {
          row.observations = [...(row.observations ?? []),
            { ...record, kind, environment, sessionId: evidence.sessionId, seq: evidence.seq, revision: observedRevision }];
        }
        state.recallOutcomes[file] = row;
        if (key) state.recallOutcomeReceipts.push(key);
      }
      state.recallOutcomes = normalizeRecallOutcomes(state.recallOutcomes);
      state.recallOutcomeReceipts = state.recallOutcomeReceipts.slice(-MAX_RECALL_RECEIPTS);
    });
  }

  /**
   * Mark the outcome observations a finished Dream review was given, so they are
   * not offered again after the note changes. Takes Dream maintenance targets.
   */
  async markRecallOutcomesReviewed(targets = []) {
    const reviewed = (Array.isArray(targets) ? targets : []).filter(({ file, recall } = {}) =>
      typeof file === 'string' && Array.isArray(recall?.observations));
    if (reviewed.length === 0) return;
    await this._mutate((state) => {
      state.recallOutcomes = normalizeRecallOutcomes(state.recallOutcomes);
      for (const { file, recall } of reviewed) {
        const row = state.recallOutcomes[file];
        if (!row) continue;
        const refs = new Set(recall.observations.map(({ kind, sessionId, seq }) => JSON.stringify([kind, sessionId, seq])));
        const matches = ({ kind, sessionId, seq }) => refs.has(JSON.stringify([kind, sessionId, seq]));
        row.observations = (row.observations ?? []).map((item) => matches(item) ? { ...item, reviewed: true } : item);
        if (row.evidence && ['failed', 'contradicted'].some((kind) => matches({ kind, ...row.evidence }))) delete row.evidence;
        if (Array.isArray(recall.verified) && recall.verified.length && row.revision === recall.revision) {
          row.verifiedReviewed = [...new Set([...(row.verifiedReviewed ?? []), ...recall.verified])];
        }
      }
      state.recallOutcomes = normalizeRecallOutcomes(state.recallOutcomes);
    });
  }

  /** Persist one session's extraction cursor (max event seq already processed). */
  async noteExtractSeq(sessionId, seq, nextOffset, { advance = true, incompleteAt, writtenCount = 0, writtenFiles = [] } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const value = Math.max(0, Math.trunc(Number(seq) || 0));
    const visibleThrough = Math.max(value, nextOffset?.seq ?? 0);
    await this._mutate((state) => {
      state.extractSeqs = state.extractSeqs && typeof state.extractSeqs === 'object' ? state.extractSeqs : {};
      if (value < Number(state.extractSeqs[sessionId] ?? 0)) return;
      const offsets = state.extractOffsets;
      const previous = offsets[sessionId];
      const previousCursor = state.extractSeqs[sessionId] ?? -1;
      if (nextOffset && previous?.seq === nextOffset.seq && previous.offset > nextOffset.offset) return;
      if (advance) {
        if (nextOffset) offsets[sessionId] = nextOffset;
        else delete offsets[sessionId];
        state.extractSeqs[sessionId] = value;
      }
      if (Number.isSafeInteger(incompleteAt) && incompleteAt >= 0) {
        state.extractIncomplete[sessionId] = Math.max(state.extractIncomplete[sessionId] ?? 0, Math.min(incompleteAt, visibleThrough));
      } else if (advance && !nextOffset && state.extractIncomplete[sessionId] > previousCursor && state.extractIncomplete[sessionId] <= value) {
        // A retry covered an earlier failure that had not advanced the cursor.
        delete state.extractIncomplete[sessionId];
      }
      if (Number(writtenCount) > 0) {
        state.extractWrittenSessions = state.extractWrittenSessions && typeof state.extractWrittenSessions === 'object'
          ? state.extractWrittenSessions : {};
        const prev = state.extractWrittenSessions[sessionId] ?? { count: 0, lastSeq: 0, files: [] };
        state.extractWrittenSessions[sessionId] = {
          count: prev.count + Math.trunc(Number(writtenCount)),
          lastSeq: Math.max(prev.lastSeq, visibleThrough),
          files: [...new Set([...prev.files, ...(Array.isArray(writtenFiles) ? writtenFiles.filter((f) => typeof f === 'string') : [])])].slice(-20),
        };
      }
      const keys = Object.keys(state.extractSeqs);
      if (keys.length > MAX_SESSIONS) {
        for (const key of keys.slice(0, keys.length - MAX_SESSIONS)) {
          delete state.extractSeqs[key];
          delete offsets[key];
          delete state.extractIncomplete[key];
          delete state.extractWrittenSessions?.[key];
        }
      }
    });
  }

  async noteExplicitCorrection({ sessionId, seq = 0, topic = 'general-correction', note = '', snippet = '' } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const safeSeq = Math.max(0, Math.trunc(Number(seq) || 0));
    const safeTopic = typeof topic === 'string' && topic !== '' ? topic : 'general-correction';
    const id = `${sessionId}:${safeSeq}:${safeTopic}`;
    await this._mutate((state) => {
      const queue = Array.isArray(state.correctionQueue) ? state.correctionQueue : [];
      if (queue.some((item) => item.id === id) || state.settledCorrections.some((item) => item.id === id)) return;
      state.correctionQueue = [
        ...queue,
        {
          id,
          sessionId,
          seq: safeSeq,
          topic: safeTopic,
          ...(typeof note === 'string' && note !== '' ? { note } : {}),
          snippet: String(snippet ?? '').slice(0, 180),
          createdAt: Date.now(),
        },
      ].slice(-100);
    });
  }

  async settleExtractCorrections(items) {
    if (!items.length) return;
    await this._mutate((state) => {
      const now = Date.now();
      const completed = new Map(state.settledCorrections.map((item) => [item.id, item]));
      const ids = new Set();
      for (const { id: queuedId, sessionId, seq, topic } of items) {
        const id = queuedId ?? `${sessionId}:${seq}:${topic}`;
        ids.add(id);
        if (!completed.has(id)) completed.set(id, { id, at: now });
      }
      state.settledCorrections = [...completed.values()].slice(-100);
      state.correctionQueue = state.correctionQueue.filter(({ id }) => !ids.has(id));
      for (const { sessionId, seq } of items) {
        if (state.extractIncomplete[sessionId] === seq && !state.correctionQueue.some((item) => item.sessionId === sessionId)) {
          delete state.extractIncomplete[sessionId];
        }
      }
    });
  }

  async noteRecallSourceCheck(file, revision, needed) {
    if (!file || !revision || (needed ? this.state.recallSourceChecks[file] === revision : !this.state.recallSourceChecks[file])) return;
    await this._mutate((state) => {
      if (needed) {
        const checks = new Map(Object.entries(state.recallSourceChecks));
        checks.delete(file);
        checks.set(file, revision);
        state.recallSourceChecks = Object.fromEntries([...checks].slice(-MAX_MAINTENANCE));
      } else if (state.recallSourceChecks[file] === revision) {
        delete state.recallSourceChecks[file];
      }
    });
  }

  /**
   * Record the pending copy produced by a finished run: its directory, the
   * baseline hashes it was built from, and the file-level diff the panel shows.
   */
  async setShadowPending(pending = null, outcome, maintenance = []) {
    await this._mutate((state) => {
      if (!pending || typeof pending.dir !== 'string' || !pending.dir) {
        setDreamQueue(state, []);
        return;
      }
      const next = [...state.dreamPending];
      const index = next.findIndex((item) => item.runId === pending.runId || item.dir === pending.dir);
      if (index < 0) next.push({ ...pending });
      else next[index] = { ...pending };
      setDreamQueue(state, next);
      if (outcome) {
        recordRunOutcome(state, outcome);
        recordDreamMaintenance(state, maintenance);
      }
    });
  }

  /** Publish a terminal result and its covered input in the same state write. */
  async completeDreamRun(outcome, reads, maintenance = []) {
    await this._mutate((state) => {
      if (reads.length > 0) {
        const coveredIds = new Set();
        applyDreamCoverage(state, coveredIds, reads);
        state.correctionQueue = (state.correctionQueue ?? []).filter((item) => !coveredIds.has(item.sessionId));
      }
      recordDreamMaintenance(state, maintenance);
      recordRunOutcome(state, outcome);
    });
  }

  /** Save the human decision and any accepted progress in one state write. */
  async settleShadowPending(runId, decision, rejected = [], { reads, appliedFiles, remaining, groupOnly, switchReceipt } = {}) {
    await this._mutate((state) => {
      const pending = state.dreamPending.find((item) => item.runId === runId);
      if (!pending) throw new Error('pending Dream changed before settlement');
      const settleAll = ['applied', 'rejected'].includes(decision) && Array.isArray(pending.reviewRecords);
      const settled = reads ?? (settleAll ? pending.reviewRecords : []);
      if (settled.length > 0) {
        const coveredIds = new Set();
        applyDreamCoverage(state, coveredIds, settled);
        state.correctionQueue = (state.correctionQueue ?? []).filter((item) => !coveredIds.has(item.sessionId));
      }
      if (!remaining && (pending.blockedReadIds?.length || decision === 'deferred' || decision === 'partially-applied')) {
        const consumed = new Set(settled.map(({ id }) => id));
        const held = (pending.reviewRecords ?? []).filter(({ id }) => !consumed.has(id));
        const deferred = new Map(state.dreamDeferredSessions.map((item) => [item.id, item]));
        const activity = new Map(state.sessionsSince.map((item) => [item.id, item.lastActivityAt || item.at]));
        for (const { id, capturedAt, agentNote } of held) {
          if (agentNote) continue;
          deferred.delete(id);
          const at = capturedAt || pending.createdAt || Date.now();
          if ((activity.get(id) || 0) < at) deferred.set(id, { id, at });
        }
        state.dreamDeferredSessions = [...deferred.values()].slice(-MAX_SESSIONS);
      }
      state.dreamRejected = [...new Set([...state.dreamRejected, ...rejected])].slice(-MAX_REJECTED);
      if (decision === 'applied' || decision === 'partially-applied') {
        const observed = new Map((Array.isArray(pending.corrected) ? pending.corrected : [])
          .map((item) => typeof item === 'string' ? [item, null] : [item?.file, item?.version ?? null]));
        state.correctedFiles = state.correctedFiles.filter((file) => {
          if ((groupOnly || decision === 'partially-applied') && appliedFiles && !appliedFiles.has(file)) return true;
          if (!observed.has(file) || observed.get(file) !== (state.correctionVersions[file] ?? null)) return true;
          delete state.correctionVersions[file];
          return false;
        });
      }
      if (switchReceipt) state.dreamSwitchReceipt = switchReceipt;
      state.lastDreamDecision = { runId, decision, reads: settled, at: Date.now() };
      const appliedSome = pending.appliedSome || decision === 'applied' || decision === 'partially-applied';
      const leftSome = pending.leftSome || decision !== 'applied';
      if (!remaining) recordRunDecision(state, runId, appliedSome && leftSome ? 'partially-applied' : decision);
      setDreamQueue(state, state.dreamPending.flatMap((item) => item !== pending
        ? [item] : remaining ? [{ ...remaining, appliedSome, leftSome }] : []));
    });
  }

  /**
   * Drop a pending record whose copy is gone. `dreamReadiness` trusts the
   * record, so a deleted directory would otherwise block every automatic run
   * forever; the run that could repair it is the one readiness refuses to
   * start. Returns true when a stale record was cleared.
   * @returns {Promise<boolean>}
   */
  async dropStaleShadowPending() {
    const missing = async (dir) => fs.stat(dir).then(() => false, (error) => error?.code === 'ENOENT');
    const stale = [];
    for (const pending of this.state.dreamPending) {
      if (await missing(pending.dir)) stale.push(pending);
    }
    if (stale.length === 0) return false;
    let dropped = false;
    await this._mutate(async (state) => {
      const queue = [];
      for (const current of state.dreamPending) {
        const same = stale.some((pending) => current.runId === pending.runId
          && current.dir === pending.dir && current.createdAt === pending.createdAt);
        if (same && await missing(current.dir)) dropped = true;
        else queue.push(current);
      }
      setDreamQueue(state, queue);
    });
    return dropped;
  }

  async noteScan() {
    await this._mutate((state) => {
      state.lastScanAt = Date.now();
    });
  }

  async markSkipped(reason = '') {
    await this._mutate((state) => {
      state.counters.skipped = (Number(state.counters.skipped) || 0) + 1;
      if (reason !== '') state.lastDreamSkipReason = String(reason).slice(0, 80);
    });
  }

  /** Read dismissals without refreshing the unrelated cached project state. */
  async readRecallDismissals(sessionId) {
    const state = await this._readForMutation().catch(() => undefined) ?? this.state;
    const files = state.recallDismissals?.[sessionId];
    return new Set(Array.isArray(files) ? files : []);
  }

  /** Add one scoped file once and report whether it was newly dismissed. */
  async dismissRecall(sessionId, ref) {
    let added = false;
    await this._mutate((state) => {
      const dismissals = state.recallDismissals;
      const files = Object.hasOwn(dismissals, sessionId) ? dismissals[sessionId] : [];
      if (files.includes(ref)) return;
      state.recallDismissals = { ...dismissals, [sessionId]: [...files, ref] };
      added = true;
    });
    return added;
  }

  /** Remember that the user corrected this note in a live session. */
  async noteCorrected(file, { confirmed = false } = {}) {
    if (typeof file !== 'string' || file === '') return;
    await this._mutate((state) => {
      state.correctedFiles = [...state.correctedFiles.filter((item) => item !== file), file].slice(-MAX_CORRECTED);
      const version = randomUUID();
      state.correctionVersions = { ...state.correctionVersions, [file]: version };
      if (confirmed) state.wikiCorrections = { ...state.wikiCorrections, [file]: version };
      for (const key of Object.keys(state.correctionVersions)) {
        if (!state.correctedFiles.includes(key)) delete state.correctionVersions[key];
      }
    });
  }

  /** Forget a deleted note, keeping an invalidation token while Wiki pages cite its name. */
  async clearWikiCorrection(file, { cited = false } = {}) {
    if (typeof file !== 'string' || file === '') return;
    await this._mutate((state) => {
      state.correctedFiles = state.correctedFiles.filter((item) => item !== file);
      delete state.correctionVersions[file];
      if (cited) state.wikiCorrections[file] = randomUUID();
      else delete state.wikiCorrections[file];
    });
  }

  /** Clear reviewed corrections that did not require a note edit during automatic Dream. */
  async clearReviewedCorrections(files = []) {
    const names = new Set((Array.isArray(files) ? files : []).filter((item) => typeof item === 'string' && item !== ''));
    if (names.size === 0) return;
    await this._mutate((state) => {
      state.correctedFiles = state.correctedFiles.filter((file) => !names.has(file));
      for (const file of names) delete state.correctionVersions[file];
    });
  }

  /** Carry a source's correction to its new file name before relinking Wiki citations. */
  async carryWikiCorrection(oldFile, newFile) {
    if (!this.state.wikiCorrections[oldFile] && !(await this._readForMutation().catch(() => undefined))?.wikiCorrections?.[oldFile]) return;
    await this._mutate((state) => {
      const version = state.wikiCorrections[oldFile];
      if (version) state.wikiCorrections = { ...state.wikiCorrections, [newFile]: version };
    });
  }

  /** The per-session switches of one session (`true` = on, the default). */
  flagsOf(sessionId) {
    if (this.flagsUnavailable) return { use: false, learn: false, isolate: true };
    const stored = this.state.sessionFlags?.[sessionId] ?? {};
    if (stored.isolate === true) return { use: false, learn: false, isolate: true, ...(stored.revoke ? { revoke: true } : {}) };
    return { use: stored.use !== false, learn: stored.learn !== false && stored.revoke !== true, ...(stored.revoke ? { revoke: true } : {}) };
  }

  /** The flags on disk (fresh, for decisions that must not use a stale copy). */
  async readSessionFlags() {
    let stateError;
    const raw = await this._readForMutation().catch((error) => { stateError = error; });
    return this._refreshFlags(raw?.sessionFlags, stateError);
  }

  /** Whether this session is fully isolated from memory tools as well as automatic features. */
  isSessionIsolated(sessionId) {
    return this.flagsOf(sessionId).isolate === true;
  }

  /** Switch one session's `use`, `learn`, or `isolate`; default values drop the record. */
  async setSessionFlag(sessionId, key, value) {
    if (typeof sessionId !== 'string' || sessionId === '' || !['use', 'learn', 'isolate', 'revoke'].includes(key)) return;
    await this._mutateFlags((all) => {
      const flags = { ...(all[sessionId] ?? {}) };
      if (key === 'isolate' || key === 'revoke') {
        if (value === true) flags[key] = true;
        else delete flags[key];
      } else if (value === false) {
        flags[key] = false;
      } else {
        delete flags[key];
      }
      delete all[sessionId];
      if (Object.keys(flags).length > 0) all[sessionId] = flags;
    });
  }

  async restoreRevocations(ids) {
    if (!ids.length) return;
    await this._mutateFlags((all) => {
      for (const id of ids) {
        Object.defineProperty(all, id, { value: { ...all[id], revoke: true }, enumerable: true, configurable: true, writable: true });
      }
    });
  }

  /** Read persisted recent recall exposures for one session. */
  recallExposuresOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return [];
    const list = this.state.recallExposures?.[sessionId];
    return Array.isArray(list) ? list : [];
  }

  /** Persist a compact recent recall exposure so feedback attribution survives restarts. */
  async recordRecallExposure(sessionId, exposure) {
    if (typeof sessionId !== 'string' || sessionId === '' || !exposure || typeof exposure !== 'object' || typeof exposure.key !== 'string') return;
    await this._mutate((state) => {
      const current = state.recallExposures && typeof state.recallExposures === 'object' ? { ...state.recallExposures } : {};
      const existing = Array.isArray(current[sessionId]) ? current[sessionId] : [];
      const previous = existing.find((item) => item?.key === exposure.key);
      const next = [...existing.filter((item) => item && item.key !== exposure.key),
        mergeExposure(previous, exposure)].slice(-MAX_RECALL_EXPOSURES_PER_SESSION);
      delete current[sessionId];
      current[sessionId] = next;
      const keys = Object.keys(current);
      while (keys.length > MAX_RECALL_EXPOSURE_SESSIONS) {
        delete current[keys.shift()];
      }
      state.recallExposures = current;
    });
  }

  /** Restore backup metadata (wikiCorrections, correctedFiles) after a full backup import. */
  async restoreBackupState({ wikiCorrections, correctedFiles, correctionVersions } = {}, imported) {
    await this._mutate((state) => {
      if (wikiCorrections && typeof wikiCorrections === 'object') {
        for (const [file, version] of Object.entries(wikiCorrections)) {
          if ((!imported || imported.has(file)) && file.endsWith('.md') && typeof version === 'string' && /^[a-f0-9-]{36}$/u.test(version)) {
            state.wikiCorrections = { ...state.wikiCorrections, [file]: version };
          }
        }
      }
      if (Array.isArray(correctedFiles)) {
        const restored = correctedFiles.filter((file) => typeof file === 'string' && file !== '' && (!imported || imported.has(file)));
        const merged = [...new Set([...state.correctedFiles, ...restored])].slice(-MAX_CORRECTED);
        state.correctedFiles = merged;
        if (correctionVersions && typeof correctionVersions === 'object') {
          for (const file of restored.filter((file) => merged.includes(file))) {
            if (typeof correctionVersions[file] === 'string' && correctionVersions[file] !== '') {
              state.correctionVersions = { ...state.correctionVersions, [file]: correctionVersions[file] };
            }
          }
        }
      }
    });
  }
}

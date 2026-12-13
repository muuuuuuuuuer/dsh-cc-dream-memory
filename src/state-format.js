/** JSON defaults, format limits and normalization shared by load and locked mutations. */

import { restoreRecallLedger } from './recall-ledger.js';

export const STATE_VERSION = 1;
export const MAX_SESSIONS = 200;
/** Notes corrected since the last Dream. */
export const MAX_CORRECTED = 200;
export const MAX_MAINTENANCE = 200;
/** Rejected Dream proposals kept so the same fact is not proposed again. */
export const MAX_REJECTED = 2000;
export const EXTRACT_DAILY_FIELDS = ['attempts', 'maxTurns', 'maxTurnsWithoutWrites', 'explicitRequests', 'explicitOpen'];
export const EXTRACT_DAILY_LIMIT = 30;
export const BLOCK_COUNTERS = Object.freeze(['blockDenied', 'blockRerouted', 'blockRecovered', 'blockStillFailing', 'blockWrong', 'blockHeld']);

export function extractionCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function normalizeExtractDays(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.keys(value).filter((day) => /^\d{4}-\d{2}-\d{2}$/u.test(day))
    .sort().slice(-EXTRACT_DAILY_LIMIT).map((day) => [day, Object.fromEntries(EXTRACT_DAILY_FIELDS
      .map((key) => [key, extractionCount(value[day]?.[key])]))]));
}
export function emptyState() {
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
    // Scheduling only. A deferred review has not consumed any source events.
    dreamDeferredSessions: [],
    counters: { dreams: 0, skipped: 0, failures: 0 },
    // The user's latest explicit correction, for `/memory undo`: files and the hash each had right after it.
    lastCorrection: null,
    // The pending memory copy a finished dream produced. `null` means no
    // switch is waiting; the human either switches to the copy or discards it.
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
    // `{ [sessionId]: { learn?: false, isolate?: true } }`.
    // In memory only: they persist in `.session-flags.json` (see ProjectState),
    // so resetting this file never drops a learn-off or isolate.
    sessionFlags: {},
    // Set when an unreadable state file was replaced by a fresh one:
    // `{ at, backup }` names the content-addressed copy of the old file.
    stateRecovery: null,
    // Files excluded from automatic recall by the user, keyed by session ID.
    recallDismissals: {},
  };
}

/** Only the off values are kept; an id with no off value has no record. */
export function normalizeSessionFlags(value) {
  return Object.fromEntries(
    Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
      .map(([id, flags]) => [id, {
        ...(flags?.learn === false ? { learn: false } : {}),
        ...(flags?.isolate === true ? { isolate: true } : {}),
      }])
      .filter(([id, flags]) => id !== '' && Object.keys(flags).length > 0),
  );
}

export function normalize(raw) {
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
          ...(entry.partial === true ? { partial: true } : {}),
        }))
    : [];
  state.lastCorrection = Array.isArray(raw.lastCorrection?.files) && Number.isFinite(raw.lastCorrection.at)
    ? { at: raw.lastCorrection.at, files: raw.lastCorrection.files
      .filter((item) => typeof item?.file === 'string' && /^[a-f0-9]{64}$/u.test(item.hash ?? '')).slice(0, 4)
      .map(({ file, hash }) => ({ file, hash })) } : null;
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
  restoreRecallLedger(state, raw);
  state.lastDialogueDreamAt = Number(raw.lastDialogueDreamAt) || 0;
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
  state.sessionFlags = normalizeSessionFlags(raw.sessionFlags);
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
  const pending = Array.isArray(raw.dreamPending) ? raw.dreamPending : [];
  state.dreamPending = pending.filter((item) => typeof item?.dir === 'string' && item.dir !== '');
  state.dreamRunOutcomes = Array.isArray(raw.dreamRunOutcomes)
    ? raw.dreamRunOutcomes.filter((item) => typeof item?.runId === 'string' && ['ready', 'done', 'failed'].includes(item.status)).slice(-20)
    : [];
  return state;
}

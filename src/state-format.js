export const STATE_VERSION = 1;
export const MAX_CORRECTED = 200;
export function emptyState() {
  return {
    version: STATE_VERSION,
    dreamSwitchReceipt: '',
    lastDreamAt: 0,
    lastDreamSessions: 0,
    lastDreamOps: 0,
    lastDreamSummary: '',
    lastError: '',
    // Latest user correction, with the committed version and its prior snapshot.
    lastCorrection: null,
    // The pending memory copy a finished dream produced. `null` means no
    // switch is waiting; the human either switches to the copy or discards it.
    dreamPending: [],
    dreamRunOutcomes: [],
    lastDreamDecision: null,
    correctedFiles: [],
    correctionVersions: {},
    // Latest explicit correction of each source, kept after ordinary Dream settlement.
    wikiCorrections: {},
    // Sessions already reviewed by an applied or confirmed-noop Dream run:
    // `{ [sessionId]: { seq, at } }`, so subsequent Dream runs focus on new/updated sessions.
    dreamReviewedSessions: {},
    // Per-session switches; only the off values are kept,
    // `{ [sessionId]: { learn?: false, isolate?: true } }`.
    // In memory only: they persist in `.session-flags.json` (see ProjectState),
    // so resetting this file never drops a learn-off or isolate.
    sessionFlags: {},
    // Set when an unreadable state file was replaced by a fresh one:
    // `{ at, backup }` names the content-addressed copy of the old file.
    stateRecovery: null,
  };
}

// Only the off values are kept; an id with no off value has no record.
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
  state.lastCorrection = Array.isArray(raw.lastCorrection?.files) && Number.isFinite(raw.lastCorrection.at)
    ? { at: raw.lastCorrection.at, files: raw.lastCorrection.files
      .filter((item) => typeof item?.file === 'string' && /^[a-f0-9]{64}$/u.test(item.hash ?? '')).slice(0, 4)
      .map(({ file, hash, history }) => ({
        file, hash,
        // Keep malformed snapshot references distinct from a legacy receipt without one.
        ...(history === undefined ? {} : { history: { name: history?.name, hash: history?.hash } }),
      })) } : null;
  for (const key of [
    'lastDreamAt',
    'lastDreamSessions',
    'lastDreamOps',
  ]) {
    state[key] = Number(state[key]) || 0;
  }
  for (const key of [
    'lastDreamSummary',
    'lastError',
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
  state.dreamReviewedSessions = Object.fromEntries(Object.entries(raw.dreamReviewedSessions ?? {})
    .filter(([id, item]) => typeof id === 'string' && id !== '' && item && typeof item === 'object'
      && Number.isSafeInteger(item.seq) && item.seq >= 0 && Number.isFinite(Number(item.at)))
    .map(([id, item]) => [id, { seq: item.seq, at: Number(item.at) }])
    .slice(-500));
  state.sessionFlags = normalizeSessionFlags(raw.sessionFlags);
  state.stateRecovery = typeof raw.stateRecovery?.backup === 'string' && Number.isFinite(Number(raw.stateRecovery.at))
    ? { at: Number(raw.stateRecovery.at), backup: raw.stateRecovery.backup } : null;
  const pending = Array.isArray(raw.dreamPending) ? raw.dreamPending : [];
  state.dreamPending = pending.filter((item) => typeof item?.dir === 'string' && item.dir !== '');
  state.dreamRunOutcomes = Array.isArray(raw.dreamRunOutcomes)
    ? raw.dreamRunOutcomes.filter((item) => typeof item?.runId === 'string' && ['ready', 'done', 'failed'].includes(item.status)).slice(-20)
    : [];
  return state;
}

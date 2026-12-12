/** Pure transitions for the recall history. ProjectState owns locking and disk I/O. */
const MAX_RECALL_OUTCOMES = 200;
const MAX_RECALL_RECEIPTS = 512;
const MAX_RECALL_EXPOSURE_SESSIONS = 32;
const MAX_RECALL_EXPOSURES_PER_SESSION = 8;

const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;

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
    const revision = typeof item.revision === 'string' ? item.revision : '';
    if (revision === '') continue;
    // An earlier version's observation stays only until Dream has reviewed it.
    if (revision !== rowRevision && (item.reviewed === true || item.kind === 'helped')) continue;
    const environment = RECALL_ENVIRONMENTS.includes(item.environment) ? item.environment : '';
    const key = `${item.kind}/${environment}`;
    const observations = groups.get(key) ?? [];
    if (observations.length >= 2 || observations.some(({ sessionId }) => sessionId === item.sessionId)) continue;
    const steps = Object.fromEntries(['baseline', 'action', 'verification']
      .map((name) => [name, normalizeRecordStep(item[name])]).filter(([, step]) => step));
    const correction = recordString(item.correction);
    const block = recordString(item.block);
    const observation = { kind: item.kind, environment, sessionId: item.sessionId, seq: item.seq,
      ...(revision ? { revision } : {}), ...steps, ...(correction ? { correction } : {}), ...(block ? { block } : {}),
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
      .filter(([file, row]) => typeof file === 'string' && file.endsWith('.md') && row && typeof row === 'object'
        && typeof row.revision === 'string' && row.revision)
      .map(([file, row]) => [file, {
        helped: count(row.helped),
        contradicted: count(row.contradicted),
        lastAt: Number(row.lastAt) || 0,
        revision: row.revision,
        failed: count(row.failed),
        executed: count(row.executed),
        recovered: count(row.recovered),
        followed: count(row.followed),
        followedAfterFailure: count(row.followedAfterFailure),
        ...(row.observations?.length ? { observations: normalizeRecallObservations(row.observations, row.revision) } : {}),
        ...(typeof row.evidence?.sessionId === 'string' && Number.isSafeInteger(row.evidence.seq)
          ? { evidence: { sessionId: row.evidence.sessionId, seq: row.evidence.seq } } : {}),
        ...(Array.isArray(row.verifiedReviewed) && row.verifiedReviewed.length ? { verifiedReviewed: [...new Set(row.verifiedReviewed
          .filter((name) => name === '' || RECALL_ENVIRONMENTS.includes(name)))] } : {}),
      }])
      .filter(([, row]) => row.helped > 0 || row.contradicted > 0 || row.failed > 0 || row.executed > 0 || row.recovered > 0 || row.followed > 0 || row.observations?.length > 0)
      .sort((a, b) => b[1].lastAt - a[1].lastAt || a[0].localeCompare(b[0]))
      .slice(0, MAX_RECALL_OUTCOMES),
  );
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

/**
 * One record per failure. Opening notes may arrive later, so every record for
 * this message must receive the same set, preserving the first delivery step.
 * Runtime and persisted state always apply this same transition.
 */
export function mergeRecallExposures(recent, patch) {
  const other = [];
  const turn = [];
  for (const item of recent) {
    if (typeof item?.key !== 'string') continue;
    if (item.key === patch.key) turn.push(item);
    else other.push(item);
  }
  if (!turn.length || !patch.failure) {
    const records = turn.length ? turn.map((item) => mergeExposure(item, patch)) : [mergeExposure(null, patch)];
    return [...other, ...records].slice(-MAX_RECALL_EXPOSURES_PER_SESSION);
  }
  const match = turn.find((item) => item.failure?.seq === patch.failure.seq) ?? turn.find((item) => !item.failure);
  const updated = mergeExposure(match ?? { opening: turn.at(-1).opening }, patch);
  return [...other, ...turn.filter((item) => item !== match), updated].slice(-MAX_RECALL_EXPOSURES_PER_SESSION);
}

export function storeRecallExposure(state, sessionId, patch) {
  const flags = state.sessionFlags?.[sessionId];
  if (flags?.learn === false || flags?.isolate) return;
  const current = state.recallExposures ?? {};
  const recent = Array.isArray(current[sessionId]) ? current[sessionId] : [];
  const sessions = Object.entries(current).filter(([id]) => id !== sessionId);
  sessions.push([sessionId, mergeRecallExposures(recent, patch)]);
  state.recallExposures = Object.fromEntries(sessions.slice(-MAX_RECALL_EXPOSURE_SESSIONS));
}

export function restoreRecallLedger(state, raw) {
  const sessions = Object.entries(raw.recallExposures ?? {}).filter(([, list]) => Array.isArray(list));
  state.recallExposures = Object.fromEntries(sessions.slice(-MAX_RECALL_EXPOSURE_SESSIONS)
    .map(([id, list]) => [id, list.filter((item) => typeof item?.key === 'string').slice(-MAX_RECALL_EXPOSURES_PER_SESSION)]));
  state.recallOutcomes = normalizeRecallOutcomes(raw.recallOutcomes);
  state.recallOutcomeReceipts = (Array.isArray(raw.recallOutcomeReceipts) ? raw.recallOutcomeReceipts : [])
    .filter((key) => typeof key === 'string').slice(-MAX_RECALL_RECEIPTS);
}

const OUTCOME_KINDS = new Set(['helped', 'contradicted', 'executed', 'failed', 'recovered', 'followed']);

/** Apply all observations for a turn to the latest locked state, then enforce retention once. */
export function applyRecallOutcomes(state, signals) {
  const receipts = new Set(state.recallOutcomeReceipts);
  for (const { file, kind, now, revision, observedRevision = revision, receipt, evidence, environment, record, afterFailure } of signals) {
    if (typeof file !== 'string' || !file.endsWith('.md') || /[/\\]/u.test(file) || !revision || !OUTCOME_KINDS.has(kind)) continue;
    const flags = state.sessionFlags?.[evidence?.sessionId];
    if (flags?.learn === false || flags?.isolate) continue;
    const earlier = observedRevision !== revision;
    if (earlier && !(observedRevision && evidence && (kind === 'failed' || kind === 'contradicted'))) continue;
    const prior = state.recallOutcomes[file];
    const key = receipt && JSON.stringify([file, observedRevision, receipt]);
    if (key && receipts.has(key)) continue;
    // Counts start over on a new revision; failures Dream has not reviewed carry over.
    const carried = prior?.revision && prior.revision !== revision
      ? (prior.observations ?? []).filter((item) => item.kind !== 'helped' && !item.reviewed)
      : [];
    const row = prior?.revision === revision ? prior : { helped: 0, contradicted: 0, lastAt: 0,
      revision, ...(carried.length ? { observations: carried } : {}) };
    // Counts belong to the current version; an earlier version's failure is an observation only.
    if (!earlier) row[kind] = (row[kind] ?? 0) + 1;
    if (!earlier && kind === 'followed' && afterFailure) row.followedAfterFailure = (row.followedAfterFailure ?? 0) + 1;
    row.lastAt = Math.max(row.lastAt, Number(now) || Date.now());
    if (!earlier && evidence && (kind === 'failed' || kind === 'contradicted')) row.evidence = evidence;
    if (evidence && !['executed', 'recovered', 'followed'].includes(kind)) {
      row.observations = [...(row.observations ?? []),
        { ...record, kind, environment, sessionId: evidence.sessionId, seq: evidence.seq, revision: observedRevision }];
    }
    state.recallOutcomes[file] = row;
    if (key) receipts.add(key);
  }
  state.recallOutcomes = normalizeRecallOutcomes(state.recallOutcomes);
  state.recallOutcomeReceipts = [...receipts].slice(-MAX_RECALL_RECEIPTS);
}

export function reviewRecallOutcomes(state, reviewed) {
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
}

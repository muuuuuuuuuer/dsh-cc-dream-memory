import { scanSecrets } from './secrets.js';
import { prepareShadow, captureShadowDraft, restoreShadowDraft } from './dream-shadow.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { outcomeRecordText } from './recall-outcomes.js';
import { workspaceFor } from './dream-workspace.js';

const MAX_EVIDENCE = 500;

/** Keep every write in the shadow. Only the checkpoint advances durable review progress. */
export async function openDreamDraft(run, review, progress, { userStore, correctedAtStart }) {
  const { store, config, runtime, pctx, runId, loopSignal, stateAtStart } = run;
  const { paths } = pctx;
  const { activeReviewable, candidates, work, lookbackIds, capturedAt } = review;
  const { save, persistCheckpoint } = progress;
  let { checkpoint } = progress;
  const { shadowStore, base: shadowBase } = await store.withWriteTransaction(() => prepareShadow({ store, paths, config, runId, userStore }));
  const batchIds = activeReviewable.map(({ id }) => id);
  if (checkpoint) {
    if (checkpoint.bases.some(([file, hash]) => (shadowBase[file] ?? null) !== hash)) {
      return null;
    }
    await restoreShadowDraft(shadowStore, checkpoint.draft);
  } else {
    const ranges = candidates.filter(({ bounds }) => bounds).map(({ id, bounds, readSeq }) =>
      ({ id, lastSeq: bounds.lastSeq, fingerprint: bounds.fingerprint, readSeq }));
    await persistCheckpoint({
      capturedAt, ranges, lookback: [...lookbackIds],
      sessionIds: ranges.map(({ id }) => id), work: [], bases: Object.entries(shadowBase),
      draft: await captureShadowDraft(shadowStore, []), evidence: [], corrected: correctedAtStart,
    });
    checkpoint = progress.checkpoint;
    await save({ input: { ...progress.manifest.input, sessions: batchIds.map((id) => ({ id })) } });
  }
  const noteFiles = new Set(Object.keys(shadowBase));
  for (const { file, raw } of checkpoint?.draft.pages ?? []) {
    if (raw === null) noteFiles.delete(file);
    else noteFiles.add(file);
  }
  // Sessions the child opened. A settled one that was never opened was
  // screened in a `skipped_sessions` list.
  const seenSessions = new Set([...work.values()].filter((entry) => entry.rawSourceRead !== false).map(({ id }) => id));
  const writes = checkpoint?.draft.pages.map(({ file, raw }) => ({ file, op: raw === null ? 'delete' : 'write' })) ?? [];
  const links = checkpoint?.links ?? {};
  // file -> the sessions its changes cite, so a partial switch can
  // settle the sessions whose changes all went live.
  const origins = checkpoint?.origins ?? {};
  const rationales = checkpoint?.rationales && typeof checkpoint.rationales === 'object'
    ? Object.fromEntries(Object.entries(checkpoint.rationales).filter(([file, value]) =>
      file !== '' && typeof value === 'string' && value.trim() !== '' && scanSecrets(value).matches.length === 0))
    : {};
  const readFiles = new Set(checkpoint?.readFiles ?? []);
  const evidence = [];
  const evidenceKeys = new Set();
  // file -> the sessions cited by its last change that failed to apply.
  const failures = new Map((checkpoint?.failures ?? []).filter((item) => Array.isArray(item) && typeof item[0] === 'string'
    && Array.isArray(item[1]) && item[1].every((id) => typeof id === 'string')));
  const onEvidence = (item) => {
    if (!item || evidence.length >= MAX_EVIDENCE) return;
    const quote = String(item.quote || '').slice(0, 500);
    const target = item.memoryFile ? String(item.memoryFile) : `${item.sessionId}#${item.seq}`;
    const key = JSON.stringify([target, item.file, quote]);
    if (evidenceKeys.has(key)) return;
    evidenceKeys.add(key);
    evidence.push({ ...item, quote });
  };
  for (const item of checkpoint?.evidence ?? []) onEvidence(item);
  const changes = { unchecked: false };
  const onWrite = (file, op) => {
    writes.push({ file, op });
    if (op === 'delete') noteFiles.delete(file);
    else noteFiles.add(file);
    changes.unchecked = true;
  };
  // Events of other project sessions the child read with dream_read_event: id -> seq -> event.
  const readEvents = new Map();
  const allowNote = await memorySourcePolicy(runtime, pctx, loopSignal);
  const workspace = workspaceFor({
    config,
    allowNote,
    shadowStore,
    liveStore: store,
    candidates,
    readEvents,
    wikiCorrections: stateAtStart.wikiCorrections ?? {},
    outcomeText: (file, revision) => outcomeRecordText(stateAtStart.recallOutcomes?.[file], revision,
      (id) => pctx.state?.flagsOf?.(id).learn !== false),
    onMutate: () => { changes.unchecked = true; },
    onPageRead: (file) => readFiles.add(file),
  });
  const readMaintenanceVersion = ({ file, version, related = [] }) => {
    return workspace.fullReads.has(JSON.stringify([file, version])) && related.every((name) => workspace.pageReads.get(name)?.complete);
  };
  const checkpointNow = async () => {
    const draft = await captureShadowDraft(shadowStore, writes.map(({ file }) => file));
    loopSignal.throwIfAborted();
    const sources = evidence.filter((item) => item.verified && item.source === 'memory').map((item) => item.memoryFile);
    const protectedFiles = new Set([...readFiles, ...draft.pages.map(({ file }) => file), ...Object.keys(links), ...Object.values(links), ...sources]);
    await persistCheckpoint({
      ...progress.checkpoint, lookback: [...lookbackIds],
      work: [...work.values()], draft, links, origins,
      ...(Object.keys(rationales).length > 0 ? { rationales } : {}),
      readFiles: [...readFiles],
      bases: [...new Set([...Object.keys(shadowBase), ...protectedFiles])].map((file) => [file, shadowBase[file] ?? null]),
      evidence: evidence.filter((item) => scanSecrets(item.quote).matches.length === 0),
      failures: [...failures],
      usage: progress.usage,
    });
    changes.unchecked = false;
    await save({ checkpointed: work.size, usage: progress.usage ?? {}, input: { ...progress.manifest.input, sessions: batchIds.map((id) => ({ id })) } });
  };
  return {
    shadowStore, shadowBase, batchIds, noteFiles, seenSessions, writes, links, origins, rationales,
    readFiles, evidence, failures, onEvidence, onWrite, readEvents, allowNote, workspace,
    readMaintenanceVersion, checkpointNow, changes,
  };
}

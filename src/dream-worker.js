import { projectSessions } from './project-sessions.js';
import { mergeUsage } from './tool-loop.js';
import { mapNoteFiles } from './async-io.js';
import { scanSecrets } from './secrets.js';
import { shadowDirOf } from './dream-shadow.js';
import { pendingDreams } from './dream-proposals.js';
import { totalTokensOf } from './dream-run.js';
import { untilAborted } from './async-io.js';
import { dreamWorkerTools, resolveDreamPreset, runDreamChild } from './dream-subagent.js';
import { createDreamSearch, probeSearchAvailable } from './dream-search.js';
import { oneLine } from './frontmatter.js';
import { createSessionReader } from './dream-sessions.js';
import { createSubmission } from './dream-submit.js';
import { buildDreamPrompt } from './dream-prompt.js';
import { listDreamNotes } from './dream-workspace.js';

/** Run the host subagent once, with tools scoped to this project's visible sources. */
export async function executeDreamWorker(run, review, draft, progress, {
  policy, delegation, agentOptions, retry, writeDiagnostics, rules, safeFocus, rejected,
}) {
  const { ctx, runtime, pctx, config, runId, loopSignal, stateAtStart, resume, trigger, noSessions, focus, automatic, store } = run;
  const { state, paths } = pctx;
  const { publishCheckpoint, sessions, settled, readable } = review;
  const { readEvents, shadowStore, allowNote, shadowBase, noteFiles } = draft;
  const { readNote, noteDelivered } = draft.workspace;
  const { scope } = policy;
  // The host may stop after the last checkpoint but before structured_output.
  // The saved draft is ready for publication without another model call.
  if (publishCheckpoint || (!noSessions && !focus && sessions.length === 0 && (trigger === 'auto' || settled.length))) {
    return { turns: 0, stopped: 'stop' };
  }
  if (resume && config.dreamYieldToSubagents) await runtime.subagents.idle(loopSignal);
  const priorUsage = progress.usage;
  let workerId;
  const refreshUsage = async () => {
    if (!workerId) return;
    try {
      const snapshot = await untilAborted(ctx.get('sessionQuery')?.readSession?.(workerId), loopSignal);
      let total = null;
      for (const event of snapshot?.events ?? []) {
        total = mergeUsage(total, event?.data?.usage ?? event?.data?.message?.usage);
      }
      const sampled = mergeUsage(priorUsage, total);
      if ((totalTokensOf(sampled) ?? 0) >= (totalTokensOf(progress.usage) ?? 0)) progress.usage = sampled;
    } catch {
      loopSignal.throwIfAborted();
    }
  };


  const reader = createSessionReader(review, draft);
  const { firstSeq, settleReady, readSession, sessionDelivered } = reader;
  const submission = createSubmission({
    review, draft, reader, config, loopSignal, state, policy, automatic, writeDiagnostics, store, refreshUsage,
  });
  const { submit, toolObservations } = submission;
  // The sessions search may reach: the ones Dream may learn from, the same selection rules as the offered ones.
  let allowedIds;
  const allowedSessions = () => allowedIds ??= projectSessions({ ctx, pctx, config, signal: loopSignal })
    .then(({ sessions: all }) => new Set(all.map(({ id }) => id).filter((id) => state.flagsOf?.(id).learn !== false)))
    .catch((error) => {
      allowedIds = undefined;
      throw error;
    });
  const sessionQuery = ctx?.get?.('sessionQuery');
  const search = await probeSearchAvailable(sessionQuery, { sessionId: readable[0]?.id, signal: loopSignal }) ? createDreamSearch({
    sessionQuery,
    allowed: allowedSessions,
    offered: new Set(readable.map(({ id }) => id)),
    remember: (id, events) => {
      const known = readEvents.get(id) ?? new Map();
      for (const event of events) known.set(event.seq, event);
      readEvents.set(id, known);
    },
    signal: loopSignal,
  }) : null;
  const listed = await mapNoteFiles(await shadowStore.listEntries('project'), async (entry) => await allowNote(entry) ? entry : null);
  const visibleNotes = new Set(listed.map(({ file }) => file));
  // Even a pending summary can repeat a withdrawn fact. Only expose
  // targets whose existing notes and contributing sessions are visible.
  const hidden = file => Object.hasOwn(shadowBase, file) && !visibleNotes.has(file);
  const pendingTargets = pendingDreams(stateAtStart).flatMap(batch =>
    (batch.files ?? []).flatMap(({ file, action }) => {
      const refs = (batch.evidence ?? []).filter(item => item.file === file);
      const sessions = batch.origins?.[file] ?? batch.reviewRecords?.map(item => item.id) ?? [];
      if (hidden(file) || refs.some(ref => ref.memoryFile && hidden(ref.memoryFile))
        || [...sessions, ...refs.map(ref => ref.sessionId)].some(id => id && state.flagsOf(id).learn === false)) return [];
      const summary = batch.proposals?.[file]?.[0];
      return [summary && !scanSecrets(summary).matches.length ? oneLine(summary, 220) : `${action} ${file}`];
    }));
  const tools = dreamWorkerTools({
    retry,
    scope,
    allowDelete: config.dreamAllowDelete !== false,
    search,
    readSession,
    sessionDelivered,
    readNote,
    noteDelivered,
    listNotes: (args) => listDreamNotes(shadowStore, new Set([...noteFiles].filter((file) => visibleNotes.has(file) || !Object.hasOwn(shadowBase, file))), args),
    submit,
  });

  const prompt = await buildDreamPrompt({
    sessionQuery, review, draft, listed, visibleNotes, pendingTargets, policy, config, firstSeq, shownDigests: reader.shownDigests,
    automatic, retry, safeFocus, rules, search, toolObservations, rejected,
  });
  const agentPreset = await resolveDreamPreset(ctx);
  const { result, failure } = await runDreamChild({
    subagents: delegation.subagents,
    tracker: runtime.subagents,
    parent: delegation.parent,
    cwd: shadowDirOf(paths, runId),
    prompt,
    tools,
    onChildId: (id) => { workerId = id; },
    agentOptions,
    agentPreset,
    signal: loopSignal,
  });
  if (submission.rollbackFailure) throw submission.rollbackFailure;
  await refreshUsage();
  settleReady();
  const stopped = result?.stopReason !== 'completed'
    ? 'subagent-' + (result?.stopReason || 'error')
    : result.structured?.finished !== true ? 'subagent-no-result' : 'stop';
  return { turns: submission.submissions, stopped, failure: stopped === 'stop' ? undefined : failure };
}

/**
 * Dream as an agent.
 *
 * One host subagent reads the offered sessions through scoped tools and
 * proposes cited note changes in a shadow copy. The plugin checks only that
 * each citation exists and who said it; what the notes should say is the
 * model's call and the reviewer's. Nothing reaches the live notes before the
 * human switches, and a switch can be undone.
 *
 * A checkpoint keeps the settled sessions and the draft so a paused run can
 * continue.
 */

import { projectSessions } from './project-sessions.js';
import { serialized, withFileLock } from './lock.js';
import { describeLlmError } from './llm-call.js';
import { scanSecrets } from './secrets.js';
import { clearShadow } from './dream-shadow.js';
import { pendingDreamSessions } from './dream-proposals.js';
import {
  clearRunCheckpoint, dreamRunOutcome, newRunId, readRunCheckpoint, readRunManifest,
  reconcileRunOutcomes, runDirOf, shapeManifest, summarizeRun, totalTokensOf, validRunId,
  writeRunCheckpoint, writeRunManifest,
} from './dream-run.js';
import { sessionTitles } from './dream-search.js';
import { IMMEDIATE_DREAM } from './dream-trigger.js';
import { isDelegated } from './session-kind.js';
import { buildFocus } from './dream-focus.js';
import { withUserLayer } from './user-layer.js';
import { visibleFeedback } from './recall-outcomes.js';
import { oneLine } from './frontmatter.js';
import { warn as logWarn } from './log.js';
import { planDreamSessions, candidateState, candidatesOf } from './dream-sessions.js';
import { openDreamDraft } from './dream-draft.js';
import { executeDreamWorker } from './dream-worker.js';
import { previousRejections, reviewDreamDraft } from './dream-review.js';

export { projectSessions } from './project-sessions.js';
export { collectToolObservations, toolCoverageGaps } from './dream-coverage.js';
export { isLowSignalAutoExtracted } from './dream-sessions.js';

const warn = (scope, error) => logWarn(`dream-agent ${scope}`, error);

/** The host does not retry this error by default (a tool call arrived as invalid JSON); Dream tries once more itself. */
const RETRYABLE_CODE = 'MALFORMED_RESPONSE';
/** Rough estimate per offered session, based on earlier dialogue-only runs. */
const ESTIMATE_TASK_CHARS = 120_000;
export class DreamAgent {
  constructor({ ctx, runtime }) {
    this.ctx = ctx;
    this.runtime = runtime;
    this.active = new Map();
  }

  get config() {
    return this.runtime.config;
  }

  /** Start in the background and resolve `done` with the run result. */
  async start(options = {}) {
    const paths = options.pctx?.paths;
    if (!paths) return { ok: false, started: false, error: 'no-project' };
    const key = paths.projectDir;
    if (options.runId && !validRunId(options.runId)) return { ok: false, started: false, error: 'invalid-run-id' };
    let active = this.active.get(key);
    if (options.resume && !active) {
      const saved = await this.status(options.pctx, options.runId);
      active = this.active.get(key);
      if (!active && !saved.resumable) return { ok: false, started: false, error: 'not-resumable', runId: options.runId };
    }
    if (active) {
      if (options.resume && active.runId !== options.runId) return { ok: false, started: false, error: 'dream-running', runId: options.runId };
      return { ok: true, started: false, reused: true, runId: active.runId, status: 'running', done: active.promise };
    }
    const runId = options.runId || newRunId();
    const controller = new AbortController();
    const external = options.signal;
    const onAbort = () => controller.abort(external.reason);
    if (external) {
      if (external.aborted) controller.abort(external.reason);
      else external.addEventListener('abort', onAbort, { once: true });
    }
    const timeoutMs = Number(this.config?.dreamTimeoutMs) > 0 ? Number(this.config.dreamTimeoutMs) : 15 * 60 * 1000;
    const timeoutTimer = setTimeout(() => {
      if (!controller.signal.aborted) controller.abort(Object.assign(new Error('Dream run timed out'), { code: 'DREAM_TIMEOUT' }));
    }, timeoutMs);
    timeoutTimer.unref?.();
    const entry = { runId, controller, promise: null };
    const promise = this.#runWithRetry(entry, options, controller.signal)
      .catch((error) => ({ ran: false, error: error?.message ?? String(error), runId: entry.runId }))
      .finally(() => {
        clearTimeout(timeoutTimer);
        external?.removeEventListener('abort', onAbort);
        this.active.delete(key);
      });
    entry.promise = promise;
    this.active.set(key, entry);
    return { ok: true, started: true, runId, status: 'running', done: promise };
  }

  /**
   * One run, and one more try when its child stopped on `MALFORMED_RESPONSE`:
   * from the checkpoint when the run has one (the draft and the settled sessions
   * are kept, so nothing is written twice), otherwise as a new run.
   */
  async #runWithRetry(entry, options, signal) {
    const first = await this.#run({ ...options, runId: entry.runId, signal });
    if (first?.status !== 'paused' || first.errorDetail?.code !== RETRYABLE_CODE || signal.aborted) return first;
    const resumed = await this.#run({ ...options, runId: entry.runId, signal, resume: true, retry: true });
    if (resumed?.error !== 'not-resumable') return resumed;
    entry.runId = newRunId();
    return this.#run({ ...options, runId: entry.runId, signal, resume: false, retry: true });
  }

  liveRunIds() {
    return [...this.active.values()].filter((item) => item.runId).map((item) => item.runId);
  }

  async cancel(pctx, runId = '') {
    const active = this.active.get(pctx?.paths?.projectDir);
    if (!active || (runId !== '' && active.runId !== runId)) return { ok: false, error: 'not-running', runId };
    active.controller.abort(Object.assign(new Error('cancelled by user'), { code: 'USER_CANCEL' }));
    return { ok: true, runId: active.runId, status: 'cancelling' };
  }

  async abortAll(reason = Object.assign(new Error('plugin disposed'), { code: 'PLUGIN_DISPOSED' }), graceMs = 5_000) {
    const abortReason = reason && typeof reason === 'object' && reason.code
      ? reason
      : Object.assign(reason instanceof Error ? reason : new Error(String(reason ?? 'plugin disposed')), { code: 'PLUGIN_DISPOSED' });
    const entries = [...this.active.values()];
    for (const active of entries) {
      try {
        active.controller.abort(abortReason);
      } catch {
        /* already aborted */
      }
    }
    if (entries.length === 0) return;
    const settled = Promise.allSettled(entries.map((item) => item.promise));
    let timer;
    await Promise.race([
      settled,
      new Promise((resolve) => {
        timer = setTimeout(resolve, graceMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  async status(pctx, runId = '') {
    const paths = pctx?.paths;
    if (!paths) return { ok: false, error: 'no-project' };
    const active = this.active.get(paths.projectDir);
    const wanted = runId || active?.runId || '';
    if (wanted === '') return { ok: true, runId: '', status: 'none' };
    if (!validRunId(wanted)) return { ok: false, error: 'invalid-run-id' };
    if (active?.runId === wanted) return { ok: true, running: true, runId: wanted, status: 'running', stage: 'agent' };
    const dir = runDirOf(paths, wanted);
    const manifest = await readRunManifest(dir);
    if (!manifest) return { ok: true, running: false, runId: wanted, status: 'unknown' };
    const checkpoint = ['running', 'paused'].includes(manifest.status) ? await readRunCheckpoint(dir) : null;
    const progress = checkpoint ? {
      reviewRanges: checkpoint.ranges.map(({ id, readSeq, lastSeq }) => ({
        id, throughSeq: checkpoint.work.find((record) => record.id === id)?.seq ?? readSeq, lastSeq,
      })),
    } : {};
    return { ok: true, running: false, ...summarizeRun({ ...manifest, ...progress }, { checkpoint: Boolean(checkpoint), outcome: dreamRunOutcome(pctx.state, wanted) }),
      sessionsOffered: Array.isArray(manifest.input?.sessions) ? manifest.input.sessions.length : 0 };
  }

  /**
   * Every conversation of this project and where Dream stands with it, newest
   * first. Reads the host's session titles; no transcript is loaded here.
   * - done: reviewed through its last event
   * - new: reviewed, but the conversation went on since
   * - review: reviewed by the pending copy, waiting for the switch
   * - partial: part of it was reviewed
   * - todo: not dreamed yet
   * - excluded: kept out with `/memory session learn off`
   */
  async coverage(pctx) {
    if (!pctx?.state) return { total: 0, counts: {}, sessions: [] };
    const { sessions } = await projectSessions({ ctx: this.ctx, pctx, config: this.config });
    const processed = candidateState(pctx.state);
    const snapshot = pctx.state.snapshot?.() ?? {};
    const active = new Set((snapshot.sessionsSince ?? []).map(({ id }) => id));
    const awaiting = pendingDreamSessions(snapshot);
    const titles = await sessionTitles(this.ctx?.get?.('sessionQuery'), sessions.map(({ id }) => id));
    const extractSeqs = snapshot.extractSeqs ?? {};
    const extractWrittenSessions = snapshot.extractWrittenSessions ?? {};
    const counts = { done: 0, new: 0, review: 0, partial: 0, todo: 0, excluded: 0, scanned: 0, written: 0, reviewed: 0 };
    const items = sessions.map(({ id, header }) => {
      const mark = processed.get(id);
      const status = pctx.state.flagsOf?.(id).learn === false ? 'excluded'
        : awaiting.has(id) ? 'review'
          : mark && !mark.partial ? (active.has(id) ? 'new' : 'done')
            : mark ? 'partial' : 'todo';
      const scanned = Object.hasOwn(extractSeqs, id) && Number.isSafeInteger(Number(extractSeqs[id]));
      const written = (Number(extractWrittenSessions[id]?.count) || 0) > 0;
      const reviewed = Boolean(mark && !mark.partial);
      counts[status] += 1;
      if (scanned) counts.scanned += 1;
      if (written) counts.written += 1;
      if (reviewed) counts.reviewed += 1;
      return {
        id,
        title: oneLine(titles.get(id) ?? (typeof header?.title === 'string' ? header.title : ''), 80),
        createdAt: Number(header?.createdAt) || 0,
        dreamedAt: Number(mark?.at) || 0,
        status,
        scanned,
        written,
        reviewed,
      };
    }).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return { total: items.length, counts, sessions: items };
  }

  async estimate({ pctx, noSessions = false } = {}) {
    if (!pctx?.paths) throw new Error('no-project');
    // Metadata only: an estimate must not load session logs.
    const candidates = noSessions ? [] : candidatesOf({ pctx, maxSessions: this.config.dreamMaxSessions,
      inventory: await projectSessions({ ctx: this.ctx, pctx, config: this.config }) });
    // Estimate the workload per offered session, or one pass over the notes.
    const tasks = Math.max(1, candidates.length);
    const chars = tasks * ESTIMATE_TASK_CHARS + String(await pctx.store.indexText('project') || '').length;
    const estimatedTokens = Math.ceil(chars / 4);
    return {
      estimatedTokens,
      inputChars: chars,
      turns: tasks,
      rough: true,
      sessions: candidates.length,
      units: tasks,
      warnings: [],
    };
  }

  /**
   * The host subagent service and a live root Agent of this conversation to
   * parent the Dream children, or null when Dream cannot run.
   */
  #delegation(pctx, { agent, sessionId } = {}) {
    const subagents = this.ctx?.get?.('subagents');
    const agents = this.ctx?.get?.('agents');
    if (typeof subagents?.startActivation !== 'function' || typeof agents?.get !== 'function') return null;
    const live = (item) => (item && !isDelegated(item) && agents.get(item.id) === item ? item : null);
    const parent = live(agent) ?? live(pctx?.agent) ?? (sessionId ? live(agents.get(sessionId)) : null);
    return parent ? { subagents, parent } : null;
  }

  async #run({ pctx, runId, signal: loopSignal, trigger = 'manual', reason = '', noSessions = false, focus = '', maintenance = [], resume = false, retry = false, agent, sessionId, reviewSessionIds, childReasoningEffort, proposalScope = '', sessionThroughSeq } = {}) {
    const startedAt = Date.now();
    const config = this.config;
    const base = {
      ran: false,
      ready: false,
      skipped: false,
      summary: '',
      counts: { added: 0, changed: 0, removed: 0 },
      files: [],
      sessionsReviewed: 0,
      startedAt,
      runId,
    };
    let ran = false;
    const finish = (extra = {}) => ({ ...base, ran, ...extra, durationMs: Date.now() - startedAt, finishedAt: Date.now() });
    let store = pctx?.store;
    // With a shared user layer, Dream also sees its notes (resolved under the run lock, below).
    let userStore;
    const state = pctx?.state;
    const paths = pctx?.paths;
    if (!store || !state || !paths) return finish({ skipped: true, skipReason: 'no-project', error: 'no-project' });
    if (loopSignal.aborted) return finish({ skipped: true, skipReason: 'aborted' });
    if (config.enabled === false) return finish({ skipped: true, skipReason: 'disabled' });
    if (config.autoMemoryEnabled === false) return finish({ skipped: true, skipReason: 'auto-memory-disabled' });
    // dreamYieldToSubagents: start once no user subagent is running. A started
    // run goes on to the end even when the user starts subagents meanwhile.
    if (!resume && config.dreamYieldToSubagents && this.#delegation(pctx, { agent, sessionId })) {
      try {
        await this.runtime.subagents.idle(loopSignal);
      } catch {
        return finish({ skipped: true, skipReason: 'aborted' });
      }
    }

    // Share the project queue with extraction, including its delayed retries.
    // Wait for subagents before reserving the queue. Keep the cross-process lock.
    return serialized(paths.lockFile, () => withFileLock(paths.lockFile, async () => {
      await state.read?.();
      await reconcileRunOutcomes(paths, state);
      await state.dropStaleShadowPending?.();
      if (config.userMemory === 'global') {
        // Read-only context for the run: its changes are held for review and checked again at the switch.
        userStore = (await this.runtime.userContext?.(pctx).catch((error) => { warn('user layer', error); }))?.store;
        store = withUserLayer(store, userStore);
      }

      const runDir = runDirOf(paths, runId);
      const previous = await readRunManifest(runDir);
      if (resume && dreamRunOutcome(state, runId)) return finish({ ok: false, error: 'not-resumable' });
      let checkpoint = resume && previous && ['running', 'paused'].includes(previous.status)
        ? await readRunCheckpoint(runDir) : null;
      if (resume && !checkpoint) return finish({ ok: false, error: 'not-resumable' });
      if (!resume && previous) return finish({ ok: false, error: 'run-id-in-use' });
      const previousTotal = totalTokensOf(previous?.usage) ?? 0;
      let usage = checkpoint ? (previousTotal >= (totalTokensOf(checkpoint.usage) ?? 0) ? previous.usage : checkpoint.usage) : null;
      if (checkpoint) {
        noSessions = previous.parameters?.noSessions === true;
        focus = previous.parameters?.focus ?? '';
        maintenance = previous.parameters?.maintenance ?? [];
        proposalScope = previous.parameters?.proposalScope ?? '';
      }
      const scope = proposalScope === 'wiki' || proposalScope === 'notes' ? proposalScope : '';
      const allowNotes = scope !== 'wiki';
      const allowWiki = scope !== 'notes';
      const scopeInstruction = !allowNotes ? 'This run may propose Wiki pages only. Ordinary notes are read-only evidence.'
        : !allowWiki ? 'This run may propose ordinary notes only. Leave Wiki pages unchanged.' : '';
      const stateAtStart = visibleFeedback(state.snapshot());
      // A resumed run consumes only the revisions observed by its original snapshot.
      const correctedAtStart = checkpoint ? checkpoint.corrected ?? []
        : (stateAtStart.correctedFiles ?? []).map((file) => ({ file, version: stateAtStart.correctionVersions?.[file] ?? null }));
      const automatic = (previous?.trigger ?? trigger) === 'auto';
      const requestedFocus = focus;
      if (!checkpoint && !automatic) {
        const wikiFocus = await buildFocus(pctx, { wikiOnly: true, runtime: this.runtime }).catch((error) => { warn('wiki focus', error); return null; });
        if (wikiFocus?.text) {
          focus = [focus, wikiFocus.text].filter(Boolean).join('\n\n');
          maintenance = wikiFocus.maintenance;
        }
      }
      const checkpointableFocus = scanSecrets(focus).matches.length === 0;
      const maintenanceTargets = checkpointableFocus && Array.isArray(maintenance) ? maintenance : [];
      // Notes whose recall outcomes this run was given to review.
      const reviewingOutcomes = new Set(maintenanceTargets.filter(({ recall }) => recall).map(({ file }) => file));
      const canReadSessions = typeof this.ctx?.get?.('sessionQuery')?.readSession === 'function';
      const delegation = canReadSessions ? this.#delegation(pctx, { agent, sessionId }) : null;
      // Dream runs only as host subagents; there is no model loop inside the plugin.
      if (!delegation && !(canReadSessions && checkpoint?.work.length)) {
        if (checkpoint) return finish({ ok: false, status: 'paused', resumable: true, error: 'subagent-unavailable' });
        return finish({ skipped: true, skipReason: 'subagent-unavailable' });
      }
      const model = checkpoint && previous.parameters?.agentOptions ? previous.parameters.agentOptions : {
        ...(config.dreamAnalyzerProvider && config.dreamAnalyzerModel
          ? { provider: config.dreamAnalyzerProvider, model: config.dreamAnalyzerModel } : {}),
        reasoningEffort: typeof childReasoningEffort === 'string' && childReasoningEffort.trim()
          ? childReasoningEffort.trim() : config.dreamReasoningEffort || '',
      };
      const { provider, model: modelId, reasoningEffort } = model;
      const agentOptions = provider || reasoningEffort ? {
        ...(provider && modelId ? { provider, model: modelId } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      } : undefined;
      let manifest = shapeManifest({
        ...previous,
        // Preserve the retry cause separately. A recovered draft must not
        // advertise the preceding attempt's error as its current failure.
        ...(retry ? { retryReason: RETRYABLE_CODE } : {}),
        errorDetail: undefined,
        budget: undefined,
        budgetLimit: undefined,
        budgetSpent: undefined,
        runId,
        projectId: paths.projectDirName,
        trigger: previous?.trigger ?? trigger,
        reason: previous?.reason ?? reason,
        models: { agent: provider && modelId ? `${provider}/${modelId}` : 'subagent', ...(reasoningEffort ? { reasoningEffort } : {}) },
        parameters: { noSessions, focus: checkpointableFocus ? focus : '', ...(scope ? { proposalScope: scope } : {}),
          agentOptions: agentOptions ?? {},
          ...(maintenanceTargets.length ? { maintenance: maintenanceTargets } : {}) },
        startedAt: previous?.startedAt || startedAt,
        finishedAt: 0,
        status: 'running',
        stage: 'agent',
        skipReason: '',
        error: '',
      });
      const save = async (patch = {}) => {
        manifest = shapeManifest({ ...manifest, ...patch, runId, updatedAt: Date.now() });
        await writeRunManifest(runDir, manifest).catch((error) => warn('manifest', error));
        return manifest;
      };
      const persistCheckpoint = async (record) => {
        await writeRunCheckpoint(runDir, record);
        checkpoint = record;
      };
      const pause = async (why, failure) => {
        // The raw error stays with the run: `why` alone only says that the child failed.
        await save({ status: 'paused', error: why, ...(failure ? { errorDetail: failure } : {}), usage: usage ?? {}, finishedAt: Date.now() });
        await clearShadow(paths, runId).catch(() => {});
        if (automatic && why === 'subagent-aborted') {
          await state.markAutoDreamCancelled?.().catch(() => {});
        } else {
          // A retryable failure is tried once more before it counts against the run.
          if (automatic && why !== 'subagent-unavailable' && !(failure?.code === RETRYABLE_CODE && !retry)) {
            await state.markDreamFailed?.(failure ? `${why}: ${failure.code || 'error'} ${failure.message}`.trim() : why).catch(() => {});
          }
          await state.noteScan?.().catch(() => {});
        }
        return finish({ ok: true, status: 'paused', resumable: true, error: why, ...(failure ? { errorDetail: failure } : {}), usage });
      };
      const clearCheckpoint = () => clearRunCheckpoint(runDir).catch((error) => warn('remove checkpoint', error));
      const finishNoChanges = async (coverage, records, checked = []) => {
        const incomplete = coverage.sessionsReviewed < coverage.sessionsOffered;
        const skipReason = incomplete ? 'incomplete-review' : 'nothing-new';
        const summary = incomplete ? 'stopped before finishing session review' : 'nothing to change';
        const outcome = { runId, status: 'done', skipReason, finishedAt: Date.now(), sessionsReviewed: coverage.sessionsReviewed };
        await state.completeDreamRun({ ...outcome, error: '' }, records, incomplete ? [] : checked);
        if (!incomplete) await state.markRecallOutcomesReviewed?.(checked).catch((error) => warn('mark recall outcomes reviewed', error));
        if (automatic && !incomplete && checked.length > 0) {
          await state.clearReviewedCorrections?.(checked.map(({ file }) => file)).catch(() => {});
        }
        await state.markDreamDone?.({
          sessions: coverage.sessionsReviewed, summary: 'Dream agent: ' + summary,
          dialogue: !['targeted-maintenance', IMMEDIATE_DREAM].includes(manifest.reason),
        }).catch((error) => warn('record run statistics', error));
        await save({ ...outcome, stage: 'done' });
        await clearCheckpoint();
        return finish({ ...coverage, ok: true, skipped: true, skipReason, summary });
      };
      const failConflict = async (conflicts = []) => {
        const error = 'checkpoint-conflict';
        // Keep which pages conflicted and why; without them a failed run cannot be diagnosed.
        await save({ status: 'failed', error, usage: usage ?? {}, finishedAt: Date.now(),
          conflicts: conflicts.slice(0, 20).map(({ file, reason }) => ({ file: String(file), reason: String(reason) })) });
        await clearShadow(paths, runId).catch(() => {});
        await clearCheckpoint();
        if (automatic) {
          await state.markDreamFailed?.(error).catch(() => {});
          await state.noteScan?.().catch(() => {});
        }
        return finish({ ok: false, status: 'failed', resumable: false, error, conflicts });
      };

      // Only the run owner holds the project lock, writes manifests and decides how to stop.
      const run = {
        ctx: this.ctx, runtime: this.runtime, pctx, store, config, runId, loopSignal, stateAtStart,
        automatic, focus, noSessions, trigger, resume, warn,
      };
      const progress = {
        save, clearCheckpoint, persistCheckpoint,
        get checkpoint() { return checkpoint; },
        get manifest() { return manifest; },
        get usage() { return usage; },
        set usage(value) { usage = value; },
      };
      try {
        await writeRunManifest(runDir, manifest);
        await state.markDreamStart?.();
        const review = await planDreamSessions(run, {
          checkpoint, manifest, requestedFocus, reason, reviewSessionIds, sessionId, sessionThroughSeq,
        });
        if (!review) return failConflict();
        const { publishCheckpoint, work, settled, emptySessions, candidates, offered } = review;
        const alreadyReviewed = !correctedAtStart.length && !candidates.some(({ lookback, bounds }) => lookback && bounds) && candidateState(state).size > 0;
        if (!checkpoint && !noSessions && !focus && !offered.length && (trigger === 'auto' || settled.length || alreadyReviewed)) {
          // A purely social or empty batch needs neither a shadow snapshot nor a child.
          loopSignal.throwIfAborted();
          await save({ turns: 0, input: { sessions: settled.map(({ id }) => ({ id })), memoryFiles: 0 } });
          ran = true;
          return await finishNoChanges({ sessionsOffered: settled.length, sessionsReviewed: settled.length, sessionsRead: 0, sessionsPartial: 0 },
            emptySessions.map(({ hasNewEvents, ...record }) => record));
        }
        if (!publishCheckpoint && !delegation) {
          return { ...await pause('subagent-unavailable'), ok: false };
        }

        const draft = await openDreamDraft(run, review, progress, { userStore, correctedAtStart });
        if (!draft) return failConflict();
        const { batchIds } = draft;
        const { allRejected, rejected } = await previousRejections(state, draft.shadowStore);
        const policy = { scope, allowNotes, allowWiki, scopeInstruction, reviewingOutcomes };
        const safeFocus = checkpointableFocus ? focus : '';
        const rules = String(this.runtime.rulesFor?.(pctx)?.text || '');
        ran = true;
        const writeDiagnostics = new Set();
        const loop = await executeDreamWorker(run, review, draft, progress, {
          policy, delegation, agentOptions, retry, writeDiagnostics, rules, safeFocus, rejected,
        });
        // The run record keeps what the run actually used, whatever its outcome.
        await save({
          usage: usage ?? {},
          turns: loop.turns,
          writeDiagnostics: [...writeDiagnostics],
          input: {
            sessions: batchIds.map((id) => ({ id })),
            memoryFiles: (await store.listEntries('project').catch(() => [])).length,
          },
        });
        loopSignal.throwIfAborted();

        // A failed child only leaves previously checkpointed work; the run can resume.
        if (loop.stopped !== 'stop') return pause(loop.stopped, loop.failure);
        if (work.size > 0 && draft.changes.unchecked) return pause('unchecked-draft');

        return await reviewDreamDraft(run, review, draft, progress, {
          loop, maintenanceTargets, correctedAtStart, allRejected, finish, failConflict, finishNoChanges,
        });
      } catch (error) {
        if (loopSignal.aborted) {
          const reasonCode = loopSignal.reason?.code;
          if (reasonCode === 'DREAM_TIMEOUT' || reasonCode === 'PLUGIN_DISPOSED') {
            const msg = reasonCode === 'DREAM_TIMEOUT' ? 'timed-out' : 'plugin-disposed';
            if (checkpoint) return pause(msg);
            await clearShadow(paths, runId).catch(() => {});
            await save({ status: 'paused', stage: 'agent', error: msg, usage: usage ?? {}, finishedAt: Date.now() }).catch(() => {});
            return finish({ ok: false, error: msg, runId });
          }
          await clearShadow(paths, runId).catch(() => {});
          await save({ status: 'cancelled', stage: 'agent', error: 'cancelled', usage: usage ?? {}, finishedAt: Date.now() });
          await clearCheckpoint();
          if (automatic) await state.markAutoDreamCancelled?.().catch(() => {});
          else {
            await state.clearDreamError?.().catch(() => {});
            await state.noteScan?.().catch(() => {});
          }
          return finish({ ok: false, error: 'cancelled', runId });
        }
        const message = describeLlmError(error);
        if (checkpoint) return pause(message);
        await state.markDreamFailed?.(message).catch(() => {});
        await save({ status: 'failed', stage: 'agent', error: message, finishedAt: Date.now() }).catch(() => {});
        // A failed run leaves nothing to review; do not keep its partial copy.
        await clearShadow(paths, runId).catch(() => {});
        return finish({ ok: false, error: message, runId });
      }
    }, { ttlMs: config.lockTtlMs, waitMs: 2_000, strict: true, reclaimDeadOwner: true }));
  }
}

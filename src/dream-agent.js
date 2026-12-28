// Dream as an agent.

import { serialized, withFileLock } from './lock.js';
import {
  dreamRunOutcome, newRunId, readRunManifest,
  reconcileRunOutcomes, runDirOf, shapeManifest, summarizeRun, validRunId,
  writeRunManifest,
} from './dream-run.js';
import { isDelegated } from './session-kind.js';
import { warn as logWarn } from './log.js';
import { clearShadow } from './dream-shadow.js';
import { runManualReview, scheduledInputs } from './dream-review.js';
import { SCHEDULE_LIMITS } from './config.js';
import { resolveDreamProvider } from './dream-subagent.js';

export class DreamAgent {
  constructor({ ctx, runtime }) {
    this.ctx = ctx;
    this.runtime = runtime;
    this.active = new Map();
  }

  get config() {
    return this.runtime.config;
  }

  async start(options = {}) {
    const paths = options.pctx?.paths;
    if (!paths) return { ok: false, started: false, error: 'no-project' };
    const skip = reason => ({ ok: false, started: false, ran: false, ready: false, skipped: true, skipReason: reason, error: reason });
    if (!this.config.enabled || !this.config.autoMemoryEnabled) return skip('disabled');
    if (options.trigger === 'schedule' && !this.config.dreamScheduleEnabled) return skip('schedule-disabled');
    if (options.sessionId && (await this.runtime.sessionFlags(options.pctx, options.sessionId)).isolate) return skip('isolated');
    const delegation = this.#delegation(options.pctx, options);
    if (!delegation) return skip('subagent-unavailable');
    if (delegation.error) {
      return {
        ...skip(delegation.error),
        ...(delegation.detail ? { errorDetail: { code: delegation.error, message: delegation.detail } } : {}),
      };
    }
    const key = paths.projectDir;
    if (options.resume || (options.runId && !validRunId(options.runId))) return { ok: false, started: false, error: 'not-resumable' };
    const active = this.active.get(key);
    if (active) {
      if (options.mergeId) return skip('dream-busy');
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
    const entry = { runId, controller, promise: null };
    const promise = this.#run({ ...options, delegation, runId, signal: controller.signal })
      .catch((error) => ({ ran: false, error: error?.message ?? String(error), runId: entry.runId }))
      .finally(() => {
        external?.removeEventListener('abort', onAbort);
        this.active.delete(key);
      });
    entry.promise = promise;
    this.active.set(key, entry);
    return { ok: true, started: true, runId, status: 'running', done: promise };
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
    return { ok: true, running: false, ...summarizeRun(manifest, { outcome: dreamRunOutcome(pctx.state, wanted) }) };
  }

  #delegation(pctx, { agent, sessionId, trigger } = {}) {
    const subagents = this.ctx?.get?.('subagents');
    const agents = this.ctx?.get?.('agents');
    if (typeof subagents?.startActivation !== 'function' || typeof agents?.get !== 'function') return null;
    const live = (item) => (item && !isDelegated(item) && agents.get(item.id) === item ? item : null);
    const parent = live(agent) ?? live(pctx?.agent) ?? (sessionId ? live(agents.get(sessionId)) : null);
    if (!parent) return null;
    const resolved = resolveDreamProvider(this.ctx, this.config.dreamSubagentProvider, {
      needsAgentOptions: trigger === 'schedule' || Boolean(this.runtime.modelSlots?.dream
        || this.config.dreamAnalyzerModel || this.config.dreamReasoningEffort),
    });
    return resolved.error ? resolved : { subagents, parent, ...resolved };
  }

  async #run(options) {
    const { pctx, runId, signal, delegation } = options;
    const { paths, state } = pctx;
    const config = this.config;
    const skip = skipReason => ({ runId, ran: false, ready: false, skipped: true, skipReason });
    return serialized(paths.lockFile, () => withFileLock(paths.lockFile, async () => {
      await state.read();
      await reconcileRunOutcomes(paths, state);
      await state.dropStaleShadowPending();
      const blocking = state.snapshot().dreamPending.filter(item => !item.author);
      const scheduled = options.trigger === 'schedule';
      const supersedable = scheduled && !options.mergeId && blocking.length > 0
        && blocking.every(item => item.trigger === 'schedule' && !item.appliedSome && !item.leftSome && !item.mergedIds?.length);
      if (blocking.length > 0 && !supersedable) return skip('dream-pending');
      const dir = runDirOf(paths, runId);
      if (await readRunManifest(dir)) return skip('run-exists');
      const startedAt = Date.now();
      const manifest = shapeManifest({ runId, startedAt, stage: 'agent', projectId: paths.projectId,
        trigger: scheduled ? 'schedule' : 'manual', reason: options.reason || '' });
      const deadline = scheduled ? AbortSignal.timeout(SCHEDULE_LIMITS.timeoutMs) : null;
      const reviewOptions = { ...options, ctx: this.ctx, runtime: this.runtime, config, delegation, manifest,
        ...(supersedable ? { supersedePending: blocking } : {}),
        signal: deadline ? AbortSignal.any([signal, deadline]) : signal };
      let result;
      try {
        signal.throwIfAborted();
        if (scheduled) {
          reviewOptions.inputs = await scheduledInputs(reviewOptions);
          if (reviewOptions.inputs.digest === options.checkpoint) return skip('unchanged');
          const minSessions = Math.max(1, Number(options.minSessions) || config.dreamScheduleMinSessions || 1);
          const previousDigests = options.sessionDigests && typeof options.sessionDigests === 'object' ? options.sessionDigests : {};
          const changedSessions = Object.entries(reviewOptions.inputs.sessionDigests ?? {})
            .filter(([id, hash]) => previousDigests[id] !== hash).length;
          if (minSessions > 1 && changedSessions < minSessions) {
            return { ...skip('too-few-sessions'), pendingSessions: changedSessions, minSessions };
          }
          manifest.budget = { ...SCHEDULE_LIMITS, used: 0,
            outputTokens: Math.min(SCHEDULE_LIMITS.outputTokens, delegation.parent.options?.maxTokens ?? Infinity) };
        }
        await writeRunManifest(dir, manifest);
        const review = await runManualReview(reviewOptions);
        result = { ok: true, ran: true, runId, status: review.ready ? 'ready' : 'done', ...review };
        if (scheduled) {
          result.checkpoint = reviewOptions.inputs.digest;
          result.sessionDigests = reviewOptions.inputs.sessionDigests;
        }
        await state.markDreamDone({
          sessions: review.sessionsReviewed, ops: review.files.length, summary: review.summary,
          ...(!review.ready && review.reviewedSessions ? { reviewedSessions: review.reviewedSessions } : {}),
        }).catch(error => logWarn('record review', error));
      } catch (error) {
        const cancelled = signal.aborted;
        result = { ok: false, ran: true, runId, ready: false, usage: manifest.usage, errorDetail: manifest.errorDetail, status: cancelled ? 'cancelled' : 'failed',
          error: cancelled ? 'cancelled' : deadline?.aborted ? 'schedule-time-limit' : error?.message || 'dream-failed' };
        if (!cancelled) await state.markDreamFailed(result.error).catch(error => logWarn('record Dream failure', error));
      } finally {
        await clearShadow(paths, runId).catch(error => logWarn('clear working copy', error));
      }
      const finishedAt = Date.now();
      await writeRunManifest(dir, { ...manifest, ...result, stage: 'done', finishedAt, updatedAt: finishedAt })
        .catch(error => logWarn('record Dream result', error));
      return { ...result, startedAt, finishedAt, durationMs: finishedAt - startedAt };
    }, { ttlMs: config.lockTtlMs, waitMs: 2000, strict: true, reclaimDeadOwner: true }));
  }
}

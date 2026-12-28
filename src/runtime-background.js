import { DreamEngine } from './dream.js';
import { DreamAgent } from './dream-agent.js';
import { readRunManifest, runDirOf, writeRunManifest } from './dream-run.js';
import { warn } from './log.js';

export class BackgroundTasks {
  #dreamEngine;
  #dreamAgent;
  #wrappedDone = new Map();

  constructor(ctx, runtime) {
    this.runtime = runtime;
    this._disposeController = new AbortController();
    this.fiber = ctx?.fiber;
    const owner = this.fiber?.signal;
    this.signal = owner instanceof AbortSignal
      ? AbortSignal.any([owner, this._disposeController.signal]) : this._disposeController.signal;
    this.#dreamEngine = new DreamEngine({ runtime });
    this.#dreamAgent = new DreamAgent({ ctx, runtime });
    this.pending = new Set();
  }

  track(promise) {
    const pending = Promise.resolve(promise).catch(() => {}).finally(() => this.pending.delete(pending));
    this.pending.add(pending);
    if (this.fiber?.task && !this.signal.aborted) this.fiber.task(() => pending);
    return pending;
  }

  async drain() {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  get disposeSignal() {
    return this.signal;
  }

  // Abort in-flight manual Dream runs before unloading.
  async abortBackground(reason = new Error('plugin disposed')) {
    if (!this._disposeController.signal.aborted) {
      this._disposeController.abort(reason);
    }
    await this.#dreamAgent.abortAll(reason);
  }

  // Start a manual or scheduled Dream without blocking the conversation.
  async startDream(pctx, options = {}) {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this.signal])
      : this.signal;
    if (signal.aborted) return { ok: false, started: false, error: 'cancelled' };
    const result = await this.#dreamAgent.start({ pctx, ...options, signal });
    if (result.done) {
      if (result.reused) {
        const existing = this.#wrappedDone.get(result.runId);
        return existing ? { ...result, done: existing } : result;
      }
      const wrapped = result.done
        .then((outcome) => this.#maybeAutoApplyLowRisk(pctx, options, signal, outcome))
        .finally(() => {
          this.#wrappedDone.delete(result.runId);
        });
      this.#wrappedDone.set(result.runId, wrapped);
      if (this.fiber?.task) this.track(wrapped);
      return { ...result, done: wrapped };
    }
    return result;
  }

  async #maybeAutoApplyLowRisk(pctx, options, signal, outcome) {
    if (!outcome?.ready || !outcome.runId || options.mergeId || signal?.aborted) return outcome;
    if (this.runtime.config.dreamAutoApplyLowRisk !== true) return outcome;
    const switched = await this.switchDream({
      pctx,
      agent: options.agent ?? pctx?.agent,
      runId: outcome.runId,
      batchOnly: true,
    });
    if (!switched?.ok) return outcome;
    const deferred = new Set(switched.deferred ?? []);
    const rejected = new Set(switched.rejected ?? []);
    const appliedFiles = (outcome.files ?? [])
      .map((item) => item.file)
      .filter((file) => !deferred.has(file) && !rejected.has(file));
    if (appliedFiles.length === 0) return outcome;
    const remainingCount = deferred.size;
    const decision = remainingCount > 0 ? 'partially-applied' : 'applied';
    const status = remainingCount > 0 ? 'ready' : 'done';
    const autoApplied = { count: appliedFiles.length, files: appliedFiles, remainingCount };
    const dir = runDirOf(pctx.paths, outcome.runId);
    const manifest = await readRunManifest(dir);
    if (manifest) {
      await writeRunManifest(dir, {
        ...manifest,
        status,
        decision,
        applied: true,
        autoApplied,
        updatedAt: Date.now(),
      }).catch((error) => warn('record auto-applied Dream manifest', error));
    }
    return {
      ...outcome,
      ready: remainingCount > 0,
      status,
      decision,
      applied: true,
      autoApplied,
    };
  }

  liveDreamRunIds() {
    return this.#dreamAgent.liveRunIds();
  }

  async dreamRun(pctx, runId = '') {
    return this.#dreamAgent.status(pctx, runId);
  }

  async cancelDreamRun(pctx, runId = '') {
    return this.#dreamAgent.cancel(pctx, runId);
  }

  // Start a dream and wait for its result.
  async dream({ agent, pctx, sessionId, ...options } = {}) {
    const projectContext = pctx ?? (agent ? await this.runtime.forAgent(agent) : await this.runtime.forSessionId(sessionId));
    if (!projectContext) {
      return { ran: false, ready: false, skipped: true, skipReason: 'no-project' };
    }
    const started = await this.startDream(projectContext, { agent: agent ?? projectContext.agent, sessionId, ...options });
    return started.done ? started.done : started;
  }

  // Apply the pending copy, except the files named in `reject`.
  async switchDream({ agent, pctx, reject = [], defer = [], confirm = [], runId = '', batchOnly = false } = {}) {
    const projectContext = pctx ?? (agent ? await this.runtime.forAgent(agent) : undefined);
    if (!projectContext) return { ok: false, error: 'no-project' };
    try {
      const result = await this.#dreamEngine.switchShadow({ pctx: projectContext, reject, defer, confirm, runId, batchOnly });
      if ((result.ok && result.counts) || result.partial) await this.runtime.invalidateMemory(projectContext, 'dream-switch');
      return result;
    } catch (error) {
      warn('switchDream', error);
      return { ok: false, error: 'switch-failed', message: String(error?.message ?? error) };
    }
  }

  async discardDream({ agent, pctx, runId = '' } = {}) {
    const projectContext = pctx ?? (agent ? await this.runtime.forAgent(agent) : undefined);
    if (!projectContext) return { discarded: false, error: 'no-project' };
    try {
      return await this.#dreamEngine.discardShadow({ pctx: projectContext, runId });
    } catch (error) {
      warn('discardDream', error);
      return { discarded: false, error: 'discard-failed', message: String(error?.message ?? error) };
    }
  }

  // Undo the most recent applied dream batch (v10): restores the pre-apply backup, trashes files created after it, restores the index and reconciles.
  async undoLastDream(projectContextOrAgent, options = {}) {
    let projectContext = projectContextOrAgent;
    const agent = options.agent;
    const looksLikeContext =
      projectContext
      && typeof projectContext === 'object'
      && projectContext.paths
      && projectContext.store;
    if (!looksLikeContext) {
      const targetAgent = agent ?? projectContextOrAgent;
      projectContext = targetAgent ? await this.runtime.forAgent(targetAgent) : undefined;
    }
    if (!projectContext) return { ok: false, error: 'no-project' };
    try {
      const result = await this.#dreamEngine.undoLastDream({ pctx: projectContext });
      if (result.ok || result.partial) await this.runtime.invalidateMemory(projectContext, 'dream-undo');
      return result;
    } catch (error) {
      warn('undoLastDream', error);
      return { ok: false, error: 'undo-failed', message: String(error?.message ?? error) };
    }
  }
}

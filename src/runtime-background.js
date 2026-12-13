import { DreamEngine } from './dream.js';
import { DreamAgent } from './dream-agent.js';
import { warn } from './log.js';

export class BackgroundTasks {
  #dreamEngine;
  #dreamAgent;

  constructor(ctx, runtime) {
    this.runtime = runtime;
    this._disposeController = new AbortController();
    this.#dreamEngine = new DreamEngine({ runtime });
    this.#dreamAgent = new DreamAgent({ ctx, runtime });
    /** Background promises tracked so dispose() can drain them. */
    this.pending = new Set();
  }

  /** Track one background promise so `drain()` can wait for it. */
  track(promise) {
    const pending = Promise.resolve(promise).catch(() => {}).finally(() => this.pending.delete(pending));
    this.pending.add(pending);
    return pending;
  }

  /** Wait until every tracked background promise settled. */
  async drain() {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  get disposeSignal() {
    return this._disposeController.signal;
  }

  /** Abort in-flight Dream runs and auto-extract loops before unloading. */
  async abortBackground(reason = new Error('plugin disposed')) {
    if (!this._disposeController.signal.aborted) {
      this._disposeController.abort(reason);
    }
    await this.#dreamAgent.abortAll(reason);
  }

  /** Start a fresh Dream or continue an identified checkpoint in the background. */
  async startDream(pctx, options = {}) {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this._disposeController.signal])
      : this._disposeController.signal;
    return this.#dreamAgent.start({ pctx, ...options, signal });
  }

  /** Run ids a Dream worker in this process is executing. */
  liveDreamRunIds() {
    return this.#dreamAgent.liveRunIds();
  }

  /** Read one Dream run (or the newest) from disk. */
  async dreamRun(pctx, runId = '') {
    return this.#dreamAgent.status(pctx, runId);
  }

  /** Ask a running Dream run to stop; its copy is thrown away. */
  async cancelDreamRun(pctx, runId = '') {
    return this.#dreamAgent.cancel(pctx, runId);
  }

  /** Each conversation of this project and whether Dream has reviewed it. */
  async dreamCoverage(pctx) {
    return this.#dreamAgent.coverage(pctx);
  }

  async estimateDream(pctx, options = {}) {
    return this.#dreamAgent.estimate({ pctx, ...options });
  }

  /**
   * Start a dream and wait for its result. Same launcher as {@link startDream};
   * the run never touches the live notes: it ends with a pending copy the human
   * switches to or discards.
   * @param {object} options
   * @returns {Promise<object>}
   */
  async dream({ agent, pctx, sessionId, ...options } = {}) {
    const projectContext = pctx ?? (agent ? await this.runtime.forAgent(agent) : await this.runtime.forSessionId(sessionId));
    if (!projectContext) {
      return { ran: false, ready: false, skipped: true, skipReason: 'no-project' };
    }
    const started = await this.startDream(projectContext, { agent: agent ?? projectContext.agent, sessionId, ...options });
    return started.done ? started.done : started;
  }

  /**
   * Apply the pending copy, except the files named in `reject`. The live
   * memory is backed up first, so {@link undoLastDream} can put it back.
   * @param {{agent?:object, pctx?:object, reject?:string[]}} [options]
   */
  async switchDream({ agent, pctx, reject = [], defer = [], confirm = [], runId = '' } = {}) {
    const projectContext = pctx ?? (agent ? await this.runtime.forAgent(agent) : undefined);
    if (!projectContext) return { ok: false, error: 'no-project' };
    try {
      const result = await this.#dreamEngine.switchShadow({ pctx: projectContext, reject, defer, confirm, runId });
      if ((result.ok && result.counts) || result.partial) await this.runtime.invalidateMemory(projectContext, 'dream-switch');
      return result;
    } catch (error) {
      warn('switchDream', error);
      return { ok: false, error: 'switch-failed', message: String(error?.message ?? error) };
    }
  }

  /**
   * Discard the pending copy. Live memory is untouched.
   * @param {{agent?:object, pctx?:object}} [options]
   */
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

  /**
   * Undo the most recent applied dream batch (v10): restores the pre-apply
   * backup, trashes files created after it, restores the index and reconciles.
   * @param {object|string} projectContextOrAgent project context, or an agent.
   * @param {{agent?:object}} [options]
   */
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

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
    this.pending = new Set();
  }

  track(promise) {
    const pending = Promise.resolve(promise).catch(() => {}).finally(() => this.pending.delete(pending));
    this.pending.add(pending);
    return pending;
  }

  async drain() {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  get disposeSignal() {
    return this._disposeController.signal;
  }

  // Abort in-flight manual Dream runs before unloading.
  async abortBackground(reason = new Error('plugin disposed')) {
    if (!this._disposeController.signal.aborted) {
      this._disposeController.abort(reason);
    }
    await this.#dreamAgent.abortAll(reason);
  }

  // Start a manual Dream without blocking the conversation.
  async startDream(pctx, options = {}) {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this._disposeController.signal])
      : this._disposeController.signal;
    return this.#dreamAgent.start({ pctx, ...options, signal });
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

/**
 * Prompt injection: register one dynamic prompt context per live agent that
 * advertises the project memory directory, the memory rules, and the head of
 * `MEMORY.md`.
 *
 * Claude Code parity: a session gets one snapshot of `MEMORY.md` (first 200
 * lines / 25 KB) when it starts. The snapshot is rebuilt only when the request
 * prefix changes anyway (a compaction) or the user changes configuration or
 * rules. A saved pin also needs a fresh version check when its project or
 * shared user layer changes. Other topic files are read on demand.
 *
 * `systemPrompt.context()` needs a synchronous `text` function, so this module
 * owns a `Map<sessionId, string>` cache that the prompt provider reads.
 *
 * The context registration lives on `agent.ctx` so it disappears with the agent;
 * its disposer is also kept here so plugin unload removes it too. Every failure
 * degrades to an empty injected string plus a `console.warn` — never a throw
 * into the host.
 *
 * @module dsh-cc-dream-memory/inject
 */
import { buildInjectionText, openingDirectories } from './opening.js';
export { buildInjectionText, openingDirectories, memoryInstructions, MEMORY_INSTRUCTIONS } from './opening.js';
import { attachRecall } from './recall.js';
import { warn } from './log.js';

export const CONTEXT_NAME = 'cc-memory';
export const MEMORY_TOOL_NAMES = Object.freeze(['memory_save', 'memory_update', 'memory_read', 'memory_search']);
const DEFAULT_ORDER = 850;
/** Reasons that rebuild a session's snapshot; everything else leaves it frozen. */
const REBUILD_REASONS = new Set(['config', 'rules', 'compaction', 'manual', 'recall-dismissed', 'source-revocation']);

/**
 * Register the memory prompt context for every existing agent and every agent
 * created while this plugin is loaded.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
 * @param {object} runtime `MemoryRuntime` from `src/runtime.js`.
 * @returns {() => void} disposer removing every listener and per-agent context
 *   registration.
 */
export function registerInjection(ctx, runtime) {
  // `runtime.config` includes runtime overrides, so `/memory on` and the Web
  // toggles apply without reloading the plugin.
  const configNow = () => runtime.config;
  const orderValue = Number(configNow().contextOrder);
  const order = Number.isFinite(orderValue) ? orderValue : DEFAULT_ORDER;

  /** @type {Map<string, string>} sessionId -> injected text */
  const cache = new Map();
  /** @type {Map<string, {agent:object, dispose:(()=>void)|null, disposeRecall:(()=>void)|null, recallShown:Set<string>, building:Promise<void>|null, again:boolean}>} */
  const records = new Map();
  /** @type {Array<() => void>} */
  const cleanups = [];
  let disposed = false;

  const agentsService = () => ctx.get('agents');

  /** Build one agent's injected text from the current store contents. */
  const buildSnapshot = async (record) => {
    const { agent } = record;
    const effective = configNow();
    if (effective.enabled === false) return { text: '', allowTools: false };
    if (!runtime.canWriteMemory(agent)) return { text: '', allowTools: false };
    const projectContext = await runtime.forAgent(agent);
    if (!projectContext || disposed) return { text: '', allowTools: true };
    record.store = projectContext.store;
    await projectContext.state?.read?.();
    const flags = runtime.sessionFlags?.(projectContext, agent.id, agent);
    const allowTools = flags?.isolate !== true;
    if (effective.autoMemoryEnabled === false || !allowTools) return { text: '', allowTools };
    const opening = await openingDirectories(runtime, projectContext, effective.recallMode);
    if (!opening) return { text: '', allowTools: false };
    const rules = runtime.rulesFor(projectContext);
    const text = buildInjectionText({
      ...opening,
      rules: rules?.text,
      rulesSource: rules?.source,
      userMemory: effective.userMemory,
      recallMode: effective.recallMode,
    });
    return { text, allowTools, pinned: opening.hasSavedPins };
  };

  const syncToolRestriction = (record, allow) => {
    if (!record || disposed) return;
    if (allow) {
      if (record.disposeRestrict) {
        try {
          record.disposeRestrict();
        } catch (error) {
          warn('lift tool restriction', error);
        }
        record.disposeRestrict = null;
      }
      return;
    }
    if (record.disposeRestrict) return;
    const agentCtx = record.agent?.ctx;
    const tools = agentCtx?.get?.('tools');
    if (!tools || typeof tools.restrict !== 'function') return;
    try {
      const dispose = typeof agentCtx?.effect === 'function'
        ? agentCtx.effect(() => tools.restrict({ deny: MEMORY_TOOL_NAMES }), 'cc-memory.tool-restrict')
        : tools.restrict({ deny: MEMORY_TOOL_NAMES });
      record.disposeRestrict = typeof dispose === 'function' ? dispose : null;
    } catch (error) {
      warn('restrict memory tools', error);
    }
  };

  /**
   * (Re)build one session's snapshot. Concurrent requests coalesce: a request
   * that arrives during a build schedules exactly one more build afterwards.
   */
  const build = (record) => {
    if (record.restrictedOnly) {
      syncToolRestriction(record, false);
      return Promise.resolve();
    }
    if (record.building) {
      record.again = true;
      return record.building;
    }
    record.building = (async () => {
      try {
        do {
          record.again = false;
          let text = '';
          let allowTools = configNow().enabled !== false && runtime.canWriteMemory(record.agent);
          try {
            const built = await buildSnapshot(record);
            text = built.text;
            allowTools = built.allowTools;
            record.pinned = built.pinned;
          } catch (error) {
            warn('build injection text', error);
          }
          if (disposed || records.get(record.agent.id) !== record) return;
          // A privacy or content change may have invalidated the snapshot
          // while it was being read. Only publish the replacement build.
          if (record.again) continue;
          cache.set(record.agent.id, text);
          syncToolRestriction(record, allowTools);
        } while (record.again && !disposed);
      } finally {
        record.building = null;
      }
    })();
    return record.building;
  };

  /** Register the prompt context on one agent's own context and build its snapshot once. */
  const attach = (agent) => {
    const sessionId = agent?.id;
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return Promise.resolve();
    const existing = records.get(sessionId);
    if (existing) {
      existing.agent = agent;
      return existing.building ?? Promise.resolve();
    }
    if (!runtime.canWriteMemory(agent)) {
      const restricted = {
        agent, dispose: null, disposeRecall: null, disposeRestrict: null,
        restrictedOnly: true, recallShown: new Set(), building: null, again: false,
      };
      records.set(sessionId, restricted);
      syncToolRestriction(restricted, false);
      return Promise.resolve();
    }
    const agentCtx = agent.ctx;
    const systemPrompt = agentCtx?.get?.('systemPrompt');
    if (!systemPrompt || typeof systemPrompt.context !== 'function') {
      warn('systemPrompt.context', new Error(`no systemPrompt service in agent ${sessionId} scope`));
      return Promise.resolve();
    }
    const record = {
      agent, dispose: null, disposeRecall: null, disposeRestrict: null,
      restrictedOnly: false, recallShown: new Set(), building: null, again: false,
    };
    try {
      const dispose = agentCtx.effect(
        () => systemPrompt.context({ name: CONTEXT_NAME, order, required: false, text: () => cache.get(sessionId) ?? '' }),
        'cc-memory.prompt-context',
      );
      record.dispose = typeof dispose === 'function' ? dispose : null;
    } catch (error) {
      warn('register prompt context', error);
      return Promise.resolve();
    }
    records.set(sessionId, record);
    try {
      record.disposeRecall = attachRecall({
        agent, agentCtx, runtime, config: configNow, shown: record.recallShown,
      });
    } catch (error) {
      warn('attach recall', error);
    }
    return build(record);
  };

  /** Drop everything owned by one disposed agent. */
  const detach = (sessionId) => {
    const record = records.get(sessionId);
    if (record) {
      records.delete(sessionId);
      for (const dispose of [record.disposeRestrict, record.disposeRecall, record.dispose]) {
        try {
          dispose?.();
        } catch (error) {
          warn('detach dispose', error);
        }
      }
    }
    cache.delete(sessionId);
  };

  /** Rebuild one live session's snapshot (compaction, config, rules, manual refresh). */
  const rebuild = (sessionId, agent) => {
    const record = records.get(sessionId);
    if (!record) return;
    if (agent) record.agent = agent;
    return runtime.track(build(record));
  };

  // Existing agents (plugin load through HMR).
  const agents = agentsService();
  for (const agent of agents?.list?.() ?? []) runtime.track(attach(agent));

  // New agents: `agent/created` is serial and awaited, so the very first
  // request already sees the built text.
  cleanups.push(ctx.on('agent/created', async (payload) => {
    if (payload?.agent) await attach(payload.agent);
  }));

  cleanups.push(ctx.on('agent/disposed', (payload) => {
    const sessionId = payload?.agent?.id;
    if (typeof sessionId !== 'string') return;
    detach(sessionId);
    runtime.forgetSession(sessionId);
  }));

  // Compaction invalidates the request prefix anyway: rebuild the snapshot so
  // the re-injected context reflects current memory, and allow recall again.
  cleanups.push(ctx.on('session/event', (session, event) => {
    const type = typeof event?.type === 'string' ? event.type : '';
    if (!type.startsWith('compaction/') || typeof session?.id !== 'string') return;
    records.get(session.id)?.recallShown.clear();
    rebuild(session.id);
  }));

  // Ordinary writes leave a completed, unpinned snapshot frozen.
  // Global broadcasts (`all: true`) also reach sessions
  // attached while the plugin was disabled (never resolved into `bySession`).
  cleanups.push(runtime.onInvalidate((info) => {
    const reason = info?.reason;
    const update = (sessionId, agent) => {
      const record = records.get(sessionId);
      // During a build even the first pin may already have been read. Coalesce this
      // write into a fresh build before publishing the snapshot.
      if (!record || (!record.building && !record.pinned && !REBUILD_REASONS.has(reason))) return;
      if (record.pinned || reason === 'config' || reason === 'manual' || reason === 'source-revocation') cache.delete(sessionId);
      if (reason === 'config' && configNow().enabled === false) syncToolRestriction(record, false);
      return rebuild(sessionId, agent);
    };
    if (info?.projectStore) {
      const updates = [];
      for (const [id, record] of records) {
        if (record.store === info.projectStore) updates.push(update(id));
      }
      return Promise.all(updates);
    }
    if (info?.all === true) {
      const notified = info.notified instanceof Set ? info.notified : new Set();
      return Promise.all([...records.keys()].filter((id) => !notified.has(id)).map((id) => update(id)));
    }
    if (typeof info?.sessionId === 'string') {
      const updates = [update(info.sessionId, info.agent)];
      if (reason === 'manual') {
        const isDescendant = (record, ancestorId) => {
          let parentId = record?.agent?.session?.header?.parentSession;
          const seen = new Set([record?.agent?.id]);
          while (typeof parentId === 'string' && parentId !== '' && !seen.has(parentId)) {
            if (parentId === ancestorId) return true;
            seen.add(parentId);
            parentId = records.get(parentId)?.agent?.session?.header?.parentSession;
          }
          return false;
        };
        for (const [childId, record] of records) {
          if (childId !== info.sessionId && isDescendant(record, info.sessionId)) {
            updates.push(update(childId));
          }
        }
      }
      return Promise.all(updates);
    }
  }));

  // Status surfaces (`/memory refresh`) read the snapshot through the runtime.
  runtime.getInjectedText = (sessionId) => cache.get(sessionId) ?? '';

  return function dispose() {
    if (disposed) return;
    disposed = true;
    for (const sessionId of [...records.keys()]) detach(sessionId);
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup?.();
      } catch (error) {
        warn('dispose', error);
      }
    }
    cache.clear();
    delete runtime.getInjectedText;
  };
}

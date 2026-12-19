// Prompt injection: put stable policy in the system prompt and dynamic memory
// data in a separate runtime context, so a late context block never looks like
// an instruction that supersedes the current user.
import { buildInjectionText, buildMemoryContextText, memoryInstructions, openingDirectories } from './opening.js';
export { buildInjectionText, buildMemoryContextText, openingDirectories, memoryInstructions, MEMORY_INSTRUCTIONS } from './opening.js';
import { warn } from './log.js';

export const CONTEXT_NAME = 'cc-memory';
export const POLICY_SECTION_NAME = 'cc-memory-policy';
export const MEMORY_TOOL_NAMES = Object.freeze(['memory_save', 'memory_update', 'memory_read', 'memory_search']);
const DEFAULT_ORDER = 850;
const REBUILD_REASONS = new Set(['config', 'rules', 'compaction', 'manual', 'recall-dismissed', 'source-revocation']);

export function registerInjection(ctx, runtime) {
  // `runtime.config` includes runtime overrides, so `/memory on` and the Web
  // toggles apply without reloading the plugin.
  const configNow = () => runtime.config;
  const orderValue = Number(configNow().contextOrder);
  const order = Number.isFinite(orderValue) ? orderValue : DEFAULT_ORDER;

  const cache = new Map();
  const policyCache = new Map();
  const records = new Map();
  const cleanups = [];
  let disposed = false;

  const allowed = agent => runtime.canWriteMemory(agent) || runtime.canPropose?.(agent);
  const agentsService = () => ctx.get('agents');

  const buildSnapshot = async (record) => {
    const { agent } = record;
    const effective = configNow();
    if (effective.enabled === false) return { text: '', policy: '', allowTools: false };
    if (!allowed(agent)) return { text: '', policy: '', allowTools: false };
    const projectContext = await runtime.forAgent(agent);
    if (!projectContext || disposed) return { text: '', policy: '', allowTools: true };
    record.store = projectContext.store;
    await projectContext.state?.read?.();
    const flags = await runtime.sessionFlags?.(projectContext, agent.id, agent);
    const allowTools = flags?.isolate !== true;
    if (effective.autoMemoryEnabled === false || effective.recallMode === 'off' || !allowTools) {
      return { text: '', policy: '', allowTools };
    }
    const opening = await openingDirectories(runtime, projectContext, effective.recallMode);
    if (!opening) return { text: '', policy: '', allowTools: false };
    const rules = runtime.rulesFor(projectContext);
    const instructions = {
      ...opening,
      rules: rules?.text,
      rulesSource: rules?.source,
      readOnly: flags?.learn === false || runtime.isHostReadOnly?.(agent) === true,
      propose: runtime.canPropose?.(agent),
      userMemory: projectContext.hostKey ? 'project' : effective.userMemory,
      recallMode: effective.recallMode,
    };
    const policy = record.usesSection
      ? memoryInstructions(instructions)
      : '';
    const text = record.usesSection
      ? buildMemoryContextText(instructions)
      : buildInjectionText(instructions);
    return { text, policy, allowTools, pinned: opening.hasSavedPins };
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

  // (Re)build one session's snapshot.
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
          let policy = '';
          let allowTools = configNow().enabled !== false && allowed(record.agent);
          try {
            const built = await buildSnapshot(record);
            text = built.text;
            policy = built.policy;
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
          policyCache.set(record.agent.id, policy);
          syncToolRestriction(record, allowTools);
        } while (record.again && !disposed);
      } finally {
        record.building = null;
      }
    })();
    return record.building;
  };

  const attach = (agent) => {
    const sessionId = agent?.id;
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return Promise.resolve();
    const existing = records.get(sessionId);
    if (existing) {
      existing.agent = agent;
      return existing.building ?? Promise.resolve();
    }
    if (!allowed(agent)) {
      const restricted = {
        agent, dispose: null, disposeSection: null, disposeRestrict: null,
        restrictedOnly: true, building: null, again: false,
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
      agent, dispose: null, disposeSection: null, disposeRestrict: null,
      restrictedOnly: false, building: null, again: false,
      usesSection: false,
    };
    if (typeof systemPrompt.section === 'function') {
      try {
        const dispose = agentCtx.effect(
          () => systemPrompt.section({
            name: POLICY_SECTION_NAME,
            order,
            interpolate: false,
            text: () => policyCache.get(sessionId) ?? '',
          }),
          'cc-memory.prompt-policy',
        );
        record.disposeSection = typeof dispose === 'function' ? dispose : null;
        record.usesSection = true;
      } catch (error) {
        warn('register prompt policy', error);
      }
    }
    try {
      const dispose = agentCtx.effect(
        () => systemPrompt.context({
          name: CONTEXT_NAME,
          order,
          required: false,
          interpolate: false,
          text: () => cache.get(sessionId) ?? '',
        }),
        'cc-memory.prompt-context',
      );
      record.dispose = typeof dispose === 'function' ? dispose : null;
    } catch (error) {
      try {
        record.disposeSection?.();
      } catch {
        /* best effort */
      }
      warn('register prompt context', error);
      return Promise.resolve();
    }
    records.set(sessionId, record);
    return build(record);
  };

  const detach = (sessionId) => {
    const record = records.get(sessionId);
    if (record) {
      records.delete(sessionId);
      for (const dispose of [record.disposeRestrict, record.dispose, record.disposeSection]) {
        try {
          dispose?.();
        } catch (error) {
          warn('detach dispose', error);
        }
      }
    }
    cache.delete(sessionId);
    policyCache.delete(sessionId);
  };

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

  // Compaction invalidates the request prefix anyway, and workspace/sandbox
  // changes alter which project or write mode applies: rebuild the snapshot.
  cleanups.push(ctx.on('session/event', (session, event) => {
    const type = typeof event?.type === 'string' ? event.type : '';
    if (typeof session?.id !== 'string') return;
    if (type.startsWith('compaction/')) {
      rebuild(session.id);
      return;
    }
    if (type === 'workspace-root/change') {
      runtime.forgetSession?.(session.id);
      cache.delete(session.id);
      policyCache.delete(session.id);
      rebuild(session.id);
      return;
    }
    if (type === 'sandbox/mode') {
      cache.delete(session.id);
      policyCache.delete(session.id);
      rebuild(session.id);
    }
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
      if (reason === 'config' || reason === 'manual' || reason === 'source-revocation') policyCache.delete(sessionId);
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
  runtime.getInjectedText = (sessionId) => [policyCache.get(sessionId), cache.get(sessionId)]
    .filter(Boolean).join('\n\n');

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
    policyCache.clear();
    delete runtime.getInjectedText;
  };
}

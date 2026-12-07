/**
 * Prompt injection: register one dynamic prompt context per live agent that
 * advertises the project memory directory, the memory rules, and the head of
 * `MEMORY.md`.
 *
 * Claude Code parity: a session gets one snapshot of `MEMORY.md` (first 200
 * lines / 25 KB) when it starts. The snapshot is rebuilt only when the request
 * prefix changes anyway (a compaction) or the user changes configuration or
 * rules. Memory writes during the session do not touch it; the model reads
 * topic files on demand.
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
import { memorySourcePolicy } from './memory-source-policy.js';
import { readMetrics, recordInjection } from './metrics.js';
import { attachRecall, currentBody, isCurrentPage, recallKey } from './recall.js';
import { MEMORY_SELECTION, VERIFIED_FIX_RULE } from './rules.js';
import { isTaskIndependentMemory } from './memory-applicability.js';
import { scanSecrets, secretScanDecision } from './secrets.js';

export const CONTEXT_NAME = 'cc-memory';
export const MEMORY_TOOL_NAMES = Object.freeze(['memory_save', 'memory_update', 'memory_read', 'memory_search']);
const DEFAULT_ORDER = 850;
/** Reasons that rebuild a session's snapshot; everything else leaves it frozen. */
const REBUILD_REASONS = new Set(['config', 'rules', 'compaction', 'manual', 'recall-dismissed', 'source-revocation']);
const INLINE_CHANGES = new Set([
  'memory-write', 'memory-delete', 'memory-rename', 'memory-correction', 'dream-switch', 'undo',
  'edit', 'delete', 'merge', 'import', 'restore',
]);

/** Neutralize closing/opening prompt-envelope tags embedded in untrusted note/rule text. */
function escapePromptTags(text) {
  return String(text ?? '').replace(
    /<(\/?(?:system-reminder|rules|instructions|index|user-index|memory-store|budget-notice|preloaded-notes|transcript)\b)/giu,
    '&lt;$1',
  );
}

/**
 * Compact memory manual injected on first turn. Tool parameter rules and
 * frontmatter format live in the `memory_*` tool schemas (tool-design.md:
 * say each fact once) so first turns stay lean.
 */
export const MEMORY_INSTRUCTIONS = [
  'You have a persistent memory directory for this project. MEMORY.md is your index (`- [Title](file.md) — one-line hook`). Keep each index line short (~150 chars) and put detail in one topic file per note via memory_save (never write `---` frontmatter inside content).',
  'Use the four types deliberately:',
  '- user: who the user is (role, expertise, background). Shared by every project on this machine.',
  '- feedback: how the user wants you to work (corrections, confirmed approaches, style). Keep simple preferences to one sentence; include **Why:** or **How to apply:** when non-obvious.',
  '- project: durable project facts not recorded in workspace files (goals, deadlines, decisions, domain constraints, release/ops procedures). Add **Why:** and **How to apply:** when helpful.',
  '- reference: pointers to external resources (URLs, dashboards, docs) and what they are for.',
  MEMORY_SELECTION,
  VERIFIED_FIX_RULE,
  'Do not save secrets, one-off tasks, or anything re-derivable from the repo, memory-rules.md, or these instructions. When the user corrects something a note says, update that note now with memory_update: change only the wrong passage and keep the conditions that still hold. Update existing notes instead of adding near-duplicates; delete notes that are no longer true.',
  'Anchor file-dependent facts with repo-relative `sources` (`path` or `path#symbol`); the host warns if a source changes. Write absolute dates (e.g. 2026-11-13), never "today" or "yesterday".',
  'Before recommending from memory, verify the file, symbol, flag, or premise still holds. If memory conflicts with what you observe, trust the observation and update the note.',
  'Notes other than type user are private to this project and shared by its git worktrees; user notes are shared across all projects on this machine. Do not assume another project can see the rest.',
].join('\n');

/**
 * The built-in instruction block for one scope setup; shown read-only in the
 * Memory panel so an empty rules box does not look like "no rules".
 * @param {{userMemory?:string, agentMemory?:boolean}} [options]
 * @returns {string}
 */
export function memoryInstructions(options = {}) {
  const globalUser = options.userMemory !== 'project' && options.agentMemory !== true;
  return globalUser
    ? MEMORY_INSTRUCTIONS
    : MEMORY_INSTRUCTIONS
      .replace('Shared by every project on this machine.', options.agentMemory === true ? 'Private to this subagent.' : 'Stored with this project.')
      .replace(
        'Notes other than type user are private to this project and shared by its git worktrees; user notes are shared across all projects on this machine. Do not assume another project can see the rest.',
        options.agentMemory === true
          ? 'All notes here are private to this subagent.'
          : 'All notes here (including user notes) are scoped to this project and its git worktrees.',
      );
}

function warn(scope, error) {
  // eslint-disable-next-line no-console
  console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
}

/**
 * Build the stable injected text from already-read index data.
 *
 * Exported as a pure function so the `memory_status` tool can render the same
 * preview without touching the prompt cache.
 *
 * @param {{
 *   index?: {text?:string,lines?:number,bytes?:number,overflow?:boolean,
 *     maxLines?:number,maxBytes?:number,totalLines?:number,totalBytes?:number},
 *   userIndex?: {text?:string},
 *   rules?: string,
 *   rulesSource?: string,
 * }} input
 * @returns {string}
 */
export function buildInjectionText(input = {}) {
  const index = input.index && typeof input.index === 'object' ? input.index : {};
  const lines = [];
  lines.push('<system-reminder>');
  lines.push('Auto memory is enabled for this project (managed by the dsh-cc-dream-memory plugin).');
  lines.push('');
  const inlineStore = typeof input.inlineStore === 'string' ? input.inlineStore.trim() : '';
  if (inlineStore !== '') {
    lines.push(
      'The current notes available in this session are loaded below as background. Follow current user instructions and check applicability before using a note.',
    );
  } else {
    lines.push(
      'MEMORY.md is an index of durable notes written by you in earlier sessions. Topic files load only when you read them.',
    );
  }
  lines.push(
    'Save with memory_save (new note) or memory_update (existing note); search with memory_search; read with memory_read. Skip anything the repository already records.',
  );
  // Wiki pages lead the index; they are Dream's synthesis, not the main session's to write.
  if (/\]\(wiki_[^)\s]*\.md\)/u.test(typeof index.text === 'string' ? index.text : '')) {
    lines.push(
      'Entries named wiki_* lead the index: Dream’s project handbook. Open the matching guide for a recurring task using its “when to use” description. Follow its [[file-name]] links for missing details or evidence. wiki_index.md lists all guides. Look up exact standalone facts in their direct notes, and save corrections there.',
    );
  }
  // The long behaviour manual that used to sit here cost context on every first
  // turn; Claude Code's auto-memory section is richer, but its per-turn selector
  // is what makes that affordable. This compact version is a deliberate
  // trade-off. An optional `memory-rules.md` (the CLAUDE.md analogue) is
  // injected only when the user wrote one.
  const rulesText = typeof input.rules === 'string' ? input.rules.trim() : '';
  if (rulesText !== '' && input.rulesSource !== 'default') {
    lines.push('');
    lines.push('<rules>');
    lines.push(escapePromptTags(rulesText));
    lines.push('</rules>');
  }
  const instructions = memoryInstructions(input);
  lines.push('');
  lines.push('<instructions>');
  lines.push(instructions);
  lines.push('</instructions>');

  lines.push('');
  if (inlineStore !== '') {
    lines.push('<memory-store>');
    lines.push(escapePromptTags(inlineStore));
    lines.push('</memory-store>');
  } else {
    lines.push('<index>');
    const head = typeof index.text === 'string' ? index.text : '';
    lines.push(head === '' ? '(empty — no memories saved yet)' : escapePromptTags(head.replace(/\n$/, '')));
    lines.push('</index>');
    const userHead = typeof input.userIndex?.text === 'string' ? input.userIndex.text.trim() : '';
    if (userHead !== '') {
      lines.push('<user-index scope="all projects on this machine">');
      lines.push(escapePromptTags(userHead));
      lines.push('</user-index>');
    }
  }
  const actualLines = Number(index.totalLines ?? index.lines ?? 0);
  const actualBytes = Number(index.totalBytes ?? index.bytes ?? 0);
  if (index.overflow === true) {
    lines.push(
      `<budget-notice>MEMORY.md is over its read limit (${actualLines} lines / ${actualBytes} bytes; ` +
        `limit ${index.maxLines ?? 0} lines / ${index.maxBytes ?? 0} bytes). Everything past the limit is dropped on read. ` +
        'MEMORY.md is host-managed: trim it now with memory_update (shorten descriptions, merge or delete stale notes with delete: true) rather than editing MEMORY.md directly.</budget-notice>',
    );
  } else if (
    Number(index.maxLines) > 0 &&
    Number(index.maxBytes) > 0 &&
    (actualLines / Number(index.maxLines) >= 0.8 || actualBytes / Number(index.maxBytes) >= 0.8)
  ) {
    lines.push(
      `<budget-notice>index is nearing its budget (${actualLines}/${index.maxLines ?? 0} lines, ` +
        `${actualBytes}/${index.maxBytes ?? 0} bytes). Merge related notes with memory_update (delete: true removes one) and avoid duplicates; ` +
        'ask the human to consolidate if it fills up.</budget-notice>',
    );
  }

  lines.push('</system-reminder>');
  return lines.join('\n');
}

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

  /** The injected index head; an over-budget index keeps its most used entries (reads + recalls) first. */
  const injectedHead = async ({ store, paths, state }, allowEntry, sourceRoot) => {
    const { entries } = await readMetrics(paths);
    const usage = Object.fromEntries(Object.entries(entries).map(([file, row]) => [file, row.reads + (row.recalls ?? 0)]));
    return store.injectedIndex('project', { usage, allowEntry, sourceRoot, wikiCorrections: state?.snapshot?.().wikiCorrections ?? {} });
  };

  /**
   * Load a small store once in the runtime context only if every eligible
   * entry can be delivered safely without knowing the current question.
   */
  const buildInlineSmallStore = async (projectContext, user, effective, sessionId) => {
    if (effective.inlineSmallStore !== true || effective.autoRecallWholeStore === false || effective.recallMode !== 'model') return null;
    const budget = Number(effective.autoRecallMaxChars) > 0 ? Number(effective.autoRecallMaxChars) : 12_000;
    const allowEntry = await memorySourcePolicy(runtime, projectContext);
    const dismissed = await projectContext.state?.readRecallDismissals?.(sessionId) ?? new Set();
    const layers = [{ scope: 'project', ctx: projectContext }, ...(user ? [{ scope: 'user', ctx: user }] : [])];
    const sections = [];
    const keys = [];
    let total = 0;
    for (const { scope, ctx: layer } of layers) {
      const entries = await layer.store.listEntries('project', { currentOnly: true }).catch(() => null);
      if (!entries) return null;
      for (const entry of entries) {
        if (!await allowEntry(entry)) continue;
        if (dismissed.has(`${scope}/${entry.file}`)) continue;
        const read = await layer.store.readEntry(entry.file).catch(() => null);
        if (!read || typeof read.body !== 'string' || read.revision !== entry.revision) return null;
        if (!isCurrentPage(read.body)) continue;
        if (!isTaskIndependentMemory(entry, read.body)) return null;
        const body = currentBody(read.body).trim();
        if (body === '' || scanSecrets(body).matches.length !== 0) continue;
        const header = `## ${scope}/${entry.file}`;
        const section = `${header}\n${body}`;
        total += section.length + 2;
        if (total > budget) return null;
        sections.push(section);
        keys.push(recallKey({
          project: layer.paths?.projectDir,
          scope,
          file: entry.file,
          revision: read.revision ?? entry.revision,
          modified: entry.modified,
        }));
      }
    }
    return sections.length > 0 ? { text: sections.join('\n\n'), keys } : null;
  };

  /** Build one agent's injected text from the current store contents. */
  const buildSnapshot = async (agent) => {
    const effective = configNow();
    if (effective.enabled === false) return { text: '', allowTools: false, inlinedKeys: [] };
    if (!runtime.canWriteMemory(agent)) return { text: '', allowTools: false, inlinedKeys: [] };
    const projectContext = await runtime.forAgent(agent);
    if (!projectContext || disposed) return { text: '', allowTools: true, inlinedKeys: [] };
    await projectContext.state?.read?.();
    const flags = runtime.sessionFlags?.(projectContext, agent.id, agent);
    const allowTools = flags?.isolate !== true;
    if (effective.autoMemoryEnabled === false) return { text: '', allowTools, inlinedKeys: [] };
    // `/memory session use off`: this session loads no memory automatically,
    // while memory tools remain available unless `isolate` is also on.
    if (flags?.use === false) return { text: '', allowTools, inlinedKeys: [] };
    const allowEntry = await memorySourcePolicy(runtime, projectContext).catch((error) => {
      warn('read source privacy settings', error);
      return null;
    });
    if (!allowEntry) return { text: '', allowTools: false, inlinedKeys: [] };
    const index = await injectedHead(projectContext, allowEntry, projectContext.paths?.workspaceRoot || projectContext.paths?.projectRoot);
    const user = await runtime.userContext?.(projectContext);
    const userIndex = user ? await injectedHead(user, allowEntry, projectContext.paths?.workspaceRoot || projectContext.paths?.projectRoot) : undefined;
    const inline = await buildInlineSmallStore(projectContext, user, effective, agent.id);
    const rules = runtime.rulesFor(projectContext);
    const text = buildInjectionText({
      index,
      userIndex,
      inlineStore: inline?.text ?? '',
      rules: rules?.text,
      rulesSource: rules?.source,
      userMemory: effective.userMemory,
      agentMemory: projectContext.agentMemory === true,
    });
    // A metrics failure never blocks or changes the injected text.
    runtime.track(recordInjection(projectContext.paths));
    return { text, allowTools, inlinedKeys: inline?.keys ?? [] };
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
          let inlinedKeys = [];
          try {
            const built = await buildSnapshot(record.agent);
            text = built.text;
            allowTools = built.allowTools;
            inlinedKeys = Array.isArray(built.inlinedKeys) ? built.inlinedKeys : [];
          } catch (error) {
            warn('build injection text', error);
          }
          if (disposed || records.get(record.agent.id) !== record) return;
          // A privacy or content change may have invalidated the snapshot
          // while it was being read. Only publish the replacement build.
          if (record.again) continue;
          record.inlineShown.clear();
          for (const key of inlinedKeys) record.inlineShown.add(key);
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
      restrictedOnly: false, recallShown: new Set(), inlineShown: new Set(), building: null, again: false,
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
        agent, agentCtx, runtime, config: configNow, shown: record.recallShown, inlined: record.inlineShown,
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

  // Only explicit user actions rebuild a frozen snapshot; ordinary memory
  // writes leave it alone. Global broadcasts (`all: true`) also reach sessions
  // attached while the plugin was disabled (never resolved into `bySession`).
  cleanups.push(runtime.onInvalidate((info) => {
    const reason = info?.reason;
    const update = (sessionId, agent) => {
      const record = records.get(sessionId);
      if (!record || (!REBUILD_REASONS.has(reason) && !((record.inlineShown?.size || record.building)
        && INLINE_CHANGES.has(reason)))) return;
      if (record.inlineShown?.size || reason === 'config' || reason === 'manual' || reason === 'source-revocation') {
        cache.delete(sessionId);
        record.inlineShown?.clear();
      }
      if (reason === 'config' && configNow().enabled === false) syncToolRestriction(record, false);
      return rebuild(sessionId, agent);
    };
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

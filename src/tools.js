// Model-facing memory tools (v11: four tools only).

import { warn } from './log.js';
import { OUTPUT_SCHEMA, argsOf, sessionIdOf, renderValue } from './tool-common.js';
import { createSaveTool } from './tool-save.js';
import { createUpdateTool } from './tool-update.js';
import { createReadTool, createSearchTool } from './tool-read.js';

export function registerTools(ctx, runtime) {
  const foregroundReads = new Map();
  const searchSignatures = new Map();
  const readsFor = (exec) => exec?.memoryReadHashes ?? foregroundReads;
  const readHashKey = (exec, project, file) => JSON.stringify([
    exec?.internal === true, sessionIdOf(exec), project.paths?.projectDir, file,
  ]);
  const rememberVersion = (exec, project, file, hash) => {
    const hashes = readsFor(exec);
    const key = readHashKey(exec, project, file);
    hashes.delete(key);
    hashes.set(key, hash);
    if (hashes.size > 4096) hashes.delete(hashes.keys().next().value);
  };
  const hasReadVersion = (exec, project, file, hash) => {
    if (!hash) return false;
    return readsFor(exec).get(readHashKey(exec, project, file)) === hash;
  };
  const recordSearchSignature = (exec, project, queryKey, resultKey) => {
    if (!queryKey || !resultKey) return false;
    const key = JSON.stringify([exec?.internal === true, sessionIdOf(exec), project.paths?.projectDir, queryKey]);
    const repeated = searchSignatures.get(key) === resultKey;
    searchSignatures.delete(key);
    searchSignatures.set(key, resultKey);
    if (searchSignatures.size > 256) searchSignatures.delete(searchSignatures.keys().next().value);
    return repeated;
  };
  // Dynamic view over `runtime.config` (a getter): Web/CLI toggles apply
  // immediately without re-registering the tools.
  const config = new Proxy({}, {
    get(_target, key) {
      const current = runtime?.config ?? {};
      return typeof key === 'string' ? current[key] : undefined;
    },
    has(_target, key) {
      const current = runtime?.config ?? {};
      return typeof key === 'string' && key in current;
    },
    ownKeys() {
      return Object.keys(runtime?.config ?? {});
    },
    getOwnPropertyDescriptor(_target, key) {
      const current = runtime?.config ?? {};
      if (typeof key !== 'string' || !(key in current)) return undefined;
      return { configurable: true, enumerable: true, value: current[key] };
    },
  });
  const tools = ctx.get('tools');
  if (!tools) {
    warn('tools service', new Error('the tools service is unavailable; memory tools are not registered'));
    return () => {};
  }

  const disposers = [];
  const definitions = new Map();
  if (runtime && typeof runtime === 'object') runtime.memoryTools = definitions;
  const register = (definition) => {
    definitions.set(definition.name, definition);
    try {
      const dispose = tools.register(definition);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      warn(`register ${definition.name}`, error);
    }
  };

  register(createSaveTool(runtime, config));
  register(createUpdateTool(runtime, config, { readsFor, readHashKey, rememberVersion }));
  // ------------------------------------------------------- eval-only dream --
  // Registers only for the offline evaluation profile (config.evalMode). It is
  // NOT part of the four model-facing tools and is absent in normal profiles.
  if (runtime?.config?.evalMode === true) {
    register({
      name: 'memory_eval_dream',
      description:
        'Evaluation harness only: run one Dream consolidation pass now (force, manual). Returns the run summary.',
      parameters: {
        type: 'object',
        properties: {
          dryRun: { type: 'boolean', description: 'Only produce the plan; do not apply.' },
          apply: { type: 'boolean', description: 'Apply the proposed batch in an evaluation workspace.' },
          sessions: { type: 'boolean', description: 'Read recent session transcripts (default false = pure consolidation).' },
          focus: { type: 'string', description: 'Optional topic to prioritize in this run.' },
        },
        additionalProperties: false,
      },
      output: { schema: OUTPUT_SCHEMA, render: renderValue },
      async execute(args, exec) {
        const input = argsOf(args);
        const agent = exec?.agent;
        const projectContext = agent ? await runtime.forAgent(agent) : undefined;
        if (!projectContext) return { ok: false, error: 'no-project' };
        try {
          const result = await runtime.dream({
            agent,
            pctx: projectContext,
            force: true,
            dryRun: input?.dryRun === true,
            trigger: 'manual',
            reason: 'eval',
            focus: typeof input?.focus === 'string' ? input.focus.slice(0, 2_000) : '',
            // C group defaults to pure consolidation; transcript scenarios opt in
            // so the gather/watermark path is evaluated too.
            noSessions: input?.sessions !== true,
          });
          const switched = input?.apply === true && input?.dryRun !== true && result?.ok !== false && result?.ready === true
            ? await runtime.switchDream({ agent, pctx: projectContext, runId: result.runId })
            : null;
          const applied = result?.applied === true || (switched?.ok === true && switched.discarded !== true);
          const error = result?.error || (switched && !applied ? switched.error || 'switch-failed' : '');
          // Keep the result JSON-lossless and small: the tool layer rejects
          // nested plans/signals it cannot serialize losslessly.
          return {
            ok: result?.ok !== false && !error,
            ran: result?.ran === true,
            ready: result?.ready === true,
            runId: result?.runId ?? '',
            ...(error ? { error } : {}),
            applied,
            skipped: result?.skipped === true,
            skipReason: typeof result?.skipReason === 'string' ? result.skipReason : '',
            ops: Number(result?.ops ?? 0) || 0,
            filesTouched: result?.files?.length ?? 0,
            counts: result?.counts ?? { added: 0, changed: 0, removed: 0 },
            summary: typeof result?.summary === 'string' ? result.summary : '',
            path: typeof result?.path === 'string' ? result.path : '',
            dryRun: input?.dryRun === true,
            sessionsOffered: Number(result?.sessionsOffered) || 0,
            sessionsScreened: Number(result?.sessionsScreened) || 0,
            sessionsRead: Number(result?.sessionsRead) || 0,
            sessionsPartial: Number(result?.sessionsPartial) || 0,
            sessionsReviewed: Number(result?.sessionsReviewed ?? 0) || 0,
          };
        } catch (error) {
          return { ok: false, error: String(error?.code ?? 'dream-failed'), message: String(error?.message ?? error) };
        }
      },
    });
  }

  register(createReadTool(runtime, config, rememberVersion, hasReadVersion));
  register(createSearchTool(runtime, config, hasReadVersion, recordSearchSignature));

  return function dispose() {
    for (const disposeTool of disposers.splice(0)) {
      try {
        disposeTool();
      } catch (error) {
        warn('dispose tool', error);
      }
    }
    if (runtime && runtime.memoryTools === definitions) runtime.memoryTools = undefined;
    definitions.clear();
    foregroundReads.clear();
    searchSignatures.clear();
  };
}

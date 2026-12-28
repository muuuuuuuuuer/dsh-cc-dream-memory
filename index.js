/**
 * dsh-cc-dream-memory — Long-term project memory and Dream for DeepSeek Harness.
 *
 * Host half. Designed as a self-contained Cordis plugin for upgrade safety:
 * - only `tools` and `systemPrompt` are hard dependencies; `commands`, `agents`,
 *   `workingDirectory` and `webServer` are resolved optionally and degrade one
 *   capability each instead of keeping the plugin inactive;
 * - every module mounts through `mount()`, so one failing capability cannot
 *   abort the rest or throw into the Harness;
 * - every registration is owned by this plugin's context (one disposable each);
 *   `createMemoryPlugin()` additionally exposes an **awaitable** `dispose()` so
 *   tests and tooling can wait for in-flight background writes instead of
 *   racing the filesystem after unload.
 */
import Schema from '@deepseek-ai/schemastery';
import { DEFAULTS, resolveConfig } from './src/config.js';
import { MemoryRuntime } from './src/runtime.js';
import { registerInjection } from './src/inject.js';
import { registerHistoryHints } from './src/session-cwd.js';
import { registerTools } from './src/tools.js';
import { registerSchedule } from './src/dream-schedule.js';
import { registerCommands } from './src/commands.js';
import { registerHttpApi } from './src/http.js';
import { VERSION } from './src/meta.js';
import { bindModelSlots } from './src/model-slot.js';
import { registerDeletion } from './src/session-deletion.js';

/** Hard dependencies only; everything else is looked up optionally. */
export const inject = ['tools', 'systemPrompt'];

/** Schema used by the loader and the native DSH settings page. */
export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULTS.enabled).description('Enable or disable all memory features without unloading the plugin.').volatile(),
  autoMemoryEnabled: Schema.boolean().default(DEFAULTS.autoMemoryEnabled).description('Enable automatic index injection, recall, and learning.').volatile(),
  memoryRoot: Schema.string().default(DEFAULTS.memoryRoot).description('Optional override for the memory root directory (default $DSH_HOME/cc-memory).'),
  projectId: Schema.string().default(DEFAULTS.projectId).description('Optional explicit project identity; empty uses the workspace marker or git root.'),
  recallMode: Schema.union(['agent', 'off', Schema.const('model').hidden()]).default(DEFAULTS.recallMode).description('On-demand memory or tools only.').volatile(),
  semanticReview: Schema.boolean().default(false).description('Allow one extra model call per foreground search with the query and up to 8 excerpts. Weak or empty results may add summaries, up to 32 notes total. May include shared notes and incur charges.').volatile(),
  userMemory: Schema.union(['global', 'project']).default(DEFAULTS.userMemory).description('Store user-type notes globally across projects or per project.'),
  // `own` was removed in 0.35; an old profile that still says it loads as off.
  subagentMemory: Schema.union(['off', 'propose', 'shared', Schema.const('own').hidden()]).default(DEFAULTS.subagentMemory).description('Memory policy for subagents.'),
  dreamAnalyzerProvider: Schema.string().default(DEFAULTS.dreamAnalyzerProvider).description('Optional provider override for Dream.').volatile(),
  dreamAnalyzerModel: Schema.string().default(DEFAULTS.dreamAnalyzerModel).description('Optional model override for Dream.').volatile(),
  dreamSubagentProvider: Schema.string().default(DEFAULTS.dreamSubagentProvider).description('Optional host subagent provider override for Dream; empty uses the host default spawn provider when compatible.').volatile(),
  dreamScheduleEnabled: Schema.boolean().default(DEFAULTS.dreamScheduleEnabled).description('Allow scheduled Dream tasks to run across projects. Turn off to pause all scheduled Dream deliveries without deleting schedules.').volatile(),
  dreamAutoApplyLowRisk: Schema.boolean().default(DEFAULTS.dreamAutoApplyLowRisk).description('Automatically apply host-verified low-risk Dream maintenance (exact tool receipts, duplicate cleanup, verified source anchor refreshes) with backup for /memory undo; high-impact changes still wait for human review.').volatile(),
});

function warn(scope, error) {
  // eslint-disable-next-line no-console
  console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
}

/**
 * Build the plugin without Cordis ownership. Exported so tests can dispose and
 * await pending background work deterministically.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} rawConfig
 * @param {{tuning?:Record<string, unknown>}} [options] internal tuning, for tests and evaluations
 * @returns {{runtime: MemoryRuntime|null, dispose: () => Promise<void>}}
 */
export function createMemoryPlugin(ctx, rawConfig, { tuning } = {}) {
  const cleanups = [];
  let toolsCleanup = null;
  let subagentCleanup = null;
  let runtime = null;
  try {
    const env = typeof process !== 'undefined' ? process.env : {};
    const config = resolveConfig(rawConfig, { env, tuning });
    runtime = new MemoryRuntime(ctx, config, { rawConfig, env, tuning });

    const mount = (name, register) => {
      try {
        const dispose = register();
        if (typeof dispose === 'function') cleanups.push(dispose);
      } catch (error) {
        warn(`${name} registration`, error);
      }
    };

    mount('volatile config', () => ctx.on?.('loader/volatile-update', () => { void runtime.config; }));
    mount('history hints', () => registerHistoryHints(ctx));
    mount('session deletion', () => registerDeletion(ctx, runtime));
    mount('auxiliary models', () => bindModelSlots(ctx, runtime));
    mount('prompt injection', () => registerInjection(ctx, runtime));
    if (config.tools) {
      try {
        const dispose = registerTools(ctx, runtime);
        if (typeof dispose === 'function') toolsCleanup = dispose;
      } catch (error) {
        warn('memory tools registration', error);
      }
    }
    mount('Dream schedule', () => registerSchedule(ctx, runtime));
    mount('slash commands', () => registerCommands(ctx, runtime));
    mount('web api', () => registerHttpApi(ctx, runtime));
    try {
      const dispose = runtime.subagents.attach(ctx);
      if (typeof dispose === 'function') subagentCleanup = dispose;
    } catch (error) {
      warn('subagent tracker registration', error);
    }

    // eslint-disable-next-line no-console
    console.info(`[cc-memory] dsh-cc-dream-memory v${VERSION} loaded`);
  } catch (error) {
    // Never let a plugin initialization failure reach the Host.
    warn('apply', error);
  }

  return {
    runtime,
    async dispose() {
      // 1. Abort active manual Dream runs first while Dream
      //    subagents remain confined by `tools.restrict({ allow: [] })` and
      //    memory tools are still mounted.
      if (runtime) {
        try {
          await runtime.abortBackground?.();
        } catch (error) {
          warn('abort background', error);
        }
      }
      // 2. Unmount event/route/prompt listeners so no new background work starts.
      for (const cleanup of cleanups.splice(0)) {
        try {
          await cleanup();
        } catch (error) {
          warn('cleanup', error);
        }
      }
      // 3. Wait for aborted background promises to settle cleanly.
      if (runtime) {
        try {
          await runtime.drain();
        } catch (error) {
          warn('drain', error);
        }
      }
      // 4. Only after Dream children & extractors have settled, release
      //    subagent confinement handles and memory tools.
      if (subagentCleanup) {
        const fn = subagentCleanup;
        subagentCleanup = null;
        try {
          await fn();
        } catch (error) {
          warn('subagent cleanup', error);
        }
      }
      if (toolsCleanup) {
        const fn = toolsCleanup;
        toolsCleanup = null;
        try {
          await fn();
        } catch (error) {
          warn('tools cleanup', error);
        }
      }
    },
  };
}

/**
 * Cordis plugin entry.
 *
 * `enabled` no longer stops the plugin from loading: a disabled plugin must
 * still be able to re-enable itself through `/memory plugin on` or the Web UI.
 * The effective switch is `runtime.config` (row config + live overrides).
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} rawConfig row config from cordis.patch.yml
 */
export function apply(ctx, rawConfig) {
  const plugin = createMemoryPlugin(ctx, rawConfig);
  ctx.effect(() => () => plugin.dispose());
}

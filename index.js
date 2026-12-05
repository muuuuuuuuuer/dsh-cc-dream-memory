/**
 * dsh-cc-dream-memory — Claude Code style auto memory and dreaming for DeepSeek Harness.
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
import { registerTools } from './src/tools.js';
import { registerCommands } from './src/commands.js';
import { registerScheduler } from './src/scheduler.js';
import { registerHttpApi } from './src/http.js';
import { registerMemoryProjection } from './src/projection.js';
import { VERSION } from './src/meta.js';

/** Hard dependencies only; everything else is looked up optionally. */
export const inject = ['tools', 'systemPrompt'];

/** Schema used by the loader and the native DSH settings page. */
export const Config = Schema.object({
  enabled: Schema.boolean().default(DEFAULTS.enabled).description('Enable or disable all memory features without unloading the plugin.').volatile(),
  autoMemoryEnabled: Schema.boolean().default(DEFAULTS.autoMemoryEnabled).description('Enable automatic index injection, recall, and learning.').volatile(),
  autoDreamEnabled: Schema.boolean().default(DEFAULTS.autoDreamEnabled).description('Enable automatic background Dream consolidation and recovery triggers.').volatile(),
  autoExtract: Schema.boolean().default(DEFAULTS.autoExtract).description('Enable background turn-end memory extraction.').volatile(),
  recallMode: Schema.union(['model', 'off']).default(DEFAULTS.recallMode).description('Automatic recall mode.'),
  recallAfterToolFailure: Schema.boolean().default(DEFAULTS.recallAfterToolFailure).description('Attach one scoped remedy after a mid-turn tool failure.').volatile(),
  autoRecallWholeStore: Schema.boolean().default(DEFAULTS.autoRecallWholeStore).description('Attach all eligible notes whole without a selector call when they fit autoRecallMaxChars.').volatile(),
  inlineSmallStore: Schema.boolean().default(DEFAULTS.inlineSmallStore).description('Include a small store of task-independent notes in the session runtime context.').volatile(),
  dreamAutoApplySafe: Schema.boolean().default(DEFAULTS.dreamAutoApplySafe).description('Automatically adopt low-impact new notes quoting entire verified user messages.').volatile(),
  autoRecallMaxFiles: Schema.number().min(1).max(5).default(DEFAULTS.autoRecallMaxFiles).description('Maximum notes attached by the recall selector.'),
  autoRecallMaxChars: Schema.number().min(200).max(20_000).default(DEFAULTS.autoRecallMaxChars).description('Character budget for automatic recall.'),
  userMemory: Schema.union(['global', 'project']).default(DEFAULTS.userMemory).description('Store user-type notes globally across projects or per project.'),
  subagentMemory: Schema.union(['off', 'shared', 'own']).default(DEFAULTS.subagentMemory).description('Memory policy for subagents.'),
  dreamAllowDelete: Schema.boolean().default(DEFAULTS.dreamAllowDelete).description('Allow soft-deleting notes to .trash/.'),
  dreamAnalyzerProvider: Schema.string().default(DEFAULTS.dreamAnalyzerProvider).description('Optional provider override for Dream.').volatile(),
  dreamAnalyzerModel: Schema.string().default(DEFAULTS.dreamAnalyzerModel).description('Optional model override for Dream.').volatile(),
  dreamReasoningEffort: Schema.string().default(DEFAULTS.dreamReasoningEffort).description('Optional reasoning effort override for Dream.').volatile(),
  secretScan: Schema.union(['warn', 'deny', 'off']).default(DEFAULTS.secretScan).description('Credential scan mode before saving notes or rules.'),
  memoryRoot: Schema.string().default(DEFAULTS.memoryRoot).description('Optional override for the memory root directory (default $DSH_HOME/cc-memory).'),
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
 * @returns {{runtime: MemoryRuntime|null, dispose: () => Promise<void>}}
 */
export function createMemoryPlugin(ctx, rawConfig) {
  const cleanups = [];
  let toolsCleanup = null;
  let subagentCleanup = null;
  let runtime = null;
  try {
    const env = typeof process !== 'undefined' ? process.env : {};
    const config = resolveConfig(rawConfig, { env });
    runtime = new MemoryRuntime(ctx, config, { rawConfig, env });

    const mount = (name, register) => {
      try {
        const dispose = register();
        if (typeof dispose === 'function') cleanups.push(dispose);
      } catch (error) {
        warn(`${name} registration`, error);
      }
    };

    mount('volatile config', () => ctx.on?.('loader/volatile-update', () => { void runtime.config; }));
    mount('prompt injection', () => registerInjection(ctx, runtime));
    if (config.tools) {
      try {
        const dispose = registerTools(ctx, runtime);
        if (typeof dispose === 'function') toolsCleanup = dispose;
      } catch (error) {
        warn('memory tools registration', error);
      }
    }
    mount('slash commands', () => registerCommands(ctx, runtime));
    mount('dream scheduler', () => registerScheduler(ctx, runtime));
    mount('web api', () => registerHttpApi(ctx, runtime));
    mount('session projection', () => registerMemoryProjection(ctx));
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
      // 1. Abort active Dream runs and auto-extract loops FIRST while Dream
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
  ctx.effect(() => () => {
    void plugin.dispose();
  });
}

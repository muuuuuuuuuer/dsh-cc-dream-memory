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

/**
 * Expose a Schemastery Config schema when running inside DSH Host (where
 * `@deepseek-ai/schemastery` is available) so Plugin Inventory, `configEditor`,
 * and `cordis_inspect_query` see every field and `.volatile()` live toggles.
 * Keeps standalone/zero-dep Node test runs working when Schemastery is absent.
 */
async function buildHostConfigSchema() {
  try {
    const mod = await import('@deepseek-ai/schemastery');
    const Schema = mod?.default ?? mod?.Schema ?? mod;
    if (typeof Schema?.object !== 'function') return undefined;
    const vol = (field) => (typeof field?.volatile === 'function' ? field.volatile() : field);
    return Schema.object({
      enabled: vol(Schema.boolean().default(DEFAULTS.enabled).description('Enable or disable all memory features without unloading the plugin.')),
      autoMemoryEnabled: vol(Schema.boolean().default(DEFAULTS.autoMemoryEnabled).description('Enable automatic index injection, recall, and memory tools.')),
      autoDreamEnabled: vol(Schema.boolean().default(DEFAULTS.autoDreamEnabled).description('Enable automatic background Dream consolidation and recovery triggers.')),
      autoExtract: vol(Schema.boolean().default(DEFAULTS.autoExtract).description('Enable background turn-end memory extraction.')),
      recallMode: Schema.union(['model', 'off']).default(DEFAULTS.recallMode).description('Automatic recall mode.'),
      recallAfterToolFailure: vol(Schema.boolean().default(DEFAULTS.recallAfterToolFailure).description('Attach one scoped remedy after a mid-turn tool failure.')),
      autoRecallWholeStore: vol(Schema.boolean().default(DEFAULTS.autoRecallWholeStore).description('Attach all eligible notes whole without a selector call when they fit autoRecallMaxChars.')),
      autoRecallMaxFiles: Schema.number().min(1).max(5).default(DEFAULTS.autoRecallMaxFiles).description('Maximum notes attached by the recall selector.'),
      autoRecallMaxChars: Schema.number().min(200).max(20_000).default(DEFAULTS.autoRecallMaxChars).description('Character budget for automatic recall.'),
      userMemory: Schema.union(['global', 'project']).default(DEFAULTS.userMemory).description('Store user-type notes globally across projects or per project.'),
      subagentMemory: Schema.union(['off', 'shared', 'own']).default(DEFAULTS.subagentMemory).description('Memory policy for subagents.'),
      dreamAllowDelete: Schema.boolean().default(DEFAULTS.dreamAllowDelete).description('Allow soft-deleting notes to .trash/.'),
      dreamAnalyzerProvider: vol(Schema.string().default(DEFAULTS.dreamAnalyzerProvider).description('Optional provider override for Dream.')),
      dreamAnalyzerModel: vol(Schema.string().default(DEFAULTS.dreamAnalyzerModel).description('Optional model override for Dream.')),
      dreamReasoningEffort: vol(Schema.string().default(DEFAULTS.dreamReasoningEffort).description('Optional reasoning effort override for Dream.')),
      secretScan: Schema.union(['warn', 'deny', 'off']).default(DEFAULTS.secretScan).description('Credential scan mode before saving notes or rules.'),
      memoryRoot: Schema.string().default(DEFAULTS.memoryRoot).description('Optional override for the memory root directory (default $DSH_HOME/cc-memory).'),
    });
  } catch {
    return undefined;
  }
}

export const Config = await buildHostConfigSchema();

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
  let runtime = null;
  try {
    const config = resolveConfig(rawConfig, { env: typeof process !== 'undefined' ? process.env : {} });
    runtime = new MemoryRuntime(ctx, config);

    const mount = (name, register) => {
      try {
        const dispose = register();
        if (typeof dispose === 'function') cleanups.push(dispose);
      } catch (error) {
        warn(`${name} registration`, error);
      }
    };

    mount('prompt injection', () => registerInjection(ctx, runtime));
    if (config.tools) mount('memory tools', () => registerTools(ctx, runtime));
    mount('slash commands', () => registerCommands(ctx, runtime));
    mount('dream scheduler', () => registerScheduler(ctx, runtime));
    mount('web api', () => registerHttpApi(ctx, runtime));
    mount('session projection', () => registerMemoryProjection(ctx));
    mount('subagent tracker', () => runtime.subagents.attach(ctx));

    // eslint-disable-next-line no-console
    console.info(`[cc-memory] dsh-cc-dream-memory v${VERSION} loaded`);
  } catch (error) {
    // Never let a plugin initialization failure reach the Host.
    warn('apply', error);
  }

  return {
    runtime,
    async dispose() {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch (error) {
          warn('cleanup', error);
        }
      }
      if (runtime) {
        try {
          await runtime.drain();
        } catch (error) {
          warn('drain', error);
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

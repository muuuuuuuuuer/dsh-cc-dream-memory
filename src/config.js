/**
 * The settings a profile can set. The schema in index.js and the settings
 * table in README.md list exactly these keys (test/config.test.mjs checks it).
 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  autoMemoryEnabled: true,
  memoryRoot: '',
  projectId: '',
  // `model` runs one cheap selector call per turn; `off` disables recall.
  recallMode: 'model',
  // How long a new user message waits for the selector before the step goes on
  // without it; a result that finishes later is attached at the next step of
  // the same host turn. 0 waits for the whole selection.
  recallWaitMs: 2_500,
  // The selector model; extraction uses the same pair. Empty = the host default.
  recallProvider: '',
  recallModel: '',
  autoExtract: true,
  // 'global' keeps type user notes in one directory shared by every project on this machine.
  userMemory: 'global',
  // Subagents: off (no injection, no writes) or shared (project store, read/write).
  subagentMemory: 'off',
  autoDreamEnabled: false,
  dreamAnalyzerProvider: '',
  dreamAnalyzerModel: '',
});

/**
 * Internal tuning. A profile cannot set these; tests and evaluations pass
 * `tuning` to resolveConfig, or set `CC_MEMORY_EVAL` (see evalTuning).
 */
export const TUNING = Object.freeze({
  recallTimeoutMs: 6_000,
  recallAfterToolFailure: true,
  recallToolEvidence: true,
  recallMaxCandidates: 200,
  autoRecallMaxFiles: 3,
  // Whole notes, not slices. With autoRecallWholeStore, a memory that fits the
  // budget is attached in full and the selector is skipped.
  autoRecallMaxChars: 12_000,
  autoRecallWholeStore: true,
  // End-of-turn extraction writes live notes directly through the memory_save
  // gates (no review step, unlike Dream), so it runs every few turns, not
  // after every one.
  autoExtractEveryTurns: 3,
  autoExtractIdleMs: 60_000,
  autoExtractMaxItems: 5,
  autoExtractMaxChars: 12_000,
  autoExtractTimeoutMs: 60_000,
  // true: skip a window whose tool calls reached outside the project (mcp__*, web search/fetch).
  autoExtractSkipExternal: false,
  indexMaxLines: 200,
  indexMaxBytes: 25 * 1024,
  minHours: 24,
  minSessions: 5,
  scanThrottleMs: 10 * 60 * 1000,
  lockTtlMs: 60 * 60 * 1000,
  // Empty: the model's own default.
  dreamReasoningEffort: '',
  dreamAllowDelete: true,
  /** Most tasks one Dream worker processes per run; the rest wait for the next run. */
  dreamMaxTasks: 10,
  /** Wiki pages (Dream only): most characters in one page, and in all pages together (0 = no total limit). */
  wikiPageMaxChars: 8_000,
  wikiTotalMaxChars: 0,
  /** true: a subagent Dream waits until no user subagent is running, then runs to the end. */
  dreamYieldToSubagents: false,
  tools: true,
  contextOrder: 850,
  maxContentBytes: 128 * 1024,
  rulesMaxChars: 8000,
  secretScan: 'warn',
  policyDuplicateThreshold: 0.82,
  policySuggestThreshold: 0.55,
  keepHistory: true,
  historyMaxPerFile: 20,
});

/** An evaluation run waits longer for the selector unless its tuning says otherwise. */
const EVAL_RECALL_TIMEOUT_MS = 30_000;

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function integer(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

function wikiTotal(value) {
  const n = integer(value, TUNING.wikiTotalMaxChars, { min: 0, max: 1_000_000 });
  return n > 0 ? Math.max(500, n) : 0;
}

function text(value, fallback) {
  return typeof value === 'string' ? value : fallback;
}

/** Clamp one 0..1 fraction (similarity thresholds). */
function fraction(value, fallback, { min = 0, max = 1 } = {}) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function choice(value, fallback, allowed) {
  return typeof value === 'string' && allowed.includes(value) ? value : fallback;
}

export function isAutoMemoryDisabledByEnv(env) {
  const environment = env && typeof env === 'object' ? env : {};
  return ['1', 'true', 'yes', 'on'].includes(
    String(environment.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? '').trim().toLowerCase(),
  );
}

/**
 * `CC_MEMORY_EVAL` marks an evaluation run. `1` turns eval mode on; a JSON
 * object also gives internal tuning to a run the evaluation starts as a
 * separate host process. Unset, empty or `0`: null.
 * @returns {Record<string, unknown>|null}
 */
export function evalTuning(env) {
  const value = String((env && typeof env === 'object' ? env.CC_MEMORY_EVAL : '') ?? '').trim();
  if (value === '' || value === '0' || value.toLowerCase() === 'false') return null;
  if (!value.startsWith('{')) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Resolve a profile's settings into the complete runtime shape.
 * @param {unknown} raw row config from cordis.patch.yml (may be undefined). Keys outside DEFAULTS are ignored.
 * @param {{env?:Record<string, string|undefined>, tuning?:Record<string, unknown>}} [options]
 * @returns {Readonly<typeof DEFAULTS & typeof TUNING & {evalMode:boolean}>} frozen config.
 */
export function resolveConfig(raw, { env, tuning } = {}) {
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const input = {};
  for (const [key, value] of Object.entries(rawObj)) {
    input[key] = value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
  }
  const evalRun = evalTuning(env);
  const tune = { ...(evalRun ?? {}), ...(tuning && typeof tuning === 'object' ? tuning : {}) };
  // Claude Code parity: this environment variable turns auto memory off for
  // every session, whatever the row config says.
  const offByEnv = isAutoMemoryDisabledByEnv(env);
  // Normalize old profile keys at the configuration boundary. The runtime
  // sees one complete analyzer selection, or uses the host default.
  const analyzerProvider = text(input.dreamAnalyzerProvider, '').trim();
  const analyzerModel = text(input.dreamAnalyzerModel, '').trim();
  const provider = analyzerProvider && analyzerModel ? analyzerProvider : text(input.dreamProvider, '').trim();
  const model = analyzerProvider && analyzerModel ? analyzerModel : text(input.dreamModel, '').trim();
  const recallProvider = text(input.recallProvider, DEFAULTS.recallProvider).trim();
  const recallModel = text(input.recallModel, DEFAULTS.recallModel).trim();
  const recallPair = recallProvider !== '' && recallModel !== '';

  const config = {
    enabled: bool(input.enabled, DEFAULTS.enabled),
    autoMemoryEnabled: offByEnv ? false : bool(input.autoMemoryEnabled, DEFAULTS.autoMemoryEnabled),
    memoryRoot: text(input.memoryRoot, DEFAULTS.memoryRoot).trim(),
    projectId: text(input.projectId, DEFAULTS.projectId).trim().slice(0, 200),
    recallMode: offByEnv ? 'off' : choice(input.recallMode, DEFAULTS.recallMode, ['off', 'model']),
    recallWaitMs: integer(input.recallWaitMs, DEFAULTS.recallWaitMs, { min: 0, max: 120_000 }),
    recallProvider: recallPair ? recallProvider : '',
    recallModel: recallPair ? recallModel : '',
    autoExtract: bool(input.autoExtract, DEFAULTS.autoExtract),
    userMemory: choice(input.userMemory, DEFAULTS.userMemory, ['global', 'project']),
    // A profile from before 0.35 may still say `own`; it means off now.
    subagentMemory: choice(input.subagentMemory, DEFAULTS.subagentMemory, ['off', 'shared']),
    autoDreamEnabled: bool(input.autoDreamEnabled, DEFAULTS.autoDreamEnabled),
    dreamAnalyzerProvider: model ? provider : '',
    dreamAnalyzerModel: provider ? model : '',

    evalMode: evalRun !== null || tune.evalMode === true,
    recallTimeoutMs: integer(tune.recallTimeoutMs, evalRun ? EVAL_RECALL_TIMEOUT_MS : TUNING.recallTimeoutMs, { min: 100, max: 120_000 }),
    recallAfterToolFailure: bool(tune.recallAfterToolFailure, TUNING.recallAfterToolFailure),
    recallToolEvidence: bool(tune.recallToolEvidence, TUNING.recallToolEvidence),
    recallMaxCandidates: integer(tune.recallMaxCandidates, TUNING.recallMaxCandidates, { min: 1, max: 2_000 }),
    autoRecallMaxFiles: integer(tune.autoRecallMaxFiles, TUNING.autoRecallMaxFiles, { min: 1, max: 5 }),
    autoRecallMaxChars: integer(tune.autoRecallMaxChars, TUNING.autoRecallMaxChars, { min: 200, max: 20_000 }),
    autoRecallWholeStore: bool(tune.autoRecallWholeStore, TUNING.autoRecallWholeStore),
    autoExtractEveryTurns: integer(tune.autoExtractEveryTurns, TUNING.autoExtractEveryTurns, { min: 1, max: 1000 }),
    autoExtractIdleMs: integer(tune.autoExtractIdleMs, TUNING.autoExtractIdleMs, { min: 0, max: 3_600_000 }),
    autoExtractMaxItems: integer(tune.autoExtractMaxItems, TUNING.autoExtractMaxItems, { min: 1, max: 10 }),
    autoExtractMaxChars: integer(tune.autoExtractMaxChars, TUNING.autoExtractMaxChars, { min: 1000, max: 200_000 }),
    autoExtractTimeoutMs: integer(tune.autoExtractTimeoutMs, TUNING.autoExtractTimeoutMs, { min: 1000, max: 300_000 }),
    autoExtractSkipExternal: bool(tune.autoExtractSkipExternal, TUNING.autoExtractSkipExternal),
    indexMaxLines: integer(tune.indexMaxLines, TUNING.indexMaxLines, { min: 1, max: 100_000 }),
    indexMaxBytes: integer(tune.indexMaxBytes, TUNING.indexMaxBytes, { min: 256, max: 10 * 1024 * 1024 }),
    minHours: integer(tune.minHours, TUNING.minHours, { min: 0, max: 24 * 365 }),
    minSessions: integer(tune.minSessions, TUNING.minSessions, { min: 1, max: 100_000 }),
    scanThrottleMs: integer(tune.scanThrottleMs, TUNING.scanThrottleMs, { min: 1000, max: 24 * 60 * 60 * 1000 }),
    lockTtlMs: integer(tune.lockTtlMs, TUNING.lockTtlMs, { min: 60_000, max: 7 * 24 * 60 * 60 * 1000 }),
    dreamReasoningEffort: text(tune.dreamReasoningEffort, TUNING.dreamReasoningEffort).trim(),
    dreamAllowDelete: bool(tune.dreamAllowDelete, TUNING.dreamAllowDelete),
    dreamMaxTasks: integer(tune.dreamMaxTasks, TUNING.dreamMaxTasks, { min: 1, max: 20 }),
    dreamYieldToSubagents: bool(tune.dreamYieldToSubagents, TUNING.dreamYieldToSubagents),
    wikiPageMaxChars: integer(tune.wikiPageMaxChars, TUNING.wikiPageMaxChars, { min: 500, max: 100_000 }),
    // 0 means no total limit; a limit below one useful page is raised to 500.
    wikiTotalMaxChars: wikiTotal(tune.wikiTotalMaxChars),
    tools: bool(tune.tools, TUNING.tools),
    contextOrder: integer(tune.contextOrder, TUNING.contextOrder, { min: 0, max: 10_000 }),
    maxContentBytes: integer(tune.maxContentBytes, TUNING.maxContentBytes, { min: 1024, max: 10 * 1024 * 1024 }),
    rulesMaxChars: integer(tune.rulesMaxChars, TUNING.rulesMaxChars, { min: 200, max: 64_000 }),
    secretScan: choice(tune.secretScan, TUNING.secretScan, ['warn', 'deny', 'off']),
    policyDuplicateThreshold: fraction(tune.policyDuplicateThreshold, TUNING.policyDuplicateThreshold),
    policySuggestThreshold: fraction(tune.policySuggestThreshold, TUNING.policySuggestThreshold),
    keepHistory: bool(tune.keepHistory, TUNING.keepHistory),
    historyMaxPerFile: integer(tune.historyMaxPerFile, TUNING.historyMaxPerFile, { min: 0, max: 200 }),
  };
  return Object.freeze(config);
}

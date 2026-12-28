export const RECALL_MODES = Object.freeze(['agent', 'off']);

// Only the host's recurring task receives these limits. Manual runs retain
// the host's existing controls and cancellation semantics.
export const SCHEDULE_LIMITS = Object.freeze({ requests: 8, outputTokens: 8192, timeoutMs: 300_000 });

// The settings a profile can set.
export const DEFAULTS = Object.freeze({
  enabled: true,
  autoMemoryEnabled: true,
  memoryRoot: '',
  projectId: '',
  recallMode: 'agent',
  semanticReview: false,
  // 'global' keeps type user notes in one directory shared by every project on this machine.
  userMemory: 'global',
  // Subagents: off (no injection, no writes) or shared (project store, read/write).
  subagentMemory: 'off',
  dreamAnalyzerProvider: '',
  dreamAnalyzerModel: '',
  // Empty means use the host's default `spawn` provider when it supports Dream.
  dreamSubagentProvider: '',
  // Global master switch for scheduled Dream deliveries; per-project schedules start off.
  dreamScheduleEnabled: true,
  // Auto-apply host-verified low-risk Dream maintenance (receipt/duplicate/anchors) with undo backup.
  dreamAutoApplyLowRisk: false,
});

// Internal tuning.
export const TUNING = Object.freeze({
  indexMaxLines: 200,
  indexMaxBytes: 25 * 1024,
  lockTtlMs: 60 * 60 * 1000,
  // Empty: the model's own default.
  dreamReasoningEffort: '',
  dreamAllowDelete: true,
  dreamMaxSessions: 10,
  dreamScheduleMinSessions: 1,
  // Minimum non-wiki durable notes before scheduled Dream unlocks Wiki creation.
  wikiMinNotes: 3,
  // Wiki pages (Dream only): most characters in one page, and in all pages together (0 = no total limit).
  wikiPageMaxChars: 8_000,
  wikiTotalMaxChars: 0,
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
    String(environment.DSH_DISABLE_AUTO_MEMORY ?? '').trim().toLowerCase(),
  );
}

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

export function resolveConfig(raw, { env, tuning } = {}) {
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const input = {};
  for (const [key, value] of Object.entries(rawObj)) {
    input[key] = value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
  }
  if (input.recallMode === 'model') warnLegacyMode();
  const evalRun = evalTuning(env);
  const tune = { ...(evalRun ?? {}), ...(tuning && typeof tuning === 'object' ? tuning : {}) };
  // This environment variable turns auto memory off for
  // every session, whatever the row config says.
  const offByEnv = isAutoMemoryDisabledByEnv(env);
  // The runtime sees one complete analyzer selection, or uses the host default.
  const provider = text(input.dreamAnalyzerProvider, '').trim();
  const model = text(input.dreamAnalyzerModel, '').trim();

  const config = {
    enabled: bool(input.enabled, DEFAULTS.enabled),
    autoMemoryEnabled: offByEnv ? false : bool(input.autoMemoryEnabled, DEFAULTS.autoMemoryEnabled),
    memoryRoot: text(input.memoryRoot, DEFAULTS.memoryRoot).trim(),
    projectId: text(input.projectId, DEFAULTS.projectId).trim().slice(0, 200),
    recallMode: offByEnv ? 'off' : choice(input.recallMode, DEFAULTS.recallMode, RECALL_MODES),
    semanticReview: bool(input.semanticReview, DEFAULTS.semanticReview),
    userMemory: choice(input.userMemory, DEFAULTS.userMemory, ['global', 'project']),
    subagentMemory: choice(input.subagentMemory, DEFAULTS.subagentMemory, ['off', 'propose', 'shared']),
    dreamAnalyzerProvider: model ? provider : '',
    dreamAnalyzerModel: provider ? model : '',
    dreamSubagentProvider: text(input.dreamSubagentProvider, DEFAULTS.dreamSubagentProvider).trim().slice(0, 200),
    dreamScheduleEnabled: bool(input.dreamScheduleEnabled, DEFAULTS.dreamScheduleEnabled),
    dreamAutoApplyLowRisk: bool(input.dreamAutoApplyLowRisk, DEFAULTS.dreamAutoApplyLowRisk),

    evalMode: evalRun !== null || tune.evalMode === true,
    indexMaxLines: integer(tune.indexMaxLines, TUNING.indexMaxLines, { min: 1, max: 100_000 }),
    indexMaxBytes: integer(tune.indexMaxBytes, TUNING.indexMaxBytes, { min: 256, max: 10 * 1024 * 1024 }),
    lockTtlMs: integer(tune.lockTtlMs, TUNING.lockTtlMs, { min: 60_000, max: 7 * 24 * 60 * 60 * 1000 }),
    dreamReasoningEffort: text(tune.dreamReasoningEffort, TUNING.dreamReasoningEffort).trim(),
    dreamAllowDelete: bool(tune.dreamAllowDelete, TUNING.dreamAllowDelete),
    dreamMaxSessions: integer(tune.dreamMaxSessions, TUNING.dreamMaxSessions, { min: 1, max: 20 }),
    dreamScheduleMinSessions: integer(tune.dreamScheduleMinSessions, TUNING.dreamScheduleMinSessions, { min: 1, max: 20 }),
    wikiMinNotes: integer(tune.wikiMinNotes, TUNING.wikiMinNotes, { min: 0, max: 20 }),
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

let warned = false;
export function warnLegacyMode() {
  if (!warned) console.warn('[cc-memory] recallMode "model" retired. Using "agent" for on-demand reads.');
  warned = true;
}

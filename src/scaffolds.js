/**
 * Removable Scaffolds Registry (Bitter Lesson physical layering).
 *
 * Permanent thin kernel modules enforce physical reality that no stronger
 * model can replace: atomic Markdown I/O, file locks, secret redaction,
 * workspace source-hash drift checks, physical quote existence, shadow /
 * proposal review & undo, execution outcome ledger, and transparent resource
 * meters.
 *
 * Every entry below is a heuristic scaffold compensating for current model
 * limitations. Each scaffold can be toggled off independently via
 * `config.scaffolds` or `CC_MEMORY_DISABLE_SCAFFOLDS=id1,id2` for subtraction
 * ablation whenever a stronger model ships.
 */

export const SCAFFOLD_REGISTRY = Object.freeze({
  zhAliases: Object.freeze({
    id: 'zhAliases',
    layer: 'recall',
    compensates: 'Weak cross-language and unspaced Chinese lexical matching on current fast models.',
    evalGate: 'eval/opt-baseline (zh-alias bucket)',
    exitCriteria: 'Disabling keeps live zh-alias >= 95% with no P95 regression on a new model.',
    defaultEnabled: true,
  }),
  idfRank: Object.freeze({
    id: 'idfRank',
    layer: 'recall',
    compensates: 'High-frequency distractor notes crowding rare technical codes out of top candidates.',
    evalGate: 'eval/opt-baseline (rare-id-under-noise bucket)',
    exitCriteria: 'Disabling keeps live rare-id delivery >= 95% under 50+ distractors.',
    defaultEnabled: true,
  }),
  literalFallback: Object.freeze({
    id: 'literalFallback',
    layer: 'recall',
    compensates: 'Selector timeout, malformed JSON, or missed unique exact identifier.',
    evalGate: 'eval/opt-baseline (fallback + live timeout recovery)',
    exitCriteria: 'Selector timeout/invalid rate < 1% and live empty-miss recovery is no longer needed.',
    defaultEnabled: true,
  }),
  envRegex: Object.freeze({
    id: 'envRegex',
    layer: 'recall',
    compensates: 'Infer staging or production scope for unstructured notes. Explicit note applicability is always checked.',
    evalGate: 'eval/opt-baseline (guardrails scope) + eval/host-auto/execution-recall.mjs',
    exitCriteria: 'Model respects stated applicability directly with 0 cross-environment leaks.',
    defaultEnabled: true,
  }),
  wikiDedup: Object.freeze({
    id: 'wikiDedup',
    layer: 'recall',
    compensates: 'Lexical deduplication dropping cited source notes already covered by a rendered Wiki page.',
    evalGate: 'eval/opt-baseline (multi-field + wiki coverage)',
    exitCriteria: 'Selector picks the right guide directly or larger recall budgets remove overlap pressure.',
    defaultEnabled: true,
  }),
  claimSupportRegex: Object.freeze({
    id: 'claimSupportRegex',
    layer: 'dream',
    compensates: 'Regex/lexical claim-vs-quote review (analyzeClaimSupport) double-checking Dream prose.',
    evalGate: 'eval/paired-baseline + eval/host-auto/run.mjs --hard',
    exitCriteria: 'Disabling yields >= strict score with 0 unverified hallucinations and fewer false holds.',
    defaultEnabled: true,
  }),
  digestFold: Object.freeze({
    id: 'digestFold',
    layer: 'dream',
    compensates: 'Collapsing repetitive read-only probes and preloading short session digests into Dream prompt.',
    evalGate: 'eval/host-auto/run.mjs --hard (tokens, latency, strict score)',
    exitCriteria: 'Long-context fast models read raw transcripts at negligible cost/latency without accuracy loss.',
    defaultEnabled: true,
  }),
  localeHeuristics: Object.freeze({
    id: 'localeHeuristics',
    layer: 'extract',
    compensates: 'Hardcoded Chinese/English social-chatter skip regex and historical-word marker regex.',
    evalGate: 'test/auto-extract-v20.test.mjs + test/contradictions-batch3.test.mjs',
    exitCriteria: 'Fast models skip trivial chatter and classify historical notes directly without regex pre-filters.',
    defaultEnabled: true,
  }),
});

export const SCAFFOLD_IDS = Object.freeze(Object.keys(SCAFFOLD_REGISTRY));

/**
 * Resolve scaffold enablement flags. Defaults all scaffolds to enabled so
 * production behavior is unchanged unless explicitly ablated via config or
 * `CC_MEMORY_DISABLE_SCAFFOLDS`.
 * @param {Record<string, boolean>|undefined} raw
 * @param {Record<string, string|undefined>} [env]
 */
export function resolveScaffolds(raw, env = process.env) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const disabledByEnv = new Set(
    String(env?.CC_MEMORY_DISABLE_SCAFFOLDS ?? '')
      .split(/[\s,;]+/u)
      .map((item) => item.trim())
      .filter(Boolean),
  );
  const disableAll = disabledByEnv.has('*') || disabledByEnv.has('all');
  const resolved = {};
  for (const id of SCAFFOLD_IDS) {
    if (typeof input[id] === 'boolean') resolved[id] = input[id];
    else if (disableAll || disabledByEnv.has(id)) resolved[id] = false;
    else resolved[id] = SCAFFOLD_REGISTRY[id].defaultEnabled;
  }
  return Object.freeze(resolved);
}

/** Check whether one registered scaffold is enabled. */
export function isScaffoldEnabled(scaffolds, id) {
  if (!Object.hasOwn(SCAFFOLD_REGISTRY, id)) return false;
  if (scaffolds && typeof scaffolds === 'object') return scaffolds[id] !== false;
  if (!process.env.CC_MEMORY_DISABLE_SCAFFOLDS) return SCAFFOLD_REGISTRY[id].defaultEnabled;
  return resolveScaffolds(undefined, process.env)[id] !== false;
}

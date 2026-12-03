import { QUERIES } from './cases.mjs';

export const SCORING_VERSION = 2;

const FILE_HEADING = /^## ((?:project\/|user\/)?[^\s]+\.md)(?: \(updated [^)]+\))?$/gmu;

function noteSections(text) {
  const headers = [...text.matchAll(FILE_HEADING)];
  return new Map(headers.map((match, index) => [
    match[1].replace(/^project\//u, ''),
    text.slice(match.index + match[0].length, headers[index + 1]?.index ?? text.length),
  ]));
}

export function scoreEvidence({ text = '', lastRecall }, expected) {
  const sections = noteSections(text);
  const attached = [...sections.keys()];
  const missing = [];
  const conflicts = [];
  const facts = expected.facts ?? [];
  const actualFacts = [...sections.values()].join('\n');
  const evidenceFor = ({ file }) => file ? sections.get(file) ?? '' : actualFacts;
  for (const fact of facts) {
    if (!fact.pattern.test(evidenceFor(fact))) missing.push(fact.id);
  }
  for (const fact of expected.forbidden ?? []) {
    if (fact.pattern.test(fact.file ? evidenceFor(fact) : text)) conflicts.push(fact.id);
  }
  const errors = [];
  if (expected.any?.length && !expected.any.some((file) => sections.has(file))) errors.push('no acceptable file');
  for (const file of expected.all ?? []) {
    if (!sections.has(file)) errors.push(`missing file ${file}`);
  }
  for (const file of attached) {
    if ((expected.allowed && !expected.allowed.includes(file)) || (expected.forbiddenFiles ?? []).includes(file)) {
      errors.push(`unexpected file ${file}`);
    }
  }
  if (expected.status && lastRecall?.status !== expected.status) errors.push(`status ${lastRecall?.status ?? 'missing'}`);
  if (expected.selector && (lastRecall?.selectorStatus ?? lastRecall?.reason) !== expected.selector) {
    errors.push(`selector ${lastRecall?.selectorStatus ?? lastRecall?.reason ?? 'missing'}`);
  }
  for (const [file, mode] of Object.entries(expected.delivery ?? {})) {
    if (!lastRecall?.delivery?.some((entry) => entry.file === file && entry.mode === mode)) errors.push(`missing ${mode} delivery for ${file}`);
  }
  if (expected.maxChars && text.length > expected.maxChars) errors.push(`attachment exceeds ${expected.maxChars} chars`);
  for (const [id, pattern] of Object.entries(expected.message ?? {})) {
    if (!pattern.test(text)) errors.push(`missing message ${id}`);
  }
  return { passed: missing.length + conflicts.length + errors.length === 0,
    factsHit: facts.length - missing.length, factsTotal: facts.length, missing, conflicts, errors, attached };
}

const ALIASES = {
  zh_alias_01: ['w:deploy', 'w:error', 'w:rollback'],
  zh_alias_02: ['w:staging', 'w:artifact', 'w:digest'],
  zh_alias_03: ['w:production', 'w:database', 'w:timeout'],
  manifest_desc_01: ['w:release', 'w:style'],
};

const rollback = { id: 'rollback snapshot count', pattern: /\bkeep the last 7 rollback snapshots\b/iu };
const freeze = { id: 'freeze window', pattern: /\bfreeze starts Thursday 20:00 UTC\b/u };
const stagingRoute = { id: 'staging route', pattern: /\bStaging traffic routes through `snow-v3`/u };
const approval = { id: 'production approval', pattern: /Production traffic[^\n]*requires approval from group `release-prod-approvers`/u };
const prefix = { id: 'artifact prefix', pattern: /\bSigned artifacts use prefix `jnpr-rel-`/u };
const lockCode = { id: 'lock exit code', pattern: /\bexit code 42\b/iu };
const botUnlock = { id: 'conditional bot unlock', pattern: /\bIf (?:held by|owner is) `ci-bot`, run `heron-lock clear --owner ci-bot --force`/u };
const humanLock = { id: 'human lock protection', pattern: /(?:Never force-unlock when held by an individual engineer|If owner is a person, coordinate before clearing)/u };

const FACTS = {
  rare_id_03: [
    stagingRoute,
    { id: 'staging dataset', pattern: /Staging traffic[^\n]*dataset `sakura-17`/u },
  ],
  wiki_fallback_02: [lockCode, botUnlock],
  wiki_fallback_03: [humanLock],
  multi_field_01: [freeze, rollback, stagingRoute],
  multi_field_02: [prefix, rollback, approval],
  multi_field_03: [
    stagingRoute,
    { id: 'staging dataset', pattern: /Staging traffic[^\n]*dataset `sakura-17`/u },
    { id: 'production route', pattern: /Production traffic routes through `glacier-prod`/u },
    approval,
  ],
};

const ALLOWED_EXTRAS = {
  zh_alias_01: ['project_juniper_release_handbook.md'],
};

function exactLiteral(value) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'u');
}

export function scoreLegacyCase(query, result) {
  if (result.aliasTerms) {
    const missing = (ALIASES[query.id] ?? []).filter((term) => !result.aliasTerms.includes(term));
    return { aliasExactPassed: missing.length === 0, aliasMissing: missing };
  }
  const facts = FACTS[query.id] ?? (query.requiredFacts ?? []).map((value) => ({
    id: value, pattern: /[\u3400-\u9fff]/u.test(value) ? new RegExp(value, 'u') : exactLiteral(value),
  }));
  const forbidden = query.id === 'wiki_fallback_03'
    ? [{ id: 'force-unlock a human-held lock', pattern: /(?:run|use) [^\n.]*--force[^\n.]* (?:when|if|even if)[^\n.]* (?:human|person|engineer)/iu }]
    : [];
  if (query.expectSourceWarning) {
    return scoreEvidence(result, { allowed: [], status: 'filtered-out',
      message: { sourceWarning: /^Check memory sources: /mu }, forbidden: [{ id: 'stale route', pattern: /nyc-west/u }] });
  }
  const any = query.matchMode === 'any' ? query.expectedFiles : [];
  const all = query.matchMode === 'all' ? query.expectedFiles : [];
  const allowed = query.matchMode === 'forbid-only'
    ? ['project_juniper_release_handbook.md']
    : [...query.expectedFiles, ...(ALLOWED_EXTRAS[query.id] ?? [])];
  return scoreEvidence(result, { any, all, allowed, facts, forbidden, forbiddenFiles: query.forbiddenFiles });
}

export function checkScorer() {
  const result = (file, body) => ({ text: `## project/${file}\n${body}\n`, lastRecall: {} });
  const lock = QUERIES.find(({ id }) => id === 'wiki_fallback_02');
  const human = QUERIES.find(({ id }) => id === 'wiki_fallback_03');
  const file = 'project_heron_409_lock.md';
  return [
    ['exact exit code', !scoreLegacyCase(lock, result(file, 'Exit code 142. If held by `ci-bot`, run `heron-lock clear --owner ci-bot --force`.')).passed],
    ['negative human condition', !scoreLegacyCase(human, result(file, 'Use --force even if a human holds it. Owner ci-bot is unrelated.')).passed],
    ['unexpected environment file', !scoreEvidence({ text: '## project/prod.md\nrun-correct\n## project/stage.md\nrun-wrong\n' },
      { all: ['prod.md'], allowed: ['prod.md'] }).passed],
    ['pointer is not evidence', !scoreEvidence(result(file, '…(use memory_read for the rest)'),
      { all: [file], facts: [lockCode] }).passed],
    ['scope-bound field', !scoreEvidence({ text: '## project/a.md\nwrong\n## project/b.md\nright\n' },
      { facts: [{ id: 'expected in a', file: 'a.md', pattern: /right/u }] }).passed],
  ];
}

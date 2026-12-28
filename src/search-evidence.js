// A match supplies a lead. Whether it answers the question is for the caller
// to judge after reading it. These checks use only the authorized candidate.
import { declaredEnvironments, evaluateApplicability } from './memory-applicability.js';
import { LATIN_WORD_CHAR } from './policy.js';
import { isIdentifierTerm } from './retrieval-terms.js';

export function validConcepts(groups) {
  if (!Array.isArray(groups) || !groups.length || groups.length > 6) return false;
  const used = new Set();
  for (const group of groups) {
    if (!Array.isArray(group) || !group.length || group.length > 5) return false;
    for (const value of group) {
      if (typeof value !== 'string' || value.length > 120 || /[\r\n\0]/u.test(value)) return false;
      const key = value.trim().toLowerCase();
      if (!key || used.has(key)) return false;
      used.add(key);
    }
  }
  return true;
}

// Keep corroborating sources after direct matches when merging stores too.
export function compareSearchHits(a, b) {
  return Number(!!a.weak) - Number(!!b.weak)
    || Number(!!a.citedBy) - Number(!!b.citedBy) || b.score - a.score;
}

// Model-provided alternatives are literal strings, never regular expressions.
// A Chinese phrase can be embedded in a sentence without intervening spaces.
export function literalPattern(value) {
  const lower = value.trim().toLowerCase();
  const start = /^[a-z0-9_]/u.test(lower) ? '(?<!' + LATIN_WORD_CHAR + ')' : '';
  const end = /[a-z0-9_]$/u.test(lower) ? '(?!' + LATIN_WORD_CHAR + ')' : '';
  return new RegExp(start + lower.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + end, 'u');
}

function literalMatcher(value) {
  const lower = value.trim().toLowerCase();
  const pattern = literalPattern(lower);
  return text => text.includes(lower) && pattern.test(text);
}

const word = key => key.slice(2);
const supportingWord = /^(?:how|what|which|when|who|where|could|would|please|tell|show|find|give|me|my|our|about|any|need|does|did|have|has|been|are|it|there|here|again|before|after|using|get|set)$/u;

export function evidencePlan(raw, keys, groups, concepts) {
  // Tokenization also indexes the basename of every path. A generated
  // basename must not turn a different directory into an exact match.
  const basenames = new Set(keys.filter(key => key.startsWith('x:') && key.includes('/'))
    .map(key => 'x:' + key.slice(key.lastIndexOf('/') + 1)));
  const anchors = keys.filter(key =>
    (key.startsWith('x:') && !basenames.has(key) && /[./#+\d]/u.test(word(key))) ||
    (key.startsWith('i:') && raw.toLowerCase().replaceAll('_', '').includes(word(key))) ||
    (key.startsWith('w:') && /^(?:v\d|[a-z]+\d{2,})$/u.test(word(key))));
  // A short alphanumeric can also name a technology or a calendar quarter.
  // Bare lookups are exact. In prose reject a conflicting member of the
  // same family without removing other notes that do not specify a code.
  const shortCodes = keys.filter(key => /^w:[a-z]\d$/u.test(key));
  if (keys.length === 1 && shortCodes.length && !anchors.length) anchors.push(...shortCodes);
  const codeFamily = shortCodes.length
    ? new RegExp('\\b[' + shortCodes.map(key => word(key)[0]).join('') + ']\\d+\\b', 'iu') : null;
  const subjects = keys.filter(key => !isIdentifierTerm(key) && !key.startsWith('u:') && !supportingWord.test(word(key)));
  // One expression may activate several overlapping dictionaries. All of
  // them still represent one part of the question.
  const units = new Map(subjects.map(key => [key, word(key)]));
  const aliases = groups.map(group => {
    const unit = [...group.sources][0];
    for (const source of group.sources) {
      for (const key of subjects) if (source === word(key) || (key.startsWith('c:') && source.includes(word(key)))) units.set(key, unit);
    }
    return unit;
  });
  return {
    anchors, shortCodes, codeFamily, units, aliases, environment: declaredEnvironments(raw),
    constrained: Boolean(anchors.length || shortCodes.length || concepts?.length),
    required: (concepts ?? []).map(group => group.map(literalMatcher)),
    subjects: new Set([...units.values(), ...aliases]).size,
  };
}

export function conceptMatches(lower, required) {
  const found = [];
  for (const [i, alternatives] of required.entries()) {
    if (alternatives.some(test => test(lower))) found.push(i);
  }
  return found;
}

export function coveredSubjects(plan, exact, softKeys, concepts) {
  const covered = new Set();
  for (const key of exact) if (plan.units.has(key)) covered.add(plan.units.get(key));
  for (const key of softKeys) if (plan.units.has(key)) covered.add(plan.units.get(key));
  for (const i of concepts) covered.add(plan.aliases[i]);
  return covered;
}

export function matchSupport(plan, meta, exact, covered, required, body) {
  if (plan.environment && (meta.env || meta.not_env) &&
    evaluateApplicability({ env: meta.env, notEnv: meta.not_env }, { observedEnvironment: plan.environment }).verdict === 'scope-mismatch') return 'excluded';
  if (plan.anchors.length && !plan.anchors.some(key => exact.has(key))) return 'excluded';
  if (plan.codeFamily && !plan.shortCodes.some(key => exact.has(key))
    && [meta.name, meta.description, body].some(field => plan.codeFamily.test(field))) return 'excluded';
  if (plan.required.length) return required.size === plan.required.length ? 'direct' : 'excluded';
  if (plan.anchors.length || plan.subjects < 2) return 'direct';
  if (!covered.size) return 'excluded';
  if (covered.size === 1) return 'related';
  // Scope plus a generic modifier ("new ... in production") does not
  // establish the topic, even when both occur in several fields.
  if (plan.environment && covered.size < plan.subjects
    && [...covered].every(term => declaredEnvironments(term) || /^(?:new|old|current|latest|previous)$/u.test(term))) return 'related';
  return 'direct';
}

export function titleOnlyMatch(phrase, name, plan, coverage, bodyMatch) {
  const { named, covered } = coverage;
  if (!named.size || named.size !== covered.size || plan.subjects - covered.size < (bodyMatch ? 2 : 1)) return false;
  const normalize = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const title = normalize(name);
  return !!title && normalize(phrase).includes(title);
}

// Bound comparisons on large stores. A sibling can demote a match only
// if it addresses every one of its subjects and has more specific title
// evidence. Two candidates with complementary facts stay in play.
export function splitSiblings(rows, citations) {
  const leaders = rows.filter(row => row.coverage?.named.size && !row.frontmatter.sources?.length)
    .sort((a, b) => b.coverage.named.size - a.coverage.named.size || b.hit.score - a.hit.score).slice(0, 8);
  const subset = (a, b) => a.size < b.size && [...a].every(key => b.has(key));
  for (const row of rows) {
    const other = row.coverage;
    if (!other?.named.size || citations.has(row.hit.file)) continue;
    if (leaders.some(({ coverage }) => subset(other.named, coverage.named)
      && subset(other.covered, coverage.covered))) row.shadowed = true;
  }
}

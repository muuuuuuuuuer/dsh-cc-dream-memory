// Query-local vocabulary, never saved or shared across stores. A definition
// is a spelling hint, not evidence that another note answers the question.
import { mapNoteFiles } from './async-io.js';
import { declaredEnvironments, evaluateApplicability, memoryUseRules } from './memory-applicability.js';
import { memoryBodyLines } from './memory-body.js';
import { literalPattern } from './search-evidence.js';
import { scanSecrets } from './secrets.js';
import { RETRIEVAL_STOP_WORDS } from './retrieval-terms.js';

const TERM = String.raw`(?:\p{Script=Han}{2,16}|[a-zA-Z]{2,24}(?: [a-zA-Z]{1,24}){0,5})`;
const DEFINITION = new RegExp(`^(?:#{1,6} |[-*+] )?(${TERM}) *[（(](${TERM})[)）]`, 'u');
const initials = (full, short) => /^[A-Z]{2,6}$/u.test(short)
  && full.split(' ').map(word => word[0].toUpperCase()).join('') === short;

function* definitions({ meta, body }) {
  // Most notes contain neither a bilingual term nor an acronym. Don't
  // split their bodies or interpret every parenthesized aside as a label.
  const possible = text => /[（(]/u.test(text) && /[A-Z]{2}|\p{Script=Han}/u.test(text);
  if (!possible(meta.name) && !possible(meta.description) && !possible(body)) return;
  for (const { line, fenced } of memoryBodyLines([meta.name, meta.description, body].join('\n'))) {
    if (fenced || !/[（(]/u.test(line)) continue;
    const match = DEFINITION.exec(line.trim());
    if (!match) continue;
    const [, left, right] = match;
    const bilingual = /\p{Script=Han}/u.test(left) !== /\p{Script=Han}/u.test(right);
    if (!bilingual && !initials(left, right) && !initials(right, left)) continue;
    const a = left.toLowerCase(), b = right.toLowerCase();
    if (RETRIEVAL_STOP_WORDS.has(a) || RETRIEVAL_STOP_WORDS.has(b) || scanSecrets(line).matches.length) continue;
    yield [a, b];
  }
}

export async function projectVocabulary(loaded, query, sourceOk) {
  const { phrase, plan } = query;
  if (query.identifier || plan.constrained || phrase.length > 1600) return null;
  const relevant = new Set();
  const candidates = [];
  for (const row of loaded) {
    const pairs = [...definitions(row)];
    if (!pairs.length) continue;
    candidates.push({ row, pairs });
    for (const pair of pairs) {
      if (pair.some(term => phrase.includes(term) && literalPattern(term).test(phrase))) {
        for (const term of pair) relevant.add(term);
      }
    }
  }
  if (!relevant.size) return null;
  const declarations = await mapNoteFiles(candidates, async ({ row, pairs }) => {
    if (!pairs.some(pair => pair.some(term => relevant.has(term)))) return;
    const rules = memoryUseRules(row.body, row.frontmatter);
    if (evaluateApplicability(rules, { observedEnvironment: plan.environment }).verdict !== 'usable'
      || !await sourceOk(row.frontmatter)) return;
    return pairs;
  });
  const names = new Map();
  const remember = (source, other) => {
    if (relevant.has(source)) names.set(source, names.has(source) && names.get(source) !== other ? null : other);
  };
  for (const pairs of declarations) {
    for (const [a, b] of pairs) {
      remember(a, b);
      remember(b, a);
    }
  }
  let rest = phrase;
  const terms = [];
  const groups = new Set();
  for (const [source, other] of [...names].sort(([a], [b]) => b.length - a.length)) {
    // If two names use one abbreviation it is unsafe in either direction.
    if (!other || names.get(other) !== source) continue;
    // Resolve collisions before excluding scope-bearing terms. Otherwise
    // ignoring an alternative could make an ambiguous abbreviation unique.
    if (declaredEnvironments(source) || declaredEnvironments(other)) continue;
    const direct = literalPattern(source);
    if (!direct.test(rest)) continue;
    const alternative = literalPattern(other);
    // Treat the whole expression as one unit, including when both spellings
    // occur. Don't expand an expansion or count its fragments a second time.
    for (const pattern of [direct, alternative]) rest = rest.replace(new RegExp(pattern, 'gu'), ' ');
    // Preserve translations of the whole expression. Its individual
    // words inside a longer project name are not separate subjects.
    for (const group of query.groups) if (group.sources.has(source)) groups.add(group);
    terms.push({ key: 'g:' + source, matches: field =>
      direct.test(field.lower) ? 1 : alternative.test(field.lower) ? 0.85 : 0 });
    if (terms.length === 6) break;
  }
  return terms.length ? { rest, terms, groups } : null;
}

// One insertion, deletion, substitution or adjacent transposition. Never
// autocorrect an identifier, use a body word or promote this to evidence.
function oneEdit(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (a[i] === b[i]) i++;
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  if (b.length > a.length) return b.slice(i + 1) === a.slice(i);
  return a.slice(i + 1) === b.slice(i + 1)
    || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

export async function titleSuggestions(loaded, text, query, sourceOk) {
  if (query.identifier || query.plan.constrained || !/^[A-Za-z][a-z]{5,31}$/u.test(text)) return [];
  const possible = await mapNoteFiles(loaded, async row => {
    const words = row.meta.name.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    const near = words.filter(word => /^[a-z]{5,33}$/u.test(word) && oneEdit(query.phrase, word));
    if (!near.length || scanSecrets(row.meta.name).matches.length) return;
    const rules = memoryUseRules(row.body, row.frontmatter);
    if (evaluateApplicability(rules, { observedEnvironment: query.plan.environment }).verdict !== 'usable'
      || !await sourceOk(row.frontmatter)) return;
    return { row, near };
  });
  if (new Set(possible.flatMap(entry => entry.near)).size !== 1) return [];
  return possible.map(entry => entry.row);
}

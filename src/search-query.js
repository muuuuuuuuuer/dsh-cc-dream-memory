// Compile the question once, then match individual note fields without I/O.
import { aliasGroupsForQuery, boundaryBigrams } from './recall-aliases.js';
import { LATIN_WORD_CHAR } from './policy.js';
import { conceptMatches, evidencePlan, literalPattern } from './search-evidence.js';
import {
  hasRetrievalTerm, isIdentifierTerm, isSecondaryTerm, isStopTerm,
  lookupIdentifier, retrievalMatchStrength, retrievalTokens, stemWord,
} from './retrieval-terms.js';

const ZH_QUESTION_FILLER = /请问|请帮我|帮我查一下|帮我查|我想问|为什么|怎么样|怎么|如何|什么|多少|多久|哪个|哪些|哪里|哪儿|有没有|是不是|能不能|要不要|是否/gu;

// A file name's type prefix (`project_` in project_local_dev.md) says nothing about its subject.
const TYPE_WORDS = new Set(['user', 'feedback', 'project', 'reference', 'wiki']);

function queryKeys(text) {
  const raw = String(text ?? '').trim();
  const junk = boundaryBigrams(raw);
  const keys = [...retrievalTokens(raw)].filter((key) => !isSecondaryTerm(key) && !junk.has(key));
  if (!keys.length) return raw ? ['p:' + raw.toLowerCase()] : [];
  const coveredChars = new Set(keys.filter((key) => key.startsWith('c:')).flatMap((key) => [...key.slice(2)]));
  const terms = keys.filter((key) => !(key.startsWith('u:') && coveredChars.has(key.slice(2))));
  const meaningful = terms.filter((key) => !isStopTerm(key));
  const ranked = (meaningful.length ? meaningful : terms).sort((a, b) => Number(isIdentifierTerm(b)) - Number(isIdentifierTerm(a)));
  return ranked.length <= 24 ? ranked : [...ranked.slice(0, 16), ...ranked.slice(-8)];
}

export function searchTokens(text) {
  return [...new Set(queryKeys(text).map((key) => key.slice(2)))];
}

function termMatcher(key) {
  const value = key.slice(2);
  // The Chinese and hyphenated preproduction spellings contain the
  // production word. Match it only outside that compound, in either language.
  if (/^(?:生产|生產|发布|發佈|线上|線上)$/u.test(value)) {
    const pattern = new RegExp('(?<![预預非])' + value, 'u');
    return field => pattern.test(field.lower) ? 1 : 0;
  }
  if (key.startsWith('p:')) {
    const literal = literalPattern(value);
    const pattern = /^[a-z]+(?:[ -][a-z]+){1,2}$/u.test(value)
      ? new RegExp(literal.source.replace(value, value.replace(/[ -]/gu, '[- ]?')), 'u') : literal;
    return field => pattern.test(field.lower) ? 1 : 0;
  }
  if (isIdentifierTerm(key)) {
    return (field) => {
      const normalized = key.startsWith('i:') ? field.lower.replace(/[_-]/gu, '') : field.lower.replaceAll('\\', '/');
      if (!normalized.includes(value)) return 0;
      field.tokens ??= retrievalTokens(field.raw);
      return hasRetrievalTerm(field.tokens, key) ? 1 : 0;
    };
  }
  if (key.startsWith('w:') || key.startsWith('s:')) {
    // value consists exclusively of tokenizer word characters.
    const compound = /^(?:production|prod|release)$/u.test(value) ? new RegExp('(?:pre|non)[- ]' + value + '\\b', 'u') : null;
    const prefix = compound ? '(?<!(?:pre|non)[- ])' : '';
    const word = new RegExp(prefix + '(?<!' + LATIN_WORD_CHAR + ')' + value + '(?!' + LATIN_WORD_CHAR + ')', 'u');
    const stem = key.startsWith('w:') ? stemWord(value) : '';
    return (field) => {
      if (field.lower.includes(value) && word.test(field.lower)) return 1;
      if (compound?.test(field.lower)) return 0;
      if (!key.startsWith('w:')) return 0;
      // Only compute full retrievalTokens lazily when a decomposed sub-word or stem could exist.
      if (!field.lower.includes(value) && (!stem || !field.lower.includes(stem.slice(0, 3)))) return 0;
      field.tokens ??= retrievalTokens(field.raw);
      return retrievalMatchStrength(field.tokens, key);
    };
  }
  return (field) => (field.lower.includes(value) ? 1 : 0);
}

export function prepareSearchQuery(text, { aliases = true, tokens, concepts, vocabulary } = {}) {
  const original = String(text ?? '').trim();
  const raw = vocabulary?.rest.trim() ?? original;
  const phrase = original.toLowerCase();
  let keys = queryKeys(raw);
  // A pasted filename, error code or symbol is a lookup in its own right.
  // Scattered pieces of a different identifier cannot satisfy it.
  const identifier = !vocabulary && lookupIdentifier(raw, keys);
  const dictionary = aliases && !identifier ? aliasGroupsForQuery(raw) : [];
  if (identifier) keys = [identifier];
  else {
    // Known phrases are indivisible. "out of memory" cannot supply an
    // independent match for "memory", nor 预生产 for 生产.
    const phrases = new Set(dictionary.flatMap(group => [...group.sources])
      .filter(source => source.includes(' ') || /^(?:预(?:生产|发布)|預(?:生產|發佈)|pre-(?:production|release))$/u.test(source)));
    let topic = raw.replace(ZH_QUESTION_FILLER, ' ').trim();
    if (phrases.size || vocabulary) {
      for (const source of phrases) topic = topic.replace(new RegExp(literalPattern(source), 'giu'), ' ');
      const remaining = /[\p{L}\p{N}]/u.test(topic) ? queryKeys(topic).filter(key => !isStopTerm(key)) : [];
      keys = [...remaining, ...[...phrases].map(source => 'p:' + source)];
    } else if (topic && topic !== raw && /[\p{L}\p{N}]/u.test(topic)) keys = queryKeys(topic);
    // Cutting question fillers can strand one Han character. Retain a
    // deliberately separated single-character term, but not a newly orphaned one.
    if (keys.length > 1 && keys.some(key => key.startsWith('u:'))) {
      const isolated = new Set(original.match(/(?<!\p{Script=Han})\p{Script=Han}(?!\p{Script=Han})/gu) ?? []);
      const filtered = keys.filter(key => !key.startsWith('u:') || isolated.has(key.slice(2)));
      if (filtered.length) keys = filtered;
    }
    if (tokens) keys = [...new Set([...keys, ...tokens.flatMap(queryKeys)])];
  }
  const aliasMatcher = alias => {
    const prefix = /\p{Script=Han}/u.test(alias) ? 'c:' : alias.includes(' ') ? 'p:' : alias.includes('-') ? 'x:' : 'w:';
    return termMatcher(prefix + alias);
  };
  // An agent can reformulate its query. Keep the bilingual bridge without
  // broadening its chosen terms to other words in the same language.
  const groups = dictionary.map(({ aliases: all, cross, sources }) => {
    const translated = [...cross].map(aliasMatcher);
    return Object.assign(aliases === 'cross' ? [...translated] : [...all].map(aliasMatcher),
      { cross: translated, crossOnly: aliases === 'cross', sources });
  }).filter(group => group.length);
  const terms = keys.map(key => ({ key, matches: termMatcher(key) }));
  if (vocabulary) {
    terms.push(...vocabulary.terms);
    groups.push(...vocabulary.groups);
  }
  const plan = evidencePlan(original, terms.map(term => term.key), groups, concepts);
  return { phrase, identifier: Boolean(identifier), keys: terms, groups, plan };
}

export function fieldMatches(value, query, { ignoreTypeWords = false } = {}) {
  const raw = String(value ?? '');
  if (raw === '') return { exact: [], soft: [], concepts: [], crossConcepts: [], required: [], phrase: false };
  const lower = raw.toLowerCase();
  const field = { raw, lower };
  const exact = [];
  const soft = [];
  for (const term of query.keys) {
    if (ignoreTypeWords && /^[wdm]:/u.test(term.key) && TYPE_WORDS.has(term.key.slice(2))) continue;
    const strength = term.matches(field);
    if (strength >= 1) exact.push(term.key);
    else if (strength > 0) soft.push({ key: term.key, strength });
  }
  const concepts = [];
  const crossConcepts = [];
  for (const [i, aliases] of query.groups.entries()) {
    // Plural and inflected forms of an alias count, as they do for recall ranking.
    if (!aliases.some(matches => matches(field) > 0)) continue;
    concepts.push(i);
    if (aliases.crossOnly || aliases.cross.some(matches => matches(field) > 0)) crossConcepts.push(i);
  }
  return {
    exact,
    soft,
    concepts,
    crossConcepts,
    required: conceptMatches(lower, query.plan.required),
    phrase: exact.length > 0 && query.phrase.length >= 2 && lower.includes(query.phrase),
  };
}

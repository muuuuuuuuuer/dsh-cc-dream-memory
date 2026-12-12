/** Lexical ranking and evidence snippets for explicit memory search. */
import { aliasGroupsForQuery, boundaryBigrams } from './recall-aliases.js';
import { LATIN_WORD_CHAR } from './policy.js';
import {
  hasRetrievalTerm,
  isIdentifierTerm,
  isSecondaryTerm,
  isStopTerm,
  lookupIdentifier,
  retrievalMatchStrength,
  retrievalTermOffset,
  retrievalTokens,
  stemWord,
} from './retrieval-terms.js';

const RECENCY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const RARE_CODE_RE = /^(?:[xi]:|w:(?:[a-z][a-z0-9]*[-_][a-z0-9_-]+|\d{3,}|e[a-z]{4,})$)/u;
const ZH_QUESTION_FILLER = /请问|请帮我|帮我查一下|帮我查|我想问|为什么|怎么样|怎么|如何|什么|多少|多久|哪个|哪些|哪里|哪儿|有没有|是不是|能不能|要不要|是否/gu;
const CAVEAT_RE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*)?(?:Applies when|How to apply|How to verify|Verify(?: with)?|Exception|Caveat|适用条件|何时适用|如何应用|如何验证|核实方式|例外|注意事项)\s*(?:\*\*)?[:：]/iu;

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

/** Unprefixed query tokens used by the store's inspection helpers. */
export function searchTokens(text) {
  return [...new Set(queryKeys(text).map((key) => key.slice(2)))];
}

function termMatcher(key) {
  const value = key.slice(2);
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
    const word = new RegExp(`(?<!${LATIN_WORD_CHAR})${value}(?!${LATIN_WORD_CHAR})`, 'u');
    const stem = key.startsWith('w:') ? stemWord(value) : '';
    return (field) => {
      if (field.lower.includes(value) && word.test(field.lower)) return 1;
      if (!key.startsWith('w:')) return 0;
      // Only compute full retrievalTokens lazily when a decomposed sub-word or stem could exist.
      if (!field.lower.includes(value) && (!stem || !field.lower.includes(stem.slice(0, 3)))) return 0;
      field.tokens ??= retrievalTokens(field.raw);
      return retrievalMatchStrength(field.tokens, key);
    };
  }
  return (field) => (field.lower.includes(value) ? 1 : 0);
}

export function prepareSearchQuery(text, { aliases = true, tokens } = {}) {
  const raw = String(text ?? '').trim();
  const phrase = raw.toLowerCase();
  let keys = queryKeys(raw);
  // A pasted filename, error code or symbol is a lookup in its own right.
  // Scattered pieces of a different identifier cannot satisfy it.
  const identifier = lookupIdentifier(raw, keys);
  if (identifier) keys = [identifier];
  else {
    const topic = raw.replace(ZH_QUESTION_FILLER, ' ').trim();
    if (aliases !== 'cross' && topic && topic !== raw && /[\p{L}\p{N}]/u.test(topic)) keys = queryKeys(topic);
    if (tokens) keys = [...new Set([...keys, ...tokens.flatMap(queryKeys)])];
  }
  const aliasMatcher = (alias) => termMatcher((/\p{Script=Han}/u.test(alias) ? 'c:' : alias.includes('-') ? 'x:' : 'w:') + alias);
  // An agent can reformulate its query. Keep the bilingual bridge without
  // broadening its chosen terms to other words in the same language.
  const groups = (aliases && !identifier ? aliasGroupsForQuery(raw) : []).map(({ aliases: all, cross }) => {
    const translated = [...cross].map(aliasMatcher);
    return Object.assign(aliases === 'cross' ? [...translated] : [...all].map(aliasMatcher), { cross: translated });
  }).filter(group => group.length);
  return { phrase, identifier: Boolean(identifier), keys: keys.map((key) => ({ key, matches: termMatcher(key) })), groups };
}

function fieldMatches(value, query, { ignoreTypeWords = false } = {}) {
  const raw = String(value ?? '');
  if (raw === '') return { exact: [], soft: [], concepts: [], crossConcepts: [], phrase: false };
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
    if (aliases.some((matches) => matches(field) > 0)) concepts.push(i);
    if (aliases.cross?.some((matches) => matches(field) > 0)) crossConcepts.push(i);
  }
  return {
    exact,
    soft,
    concepts,
    crossConcepts,
    phrase: exact.length > 0 && query.phrase.length >= 2 && lower.includes(query.phrase),
  };
}

/**
 * Compute corpus-level IDF weights for a prepared query across candidate texts.
 * Rare identifiers and low-DF terms receive higher weight than ubiquitous words.
 */
export function buildSearchIdf(docs, query) {
  const total = Array.isArray(docs) ? docs.length : 0;
  if (total <= 1 || !query?.keys?.length) return null;
  const df = new Map();
  const conceptDf = new Map();
  for (const doc of docs) {
    const raw = typeof doc === 'string' ? doc : String(doc?.text ?? '');
    const field = { raw, lower: raw.toLowerCase() };
    for (const term of query.keys) {
      if (term.matches(field) > 0) df.set(term.key, (df.get(term.key) ?? 0) + 1);
    }
    for (const [i, aliases] of query.groups.entries()) {
      if (aliases.some((matches) => matches(field) > 0)) conceptDf.set(i, (conceptDf.get(i) ?? 0) + 1);
    }
  }
  // Normalize by max single-document IDF so scores stay scale-invariant and
  // comparable across project and user stores of different sizes.
  const maxIdf = Math.log((total + 1) / 1.5) + 1;
  const termWeight = (key) => {
    const freq = df.get(key) ?? 0;
    const base = (Math.log((total + 1) / (freq + 0.5)) + 1) / maxIdf;
    return RARE_CODE_RE.test(key) ? base * 1.4 : base;
  };
  const conceptWeight = (index) => {
    const freq = conceptDf.get(index) ?? 0;
    return (Math.log((total + 1) / (freq + 0.5)) + 1) / maxIdf;
  };
  return { termWeight, conceptWeight, total, df };
}

function evidenceScore(text, query, idf = null) {
  const match = fieldMatches(text, query);
  let score = 0;
  for (const key of match.exact) {
    const w = idf ? idf.termWeight(key) : 1;
    score += (isIdentifierTerm(key) ? 3 : 2) * w;
  }
  for (const { key, strength } of match.soft) {
    const w = idf ? idf.termWeight(key) : 1;
    score += 1.2 * strength * w;
  }
  for (const c of match.concepts) {
    score += idf ? idf.conceptWeight(c) : 1;
  }
  if (match.phrase) score += 2;
  return score;
}

export function buildSearchSnippets(body, tokens, phrase, maxLength = 240) {
  return searchSnippets(body, prepareSearchQuery(phrase, { tokens }), maxLength);
}

/** Pick the strongest two lines, centering a bounded excerpt on matching text. */
export function searchSnippets(body, query, maxLength, idf = null) {
  if (maxLength < 1) return [];
  const rawLines = String(body ?? '').split(/\r\n?|\n/u).map((line) => line.trim());
  const lines = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const trimmed = rawLines[idx];
    if (!trimmed) continue;
    const wholeScore = evidenceScore(trimmed, query, idf);
    if (!wholeScore) continue;
    let best = { score: wholeScore, text: trimmed, idx };
    if (trimmed.length > maxLength) {
      best = { score: 0, text: '', idx };
      const width = Math.max(1, maxLength - 2);
      const step = Math.max(1, Math.floor(width / 2));
      for (let start = 0; start < trimmed.length; start += step) {
        const chunk = trimmed.slice(start, start + width);
        // A clipping edge must not turn the end of "transport" into "port".
        const context = trimmed.slice(Math.max(0, start - 1), start + width + 1);
        const value = Math.min(evidenceScore(chunk, query, idf), evidenceScore(context, query, idf));
        if (value > best.score) best = { score: value, text: (start ? '…' : '') + chunk + (start + width < trimmed.length ? '…' : ''), idx };
        if (value >= wholeScore || start + width >= trimmed.length) break;
      }
      if (!best.score) {
        // A single matched identifier can itself exceed the excerpt budget.
        const matched = fieldMatches(trimmed, query);
        const keys = [...matched.exact, ...matched.soft.map(({ key }) => key)];
        const offsets = keys.map((key) => retrievalTermOffset(trimmed, key)).filter((offset) => offset >= 0);
        if (offsets.length) {
          const start = Math.min(...offsets);
          best = { score: wholeScore, text: (start ? '…' : '') + trimmed.slice(start, start + width) + '…', idx };
        }
      }
    } else {
      // Preserve an immediately following Caveat / Applies when line if it fits.
      const next = rawLines[idx + 1] ?? '';
      if (next && CAVEAT_RE.test(next) && trimmed.length + 1 + next.length <= maxLength) {
        best.text = `${trimmed} ${next}`;
      }
    }
    if (best.score > 0) lines.push(best);
  }
  return lines.sort((a, b) => b.score - a.score).slice(0, 2).map(({ text }) => text.slice(0, maxLength));
}

/** Bonus when multiple distinct query terms/concepts co-occur on the same body line. */
function bodyCooccurrenceBonus(body, query, idf) {
  if ((query.keys.length + query.groups.length) < 2) return 0;
  let bestLineDistinct = 0;
  let bestLineScore = 0;
  for (const line of String(body ?? '').split(/\r\n?|\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = fieldMatches(trimmed, query);
    const distinct = m.exact.length + m.soft.length + m.concepts.length;
    if (distinct >= 2 && distinct >= bestLineDistinct) {
      const lineWeight = m.exact.reduce((s, k) => s + (idf ? idf.termWeight(k) : 1), 0)
        + m.soft.reduce((s, { key, strength }) => s + strength * (idf ? idf.termWeight(key) : 1), 0)
        + m.concepts.reduce((s, c) => s + 0.8 * (idf ? idf.conceptWeight(c) : 1), 0);
      if (distinct > bestLineDistinct || lineWeight > bestLineScore) {
        bestLineDistinct = distinct;
        bestLineScore = lineWeight;
      }
    }
  }
  return bestLineDistinct >= 2 ? Math.min(8, bestLineScore * 0.6) : 0;
}

/** Scores are comparable across project and user stores, which are searched separately. */
export function scoreSearchEntry({
  meta,
  body,
  tokens,
  phrase,
  query = prepareSearchQuery(phrase, { tokens }),
  idf = null,
  avgBodyLen = 0,
  now = Date.now(),
  maxSnippetLength = 240,
  includeSnippets = true,
}) {
  const filename = String(meta.file ?? '');
  const sourcesText = Array.isArray(meta.sources) && meta.sources.length > 0 ? meta.sources.join('\n') : '';
  const categoryText = typeof meta.category === 'string' ? meta.category : '';
  // Gentle BM25-like body length normalization so concise direct notes are not
  // drowned out by verbose multi-page logs when corpus stats are available.
  const bodyLen = String(body ?? '').length;
  const bodyNorm = avgBodyLen > 0 && bodyLen > 0 ? 1 / (0.75 + 0.25 * (bodyLen / avgBodyLen)) : 1;
  // The third element marks the fields that name what a note is about.
  const fields = [
    [fieldMatches(meta.name, query), 5, true],
    [fieldMatches(meta.description, query), 3, true],
    [fieldMatches(body, query), 1 * bodyNorm],
    [fieldMatches(filename, query, { ignoreTypeWords: true }), 2, true],
    ...(sourcesText ? [[fieldMatches(sourcesText, query), 4]] : []),
    ...(categoryText ? [[fieldMatches(categoryText, query), 3, true]] : []),
  ];
  const exact = new Set();
  const soft = new Map();
  const concepts = new Set();
  let score = 0;
  for (const [matches, weight] of fields) {
    for (const term of matches.exact) {
      exact.add(term);
      const idfFactor = idf ? idf.termWeight(term) : 1;
      score += weight * (isIdentifierTerm(term) ? 3 : 1) * idfFactor;
    }
    for (const { key, strength } of matches.soft) {
      if (exact.has(key)) continue;
      if ((soft.get(key) ?? 0) < strength) soft.set(key, strength);
      const idfFactor = idf ? idf.termWeight(key) : 1;
      score += weight * strength * 0.65 * idfFactor;
    }
    for (const concept of matches.concepts) {
      concepts.add(concept);
      const idfFactor = idf ? idf.conceptWeight(concept) : 1;
      score += weight * 0.45 * idfFactor;
    }
  }
  // Remove any soft hit that was already matched exactly in another field.
  for (const key of exact) soft.delete(key);
  // Alias groups and single-word stems are broad. Require either an exact hit,
  // two independent concepts/stems, or a single stem on a single-term query.
  const hasStrongSoft = soft.size >= 2 || (soft.size === 1 && (query.keys.length <= 1 || concepts.size >= 1));
  // A translation in the name or description is what the note is about: when
  // the question is in the other language, it is the only possible match.
  const translatedTitle = fields.some(([matches, , title]) => title && matches.crossConcepts.length > 0);
  if (!exact.size && !hasStrongSoft && concepts.size < 2 && !translatedTitle) return null;
  for (const term of exact) score += 2 * (idf ? idf.termWeight(term) : 1);
  for (const [term, strength] of soft) score += 1.2 * strength * (idf ? idf.termWeight(term) : 1);
  for (const concept of concepts) score += 1.6 * (idf ? idf.conceptWeight(concept) : 1);
  // Query coverage ratio bonus rewards notes covering more independent parts of the query.
  const querySize = Math.max(1, query.keys.length);
  const coveredKeys = exact.size + soft.size * 0.7;
  score += (coveredKeys / querySize) * 3;
  // Line-level co-occurrence bonus breaks ties between focused facts and scattered mentions.
  if ((exact.size + soft.size + concepts.size) >= 2) {
    score += bodyCooccurrenceBonus(body, query, idf);
  }
  if (fields.some(([matches]) => matches.phrase)) score += 2.5;
  if (filename.toLowerCase() === query.phrase) score += 10;
  const age = now - Date.parse(meta.modified);
  const recency = age >= 0 && age <= RECENCY_WINDOW_MS ? 0.5 : 0;
  return {
    file: meta.file, name: meta.name, description: meta.description, type: meta.type,
    modified: meta.modified, created: meta.created ?? '', via: meta.via ?? '',
    score: score + recency, recency,
    snippets: includeSnippets ? searchSnippets(body, query, maxSnippetLength, idf) : [],
  };
}

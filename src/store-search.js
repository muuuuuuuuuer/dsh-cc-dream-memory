import { wikiNoteSources } from './wiki-citations.js';
import { isWikiFile } from './store-format.js';
import {
  compareSearchHits, coveredSubjects, matchSupport, splitSiblings, titleOnlyMatch,
} from './search-evidence.js';
import { isIdentifierTerm, retrievalTermOffset } from './retrieval-terms.js';
import { fieldMatches, prepareSearchQuery } from './search-query.js';
export { prepareSearchQuery, searchTokens } from './search-query.js';

const RECENCY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const RARE_CODE_RE = /^(?:[xi]:|w:(?:[a-z][a-z0-9]*[-_][a-z0-9_-]+|\d{3,}|e[a-z]{4,})$)/u;
const CAVEAT_RE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*)?(?:Applies when|How to apply|How to verify|Verify(?: with)?|Exception|Caveat|适用条件|何时适用|如何应用|如何验证|核实方式|例外|注意事项)\s*(?:\*\*)?[:：]/iu;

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
  score += match.required.length * 3;
  return score;
}

export function buildSearchSnippets(body, tokens, phrase, maxLength = 240) {
  return searchSnippets(body, prepareSearchQuery(phrase, { tokens }), maxLength);
}

export function searchSnippets(body, query, maxLength, idf = null) {
  return searchExcerpts(body, query, maxLength, idf).map(row => row.text);
}

// Retain source offsets. Display snippets can contain an ellipsis or a
// heading shared by several sections and cannot be searched back reliably.
export function searchExcerpts(body, query, maxLength, idf = null) {
  if (maxLength < 1) return [];
  const rawLines = Array.from(String(body ?? '').matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu), match => ({
    text: match[0].trim(), offset: match.index + match[0].length - match[0].trimStart().length,
  }));
  const lines = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const { text: trimmed, offset } = rawLines[idx];
    if (!trimmed) continue;
    const wholeScore = evidenceScore(trimmed, query, idf);
    if (!wholeScore) continue;
    let best = { score: wholeScore, text: trimmed, offset };
    if (trimmed.length > maxLength) {
      best = { score: 0, text: '', offset };
      const width = Math.max(1, maxLength - 2);
      const step = Math.max(1, Math.floor(width / 2));
      for (let start = 0; start < trimmed.length; start += step) {
        const chunk = trimmed.slice(start, start + width);
        // A clipping edge must not turn the end of "transport" into "port".
        const context = trimmed.slice(Math.max(0, start - 1), start + width + 1);
        const value = Math.min(evidenceScore(chunk, query, idf), evidenceScore(context, query, idf));
        if (value > best.score) best = { score: value, text: (start ? '…' : '') + chunk + (start + width < trimmed.length ? '…' : ''), offset: offset + start };
        if (value >= wholeScore || start + width >= trimmed.length) break;
      }
      if (!best.score) {
        // A single matched identifier can itself exceed the excerpt budget.
        const matched = fieldMatches(trimmed, query);
        const keys = [...matched.exact, ...matched.soft.map(({ key }) => key)];
        const offsets = keys.map((key) => retrievalTermOffset(trimmed, key)).filter((offset) => offset >= 0);
        if (offsets.length) {
          const start = Math.min(...offsets);
          best = { score: wholeScore, text: (start ? '…' : '') + trimmed.slice(start, start + width) + '…', offset: offset + start };
        }
      }
    } else {
      // If the query matches a heading, keep the first fact in its own
      // section. Markdown often has a blank line after the heading.
      const isHeading = /^(?:#{1,6}\s|.*[:：]$)/u;
      let end = idx;
      if (isHeading.test(trimmed)) {
        const first = rawLines[idx + 1]?.text ? idx + 1 : idx + 2;
        const fact = rawLines[first]?.text;
        if (fact && !isHeading.test(fact) && trimmed.length + 1 + fact.length <= maxLength) {
          best.text += '\n' + fact;
          end = first;
        }
      }
      const next = rawLines[end + 1]?.text ?? '';
      if (next && CAVEAT_RE.test(next) && best.text.length + 1 + next.length <= maxLength) {
        best.text += ' ' + next;
      }
      const heading = rawLines[idx - 1]?.text;
      if (heading && isHeading.test(heading) && heading.length + best.text.length + 1 <= maxLength) {
        best.text = heading + '\n' + best.text;
      }
    }
    if (best.score > 0) lines.push(best);
  }
  return lines.sort((a, b) => b.score - a.score).slice(0, 2)
    .map(({ text, offset }) => ({ text: text.slice(0, maxLength), offset }));
}

// Bonus when multiple distinct query terms/concepts co-occur on the same body line.
function bodyCooccurrenceBonus(body, query, idf) {
  if ((query.keys.length + query.groups.length) < 2) return 0;
  let bestLineDistinct = 0;
  let bestLineScore = 0;
  for (const line of String(body ?? '').split(/\r\n?|\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = fieldMatches(trimmed, query);
    const distinct = m.exact.length + m.soft.length + m.concepts.length + m.required.length;
    if (distinct >= 2 && distinct >= bestLineDistinct) {
      const lineWeight = m.exact.reduce((s, k) => s + (idf ? idf.termWeight(k) : 1), 0)
        + m.soft.reduce((s, { key, strength }) => s + strength * (idf ? idf.termWeight(key) : 1), 0)
        + m.concepts.reduce((s, c) => s + 0.8 * (idf ? idf.conceptWeight(c) : 1), 0) + m.required.length;
      if (distinct > bestLineDistinct || lineWeight > bestLineScore) {
        bestLineDistinct = distinct;
        bestLineScore = lineWeight;
      }
    }
  }
  return bestLineDistinct >= 2 ? Math.min(8, bestLineScore * 0.6) : 0;
}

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
  currentOnly = false,
  collectCoverage = false,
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
  const required = new Set();
  let score = 0;
  for (const [matches, weight] of fields) {
    for (const i of matches.required) required.add(i);
    score += matches.required.length * weight;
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
  const plan = query.plan;
  const weakOnly = !exact.size && !hasStrongSoft && concepts.size < 2 && !translatedTitle && !required.size;
  // A lone translation buried in the body can guide a read, but must
  // never count as a direct result or satisfy a hard constraint.
  if (weakOnly && !(collectCoverage && fields[2][0].crossConcepts.length && !plan.constrained)) return null;
  const covered = coveredSubjects(plan, exact, soft.keys(), concepts);
  let support = currentOnly || plan.required.length
    ? matchSupport(plan, meta, exact, covered, required, body) : 'direct';
  if (support === 'excluded') return { support };
  if (weakOnly) support = 'pointer';
  const [bodyField] = fields[2];
  const bodyMatch = Boolean(bodyField.exact.length || bodyField.soft.length || bodyField.concepts.length);
  const natural = currentOnly && !plan.constrained && (plan.subjects > 1 || weakOnly);
  let coverage;
  if (collectCoverage && natural && support === 'direct' && !isWikiFile(filename)) {
    const [title] = fields[0];
    const named = coveredSubjects(plan, title.exact, title.soft.map(row => row.key), title.concepts);
    coverage = { named, covered };
    if (titleOnlyMatch(query.phrase, meta.name, plan, coverage, bodyMatch)) support = 'related';
  }
  for (const term of exact) score += 2 * (idf ? idf.termWeight(term) : 1);
  for (const [term, strength] of soft) score += 1.2 * strength * (idf ? idf.termWeight(term) : 1);
  // A translated title and the same word in the filename are one signal.
  // Keep field scores but award the document-level concept bonus just once.
  const credited = concepts.size ? coveredSubjects(plan, exact, soft.keys(), []) : null;
  for (const concept of concepts) {
    const subject = plan.aliases[concept];
    if (!credited.has(subject)) score += 1.6 * (idf ? idf.conceptWeight(concept) : 1);
    credited.add(subject);
  }
  // Query coverage ratio bonus rewards notes covering more independent parts of the query.
  const querySize = Math.max(1, query.keys.length);
  const coveredKeys = exact.size + soft.size * 0.7;
  score += (coveredKeys / querySize) * 3;
  // Line-level co-occurrence bonus breaks ties between focused facts and scattered mentions.
  if ((exact.size + soft.size + concepts.size + required.size) >= 2) {
    score += bodyCooccurrenceBonus(body, query, idf);
  }
  if (fields.some(([matches]) => matches.phrase)) score += 2.5;
  if (filename.toLowerCase() === query.phrase) score += 10;
  const age = now - Date.parse(meta.modified);
  const recency = age >= 0 && age <= RECENCY_WINDOW_MS ? 0.5 : 0;
  return {
    support,
    ...(coverage && { coverage }),
    ...(natural && { reviewGap: covered.size < plan.subjects }),
    ...(support === 'related' && { bodyMatch }),
    file: meta.file, name: meta.name, description: meta.description, type: meta.type,
    modified: meta.modified, created: meta.created ?? '', via: meta.via ?? '',
    score: score + recency, recency,
    snippets: includeSnippets ? searchSnippets(body, query, maxSnippetLength, idf) : [],
  };
}

// Score the authorized corpus before pagination. A partial match may still
// be useful to a linked guide or to an explicitly requested semantic review.
export function rankSearchEntries(loaded, searchQuery, { currentOnly, forReview, includeRelated, navigation, now }) {
  const idf = buildSearchIdf(loaded.map(({ meta, body }) => [
    meta.name, meta.description, meta.file, meta.category,
    ...(Array.isArray(meta.sources) ? meta.sources : []), body,
  ].filter(Boolean).join('\n')), searchQuery);
  const avgBodyLen = loaded.length > 0
    ? loaded.reduce((sum, { body }) => sum + body.length, 0) / loaded.length
    : 0;
  const rows = [];
  const citations = new Map();
  let insufficient = false;
  for (const { meta, frontmatter, body, revision } of loaded) {
    const result = scoreSearchEntry({ meta, body, query: searchQuery, idf, avgBodyLen, now, includeSnippets: false,
      currentOnly, collectCoverage: navigation });
    if (!result) continue;
    const { support, bodyMatch, reviewGap, coverage, ...hit } = result;
    if (support === 'excluded') { insufficient = true; continue; }
    if (forReview) Object.assign(hit, { revision, reviewGap });
    rows.push({ hit, frontmatter, body, coverage, bodyMatch, support });
    if (support === 'direct') {
      for (const source of wikiNoteSources(meta.cited)) if (!citations.has(source)) citations.set(source, meta.file);
    }
  }
  if (navigation) splitSiblings(rows, citations);
  const hits = rows.filter(row => !row.shadowed && row.support === 'direct');
  const related = rows.filter(row => row.shadowed || row.support !== 'direct');
  // A phrase fragment by itself cannot retrieve a note. It can still
  // corroborate a source explicitly cited by a matching guide. Score those
  // few files with the original literal terms, preserving all hard gates.
  if (citations.size && !searchQuery.plan.constrained
    && searchQuery.keys.some(term => /^p:(?!pre )[a-z]+ /u.test(term.key))) {
    const matched = new Set(rows.map(row => row.hit.file));
    const parts = prepareSearchQuery(searchQuery.phrase, { aliases: false });
    for (const { meta, frontmatter, body, revision } of loaded) {
      if (matched.has(meta.file) || !citations.has(meta.file)) continue;
      const result = scoreSearchEntry({ meta, body, query: parts, currentOnly, now, includeSnippets: false, idf, avgBodyLen });
      if (!result || result.support === 'excluded') continue;
      const { support, bodyMatch, reviewGap, ...hit } = result;
      if (forReview) Object.assign(hit, { revision, reviewGap });
      related.push({ hit, frontmatter, body, parts });
    }
  }
  // One hop only. The candidate has already passed type, visibility and
  // version checks. Links cannot override a scope, concept or identifier.
  // A guide and its source can each contain only part of the query. Let
  // them through together if both have body evidence, never just an index cue.
  const pairs = new Set();
  if (!hits.length) {
    const present = new Set(related.filter(row => row.bodyMatch).map(row => row.hit.file));
    for (const { hit, frontmatter, bodyMatch } of related) {
      if (!bodyMatch || !isWikiFile(hit.file)) continue;
      for (const source of wikiNoteSources(frontmatter.cited)) {
        if (source === hit.file || !present.has(source)) continue;
        pairs.add(hit.file);
        pairs.add(source);
      }
    }
  }
  const showWeak = forReview || (includeRelated && !hits.length && !pairs.size);
  for (const row of related) {
    const citedBy = row.support !== 'pointer' && citations.get(row.hit.file);
    if (citedBy) hits.push({ ...row, hit: { ...row.hit, citedBy } });
    else if (pairs.has(row.hit.file)) hits.push(row);
    else if (showWeak) hits.push({ ...row, hit: { ...row.hit, weak: true } });
  }
  hits.sort((a, b) => compareSearchHits(a.hit, b.hit) || a.hit.file.localeCompare(b.hit.file));
  const siblings = new Set(related.filter(row => row.shadowed).map(row => row.hit.file));
  return { hits, idf, siblings, insufficient: insufficient || related.length > 0 };
}

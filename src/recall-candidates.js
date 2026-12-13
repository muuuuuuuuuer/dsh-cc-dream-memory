/** Query ranking, matching passages and the bounded candidate list. No agent or model calls. */

import { MEMORY_CAVEAT_RE as CAVEAT_LINE } from './memory-body.js';
import { tokenize } from './policy.js';
import {
  hasRetrievalTerm, isIdentifierTerm, isSecondaryTerm, isStopTerm, lookupIdentifier,
  retrievalMatchStrength, retrievalTermOffset, retrievalTokens,
} from './retrieval-terms.js';
import { expandQueryTerms } from './recall-aliases.js';
import { scanSecrets } from './secrets.js';
import { wikiNoteSources } from './wiki-citations.js';
import { declaredEnvironments, environmentBits, environmentsIn, environmentConflict, environmentName } from './memory-applicability.js';

export const DEFAULT_MAX_CANDIDATES = 200;
export const MANIFEST_DESCRIPTION_CHARS = 160;
const MANIFEST_MIN_DESCRIPTION_CHARS = 96;
const MANIFEST_MAX_CHARS = 12_000;
const MATCH_MAX_CHARS = 96;
/** Inside a clipped body, this points the model at the full page. */
/**
 * Dedupe key of one memory version: scope + filename + version.
 *
 * Use the same metadata revision before and after selection. Including it
 * means a corrected version of the same file can be
 * recalled later in the same session while the old version stays deduplicated.
 *
 * @param {{project?:string,scope?:string,file?:string,revision?:string,modified?:string}} entry
 * @returns {string}
 */
export function recallKey(entry) {
  const file = String(entry?.file ?? '');
  return JSON.stringify([entry?.project ?? '', entry?.scope ?? 'project', file, entry?.revision ?? entry?.modified ?? '']);
}

/** What the selector sees and returns for one entry: user-layer files are prefixed so they never collide with a project file of the same name. */
export function refOf(entry) {
  return entry?.scope === 'user' ? `user/${entry.file}` : String(entry?.file ?? '');
}

export function clippedRecallKey(entry, match) {
  return JSON.stringify([recallKey(entry), match?.paragraphStart ?? null]);
}

export function bodyQueryTerms(terms) {
  return terms.filter((term) => !term.startsWith('u:') && !term.startsWith('s:') && !isSecondaryTerm(term) && !isStopTerm(term));
}

export function fastRecallCondition(query) {
  const queryTerms = new Set(bodyQueryTerms([...tokenize(query)]));
  const observed = declaredEnvironments(query);
  // A note limited to some environments waits until the task names one of them;
  // other conditions in its `Applies when:` line are matched by words.
  return ({ useRules }) => {
    const env = environmentBits(useRules?.env);
    if (env && (!observed || (observed & ~env))) return false;
    if (!useRules?.appliesWhen) return true;
    const terms = bodyQueryTerms([...tokenize(useRules.appliesWhen)]);
    return terms.length === 0 || terms.some((term) => queryTerms.has(term));
  };
}

const RARE_CODE_TOKEN_RE = /^w:(?:[a-z][a-z0-9]*[-_][a-z0-9_-]+|\d{3,}|e[a-z]{4,})$/u;

function metadataTerms(entry) {
  const file = String(entry.file ?? '');
  // The type prefix (`project_`) is on every note of that type and says nothing about its subject.
  const subject = file.replace(/^(?:user|feedback|project|reference|wiki)_/iu, '');
  const sources = Array.isArray(entry.sources) && entry.sources.length > 0 ? entry.sources.join('\n') : '';
  const category = typeof entry.category === 'string' ? entry.category : '';
  const terms = retrievalTokens(`${entry.name ?? ''}\n${entry.description ?? ''}\n${subject}\n${subject.replace(/[_-]+/gu, ' ')}\n${category}\n${sources}`);
  if (file) {
    terms.add('x:' + file.toLowerCase());
    // A lookup by the whole file stem (project_local_dev) still names this note.
    for (const term of fileIdentityTerms(file)) terms.add(term);
  }
  return terms;
}

// Ranking reads every note's file name on every query; the terms of a name never change.
const FILE_IDENTITY_CACHE = new Map();
function fileIdentityTerms(file) {
  let terms = FILE_IDENTITY_CACHE.get(file);
  if (!terms) {
    if (FILE_IDENTITY_CACHE.size >= 10_000) FILE_IDENTITY_CACHE.clear();
    terms = [...retrievalTokens(file)].filter(isIdentifierTerm);
    FILE_IDENTITY_CACHE.set(file, terms);
  }
  return terms;
}

/** Only query terms need document frequencies. */
function buildTermIdf(entries, wanted, metaCache = null) {
  const list = Array.isArray(entries) ? entries : [];
  const total = list.length;
  if (total <= 1) return null;
  const uniqueWanted = [...new Set(wanted)];
  const df = new Map();
  for (const entry of list) {
    const meta = metaCache?.get(entry) ?? metadataTerms(entry);
    for (const token of uniqueWanted) {
      if (retrievalMatchStrength(meta, token) > 0 || retrievalMatchStrength(entry.bodyTerms, token) > 0) {
        df.set(token, (df.get(token) ?? 0) + 1);
      }
    }
  }
  return (term) => {
    const freq = df.get(term) ?? 0;
    const idf = Math.log((total + 1) / (freq + 0.5)) + 1;
    const boost = RARE_CODE_TOKEN_RE.test(term) ? 1.6 : 1;
    return idf * boost;
  };
}

function termOverlap(terms, available, weight = 1, idf = null) {
  let score = 0;
  for (const term of terms) {
    const strength = retrievalMatchStrength(available, term);
    if (strength === 0) continue;
    const factor = (isIdentifierTerm(term) ? 2 : term.startsWith('u:') ? 0.25 : 1) * weight * strength;
    score += idf ? factor * idf(term) : factor;
  }
  return score;
}

/**
 * Score alias expansion per concept group (taking the max matching synonym per
 * concept rather than summing all synonyms) so one broad concept cannot flood
 * ranking with multiple hits in a noisy note.
 */
function conceptGroupOverlap(groups, available, weight = 0.55, idf = null) {
  let score = 0;
  for (const group of groups) {
    let best = 0;
    for (const term of group) {
      if (term.startsWith('u:') || term.startsWith('s:') || isSecondaryTerm(term) || isStopTerm(term)) continue;
      const strength = retrievalMatchStrength(available, term);
      if (strength === 0) continue;
      const value = (isIdentifierTerm(term) ? 2 : 1) * weight * strength * (idf ? idf(term) : 1);
      if (value > best) best = value;
    }
    score += best;
  }
  return score;
}

const POSIX_ERRNO_RE = /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EADDRINUSE|EADDRNOTAVAIL|EAI_AGAIN|ENOTFOUND|EPIPE|ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EMFILE|ENOSPC|EROFS|EEXIST|EBUSY|ENOTEMPTY)\b/gu;

/** Extract high-signal technical identifiers (hyphen-digit codes, UPPER_SNAKE constants, POSIX error codes). */
export function extractTechnicalIdentifiers(text) {
  const raw = String(text ?? '');
  const found = new Set();
  for (const match of raw.matchAll(/\b[a-z][a-z0-9]*[-_]\d+[a-z0-9-]*\b/giu)) found.add(match[0].toLowerCase());
  for (const match of raw.matchAll(/\b[A-Z][A-Z0-9]{1,}(?:_[A-Z0-9]{2,}){1,}\b/gu)) found.add(match[0].toLowerCase());
  for (const match of raw.matchAll(POSIX_ERRNO_RE)) found.add(match[0].toLowerCase());
  return [...found];
}

/** Map each cited source filename to the Wiki entries in `entries` that cite it. */
function wikiCitationParents(entries) {
  const parents = new Map();
  for (const entry of entries) {
    if (entry?.type !== 'wiki' || !Array.isArray(entry.cited)) continue;
    for (const file of wikiNoteSources(entry.cited)) {
      const key = `${entry.scope ?? 'project'}/${file}`;
      const set = parents.get(key) ?? new Set();
      set.add(entry);
      parents.set(key, set);
    }
  }
  return parents;
}

/** Find a uniquely discriminating local match for the selector fallback. */
export function literalCandidates(entries, query, shown, scope) {
  const { exact } = expandQueryTerms(query);
  const lookup = lookupIdentifier(query, exact);
  if (lookup) {
    const matches = entries.filter((entry) => hasRetrievalTerm(entry.bodyTerms, lookup) || hasRetrievalTerm(metadataTerms(entry), lookup));
    if (matches.length === 1) {
      const [entry] = matches;
      const match = matchExcerpt(entry, [lookup], shown, [], null, scope);
      if (match || (match === null && entry.file?.toLowerCase() === query.trim().toLowerCase())) {
        return { entry, match, tokenHit: true };
      }
    }
    if (matches.length < 2) return null;
    entries = matches;
  }
  const terms = bodyQueryTerms(exact).filter((term) => isIdentifierTerm(term) || term.startsWith('c:') || /^w:[a-z][a-z0-9_-]{2,}$/u.test(term));
  const ids = new Set(extractTechnicalIdentifiers(query));
  const metaCache = new Map(entries.map((entry) => [entry, metadataTerms(entry)]));
  const idf = buildTermIdf(entries, terms, metaCache);
  const pools = entries.map((entry) => ({ entry, terms: new Set([...(entry.bodyTerms ?? []), ...metaCache.get(entry)]) }));
  const parents = wikiCitationParents(entries);
  // Count effective document frequency: a Wiki page and its cited source note
  // form one citation family rather than two competing independent procedures.
  const counts = new Map(terms.map((term) => {
    const hitting = pools.filter((item) => hasRetrievalTerm(item.terms, term));
    const hittingEntries = new Set(hitting.map((item) => item.entry));
    const effective = hitting.filter(({ entry }) => {
      const wikiSet = parents.get(`${entry.scope ?? 'project'}/${entry.file}`);
      return !(wikiSet && [...wikiSet].some((wiki) => hittingEntries.has(wiki)));
    }).length;
    return [term, effective];
  }));
  const ranked = pools.flatMap(({ entry, terms: available }) => {
    const match = matchExcerpt(entry, terms, shown, [], idf, scope);
    if (!match) return [];
    const factText = entry.facts?.find((fact) => fact.line === match.line)?.text ?? match.excerpt;
    const passage = retrievalTokens(factText);
    const local = terms.filter((term) => hasRetrievalTerm(passage, term) && hasRetrievalTerm(available, term) && counts.get(term) === 1);
    const words = local.filter((term) => term.startsWith('w:'));
    const cjk = local.filter((term) => term.startsWith('c:'));
    const uniqueSymbols = local.filter((term) => isIdentifierTerm(term) && (term.startsWith('i:') || /[./#+\d]/u.test(term.slice(2))));
    const identifiers = [
      ...new Set([
        ...extractTechnicalIdentifiers(`${factText}\n${match.excerpt}`).filter((id) => ids.has(id)),
        ...uniqueSymbols.map((term) => term.slice(2)),
      ]),
    ];
    const tokenHit = identifiers.length > 0;
    // Require several exact terms or a compound identifier to avoid attaching an overview for a generic query.
    const independent = cjk.some((a, i) => cjk.slice(i + 1).some((b) => !a.slice(2).includes(b[2]) && !a.slice(2).includes(b[3])));
    const score = (tokenHit ? 10 : 0) + words.length * 2 + cjk.length;
    return tokenHit || words.length >= 3 || independent ? [{ entry, match, score, tokenHit, identifiers }] : [];
  }).sort((a, b) => b.score - a.score);
  const leader = ranked[0];
  if (!leader) return null;
  const rivals = ranked.slice(1).filter((item) => item.score === leader.score
    || item.identifiers.some((id) => leader.identifiers.includes(id)));
  if (rivals.length === 0) return leader;
  // A shared identifier can distinguish a documented Wiki/source family, but
  // overlapping generic terms cannot resolve an independent procedure.
  const competing = [leader, ...rivals];
  return competing.find(({ entry }) => entry.type === 'wiki' && competing.every((item) =>
    item.entry === entry || (item.entry.scope === entry.scope && wikiNoteSources(entry.cited).includes(item.entry.file)))) ?? null;
}

/** Share of a ranking score a note keeps when it covers none of the question's other concepts. */
const COVERAGE_FLOOR = 0.5;
/** How far below its linked page a lifted note stays. */
const LINK_GAP = 1e-6;

/** Resolve one `[[target]]` link against entries in the same storage scope. */
function resolvePoolLink(target, byScopeFile, scope) {
  const stem = String(target ?? '').trim().replace(/\.md$/iu, '');
  if (!stem) return null;
  return byScopeFile.get(`${scope}/${stem}.md`) ?? byScopeFile.get(`${scope}/wiki_${stem}.md`) ?? null;
}

/** Rank the strongest field first, using the other field, fact co-occurrence, and 1-hop Wiki graph links as corroboration. */
export function rankForQuery(entries, query) {
  const { exact: wanted, groups, units: aliasUnits } = expandQueryTerms(query);
  const bodyWanted = bodyQueryTerms(wanted);
  // The concepts of the question: each word with its aliases, or a remaining term alone.
  const units = aliasUnits.map((unit) => bodyQueryTerms([...unit])).filter((unit) => unit.length > 0);
  for (const term of bodyWanted) if (!units.some((unit) => unit.includes(term))) units.push([term]);
  const metaWanted = bodyWanted.length ? bodyWanted : wanted.filter((t) => !isSecondaryTerm(t));
  const groupTokens = groups.flatMap((g) => bodyQueryTerms(g));
  const metaCache = new Map(entries.map((entry) => [entry, metadataTerms(entry)]));
  const idf = buildTermIdf(entries, [...metaWanted, ...groupTokens], metaCache);
  const avgBodyTerms = entries.length > 0
    ? entries.reduce((sum, entry) => sum + (entry.bodyTerms?.size ?? 0), 0) / entries.length
    : 0;
  const directScores = new Map(entries.map((entry) => {
    const meta = metaCache.get(entry);
    const metadata = termOverlap(metaWanted, meta, 1, idf) + conceptGroupOverlap(groups, meta, 0.55, idf);
    const rawBody = termOverlap(bodyWanted, entry.bodyTerms, 1, idf) + conceptGroupOverlap(groups, entry.bodyTerms, 0.55, idf);
    const bodySize = entry.bodyTerms?.size ?? 0;
    const bodyNorm = avgBodyTerms > 0 && bodySize > 0 ? 1 / (0.8 + 0.2 * (bodySize / avgBodyTerms)) : 1;
    const body = rawBody * bodyNorm;
    let base = Math.max(metadata, body) + 0.25 * Math.min(metadata, body);
    // Reward single-fact co-occurrence when a note brings multiple query terms together on one line.
    if (base > 0 && (bodyWanted.length + groups.length) >= 2 && Array.isArray(entry.facts) && entry.facts.length > 0) {
      let bestLineHits = 0;
      for (const fact of entry.facts) {
        const ft = retrievalTokens(fact.text);
        let hits = 0;
        for (const term of bodyWanted) if (retrievalMatchStrength(ft, term) > 0) hits += 1;
        for (const group of groups) {
          if (group.some((term) => !isSecondaryTerm(term) && !isStopTerm(term) && retrievalMatchStrength(ft, term) > 0)) hits += 1;
        }
        if (hits > bestLineHits) bestLineHits = hits;
      }
      if (bestLineHits >= 2) base += Math.min(2.5, bestLineHits * 0.45);
    }
    // A note that answers more of the question's concepts outranks one that
    // repeats a single rare term.
    if (base > 0 && units.length > 1) {
      const covered = units.filter((unit) => unit.some((term) =>
        retrievalMatchStrength(meta, term) > 0 || retrievalMatchStrength(entry.bodyTerms, term) > 0)).length;
      base *= COVERAGE_FLOOR + (1 - COVERAGE_FLOOR) * (covered / units.length);
    }
    return [entry, base];
  }));

  // 1-hop Wiki <-> cited/linked note graph boost: keep Wiki handbooks and their
  // supporting direct notes visible together in the selector manifest without
  // letting a graph neighbor outrank a direct lexical match.
  const scores = new Map(directScores);
  const byScopeFile = new Map(entries.map((entry) => [`${entry.scope ?? 'project'}/${entry.file}`, entry]));
  for (const entry of entries) {
    if (entry.type !== 'wiki') continue;
    const scope = entry.scope ?? 'project';
    const wikiDirect = directScores.get(entry) ?? 0;
    const neighbors = new Set();
    for (const file of wikiNoteSources(entry.cited)) {
      const target = byScopeFile.get(`${scope}/${file}`);
      if (target && target !== entry) neighbors.add(target);
    }
    for (const rawLink of entry.wikiLinks ?? []) {
      const target = resolvePoolLink(rawLink, byScopeFile, scope);
      if (target && target !== entry) neighbors.add(target);
    }
    // A link lifts the weaker side of a page-note pair to just below the
    // stronger side, never past it: the pair stays together, and neither can
    // outrank a note that matches the question better than both.
    for (const neighbor of neighbors) {
      const neighborDirect = directScores.get(neighbor) ?? 0;
      if (wikiDirect > neighborDirect) {
        scores.set(neighbor, Math.max(scores.get(neighbor) ?? 0, Math.min(neighborDirect + 0.25 * wikiDirect, wikiDirect - LINK_GAP)));
      }
      if (neighborDirect > wikiDirect) {
        scores.set(entry, Math.max(scores.get(entry) ?? 0, Math.min(wikiDirect + 0.30 * neighborDirect, neighborDirect - LINK_GAP)));
      }
    }
  }

  const zeroTiePriority = (entry) => (entry.type === 'wiki' ? (entry.hub === true ? 2 : 1) : 0);
  return entries.sort((a, b) => scores.get(b) - scores.get(a)
    || (scores.get(a) > 0 ? (b.outcomeWeight ?? 0) - (a.outcomeWeight ?? 0) : zeroTiePriority(b) - zeroTiePriority(a))
    || String(b.modified ?? '').localeCompare(String(a.modified ?? ''))
    || String(a.file ?? '').localeCompare(String(b.file ?? '')));
}

/** `null` allows metadata-only recall; `undefined` means every match was shown. */
export function matchExcerpt(entry, wanted, shown, expanded = [], idf = null, scope = 0, groups = []) {
  const facts = entry.facts ?? [];
  // The note's own fields say where it applies; its prose is not read for that.
  if (environmentName(scope) && environmentConflict(scope, environmentBits(entry.env))) return false;
  const aliasFlat = groups.length > 0 ? groups.flat() : expanded;
  const allTerms = termOverlap(wanted, entry.bodyTerms) > 0 ? wanted
    : termOverlap(aliasFlat, entry.bodyTerms) > 0 ? aliasFlat : [];
  if (allTerms.length === 0) return null;
  let score = 0;
  let best = -1;
  let hasSeenMatch = false;
  const factTokens = facts.map((fact) => retrievalTokens(fact.text));
  for (const [index, fact] of facts.entries()) {
    const exactScore = termOverlap(allTerms, factTokens[index], 1, idf);
    if (exactScore === 0) continue;
    const aliasBonus = groups.length > 0
      ? conceptGroupOverlap(groups, factTokens[index], 0.35, idf)
      : termOverlap(expanded, factTokens[index], 0.35, idf);
    const overlap = exactScore + aliasBonus;
    if (overlap <= score) continue;
    if (shown.has(clippedRecallKey(entry, fact))) {
      hasSeenMatch = true;
      continue;
    }
    score = overlap;
    best = index;
  }
  if (best < 0) return hasSeenMatch ? undefined : null;
  const match = entry.facts[best];
  // Find up to 2 complementary passages in the same note covering remaining query terms.
  const covered = new Set();
  const usedParagraphs = new Set([match.paragraphStart]);
  for (const [index, fact] of (entry.facts ?? []).entries()) {
    if (fact.paragraphStart === match.paragraphStart) {
      for (const token of factTokens[index]) covered.add(token);
    }
  }
  const extraMatches = [];
  let remaining = allTerms.filter((term) => retrievalMatchStrength(covered, term) === 0);
  while (extraMatches.length < 2 && remaining.length > 0) {
    let extraScore = 0;
    let extraBest = -1;
    for (const [index, fact] of (entry.facts ?? []).entries()) {
      if (usedParagraphs.has(fact.paragraphStart)) continue;
      if (shown.has(clippedRecallKey(entry, fact))) continue;
      const overlap = termOverlap(remaining, factTokens[index], 1, idf);
      if (overlap <= extraScore) continue;
      extraScore = overlap;
      extraBest = index;
    }
    if (extraBest < 0) break;
    const picked = entry.facts[extraBest];
    usedParagraphs.add(picked.paragraphStart);
    extraMatches.push({ line: picked.line, paragraphStart: picked.paragraphStart, heading: picked.heading });
    for (const [index, fact] of (entry.facts ?? []).entries()) {
      if (fact.paragraphStart === picked.paragraphStart) {
        for (const token of factTokens[index]) covered.add(token);
      }
    }
    remaining = allTerms.filter((term) => retrievalMatchStrength(covered, term) === 0);
  }
  const fact = match.text;
  const divider = fact.lastIndexOf(' » ');
  const heading = divider === -1 ? '' : fact.slice(0, divider + 3);
  const following = entry.facts[best + 1];
  const next = following?.line === match.line + 1 ? following.text : '';
  const caveat = next.startsWith(heading) ? next.slice(heading.length) : '';
  const condition = CAVEAT_LINE.test(caveat) ? caveat.slice(0, 54) : '';
  const limit = MATCH_MAX_CHARS - (condition ? condition.length + 1 : 0);
  let start = 0;
  if (fact.length > limit) {
    const matched = allTerms.filter((term) => retrievalMatchStrength(factTokens[best], term) > 0);
    const identifiers = matched.filter(isIdentifierTerm);
    const offsets = (identifiers.length ? identifiers : matched).map((term) => retrievalTermOffset(fact, term)).filter((offset) => offset >= 0);
    if (offsets.length) start = Math.max(0, Math.min(...offsets) - Math.floor(limit / 3));
  }
  const text = `${start ? '…' : ''}${fact.slice(start, start + limit - 2)}${start + limit - 2 < fact.length ? '…' : ''}`;
  return {
    line: match.line,
    paragraphStart: match.paragraphStart,
    heading: match.heading,
    excerpt: [text, condition].filter(Boolean).join(' ').replace(/\s+/gu, ' '),
    ...(extraMatches.length > 0 ? { extraMatches } : {}),
  };
}

export function manifestDescription(entry, limit) {
  const description = String(entry?.description ?? '').replace(/\s+/gu, ' ').trim();
  return scanSecrets(description).matches.length === 0 ? description.slice(0, limit) : '';
}

/** One line per offered file, within the candidate and prompt budgets. */
export function recallManifest(entries, { query = '', shown = new Set(), maxCandidates = DEFAULT_MAX_CANDIDATES, scope = environmentsIn(query) } = {}) {
  const lines = [];
  const files = new Map();
  const list = Array.isArray(entries) ? entries : [];
  const { exact, expanded, groups, matchedAliases } = expandQueryTerms(query);
  const wanted = bodyQueryTerms(exact);
  const lookup = lookupIdentifier(query, exact);
  const expandedBody = bodyQueryTerms(expanded);
  const groupTokens = groups.flatMap((g) => bodyQueryTerms(g));
  const metaCache = new Map(list.map((entry) => [entry, metadataTerms(entry)]));
  const idf = buildTermIdf(list, [...wanted, ...groupTokens, ...expandedBody], metaCache);
  const poolFilesByScope = new Set(list.map((entry) => `${entry.scope ?? 'project'}/${entry.file}`));
  let chars = 0;
  const shownFiles = new Set();
  const outOfScopeFiles = new Set();
  const unmatchedFiles = new Set();
  const omittedFiles = [];
  const cap = Math.max(1, maxCandidates);
  for (const entry of list) {
    if (shown.has(recallKey(entry))) {
      shownFiles.add(refOf(entry));
      continue;
    }
    if (lookup && entry.bodyTerms && !hasRetrievalTerm(entry.bodyTerms, lookup) && !hasRetrievalTerm(metaCache.get(entry), lookup)) {
      unmatchedFiles.add(refOf(entry));
      continue;
    }
    if (lines.length >= cap || chars >= MANIFEST_MAX_CHARS) {
      omittedFiles.push(refOf(entry));
      continue;
    }
    const match = matchExcerpt(entry, wanted, shown, expandedBody, idf, scope, groups);
    if (match === false) {
      outOfScopeFiles.add(refOf(entry));
      continue;
    }
    if (match === undefined || shown.has(clippedRecallKey(entry, match))) {
      shownFiles.add(refOf(entry));
      continue;
    }
    const hint = match ? ` | match: ${JSON.stringify(match.excerpt)}` : '';
    const covers = entry.type === 'wiki'
      ? wikiNoteSources(entry.cited).filter((file) => poolFilesByScope.has(`${entry.scope ?? 'project'}/${file}`)).slice(0, 3)
      : [];
    const wikiHint = covers.length > 0 ? ` | covers: ${covers.join(', ')}` : '';
    // Keep a usable floor on description so applicability/scope cues survive alongside match hints.
    const descriptionLimit = entry.type === 'wiki' || !hint
      ? MANIFEST_DESCRIPTION_CHARS
      : Math.max(MANIFEST_MIN_DESCRIPTION_CHARS, MANIFEST_DESCRIPTION_CHARS - Math.floor(hint.length / 2));
    const description = manifestDescription(entry, descriptionLimit);
    const date = String(entry?.modified ?? '').slice(0, 10);
    const line = `- [${entry.type ?? 'project'}] ${refOf(entry)}${date ? ` (updated ${date})` : ''}: ${description}${hint}${wikiHint}`;
    if (chars + line.length + 1 > MANIFEST_MAX_CHARS) {
      omittedFiles.push(refOf(entry));
      continue;
    }
    lines.push(line);
    files.set(refOf(entry), match);
    chars += line.length + 1;
  }
  return {
    text: lines.join('\n'),
    files,
    offeredCount: files.size,
    totalPoolCount: list.length,
    omittedByBudget: omittedFiles.length,
    omittedByShown: shownFiles.size,
    shownFiles,
    outOfScopeFiles,
    unmatchedFiles,
    truncatedFilesSample: omittedFiles.slice(0, 10),
    matchedAliases,
  };
}

/**
 * Diagnose why a note did or did not reach the recall selector manifest for a query.
 * @param {Array<object>} entries
 * @param {string} query
 * @param {{shown?:Set<string>,maxCandidates?:number}} [options]
 */
export function diagnoseRecallCandidates(entries, query, { shown = new Set(), maxCandidates = DEFAULT_MAX_CANDIDATES } = {}) {
  const ranked = rankForQuery([...(Array.isArray(entries) ? entries : [])], query);
  const manifest = recallManifest(ranked, { query, shown, maxCandidates });
  const rankedFiles = ranked.map((entry) => refOf(entry));
  const offeredFiles = [...manifest.files.keys()];
  const offeredSet = new Set(offeredFiles);
  return {
    totalPool: ranked.length,
    offered: manifest.offeredCount,
    omittedByBudget: manifest.omittedByBudget,
    omittedByShown: manifest.omittedByShown,
    expandedAliases: manifest.matchedAliases,
    rankedFiles,
    offeredFiles,
    omittedSample: manifest.truncatedFilesSample,
    lookup: (file) => {
      const rank = rankedFiles.indexOf(file);
      return {
        file,
        inPool: rank >= 0,
        rank: rank >= 0 ? rank + 1 : -1,
        offered: offeredSet.has(file),
        reason: rank < 0 ? 'not-in-pool' : offeredSet.has(file) ? 'offered'
          : manifest.outOfScopeFiles.has(file) ? 'out-of-scope'
          : manifest.shownFiles.has(file) ? 'already-shown' : manifest.unmatchedFiles.has(file) ? 'identifier-mismatch' : 'budget-truncated',
      };
    },
  };
}

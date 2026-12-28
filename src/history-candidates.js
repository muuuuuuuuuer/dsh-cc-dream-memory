// Select authorized sessions before opening their logs. Neither native search
// snippets nor a compatibility index can provide evidence on their own.
import { untilAborted } from './async-io.js';
import { isStopTerm } from './retrieval-terms.js';
import { tokenize } from './policy.js';

export const REFRESH_LIMIT = 24;
const RECENT = 8;
const scanOffsets = new Map();

// ASCII boundaries permit a code directly adjacent to Chinese prose.
const numberedCodes = text => text.match(/(?<![a-z0-9_-])[a-z][a-z0-9_]*(?:-[a-z][a-z0-9_]*)*-\d+(?![a-z0-9_-]|\.\d)/gu) ?? [];
const codeFamily = code => code.slice(0, code.lastIndexOf('-'));

const order = (a, b) => b.time - a.time || a.sessionId.localeCompare(b.sessionId) || b.seq - a.seq;
export const evidenceTokens = (text) => [...new Set([
  ...[...tokenize(text)].filter((term) => !term.startsWith('u:')),
  // Do not rescan every suffix of an unbroken log line for a separator.
  ...[...text.toLowerCase().matchAll(/(?<![\p{L}\p{N}_])[\p{L}\p{N}_]+(?:[-.][\p{L}\p{N}_]+)+/gu)].map(([term]) => 'id:' + term),
])];

export function byRelevance(filters) {
  if (filters.order === 'oldest') return (a, b) => order(b, a);
  if (filters.order === 'newest') return order;
  return (a, b) => b.score - a.score || order(a, b);
}

// Use the same distinct-term weights on native text and hashed index rows.
// The mapped keys allow scoring native text without hashing entire transcripts.
export function relevance(text, keyOf = token => token) {
  const terms = evidenceTokens(text);
  const literal = 'id:' + text.trim().toLowerCase();
  const wanted = new Map((terms.includes(literal) ? [literal] : terms)
    .map(token => [keyOf(token), token.startsWith('id:') ? 6 : isStopTerm(token) ? 0.2 : 1]));
  const phrase = text.trim().toLowerCase();
  const codes = new Set(numberedCodes(phrase));
  const families = new Set([...codes].map(codeFamily));
  return (keys, lower) => {
    // An exact code lookup must match. A broader question can still find
    // context, but a different number in the same family is not evidence.
    if (codes.size && lower !== undefined) {
      const seen = numberedCodes(lower);
      if (!seen.some(code => codes.has(code)) && (codes.has(phrase) || seen.some(code => families.has(codeFamily(code))))) return null;
    }
    let score = 0;
    for (const key of new Set(keys)) score += wanted.get(key) ?? 0;
    // Less than the smallest term weight. Only break ties when the original
    // text is available, never infer phrase matches from unordered hashes.
    return score + (phrase && lower?.includes(phrase) ? 0.1 : 0);
  };
}

export function searchSeeds(text) {
  const tokens = evidenceTokens(text);
  const literal = text.trim().toLowerCase();
  if (tokens.includes('id:' + literal)) return [literal];
  return tokens.filter(term => !isStopTerm(term))
    .map(token => token.slice(token.indexOf(':') + 1)).sort((a, b) => b.length - a.length);
}

export function querySeeds(text, filters) {
  const seeds = [filters.command?.trim(), text.trim(), ...numberedCodes(text.toLowerCase()), ...searchSeeds(text)];
  return [...new Set(seeds.filter(Boolean))].slice(0, 4);
}

// The standalone index may still be building, or may omit all tool results.
// Retain its ranked IDs as hints in those cases, leaving time for the older reader.
async function standaloneSearch(ctx, allowed, seeds, signal, includeUser) {
  const selected = new Set();
  try {
    const service = ctx?.get?.('sessionSearch') ?? ctx?.sessionSearch;
    if (typeof service?.search !== 'function' || typeof service.capabilities !== 'function') return null;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(650)]);
    const caps = await untilAborted(service.capabilities(), deadline);
    if (caps?.enabled !== true || !Array.isArray(caps.indexedFields)
      || !Number.isSafeInteger(caps.maxLimit) || caps.maxLimit < 1) return null;
    const wanted = includeUser ? ['prompt', 'tool-call', 'tool-result'] : ['tool-call', 'tool-result'];
    const fields = wanted.filter(field => caps.indexedFields.includes(field));
    if (!fields.length) return null;
    const limit = Math.min(REFRESH_LIMIT, caps.maxLimit);
    // The usual 0.4 index omits results. A complete set of session
    // projections lets us check just the logs which can carry receipts.
    let complete = wanted.every(field => fields.includes(field)
      || (field === 'tool-result' && [...allowed.values()].every(row => row.receipts !== undefined)));
    for (const [index, seed] of seeds.entries()) {
      const result = await untilAborted(service.search({
        query: seed, includeSessionIds: [...allowed.keys()], fields, limit,
      }, { signal: deadline }), deadline);
      if (!Array.isArray(result?.items)) return { selected, complete: false };
      if (result.complete !== true || result.hasMore !== false || result.items.length > limit) complete = false;
      for (const hit of result.items.slice(0, limit)) {
        if (typeof hit?.sessionId !== 'string') { complete = false; continue; }
        if (hit.match?.field && !fields.includes(hit.match.field)) continue;
        if (allowed.has(hit.sessionId)) selected.add(allowed.get(hit.sessionId));
      }
      if (selected.size === allowed.size) break;
      if (selected.size >= REFRESH_LIMIT) {
        if (index < seeds.length - 1) complete = false;
        break;
      }
    }
    return { selected, complete };
  } catch {
    signal.throwIfAborted();
    return { selected, complete: false };
  }
}

// Only IDs from the permission-filtered set may reach readSession. A healthy
// native index (including a no-hit response) never warms a second disk index.
export async function nativeCandidates(query, eligible, seeds, signal, projectDir, { ctx, includeUser = true } = {}) {
  if (!eligible.length || !seeds.length) return null;
  const allowed = new Map(eligible.map(row => [row.id, row]));
  const hints = await standaloneSearch(ctx, allowed, seeds, signal, includeUser);
  const preferred = [...(hints?.selected ?? [])];
  const covered = hints?.complete || preferred.length === allowed.size;
  // An incomplete provider cannot monopolize the log budget. Reserve at least
  // one third for the older index, then fill any unused places with more hits.
  const selected = new Set(covered ? preferred : preferred.slice(0, REFRESH_LIMIT - RECENT));
  const fallback = preferred.length ? { preferred } : null;
  let partial = false;
  try {
    if (!covered && typeof query.searchSessions !== 'function') return fallback;
    const types = includeUser ? ['user/message', 'tool/call', 'tool/result'] : ['tool/call', 'tool/result'];
    for (const [index, seed] of (covered ? [] : seeds).entries()) {
      let cursor;
      for (let page = 0; page < 3; page++) {
        const response = await untilAborted(query.searchSessions({
          query: seed, limit: REFRESH_LIMIT, sessionFilters: [{ kind: 'id', values: [...allowed.keys()] }],
          eventFilters: [{ kind: 'type', values: types }],
          ...(cursor ? { cursor } : {}),
        }, { signal }), signal);
        if (!Array.isArray(response?.items)) return fallback;
        for (const hit of response.items) {
          if (typeof hit?.header?.id !== 'string') return fallback;
          if (allowed.has(hit.header.id)) selected.add(allowed.get(hit.header.id));
        }
        cursor = response.nextCursor;
        if (!cursor || selected.size >= REFRESH_LIMIT || selected.size === allowed.size) break;
      }
      if (selected.size === allowed.size) break;
      if (cursor || (selected.size >= REFRESH_LIMIT && index < seeds.length - 1)) partial = true;
      if (selected.size >= REFRESH_LIMIT) break;
    }
    // "complete" means the index caught up, not that every byte was indexed.
    // DSH can truncate any tool result and omits nested PTC dispatches.
    const extra = eligible.filter(row => (row.ptc || (hints && row.receipts)) && !selected.has(row));
    const reserve = Math.min(4, extra.length);
    if (selected.size > REFRESH_LIMIT - reserve) {
      const tail = [...selected].slice(REFRESH_LIMIT - reserve);
      tail.forEach(row => selected.delete(row));
      extra.push(...tail);
    }
    const room = Math.max(0, REFRESH_LIMIT - selected.size);
    for (const row of rotate(extra, room, 'receipts:' + projectDir)) selected.add(row);
    for (const row of preferred) selected.add(row);
    return { sessions: [...selected].slice(0, REFRESH_LIMIT),
      partial: partial || selected.size > REFRESH_LIMIT || extra.length > room };
  } catch {
    signal.throwIfAborted();
    return fallback;
  }
}

// Advance by the number actually admitted. A fixed stride of 24 would skip
// older logs whenever recent or previously matched sessions occupy slots.
function rotate(rows, size, key) {
  if (size <= 0) return [];
  if (rows.length <= size) return rows;
  const offset = (scanOffsets.get(key) ?? 0) % rows.length;
  scanOffsets.set(key, (offset + size) % rows.length);
  if (scanOffsets.size > 64) scanOffsets.delete(scanOffsets.keys().next().value);
  return Array.from({ length: size }, (_, i) => rows[(offset + i) % rows.length]);
}

export function sourceShortlist(eligible, projectDir, ranked, preferred = []) {
  if (eligible.length <= REFRESH_LIMIT) return [...new Set([...preferred, ...eligible])];
  const selected = new Set([...preferred.slice(0, RECENT), ...eligible.slice(0, RECENT)]);
  const byId = new Map(eligible.map(row => [row.id, row]));
  // Leave at least four places for unseen logs even with a full set of hits.
  for (const row of ranked) {
    if (selected.size >= REFRESH_LIMIT - 4) break;
    if (byId.has(row.sessionId)) selected.add(byId.get(row.sessionId));
  }
  const rest = eligible.filter(row => !selected.has(row));
  return [...selected, ...rotate(rest, REFRESH_LIMIT - selected.size, projectDir)];
}

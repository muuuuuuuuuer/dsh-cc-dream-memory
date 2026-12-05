/**
 * Pure search tokenization, scoring, and snippet extraction helpers for MemoryStore.
 * Extracted from `src/store.js` so I/O, index maintenance, and search ranking stay decoupled.
 *
 * @module dsh-cc-dream-memory/store-search
 */
import { tokenize } from './policy.js';

const RECENCY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Terms of a search query, from the same tokenizer recall uses: latin words
 * and CJK bigrams (a lone CJK character only when no bigram exists).
 * @param {string} text
 * @returns {string[]}
 */
export function searchTokens(text) {
  const raw = String(text ?? '').toLowerCase();
  const terms = [...tokenize(raw)].map((term) => [term.slice(0, 2), term.slice(2)]);
  const bigrams = terms.filter(([kind]) => kind === 'c:').map(([, term]) => term);
  const coveredChars = new Set();
  for (const bg of bigrams) {
    for (const ch of Array.from(bg)) coveredChars.add(ch);
  }
  const out = [];
  const seen = new Set();
  const add = (token) => {
    if (!token || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  // Preserve symbol-bearing language/tool tokens such as C++, C#, F#, .net even when mixed with other words.
  for (const match of raw.matchAll(/(?:^|[\s(,;:])([a-z][+#]{1,2}|[a-z0-9_]+[+#]{1,2})(?=$|[\s),;:.!?])/gu)) {
    add(match[1]);
  }
  for (const [kind, term] of terms) {
    if (kind === 'u:' && coveredChars.has(term)) continue;
    add(term);
  }
  if (out.length === 0) {
    // Exact searches such as a one-character identifier have no recall token.
    return [...new Set(raw.split(/\s+/u).filter(Boolean))].slice(0, 8);
  }
  return out.slice(0, 24);
}

/**
 * Up to two body lines that match the query phrase or one of its tokens.
 * @param {string} body
 * @param {string[]} tokens
 * @param {string} phrase
 * @param {number} [maxLength]
 * @returns {string[]}
 */
export function buildSearchSnippets(body, tokens, phrase, maxLength = 240) {
  const snippets = [];
  for (const line of String(body ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const lower = trimmed.toLowerCase();
    const matched =
      (phrase.length >= 2 && lower.includes(phrase)) || tokens.some((token) => lower.includes(token));
    if (!matched) continue;
    snippets.push(trimmed.slice(0, maxLength));
    if (snippets.length >= 2) break;
  }
  return snippets;
}

/**
 * Score one candidate memory entry against tokenized query terms and recency.
 * Returns `null` when nothing matches.
 */
export function scoreSearchEntry({ meta, body, tokens, phrase, now = Date.now(), maxSnippetLength = 240 }) {
  const nameText = String(meta?.name ?? '').toLowerCase();
  const descriptionText = String(meta?.description ?? '').toLowerCase();
  const bodyText = String(body ?? '').toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (nameText.includes(token)) score += 5;
    if (descriptionText.includes(token)) score += 3;
    if (bodyText.includes(token)) score += 1;
  }
  if (score === 0) return null;
  if (phrase.length >= 2 && (nameText.includes(phrase) || descriptionText.includes(phrase) || bodyText.includes(phrase))) {
    score += 2;
  }
  let recency = 0;
  const modifiedAt = Date.parse(meta?.modified);
  if (Number.isFinite(modifiedAt) && now - modifiedAt <= RECENCY_WINDOW_MS) {
    score += 0.5;
    recency = 0.5;
  }
  return {
    file: meta.file,
    name: meta.name,
    description: meta.description,
    type: meta.type,
    modified: meta.modified,
    created: meta.created ?? '',
    via: meta.via ?? '',
    score: Math.round(score * 100) / 100,
    recency,
    snippets: buildSearchSnippets(body, tokens, phrase, maxSnippetLength),
  };
}

export const POLICY_DEFAULTS = Object.freeze({ duplicateThreshold: 0.82, suggestThreshold: 0.55 });

const FIELD_WEIGHTS = Object.freeze({ name: 0.45, description: 0.25, body: 0.3 });
// Han, kana and Hangul are written without spaces, so they are split into bigrams.
const CJK_CHARS = '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff';
const CJK_RUN = new RegExp(`[${CJK_CHARS}]+`, 'gu');
export const LATIN_WORD_CHAR = `(?:(?![${CJK_CHARS}])[\\p{L}\\p{N}_])`;
const LATIN_WORD = new RegExp(`${LATIN_WORD_CHAR}+`, 'gu');
function clamp01(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  if (number < 0) return 0;
  if (number > 1) return 1;
  return number;
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function normalizeCandidate(candidate) {
  const value = candidate && typeof candidate === 'object' ? candidate : {};
  const body =
    typeof value.body === 'string'
      ? value.body
      : typeof value.content === 'string'
        ? value.content
        : '';
  return {
    name: typeof value.name === 'string' ? value.name : '',
    type: typeof value.type === 'string' ? value.type : '',
    description: typeof value.description === 'string' ? value.description : '',
    // `entrySimilarity` weights this text as `body`; callers may send it as
    // `content`. Emitting only `content` made the 0.30 term vanish from every
    // comparison, so two pages sharing a name and a description scored 1.
    body,
  };
}

export function tokenize(text) {
  const value = String(text ?? '').toLowerCase();
  const tokens = new Set();
  for (const word of value.match(LATIN_WORD) ?? []) {
    if (word.length >= 2) tokens.add(`w:${word}`);
  }
  for (const run of value.match(CJK_RUN) ?? []) {
    const chars = Array.from(run);
    // Unigrams keep short related CJK sentences comparable; bigrams keep the
    // score from over-rewarding accidental single-character matches.
    for (const char of chars) tokens.add(`u:${char}`);
    for (let index = 0; index < chars.length - 1; index += 1) {
      tokens.add(`c:${chars[index]}${chars[index + 1]}`);
    }
  }
  return tokens;
}

export function textSimilarity(a, b) {
  const left = tokenize(a);
  const right = tokenize(b);
  const leftEmpty = left.size === 0;
  const rightEmpty = right.size === 0;
  if (leftEmpty && rightEmpty) return 0;
  if (leftEmpty || rightEmpty) return 0;
  const smaller = left.size <= right.size ? left : right;
  const larger = left.size <= right.size ? right : left;
  let shared = 0;
  for (const token of smaller) if (larger.has(token)) shared += 1;
  return Math.min(1, (2 * shared) / (left.size + right.size));
}

export function entrySimilarity(candidate, entry) {
  const left = normalizeCandidate(candidate);
  const right = normalizeCandidate(entry);
  let weighted = 0;
  let total = 0;
  for (const [field, weight] of Object.entries(FIELD_WEIGHTS)) {
    const a = String(left[field] ?? '').trim();
    const b = String(right[field] ?? '').trim();
    if (a === '' || b === '') continue;
    weighted += textSimilarity(a, b) * weight;
    total += weight;
  }
  return total === 0 ? 0 : weighted / total;
}

// Entries with a file name, each scored against the candidate, best first.
function scoreEntries(candidate, rawEntries) {
  const entries = (Array.isArray(rawEntries) ? rawEntries : []).filter(
    (entry) => entry && typeof entry === 'object' && typeof entry.file === 'string' && entry.file !== '',
  );
  const scored = entries
    .map((entry) => ({ entry, similarity: entrySimilarity(candidate, entry) }))
    .sort((left, right) => right.similarity - left.similarity || left.entry.file.localeCompare(right.entry.file));
  return { entries, scored };
}

function duplicateOf(scored, threshold) {
  const best = scored[0];
  if (!best || best.similarity < threshold) return null;
  return { action: 'duplicate', advisory: false, existingFile: best.entry.file, similarity: round3(best.similarity) };
}

function nearCandidates(scored, threshold) {
  return scored
    .filter((item) => item.similarity >= threshold)
    .slice(0, 3)
    .map((item) => ({
      file: item.entry.file,
      similarity: round3(item.similarity),
      name: typeof item.entry.name === 'string' ? item.entry.name : '',
      description: typeof item.entry.description === 'string' ? item.entry.description : '',
    }));
}

// Name/description similarity only: no bodies, no conflict scan.
export function similarEntries(input = {}) {
  const config = input.config && typeof input.config === 'object' ? input.config : {};
  const duplicateThreshold = clamp01(config.policyDuplicateThreshold, POLICY_DEFAULTS.duplicateThreshold);
  const suggestThreshold = clamp01(config.policySuggestThreshold, POLICY_DEFAULTS.suggestThreshold);
  const { scored } = scoreEntries(normalizeCandidate(input.candidate), input.entries);
  const duplicate = duplicateOf(scored, duplicateThreshold);
  if (duplicate) return duplicate;
  const candidates = nearCandidates(scored, suggestThreshold);
  return candidates.length > 0
    ? { action: 'possible-duplicate', advisory: true, candidates }
    : { action: 'allow', advisory: false };
}

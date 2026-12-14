import { createHash } from 'node:crypto';
import { memoryHash } from './memory-version.js';
import { normalizeNewlines } from './frontmatter.js';

export const INDEX_NAME = 'MEMORY.md';
// Dream changelog file name (beside the memory directory).
export const CHANGELOG_NAME = '.dream-log.md';
// Files the store never treats as topic entries nor lets callers rewrite raw.
const RESERVED_FILES = new Set([INDEX_NAME, CHANGELOG_NAME, 'SKILL.md']);
export const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const WINDOWS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_SLUG_BYTES = 120;
// Cap append-only dream changelog so it never grows without bound.
export const MAX_CHANGELOG_BYTES = 256 * 1024;
// True for a host-managed file name (index, changelog, SKILL.md), compared case-insensitively.
export function isReservedName(name) {
  const lower = String(name).toLowerCase();
  return [...RESERVED_FILES].some((reserved) => reserved.toLowerCase() === lower);
}
export const MEMORY_FILE_RE = /^[\p{L}\p{N}._-]+\.md$/u;
// Compare inside the store write lock, before history, rename or deletion.
export function assertExpectedHash(raw, expectedHash, file) {
  if (expectedHash === undefined) return;
  if (typeof raw !== 'string' || memoryHash(raw) !== expectedHash) {
    throw memoryError('STALE_WRITE', `memory changed since this edit was proposed: ${file}`);
  }
}

export const NOTE_TYPES = Object.freeze(['user', 'feedback', 'project', 'reference']);
// Wiki pages are written by Dream only: flat `wiki_<slug>.md` files with `type: wiki`.
export const WIKI_TYPE = 'wiki';
export const WIKI_PREFIX = 'wiki_';
export const MEMORY_TYPES = Object.freeze([...NOTE_TYPES, WIKI_TYPE]);
// The host-generated catalog of wiki pages by category.
export const WIKI_INDEX_FILE = 'wiki_index.md';
export const WIKI_INDEX_PAGES = 10;
export const WIKI_CATEGORY_MAX = 40;
// True for a wiki page file name (the generated index is not a page).
export function isWikiFile(file) {
  if (typeof file !== 'string') return false;
  const check = CASE_INSENSITIVE_FS ? file.toLowerCase() : file;
  return check.startsWith(WIKI_PREFIX) && check !== WIKI_INDEX_FILE;
}
export function isMemoryNoteFile(file) {
  if (typeof file !== 'string' || !MEMORY_FILE_RE.test(file)) return false;
  if (WINDOWS_DEVICE_RE.test(file)) return false;
  const lower = file.toLowerCase();
  if (CASE_INSENSITIVE_FS) {
    return lower !== WIKI_INDEX_FILE && !isReservedName(file);
  }
  return file !== WIKI_INDEX_FILE && !RESERVED_FILES.has(file);
}

export function isWikiName(file) {
  if (typeof file !== 'string') return false;
  return (CASE_INSENSITIVE_FS ? file.toLowerCase() : file).startsWith(WIKI_PREFIX);
}
export const DEFAULT_TYPE = 'user';
const FALLBACK_TYPE = 'project';
export const MAX_DESCRIPTION = 160;
const MAX_NAME = 200;
// Slug length cap (code points) before a file name gets unwieldy.
const MAX_SLUG_CHARS = 80;
export const CONFLICT_HASH_CHARS = 6;
export const CONFLICT_ATTEMPTS = 5;
export function trashStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-');
}

// Trash batches older than this many days are deleted when a file is trashed.
export const TRASH_KEEP_DAYS = 30;

export function trashBatchTime(name) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(name);
  return match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : Number.NaN;
}

// Build an Error carrying a stable memory error code.
export function memoryError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const WIKI_READONLY_MESSAGE =
  'wiki pages are written by Dream only. Read them with memory_read; to correct one, save a note with the correct fact and cite where it came from: Dream folds it into the page.';
export function wikiReadonlyError() {
  return memoryError('WIKI_READONLY', WIKI_READONLY_MESSAGE);
}

// A missing path (ENOENT/ENOTDIR) is not an error for reads.
export function isMissing(error) {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

export function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

// Split text into lines without a trailing empty line.
export function splitLines(text) {
  if (typeof text !== 'string' || text === '') return [];
  const parts = normalizeNewlines(text).split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

export function countLines(text) {
  return splitLines(text).length;
}

// Truncate a UTF-8 string to at most `maxBytes`, never splitting a character.
export function truncateBytes(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, Math.trunc(maxBytes));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

export function cleanInline(value) {
  if (typeof value === 'number' || typeof value === 'boolean') value = String(value);
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

// Models often write a memory's name as a file name; the extension is not part of it.
const withoutMdSuffix = (name) => name.replace(/\.md$/i, '').trim();

// Slug used in the topic file name: NFKC-normalized, lowercase, every run of non-letter/non-digit characters collapsed to `_`, trimmed and capped at 80 code points.
export function slugify(name) {
  const normalized = withoutMdSuffix(cleanInline(name)).normalize('NFKC').toLowerCase();
  const slug = normalized
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');
  let capped = Array.from(slug).slice(0, MAX_SLUG_CHARS).join('');
  if (byteLength(capped) > MAX_SLUG_BYTES) {
    capped = truncateBytes(capped, MAX_SLUG_BYTES).replace(/_+$/g, '');
  }
  if (capped === '' || WINDOWS_DEVICE_RE.test(`${capped}.md`)) return 'memory';
  return capped;
}

export function normalizeDescription(value) {
  return cleanInline(value).slice(0, MAX_DESCRIPTION).trim();
}

export function normalizeName(value) {
  return withoutMdSuffix(cleanInline(value).slice(0, MAX_NAME).trim());
}

export function normalizeBody(content) {
  if (content === undefined || content === null) return '';
  return normalizeNewlines(content).replace(/\n+$/, '');
}

export function noteTypeOf(type, file) {
  const declared = cleanInline(type);
  if (MEMORY_TYPES.includes(declared)) return declared;
  const match = /^(user|feedback|project|reference|wiki)_/.exec(file);
  return match === null ? FALLBACK_TYPE : match[1];
}

export function normalizeSource(source) {
  const value = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  return {
    sessionId: cleanInline(value.sessionId).slice(0, 200),
    via: cleanInline(value.via).slice(0, 64),
    evidenceSessions: Array.isArray(value.evidenceSessions) ? value.evidenceSessions : [],
  };
}

// Provenance fields of one parsed frontmatter bag ('' when absent).
export function provenanceOf(data) {
  const value = data && typeof data === 'object' ? data : {};
  return {
    created: cleanInline(value.created),
    sourceSession: cleanInline(value.source_session),
    evidenceSessions: Array.isArray(value.evidence_sessions) ? value.evidence_sessions : [],
    via: cleanInline(value.via),
  };
}

// The `sources` list of one parsed frontmatter bag (empty when absent).
export function sourcesOf(data) {
  return Array.isArray(data?.sources) ? data.sources.filter((item) => typeof item === 'string' && item !== '') : [];
}

// The strings of a write's `use`, appended to the text the secret scan reads.
export function useText(use) {
  return use ? `\n${[...(use.run ?? []), ...(use.lookup ?? []), ...(use.verify ?? []), ...(use.edit ?? []), ...(use.avoid ?? [])].join('\n')}` : '';
}

export function sourceFieldsOf(meta) {
  return { sources: meta.sources, source_versions: meta.sourceVersions, cited: meta.cited, cited_versions: meta.citedVersions, cited_quotes: meta.citedQuotes };
}

// The `source_versions` list of one parsed frontmatter bag (empty when absent).
export function sourceVersionsOf(data) {
  return Array.isArray(data?.source_versions)
    ? data.source_versions.filter((item) => typeof item === 'string' && item !== '')
    : [];
}

// The wiki-only frontmatter of one parsed bag: category, hub flag, last verified day and cited sources.
export function wikiFieldsOf(data) {
  const verified = cleanInline(data?.verified);
  const citedVersions = Array.isArray(data?.cited_versions)
    ? data.cited_versions.filter((item) => typeof item === 'string' && item !== '')
    : [];
  const citedQuotes = Array.isArray(data?.cited_quotes)
    ? data.cited_quotes.filter((item) => typeof item === 'string' && item.includes('='))
    : [];
  return {
    category: cleanInline(data?.category).slice(0, WIKI_CATEGORY_MAX),
    hub: cleanInline(data?.hub) === 'true',
    verified: /^\d{4}-\d{2}-\d{2}$/u.test(verified) ? verified : '',
    cited: Array.isArray(data?.cited) ? data.cited.filter((item) => typeof item === 'string' && item !== '') : [],
    ...(citedVersions.length > 0 ? { citedVersions } : {}),
    ...(citedQuotes.length > 0 ? { citedQuotes } : {}),
  };
}

export function stripExtension(file) {
  return file.replace(/\.md$/i, '');
}

// Content version of a page: the value an editor sends back as `expectedHash` and the one receipts report.
export function entryVersion({ name = '', description = '', body = '' } = {}) {
  const stamp = [String(name), String(description), String(body)].join('\u0000');
  return createHash('sha256').update(stamp, 'utf8').digest('hex').slice(0, 16);
}

// Resolve the scope name.
export function normalizeScope(scope) {
  if (scope === undefined || scope === null || scope === '' || scope === 'project') return 'project';
  throw memoryError('INVALID_SCOPE', `unknown memory scope: ${String(scope)}`);
}

export function normalizeType(value, fallback = DEFAULT_TYPE, { allowWiki = false } = {}) {
  const type = cleanInline(value);
  if (type === '') return fallback;
  if (type === WIKI_TYPE && !allowWiki) throw wikiReadonlyError();
  if (!MEMORY_TYPES.includes(type)) {
    throw memoryError('INVALID_TYPE', `memory type must be one of ${MEMORY_TYPES.join(', ')}: ${type}`);
  }
  return type;
}

// Validate one caller-supplied topic file name.
export function validateFileName(file) {
  if (typeof file !== 'string') {
    throw memoryError('INVALID_NAME', 'memory file must be a file name string');
  }
  const name = file.trim();
  if (name === '') throw memoryError('INVALID_NAME', 'memory file must not be empty');
  if (name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw memoryError('PATH_ESCAPE', `memory file must not escape the memory directory: ${name}`);
  }
  if (!MEMORY_FILE_RE.test(name)) {
    throw memoryError('INVALID_NAME', `memory file must match ${MEMORY_FILE_RE.source}: ${name}`);
  }
  if (WINDOWS_DEVICE_RE.test(name)) {
    throw memoryError('INVALID_NAME', `reserved device name is not allowed: ${name}`);
  }
  return name;
}

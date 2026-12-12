/**
 * Durable memory store: a `MEMORY.md` index plus one Markdown topic file per
 * memory, each with a small YAML frontmatter (`name`, `description`, `type`,
 * `modified`).
 *
 * Layout is owned by `src/paths.js`; this module only ever uses the resolved
 * absolute `paths.*` fields, so the store serves the project scope
 * (`paths.memoryDir`) only — Claude Code keeps one memory per project.
 *
 * Invariants:
 * - every write is atomic (temp file + rename) and refuses to follow a
 *   symbolic link, so a memory file cannot be redirected outside the memory
 *   directory;
 * - the index is rebuilt/patched after each write, so `MEMORY.md` and the
 *   topic files never drift;
 * - the index budget (200 lines / 25 KB by default) never blocks a write: the
 *   write succeeds and the result carries a warning, matching Claude Code's
 *   behaviour;
 * - errors carry a stable `code` (`INVALID_NAME`, `INVALID_TYPE`, `NOT_FOUND`,
 *   `PATH_ESCAPE`, `SCOPE_DISABLED`, `CONTENT_TOO_LARGE`) so tools and commands
 *   can turn them into structured results.
 *
 * @module dsh-cc-dream-memory/store
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeNewlines, parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';
import { currentBody, currentFactLines, isCurrentPage, lifecycleOf, memoryBodyLines, memoryStatusOf, normalizeLifecycle } from './memory-body.js';
import { ruleHashOf } from './verification-ledger.js';
import { isMemorySnapshot, memoryUseRules, normalizeUse, useOf } from './memory-applicability.js';
import { retrievalTokens } from './retrieval-terms.js';
import { buildSearchIdf, buildSearchSnippets, prepareSearchQuery, scoreSearchEntry, searchSnippets, searchTokens } from './store-search.js';
import { readMetrics } from './metrics.js';
import { normalizeForMatch } from './dream-evidence.js';
import { parseWikiCitation, sameWikiConditions, wikiCorrectionSources, wikiNoteSources, wikiSourceVersion } from './wiki-citations.js';
import { checkSources, parseSourceVersions, sourcesNeedingReview } from './sources.js';
import { bodyHashOf } from './verification-ledger.js';
import { withFileLock } from './lock.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  SECRET_DETECTED,
  scanSecrets,
  secretScanDecision,
  secretScanMode,
  secretWarnings,
} from './secrets.js';
import { warn } from './log.js';
import { isInside } from './paths.js';

/** Whether a head buffer contains the complete `---` frontmatter block. */
function hasCompleteFrontmatter(raw) {
  if (!raw.startsWith('---')) return true;
  return /\n---[ \t]*(?:\r?\n|$)/.test(raw.slice(3));
}

/**
 * Windows can transiently refuse a rename over a destination another handle
 * holds (antivirus, editor, a concurrent reader). Retry those specific codes a
 * few times; every other failure surfaces immediately.
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export async function renameWithRetry(from, to) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!RENAME_RETRY_CODES.has(error?.code) || attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
  throw lastError;
}

/** Default index file name inside a memory directory. */
const INDEX_NAME = 'MEMORY.md';
/** Dream changelog file name (beside the memory directory). */
const CHANGELOG_NAME = '.dream-log.md';
/** Files the store never treats as topic entries nor lets callers rewrite raw. */
const RESERVED_FILES = new Set([INDEX_NAME, CHANGELOG_NAME, 'SKILL.md']);
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const WINDOWS_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
/** Maximum UTF-8 byte length of a generated topic slug (keeps full name + .tmp well below 255B NAME_MAX). */
const MAX_SLUG_BYTES = 120;
/** Cap append-only dream changelog so it never grows without bound. */
const MAX_CHANGELOG_BYTES = 256 * 1024;
/** True for a host-managed file name (index, changelog, SKILL.md), compared case-insensitively. */
function isReservedName(name) {
  const lower = String(name).toLowerCase();
  return [...RESERVED_FILES].some((reserved) => reserved.toLowerCase() === lower);
}
/** Topic file names accepted from callers: any Unicode letters/digits plus `.`, `_`, `-`. */
const MEMORY_FILE_RE = /^[\p{L}\p{N}._-]+\.md$/u;
/** Supported memory types. */
/** Compare inside the store write lock, before history, rename or deletion. */
function assertExpectedHash(raw, expectedHash, file) {
  if (expectedHash === undefined) return;
  if (typeof raw !== 'string' || createHash('sha256').update(raw).digest('hex') !== expectedHash) {
    throw memoryError('STALE_WRITE', `memory changed since this edit was proposed: ${file}`);
  }
}

/** Types the main session, auto-extract and the panel may write. */
export const NOTE_TYPES = Object.freeze(['user', 'feedback', 'project', 'reference']);
/** Wiki pages are written by Dream only: flat `wiki_<slug>.md` files with `type: wiki`. */
export const WIKI_TYPE = 'wiki';
export const WIKI_PREFIX = 'wiki_';
export const MEMORY_TYPES = Object.freeze([...NOTE_TYPES, WIKI_TYPE]);
/**
 * The host-generated catalog of wiki pages by category. It is not a page: no
 * model writes it, and it is left out of size, recall, archive, status and export.
 */
export const WIKI_INDEX_FILE = 'wiki_index.md';
/** Wiki pages MEMORY.md lists; the rest are reached through `wiki_index.md`. */
export const WIKI_INDEX_PAGES = 10;
/** Longest wiki `category`, in characters. */
export const WIKI_CATEGORY_MAX = 40;
/** True for a wiki page file name (the generated index is not a page). */
export function isWikiFile(file) {
  if (typeof file !== 'string') return false;
  const check = CASE_INSENSITIVE_FS ? file.toLowerCase() : file;
  return check.startsWith(WIKI_PREFIX) && check !== WIKI_INDEX_FILE;
}
/** A restorable memory note, including Wiki pages but excluding generated files. */
export function isMemoryNoteFile(file) {
  if (typeof file !== 'string' || !MEMORY_FILE_RE.test(file)) return false;
  if (WINDOWS_DEVICE_RE.test(file)) return false;
  const lower = file.toLowerCase();
  if (CASE_INSENSITIVE_FS) {
    return lower !== WIKI_INDEX_FILE && !isReservedName(file);
  }
  return file !== WIKI_INDEX_FILE && !RESERVED_FILES.has(file);
}

/** True for anything under the wiki name space, the generated index included: no one else may write it. */
export function isWikiName(file) {
  if (typeof file !== 'string') return false;
  return (CASE_INSENSITIVE_FS ? file.toLowerCase() : file).startsWith(WIKI_PREFIX);
}
const DEFAULT_TYPE = 'user';
const FALLBACK_TYPE = 'project';
const MAX_DESCRIPTION = 160;
const MAX_NAME = 200;
/** Slug length cap (code points) before a file name gets unwieldy. */
const MAX_SLUG_CHARS = 80;
/** Hash suffix length used to disambiguate colliding names. */
const CONFLICT_HASH_CHARS = 6;
/** Extra `-2`…`-5` attempts after the hash suffix, per FIXES-v2. */
const CONFLICT_ATTEMPTS = 5;
/** Directory-name timestamp used for one trash batch. */
function trashStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-');
}

/** Trash batches older than this many days are deleted when a file is trashed. */
const TRASH_KEEP_DAYS = 30;

/** Time of a trash batch from its directory name (`2026-11-26T10-00-00-123Z`), or NaN. */
function trashBatchTime(name) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(name);
  return match ? Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : Number.NaN;
}

/** Build an Error carrying a stable memory error code. */
function memoryError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** The refusal every non-Dream write path gives for a wiki page. */
export const WIKI_READONLY_MESSAGE =
  'wiki pages are written by Dream only. Read them with memory_read; to correct one, save a note with the correct fact and cite where it came from: Dream folds it into the page.';
function wikiReadonlyError() {
  return memoryError('WIKI_READONLY', WIKI_READONLY_MESSAGE);
}

/** A missing path (ENOENT/ENOTDIR) is not an error for reads. */
function isMissing(error) {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/** Byte length of a UTF-8 string. */
function byteLength(text) {
  return Buffer.byteLength(text, 'utf8');
}

/** Split text into lines without a trailing empty line. */
function splitLines(text) {
  if (typeof text !== 'string' || text === '') return [];
  const parts = normalizeNewlines(text).split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** Number of lines in a text blob (empty text has zero lines). */
function countLines(text) {
  return splitLines(text).length;
}

/** Truncate a UTF-8 string to at most `maxBytes`, never splitting a character. */
function truncateBytes(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, Math.trunc(maxBytes));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

/** Collapse arbitrary text to one trimmed line. */
function cleanInline(value) {
  if (typeof value === 'number' || typeof value === 'boolean') value = String(value);
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

/** Models often write a memory's name as a file name; the extension is not part of it. */
const withoutMdSuffix = (name) => name.replace(/\.md$/i, '').trim();

/**
 * Slug used in the topic file name: NFKC-normalized, lowercase, every run of
 * non-letter/non-digit characters collapsed to `_`, trimmed and capped at 80
 * code points. Unicode letters and digits are preserved, so a Chinese memory
 * name keeps its identity instead of collapsing to the generic `memory`
 * (which used to make two Chinese memories overwrite the same file).
 * An empty slug becomes `memory`.
 * @param {unknown} name
 * @returns {string}
 */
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

/** Normalize a description to one line of at most 160 characters. */
function normalizeDescription(value) {
  return cleanInline(value).slice(0, MAX_DESCRIPTION).trim();
}

/** Normalize a name to one line of at most 200 characters. */
export function normalizeName(value) {
  return withoutMdSuffix(cleanInline(value).slice(0, MAX_NAME).trim());
}

/** Normalize a body: `\n` newlines, no trailing newlines. */
function normalizeBody(content) {
  if (content === undefined || content === null) return '';
  return normalizeNewlines(content).replace(/\n+$/, '');
}

/** The note type: a valid declared type, else the `${type}_${slug}.md` file name prefix, else `project`. */
export function noteTypeOf(type, file) {
  const declared = cleanInline(type);
  if (MEMORY_TYPES.includes(declared)) return declared;
  const match = /^(user|feedback|project|reference|wiki)_/.exec(file);
  return match === null ? FALLBACK_TYPE : match[1];
}

/**
 * Normalize an optional write provenance into plain strings.
 * `source = { sessionId, via }` comes from tools, commands and the dream engine.
 * @param {unknown} source
 * @returns {{sessionId:string, via:string}}
 */
function normalizeSource(source) {
  const value = source && typeof source === 'object' && !Array.isArray(source) ? source : {};
  return {
    sessionId: cleanInline(value.sessionId).slice(0, 200),
    via: cleanInline(value.via).slice(0, 64),
    evidenceSessions: Array.isArray(value.evidenceSessions) ? value.evidenceSessions : [],
  };
}

/** Provenance fields of one parsed frontmatter bag ('' when absent). */
function provenanceOf(data) {
  const value = data && typeof data === 'object' ? data : {};
  return {
    created: cleanInline(value.created),
    sourceSession: cleanInline(value.source_session),
    evidenceSessions: Array.isArray(value.evidence_sessions) ? value.evidence_sessions : [],
    via: cleanInline(value.via),
  };
}

/** The `sources` list of one parsed frontmatter bag (empty when absent). */
function sourcesOf(data) {
  return Array.isArray(data?.sources) ? data.sources.filter((item) => typeof item === 'string' && item !== '') : [];
}

/** The strings of a write's `use`, appended to the text the secret scan reads. */
function useText(use) {
  return use ? `\n${[...(use.run ?? []), ...(use.lookup ?? []), ...(use.verify ?? []), ...(use.edit ?? []), ...(use.avoid ?? [])].join('\n')}` : '';
}

/** The source-check fields of a list item (camelCase) in frontmatter form, for `checkEntrySources`. */
export function sourceFieldsOf(meta) {
  return { sources: meta.sources, source_versions: meta.sourceVersions, cited: meta.cited, cited_versions: meta.citedVersions, cited_quotes: meta.citedQuotes };
}

/** The `source_versions` list of one parsed frontmatter bag (empty when absent). */
export function sourceVersionsOf(data) {
  return Array.isArray(data?.source_versions)
    ? data.source_versions.filter((item) => typeof item === 'string' && item !== '')
    : [];
}

/** The wiki-only frontmatter of one parsed bag: category, hub flag, last verified day and cited sources. */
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

/** Strip a trailing `.md` extension. */
function stripExtension(file) {
  return file.replace(/\.md$/i, '');
}

/**
 * Content version of a page: the value an editor sends back as `expectedHash`
 * and the one receipts report. It covers what the page says, not when it was
 * written, so a no-op save keeps the same version.
 * @param {{name?:string, description?:string, body?:string}} [page]
 * @returns {string}
 */
export function entryVersion({ name = '', description = '', body = '' } = {}) {
  const stamp = [String(name), String(description), String(body)].join('\u0000');
  return createHash('sha256').update(stamp, 'utf8').digest('hex').slice(0, 16);
}

/** Resolve the scope name. Project is the only scope (Claude Code parity). */
export function normalizeScope(scope) {
  if (scope === undefined || scope === null || scope === '' || scope === 'project') return 'project';
  throw memoryError('INVALID_SCOPE', `unknown memory scope: ${String(scope)}`);
}

/** The type argument of a write, defaulted and validated. */
export function normalizeType(value, fallback = DEFAULT_TYPE, { allowWiki = false } = {}) {
  const type = cleanInline(value);
  if (type === '') return fallback;
  if (type === WIKI_TYPE && !allowWiki) throw wikiReadonlyError();
  if (!MEMORY_TYPES.includes(type)) {
    throw memoryError('INVALID_TYPE', `memory type must be one of ${MEMORY_TYPES.join(', ')}: ${type}`);
  }
  return type;
}

/**
 * Validate one caller-supplied topic file name.
 * `..`, path separators and anything that is not a plain `.md` name are
 * rejected before any path is resolved.
 * @param {unknown} file
 * @returns {string} the validated file name.
 */
function validateFileName(file) {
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

/** Build the canonical index line for one entry. */
/**
 * One index line. Claude Code's format is `- [Title](file.md) — one-line hook`;
 * a note without a description is a bare pointer, with no trailing dash.
 * Hooks longer than ~200 characters are clipped: the index is a pointer, and
 * the full description stays in the topic file.
 */
const INDEX_LINE_MAX_CHARS = 200;
/** Short scope tags from frontmatter: `[staging]` (env) and `[not production]` (not_env). */
function indexTags(meta) {
  const list = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item !== '') : []);
  const env = list(meta.env);
  const notEnv = list(meta.not_env);
  return [env.length > 0 ? `[${env.join('/')}]` : '', notEnv.length > 0 ? `[not ${notEnv.join('/')}]` : ''].filter(Boolean).join(' ');
}

function indexLine(meta, tags = indexTags(meta)) {
  const description = typeof meta.description === 'string' ? meta.description.trim() : '';
  const lead = `- [${meta.name}](${meta.file})`;
  if (description === '') return tags === '' ? lead : `${lead} — ${tags}`;
  const prefix = `${lead} — ${tags === '' ? '' : `${tags} `}`;
  const line = `${prefix}${description}`;
  if (line.length <= INDEX_LINE_MAX_CHARS) return line;
  const room = INDEX_LINE_MAX_CHARS - prefix.length - 1;
  if (room >= 16) return `${prefix}${description.slice(0, room).trimEnd()}…`;
  // The tags must not crowd the description out of the line.
  if (tags !== '') return indexLine(meta, '');
  // Drop the description instead of cutting the line: a truncated link reads as
  // prose, so the page stops being indexed and every save appends another
  // orphan line beside the broken one.
  return `- [${meta.name}](${meta.file})`;
}

/** A retired page's index line: the name still leads somewhere. */
const MOVED_TO_RE = /—\s*MOVED TO\s*\[\[[^\]\n]+\]\]/iu;

/** Extract the first Markdown link target of one index line. */
function referencedFile(line) {
  const match = /\]\(([^()]*)\)/.exec(line);
  if (match === null) return undefined;
  return match[1].trim();
}

/** Provenance alone is not a warning. Snapshots and live files have priority. */
const INDEX_MARKERS = Object.freeze({
  sources: ' (source-linked: memory_read checks for changes)',
  evidence: ' (evidence-linked)',
  snapshot: ' (historical observation: verify the current state before use)',
});

/** True for the index line of a wiki page or of the wiki index. */
function isWikiLine(line) {
  return isWikiName(referencedFile(line));
}

/**
 * Wiki pages by category for `wiki_index.md`: named categories A-Z, then the
 * pages without one under `''` (shown as "Other"). Pages keep file order.
 * @param {Array<{file:string, category?:string}>} pages
 * @returns {Array<{name:string, pages:object[]}>}
 */
export function wikiCategoryGroups(pages) {
  const groups = new Map();
  for (const page of [...pages].sort((a, b) => a.file.localeCompare(b.file))) {
    const name = typeof page.category === 'string' ? page.category : '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(page);
  }
  const named = [...groups].filter(([name]) => name !== '').sort(([a], [b]) => a.localeCompare(b));
  return [...named, ...(groups.has('') ? [['', groups.get('')]] : [])].map(([name, list]) => ({ name, pages: list }));
}

/** The text of `wiki_index.md` (without frontmatter): one section per category. */
function wikiIndexBody(pages) {
  const sections = wikiCategoryGroups(pages).map(({ name, pages: list }) =>
    [`## ${name === '' ? 'Other' : name}`, ...list.map((page) => indexLine(page))].join('\n'));
  return ['# Wiki index', ...sections].join('\n\n');
}

/**
 * The pages MEMORY.md lists: hubs first, then the most used (reads + recalls),
 * at most `WIKI_INDEX_PAGES`. Equal use keeps file order.
 * @param {Array<{file:string, hub?:boolean}>} pages
 * @param {Record<string, number>} usage
 */
export function wikiListedPages(pages, usage = {}) {
  const used = (page) => Number(usage[page.file]) || 0;
  return [...pages]
    .sort((a, b) => Number(b.hub === true) - Number(a.hub === true) || used(b) - used(a) || a.file.localeCompare(b.file))
    .slice(0, WIKI_INDEX_PAGES);
}

/** True when one link target is a plain memory topic file name. */
function isIndexEntryReference(reference) {
  return typeof reference === 'string' && MEMORY_FILE_RE.test(reference);
}

/** Marker line used whenever the injected index is shortened. */
export const INDEX_TRUNCATION_MARKER =
  '<!-- … index truncated at the read limit; content past this line is not loaded … -->';

/**
 * Claude Code parity: the index is read from the top and everything past the
 * line or byte limit is dropped, so the first entries are the ones that have to
 * carry the important notes.
 */
function selectIndexLinesWithinBudget(lines, maxLines, maxBytes) {
  const markerText = `${INDEX_TRUNCATION_MARKER}\n`;
  const markerBytes = byteLength(markerText);
  const lineCap = maxLines > 0 ? Math.max(0, maxLines - 1) : lines.length;
  const byteCap = Math.max(0, maxBytes - markerBytes);
  const kept = [];
  let used = 0;
  for (let i = 0; i < lines.length && kept.length < lineCap; i += 1) {
    const size = byteLength(`${lines[i]}\n`);
    if (used + size > byteCap) break;
    kept.push(lines[i]);
    used += size;
  }
  if (kept.length === 0 && lines.length > 0) {
    const room = Math.max(0, maxBytes - markerBytes - 1);
    return [truncateBytes(lines[0], room)];
  }
  return [...kept, INDEX_TRUNCATION_MARKER];
}

/**
 * Reorder entry lines for an over-budget index without moving any other line:
 * entry lines are permuted among the positions entry lines already occupy.
 * Wiki lines stay first. The notes after them alternate between the most used
 * and the most recently modified (skipping one already placed), so the
 * notes the agent already uses stay in and a new note can still get in.
 * Equal use or date keeps file order. The file on disk is never rewritten.
 * @param {string[]} lines
 * @param {Record<string, number>} usage file -> reads + recalls
 * @param {Map<string, string>} [modified] file -> ISO modified date
 */
function orderByUsage(lines, usage, modified = new Map()) {
  const score = (line) => {
    const reference = referencedFile(line);
    return isIndexEntryReference(reference) ? Number(usage[reference]) || 0 : -1;
  };
  const slots = lines.map((line, index) => (score(line) >= 0 ? index : -1)).filter((index) => index >= 0);
  const entries = slots.map((index, order) => ({
    line: lines[index],
    order,
    used: score(lines[index]),
    at: Date.parse(modified.get(referencedFile(lines[index])) ?? '') || 0,
  }));
  const wiki = entries.filter(({ line }) => isWikiLine(line));
  const notes = entries.filter(({ line }) => !isWikiLine(line));
  const byUse = [...notes].sort((a, b) => b.used - a.used || a.order - b.order);
  const byDate = [...notes].sort((a, b) => b.at - a.at || a.order - b.order);
  const ranked = [...wiki.sort((a, b) => b.used - a.used || a.order - b.order)];
  const placed = new Set();
  const take = (list, cursor) => {
    while (cursor.at < list.length && placed.has(list[cursor.at])) cursor.at += 1;
    if (cursor.at >= list.length) return;
    placed.add(list[cursor.at]);
    ranked.push(list[cursor.at]);
  };
  const useCursor = { at: 0 };
  const dateCursor = { at: 0 };
  while (placed.size < notes.length) {
    take(byUse, useCursor);
    take(byDate, dateCursor);
  }
  const result = [...lines];
  slots.forEach((index, position) => { result[index] = ranked[position].line; });
  return result;
}

/** Render one project's injected index head within the line/byte budget. */
function buildIndexHead(text, maxLines, maxBytes, usage, modified) {
  const all = splitLines(text);
  const render = (lines) => (lines.length > 0 ? `${lines.join('\n')}\n` : '');
  const totalLines = all.length;
  const totalBytes = byteLength(render(all));
  const total = { totalLines, totalBytes };
  const fits = (lines) =>
    (maxLines <= 0 || lines.length <= maxLines) && byteLength(render(lines)) <= maxBytes;
  if (fits(all)) {
    const head = render(all);
    return {
      text: head,
      lines: countLines(head),
      bytes: byteLength(head),
      truncated: false,
      overflow: false,
      maxLines,
      maxBytes,
      ...total,
    };
  }
  const selected = selectIndexLinesWithinBudget(
    usage && typeof usage === 'object' ? orderByUsage(all, usage, modified) : all, maxLines, maxBytes);
  let head = render(selected);
  // Final safety net for a budget smaller than the marker itself: never emit a
  // broken UTF-8 or a half line, even if that means only the marker fits.
  if (byteLength(head) > maxBytes) {
    head = byteLength(INDEX_TRUNCATION_MARKER) <= maxBytes
      ? `${INDEX_TRUNCATION_MARKER}\n`
      : truncateBytes(INDEX_TRUNCATION_MARKER, maxBytes);
  }
  return {
    text: head,
    lines: countLines(head),
    bytes: byteLength(head),
    truncated: true,
    overflow: true,
    maxLines,
    maxBytes,
    ...total,
  };
}

const writeTransaction = new AsyncLocalStorage();
const NOTE_READ_CONCURRENCY = 4;

/** Overlap note I/O with a fixed number of workers and keep input order. */
export async function mapNoteFiles(items, read) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(items.length, NOTE_READ_CONCURRENCY) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await read(items[index]);
    }
  });
  await Promise.all(workers);
  return results.filter(Boolean);
}

function fileRevision(info) {
  return `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
}

/**
 * One project's memory files and index.
 *
 * @example
 * const store = new MemoryStore({ paths, getConfig: () => config });
 * await store.ensure();
 * await store.saveEntry({ name: 'user_role', type: 'user', description: 'Backend engineer', content: '...' });
 */
export class MemoryStore {
  /**
   * @param {{ paths: Record<string, string>, getConfig: () => Record<string, any> }} input
   *   `paths` is the object returned by `src/paths.js`. The store reads every
   *   setting through `getConfig` on demand, so runtime toggles take effect in
   *   an already-created store without a reload.
   */
  constructor({ paths, getConfig, writeRecovery } = {}) {
    if (!paths || typeof paths !== 'object') {
      throw new TypeError('MemoryStore requires a paths object');
    }
    if (typeof paths.memoryDir !== 'string' || paths.memoryDir === '') {
      throw new TypeError('MemoryStore requires paths.memoryDir');
    }
    this._paths = MemoryStore.resolvePaths(paths);
    if (typeof getConfig !== 'function') throw new TypeError('MemoryStore requires getConfig');
    this._getConfig = getConfig;
    this._writeRecovery = writeRecovery;
    this._tail = Promise.resolve();
    this._ensured = null;
    // Content cache: one read per file per operation. Entries are validated
    // with stat (mtime + size) so an edit made outside the store is still
    // seen, and every write clears the cache (see `_run`).
    this._contentCache = new Map();
    // Metadata cache: listing a directory only needs frontmatter, never the
    // full body. Entries are validated with stat and cleared by writes.
    this._metaCache = new Map();
    // Real topic-file reads (cache misses). Exposed as a counter so tests and
    // the health payload can report how much disk a request actually costs.
    this.contentReads = 0;
  }

  /**
   * Normalize a paths object, deriving any optional field the caller omitted so
   * the store still works with a minimal `{ memoryDir }`.
   * @param {Record<string, string>} paths
   * @returns {Record<string, string>}
   */
  static resolvePaths(paths) {
    const memoryDir = path.resolve(String(paths.memoryDir));
    const projectDir = paths.projectDir ? path.resolve(String(paths.projectDir)) : path.dirname(memoryDir);
    const root = paths.root ? path.resolve(String(paths.root)) : path.dirname(projectDir);
    return {
      ...paths,
      root,
      projectDir,
      memoryDir,
      indexFile: paths.indexFile ? path.resolve(String(paths.indexFile)) : path.join(memoryDir, INDEX_NAME),
      stateFile: paths.stateFile ? path.resolve(String(paths.stateFile)) : path.join(projectDir, '.state.json'),
      lockFile: paths.lockFile ? path.resolve(String(paths.lockFile)) : path.join(projectDir, '.consolidate-lock'),
      changelogFile: paths.changelogFile
        ? path.resolve(String(paths.changelogFile))
        : path.join(projectDir, CHANGELOG_NAME),
      dreamsDir: paths.dreamsDir ? path.resolve(String(paths.dreamsDir)) : path.join(projectDir, '.dreams'),
      // v10 cross-process write lock (Lead's paths.writeLockFile when present).
      writeLockFile: paths.writeLockFile
        ? path.resolve(String(paths.writeLockFile))
        : path.join(projectDir, '.write.lock'),
    };
  }

  /** Resolved absolute paths used by this store. */
  get paths() {
    return this._paths;
  }

  /** Live plugin config used by this store. */
  get config() {
    return this._getConfig();
  }

  /** Maximum index lines accepted before the warning triggers. */
  get indexMaxLines() {
    const value = Number(this.config.indexMaxLines);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 200;
  }

  /** Maximum index bytes accepted before the warning triggers. */
  get indexMaxBytes() {
    const value = Number(this.config.indexMaxBytes);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 25 * 1024;
  }

  /** Maximum bytes of one memory body. */
  get maxContentBytes() {
    const value = Number(this.config.maxContentBytes);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 128 * 1024;
  }

  /** Whether overwritten memory content is kept under `.history/` (v12). */
  get keepHistoryEnabled() {
    return this.config.keepHistory !== false;
  }

  /** Maximum history snapshots kept per memory file (v12). */
  get historyMaxPerFile() {
    const value = Number(this.config.historyMaxPerFile);
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 20;
  }

  /** Absolute history root: `<projectDir>/.history`. */
  get historyRoot() {
    return path.join(this._paths.projectDir, '.history');
  }

  /** Absolute soft-delete root. */
  get trashRoot() {
    return path.resolve(this._paths.trashRoot);
  }

  // ---------------------------------------------------------------------------
  // Scope and path helpers
  // ---------------------------------------------------------------------------

  /** Directory that stores this project's memory files. */
  _scopeDir() {
    return this._paths.memoryDir;
  }

  /** Index file of this project's memory. */
  _indexFile() {
    return this._paths.indexFile;
  }

  /** Index file name. */
  _indexName() {
    return path.basename(this._indexFile());
  }

  /** Resolve one validated file name to its absolute target inside the scope. */
  _entryTarget(file, scope) {
    const name = validateFileName(file);
    const dir = this._scopeDir(scope);
    const target = path.resolve(dir, name);
    if (!isInside(dir, target)) {
      throw memoryError('PATH_ESCAPE', `memory file must resolve inside ${dir}: ${name}`);
    }
    return { name, target };
  }

  /** On case-insensitive filesystems (Windows/macOS), resolve an existing regular file to its exact on-disk casing without following symlinks. */
  async _canonicalTarget(file, scope) {
    const entry = this._entryTarget(file, scope);
    if (!CASE_INSENSITIVE_FS) return entry;
    try {
      const info = await fs.lstat(entry.target);
      if (info.isSymbolicLink()) return entry;
      const actual = path.basename(await fs.realpath(entry.target));
      // Reuse the spelling; callers still validate the original directory and target.
      if (actual !== entry.name && actual.toLowerCase() === entry.name.toLowerCase()) {
        return this._entryTarget(actual, scope);
      }
    } catch {
      // The operation itself handles missing or unreadable targets.
    }
    return entry;
  }

  /** Serialize mutating operations so index read-modify-write cannot interleave. */
  _run(operation) {
    const transaction = writeTransaction.getStore();
    if (transaction?.store === this && transaction.active) {
      return Promise.resolve().then(operation).finally(() => {
        this._contentCache.clear();
      });
    }
    const locked = async () => {
      try {
        return await this._withWriteLock(operation);
      } finally {
        this._contentCache.clear();
      }
    };
    const next = this._tail.then(locked, locked);
    this._tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Run a batch and its awaited store mutations under the normal write lock. */
  withWriteTransaction(operation) {
    const current = writeTransaction.getStore();
    if (current?.store === this && current.active) return operation();
    return this._run(() => this._insideWriteTransaction(operation));
  }

  async _insideWriteTransaction(operation) {
    const transaction = { store: this, active: true };
    try {
      return await writeTransaction.run(transaction, operation);
    } finally {
      transaction.active = false;
    }
  }

  async _recoverBeforeRead() {
    if (!this._writeRecovery) return;
    const transaction = writeTransaction.getStore();
    if (transaction?.store === this && transaction.active) return;
    if (await this._exists(this._writeRecovery.file)) await this.withWriteTransaction(() => {});
  }

  /**
   * Run one mutating operation under the cross-process write lock (v10).
   * The wait is bounded. A busy lock must fail the write, since it may
   * protect a Dream switch or undo.
   * @param {() => Promise<any>} operation
   */
  async _withWriteLock(operation) {
    return withFileLock(this._paths.writeLockFile, async () => {
      if (this._writeRecovery && await this._exists(this._writeRecovery.file)) {
        await this._insideWriteTransaction(() => this._writeRecovery.recover(this));
        this._contentCache.clear();
        this._metaCache.clear();
      }
      return operation();
    }, {
      ttlMs: 30_000,
      waitMs: 2_000,
      strict: true,
      reclaimDeadOwner: true,
      onDegrade: (error) => warn('write lock degrade', error),
    });
  }

  /** Read a text file, returning `undefined` when it does not exist. */
  async _readText(file) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /** Read a text file without following a final symbolic link; returns `undefined` when missing. */
  async _readSafeText(file, label = path.basename(file)) {
    let info;
    try {
      info = await fs.lstat(file);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${label}`);
    }
    if (!info.isFile()) return undefined;
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /**
   * Read one file through the content cache so a single operation reads each
   * topic file at most once. Refuses symbolic links.
   * @param {string} file absolute path.
   * @returns {Promise<string|undefined>} `undefined` when the file is gone.
   */
  async _readContent(file) {
    let info;
    try {
      info = await fs.lstat(file);
    } catch (error) {
      if (isMissing(error)) {
        this._contentCache.delete(file);
        return undefined;
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${path.basename(file)}`);
    }
    if (!info.isFile()) return undefined;
    const revision = fileRevision(info);
    const cached = this._contentCache.get(file);
    if (cached?.revision === revision) return cached.raw;
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        this._contentCache.delete(file);
        return undefined;
      }
      throw error;
    }
    this._contentCache.set(file, { revision, raw });
    this.contentReads += 1;
    return raw;
  }

  /**
   * Read only the frontmatter head of a topic file. Listing a directory needs
   * name/description/type, not the body; reading the full file there is the
   * hot-path waste this method removes.
   * @param {string} file absolute path.
   * @param {number} limit maximum bytes to read.
   * @returns {Promise<string|undefined>}
   */
  async _readHead(file, limit = 8192) {
    let handle;
    try {
      handle = await fs.open(file, 'r');
      const info = await handle.stat();
      const size = Math.min(limit, info.size);
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  /**
   * Metadata for one topic file, validated by stat. Default listings need the
   * frontmatter head. Recall listings cache searchable facts for that revision.
   * @param {string} name topic file name.
   * @param {string} target absolute path.
   * @param {boolean} currentOnly exclude empty or inactive pages.
   * @returns {Promise<ReturnType<MemoryStore['_entryMeta']>|undefined>}
   */
  async _loadMeta(name, target, currentOnly) {
    let info;
    try {
      info = await fs.lstat(target);
    } catch (error) {
      if (isMissing(error)) {
        this._metaCache.delete(name);
        return undefined;
      }
      throw error;
    }
    if (!info.isFile()) return undefined;
    const revision = fileRevision(info);
    const cached = this._metaCache.get(name);
    if (cached?.revision === revision && (!currentOnly || cached.recall !== undefined)) {
      return currentOnly ? cached.recall : cached.meta;
    }
    let raw = currentOnly ? await this._readContent(target) : await this._readHead(target);
    if (raw === undefined) {
      this._metaCache.delete(name);
      return undefined;
    }
    if (!currentOnly && !hasCompleteFrontmatter(raw) && info.size > raw.length) {
      raw = (await this._readContent(target)) ?? raw;
    }
    const parsed = parseFrontmatter(raw);
    const meta = this._entryMeta(name, parsed, raw);
    meta.bytes = info.size;
    meta.revision = revision;
    if (memoryStatusOf(parsed.data) === 'historical') meta.historical = true;
    const rules = memoryUseRules(parsed.body, parsed.data);
    const useRules = Object.keys(rules).length > 0 ? rules : undefined;
    if (isMemorySnapshot(useRules)) meta.snapshot = true;
    let recall;
    if (currentOnly) {
      recall = null;
      const secretCheck = scanSecrets(`${meta.description ?? ''}\n${currentBody(parsed.body)}`);
      if (parsed.body.trim() !== '' && isCurrentPage(parsed.data)
        && secretCheck.matches.length === 0) {
        const facts = currentFactLines(parsed.body);
        const wikiLinkTargets = [];
        if (meta.type === WIKI_TYPE) {
          const seenLinks = new Set();
          for (const { line, fenced } of memoryBodyLines(currentBody(parsed.body))) {
            if (fenced) continue;
            for (const match of line.matchAll(/\[\[([^\]\n|]+?)(?:\|[^\]\n]*)?\]\]/gu)) {
              const target = match[1].trim();
              if (target && !seenLinks.has(target)) {
                seenLinks.add(target);
                wikiLinkTargets.push(target);
              }
            }
          }
        }
        recall = {
          ...meta,
          facts,
          useRules,
          ...(wikiLinkTargets.length > 0 ? { wikiLinks: wikiLinkTargets } : {}),
          bodyTerms: retrievalTokens(facts.map(({ text }) => text).join('\n')),
        };
      }
    }
    this._metaCache.set(name, { revision, meta, recall });
    return currentOnly ? recall : meta;
  }

  /** Whether a path exists (without following a final symbolic link). */
  async _exists(file) {
    try {
      await fs.lstat(file);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /**
   * Atomic write: temp file in the same directory, then rename.
   * A final symbolic link is refused instead of followed.
   */
  async _atomicWrite(target, data) {
    const dir = path.dirname(target);
    await fs.mkdir(dir, { recursive: true });
    try {
      const existing = await fs.lstat(target);
      if (existing.isSymbolicLink()) {
        throw memoryError('PATH_ESCAPE', `refusing to write through symbolic link: ${path.basename(target)}`);
      }
    } catch (error) {
      if (error?.code === 'PATH_ESCAPE') throw error;
      if (!isMissing(error)) throw error;
    }
    const temporary = path.join(
      dir,
      `.${path.basename(target)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
    );
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close().catch(() => {});
      }
      await renameWithRetry(temporary, target);
    } catch (error) {
      try {
        await fs.unlink(temporary);
      } catch {
        // The temporary file may never have been created; nothing to clean.
      }
      throw error;
    }
  }

  /** Reject a symbolic link / non-file target before reading it. */
  async _assertReadableFile(target, file) {
    let info;
    try {
      info = await fs.lstat(target);
    } catch (error) {
      if (isMissing(error)) throw memoryError('NOT_FOUND', `memory file not found: ${file}`);
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${file}`);
    }
    if (!info.isFile()) throw memoryError('NOT_FOUND', `memory file not found: ${file}`);
    return info;
  }

  // ---------------------------------------------------------------------------
  // Index helpers
  // ---------------------------------------------------------------------------

  /**
   * Measure index text against the configured index budget.
   */
  _budget(text) {
    const lines = countLines(text);
    const bytes = byteLength(text);
    const maxLines = this.indexMaxLines;
    const maxBytes = this.indexMaxBytes;
    const overflow = lines > maxLines || bytes > maxBytes;
    const budget = { lines, bytes, maxLines, maxBytes, overflow };
    const nearLimit = !overflow && maxLines > 0 && maxBytes > 0
      && (lines / maxLines >= 0.8 || bytes / maxBytes >= 0.8);
    if (nearLimit) budget.nearLimit = true;
    if (overflow) {
      // Claude Code parity: the write still succeeds, but the model is told the
      // index is past its read limit and that everything past it is dropped.
      budget.error =
        `MEMORY.md is over its read limit (${lines} lines / ${bytes} bytes; limit ${maxLines} lines / ${maxBytes} bytes). ` +
        'Everything past the limit is dropped when the index is read. MEMORY.md is host-managed: ' +
        'shorten descriptions, or merge or drop stale entries with memory_update (delete: true) rather than editing MEMORY.md directly.';
      budget.warning = budget.error;
    } else if (nearLimit) {
      budget.warning =
        `index is nearing budget (${lines}/${maxLines} lines, ${bytes}/${maxBytes} bytes), ` +
        'merge related notes with memory_update (delete: true removes one) before adding more';
    }
    return budget;
  }

  /** Write one index file (caller already holds the write lock). */
  async _writeIndexLocked(scope, text) {
    const indexFile = this._indexFile(scope);
    await this._atomicWrite(indexFile, text);
    return this._budget(text, scope);
  }

  /** Reads + recalls per file: the use that ranks wiki pages in MEMORY.md. Best effort. */
  async _usageByFile() {
    try {
      const { entries } = await readMetrics(this._paths);
      return Object.fromEntries(Object.entries(entries).map(([file, row]) => [file, (row.reads ?? 0) + (row.recalls ?? 0)]));
    } catch {
      return {};
    }
  }

  /**
   * Regenerate `wiki_index.md` from the current pages on disk, or remove it when
   * there are none, and return the MEMORY.md lines of the wiki: the listed pages,
   * then the index line. The caller holds the write lock.
   * @returns {Promise<string[]>}
   */
  async _syncWikiIndexFile() {
    const pages = [];
    for (const meta of (await this.listEntries('project')).filter(({ file }) => isWikiFile(file))) {
      // A retired page is neither indexed nor advertised, like a retired note.
      const entry = await this.readEntry(meta.file, 'project').catch(() => null);
      if (entry !== null && isCurrentPage(entry)) pages.push(meta);
    }
    const target = path.join(this._paths.memoryDir, WIKI_INDEX_FILE);
    if (pages.length === 0) {
      await fs.rm(target, { force: true });
      return [];
    }
    const body = wikiIndexBody(pages);
    const existing = await this._readText(target);
    // Same text keeps the file, and its `modified`, as it is.
    if (existing === undefined || parseFrontmatter(existing).body !== body) {
      await this._atomicWrite(target, stringifyFrontmatter({
        name: 'Wiki index',
        description: 'Wiki pages by category. Generated by the host; read it, then open the page.',
        type: WIKI_TYPE,
        modified: new Date().toISOString(),
      }, body));
    }
    const listed = wikiListedPages(pages, await this._usageByFile());
    return [...listed.map((meta) => indexLine(meta)), `- [Wiki index](${WIKI_INDEX_FILE}) — ${pages.length} pages by topic`];
  }

  /** Rewrite `wiki_index.md` and the wiki lines of MEMORY.md; every other line stays where it is. */
  async _syncWiki(scope) {
    const wikiLines = await this._syncWikiIndexFile();
    const rest = splitLines((await this._readText(this._indexFile(scope))) ?? '')
      .filter((line) => MOVED_TO_RE.test(line) || !isWikiName(referencedFile(line)));
    const lines = [...wikiLines, ...rest];
    return this._writeIndexLocked(scope, lines.length > 0 ? `${lines.join('\n')}\n` : '');
  }

  /**
   * Bring `wiki_index.md` in line with the pages on disk without touching MEMORY.md
   * (a switch that rolled back restores MEMORY.md byte for byte).
   */
  syncWikiIndexFile() {
    return this._run(async () => { await this._syncWikiIndexFile(); });
  }

  /** Insert or replace the index line of one entry (caller holds the lock). */
  async _upsertIndexLine(scope, meta) {
    // Wiki lines are host-managed: MEMORY.md lists a few pages, not every one.
    if (isWikiFile(meta.file)) return this._syncWiki(scope);
    const indexFile = this._indexFile(scope);
    const existing = (await this._readText(indexFile)) ?? '';
    const lines = splitLines(existing);
    // The tags come from the frontmatter the write just saved.
    const saved = parseFrontmatter((await this._readText(path.join(this._scopeDir(scope), meta.file))) ?? '').data;
    const line = indexLine({ ...meta, ...useOf(saved) });
    const next = [];
    let replaced = false;
    for (const candidate of lines) {
      // Match the line's own link target, not a `](file)` substring: a
      // description that links another page must not take that page's line.
      if (referencedFile(candidate) === meta.file) {
        if (!replaced) {
          next.push(line);
          replaced = true;
        }
        continue;
      }
      next.push(candidate);
    }
    if (!replaced) next.push(line);
    const text = next.length > 0 ? `${next.join('\n')}\n` : '';
    return this._writeIndexLocked(scope, text);
  }

  /** Remove the index line of one entry (caller holds the lock). */
  async _removeIndexLine(scope, file) {
    if (isWikiFile(file)) return this._syncWiki(scope);
    const indexFile = this._indexFile(scope);
    const existing = (await this._readText(indexFile)) ?? '';
    const lines = splitLines(existing).filter((line) => referencedFile(line) !== file);
    const text = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    return this._writeIndexLocked(scope, text);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Create the memory directory and an empty `MEMORY.md` when needed.
   * Idempotent; the runtime calls this whenever it resolves a project.
   * @returns {Promise<void>}
   */
  ensure() {
    if (this._ensured === null) {
      this._ensured = this._run(async () => {
        await fs.mkdir(this._paths.memoryDir, { recursive: true });
        if (!(await this._exists(this._paths.indexFile))) {
          await this._atomicWrite(this._paths.indexFile, '');
        }
      }).catch((error) => {
        this._ensured = null;
        throw error;
      });
    }
    return this._ensured;
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /**
   * Raw index text of one scope (`''` when the file or scope is absent).
   * @param {'project'} [scope]
   * @returns {Promise<string>}
   */
  async indexText(scope = 'project') {
    await this._recoverBeforeRead();
    normalizeScope(scope);
    return (await this._readText(this._indexFile())) ?? '';
  }

  /**
   * The index head that the prompt receives: the first `maxLines` lines and the
   * first `maxBytes` bytes, whichever is smaller.
   *
   * The optional second argument overrides the index budget. `usage` (file name
   * -> use count) keeps the most used entries first when the index overflows.
   * @param {'project'} [scope]
   * @param {{maxLines?:number, maxBytes?:number, compact?:boolean}} [budget]
   * @returns {Promise<{text:string,lines:number,bytes:number,truncated:boolean,
   *   overflow:boolean,maxLines:number,maxBytes:number}>}
   */
  async injectedIndex(scope = 'project', budget = {}) {
    const normalized = normalizeScope(scope);
    const limits = budget && typeof budget === 'object' && !Array.isArray(budget) ? budget : {};
    const maxLinesValue = Number(limits.maxLines);
    const maxBytesValue = Number(limits.maxBytes);
    const fallbackLines = this.indexMaxLines;
    const fallbackBytes = this.indexMaxBytes;
    const maxLines =
      Number.isFinite(maxLinesValue) && maxLinesValue > 0 ? Math.trunc(maxLinesValue) : fallbackLines;
    const maxBytes =
      Number.isFinite(maxBytesValue) && maxBytesValue > 0 ? Math.trunc(maxBytesValue) : fallbackBytes;
    let text = await this.indexText(normalized);
    const lines = splitLines(text);
    const files = [...new Set(lines.map(referencedFile).filter(isMemoryNoteFile))];
    const modified = new Map();
    const preferences = new Set();
    const replacements = new Map(await mapNoteFiles(files, async (file) => {
      if (limits.compact && limits.pinned?.has(file)) return [file, ''];
      const entry = await this._loadMeta(file, this._entryTarget(file, normalized).target, false).catch(() => null);
      if (!entry) return undefined;
      modified.set(file, entry.modified);
      if (!isCurrentPage(entry) || (limits.allowEntry && !await limits.allowEntry(entry))) return [file, ''];
      if (limits.compact && ['feedback', 'user'].includes(entry.type)) preferences.add(file);
      if (isWikiFile(file) && limits.wikiCorrections !== undefined
        && await this.wikiNeedsReview(entry.cited, limits.wikiCorrections, undefined, entry.citedVersions, { sourceRoot: limits.sourceRoot, citedQuotes: entry.citedQuotes })) return [file, ''];
      // The note keeps its own index line (name and description are what the
      // agent and the recall selector rely on); a short marker is appended.
      // The prompt index is cached for the session, while source files can
      // change independently, so memory_read does the actual check.
      if (entry.snapshot) return [file, { suffix: INDEX_MARKERS.snapshot }];
      if (entry.sources?.length) return [file, { suffix: INDEX_MARKERS.sources }];
      return entry.evidenceSessions?.length ? [file, { suffix: INDEX_MARKERS.evidence }] : undefined;
    }));
    if (replacements.size > 0) {
      text = lines.flatMap((line) => {
        const replacement = replacements.get(referencedFile(line));
        if (replacement === '') return [];
        return [replacement ? line.trimEnd() + replacement.suffix : line];
      }).join('\n') + '\n';
    }
    if (limits.compact) {
      // Keep cue lines, never copy bodies or rewrite the on-disk directory.
      // Rank only after withdrawal and stale Wiki checks have removed entries.
      const ranked = orderByUsage(splitLines(text), limits.usage ?? {}, modified);
      // Reserve room for Wiki links even in projects with years of feedback.
      // Leave the user's free-form headings and prose in place.
      const isEntryLine = line => isIndexEntryReference(referencedFile(line));
      const links = ranked.filter(isEntryLine);
      const first = new Set(links.filter(line => preferences.has(referencedFile(line))).slice(0, 4));
      const ordered = [...first, ...links.filter(line => !first.has(line))];
      let next = 0;
      const directory = ranked.map(line => isEntryLine(line) ? ordered[next++] : line);
      return buildIndexHead(directory.join('\n'), Math.min(16, maxLines), Math.min(3072, maxBytes));
    }
    return buildIndexHead(text, maxLines, maxBytes, limits.usage, modified);
  }

  async entryBodyHash(file, scope = 'project') {
    const normalized = normalizeScope(scope);
    const { target } = await this._canonicalTarget(file, normalized);
    const raw = await this._readContent(target);
    if (raw === undefined) return '';
    const { body, data } = parseFrontmatter(raw);
    return wikiSourceVersion(body, data);
  }

  /**
   * A changed source needs review unless the conditions still match and every
   * quoted sentence remains in the current text. History does not count.
   */
  async wikiModifiedSources(cited, citedVersions, knownHashes, citedQuotes) {
    const expected = Array.isArray(citedVersions) ? parseSourceVersions(citedVersions) : (citedVersions ?? {});
    const entries = Object.entries(expected);
    if (entries.length === 0) return [];
    const wanted = new Set(wikiNoteSources(cited));
    const modified = [];
    for (const [file, version] of entries) {
      if (!wanted.has(file) || !version) continue;
      const currentHash = knownHashes?.has(file)
        ? knownHashes.get(file)
        : await this.entryBodyHash(file, 'project').catch(() => '');
      if (!currentHash || currentHash === version) continue;
      if (sameWikiConditions(version, currentHash) && await this.wikiMissingQuotes(file, citedQuotes) === 0) continue;
      modified.push(file);
    }
    return modified;
  }

  /** How many of the page's quotes from `file` the note no longer contains; -1 when the page stores none for it. */
  async wikiMissingQuotes(file, citedQuotes) {
    const quotes = (citedQuotes ?? []).flatMap((item) => {
      const eq = String(item).indexOf('=');
      return eq > 0 && item.slice(0, eq).trim() === file ? [item.slice(eq + 1)] : [];
    });
    if (quotes.length === 0) return -1;
    const entry = await this.readEntry(file, 'project').catch(() => null);
    if (!entry) return -1;
    const text = normalizeForMatch(currentBody(entry.body));
    return quotes.filter((quote) => !text.includes(normalizeForMatch(quote))).length;
  }

  async wikiNeedsReview(cited, corrections, knownSources, citedVersions, { sourceRoot, citedQuotes } = {}) {
    if (wikiCorrectionSources(cited, corrections).length > 0) return true;
    if ((await this.wikiUncheckedSources(cited, knownSources, { sourceRoot })).length > 0) return true;
    return Boolean(citedVersions && (await this.wikiModifiedSources(cited, citedVersions, undefined, citedQuotes)).length > 0);
  }

  async wikiUncheckedSources(cited, knownSources, { sourceRoot } = {}) {
    return mapNoteFiles(wikiNoteSources(cited), async (file) => {
      if (knownSources && !knownSources.has(file)) return file;
      try {
        const { name, target } = await this._canonicalTarget(file, 'project');
        const note = await this._loadMeta(name, target, false);
        if (!note || !isCurrentPage(note)) return file;
        return (await this.checkEntrySources(sourceFieldsOf(note), { sourceRoot })).needsReview ? file : undefined;
      } catch {
        return file;
      }
    });
  }

  /** `frontmatter` is a note's parsed frontmatter; use `sourceFieldsOf` for a list item. */
  async checkEntrySources(frontmatter, { sourceRoot = this.paths.workspaceRoot || this.paths.projectRoot, wikiCorrections } = {}) {
    const data = frontmatter;
    const files = await checkSources(sourceRoot, data.sources, { expectedVersions: data.source_versions });
    // A guide can cite ordinary notes. Those notes in turn depend on repository files.
    const wiki = Boolean(wikiCorrections && data.cited?.length
      && await this.wikiNeedsReview(data.cited, wikiCorrections, undefined, data.cited_versions, { sourceRoot, citedQuotes: data.cited_quotes }));
    return { files, wiki, needsReview: wiki || sourcesNeedingReview(files).length > 0 };
  }

  /**
   * Every topic file in one scope, sorted by file name.
   * @param {'project'} [scope]
   * @param {{currentOnly?:boolean}} [options] list active pages with recall facts and terms.
   * @returns {Promise<Array<{file:string,name:string,description:string,type:string,
   *   modified:string,bytes:number,lines:number}>>}
   */
  async listEntries(scope = 'project', { currentOnly = false } = {}) {
    await this._recoverBeforeRead();
    normalizeScope(scope);
    const dir = this._scopeDir();
    let names;
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if (isMissing(error)) {
        this._metaCache.clear();
        return [];
      }
      throw error;
    }
    const indexName = this._indexName();
    const noteNames = names.filter((name) => isMemoryNoteFile(name) && (CASE_INSENSITIVE_FS ? name.toLowerCase() !== indexName.toLowerCase() : name !== indexName)).sort();
    const present = new Set(noteNames);
    // Each remaining entry is checked against its own file revision below.
    for (const name of this._metaCache.keys()) {
      if (!present.has(name)) this._metaCache.delete(name);
    }
    return mapNoteFiles(noteNames, async (name) => {
      try {
        return await this._loadMeta(name, path.join(dir, name), currentOnly);
      } catch {
        return undefined;
      }
    });
  }

  /** Build one `EntryMeta` from a parsed file. */
  _entryMeta(file, parsed, raw) {
    const data = parsed.data;
    const type = noteTypeOf(data.type, file);
    // `wikiVerified`, not `verified`: the status payload already uses that name for the user-confirmed ledger.
    const wiki = type === WIKI_TYPE ? wikiFieldsOf(data) : undefined;
    const sourceVersions = sourceVersionsOf(data);
    return {
      file,
      name: normalizeName(data.name) || stripExtension(file),
      description: normalizeDescription(data.description),
      type,
      modified: cleanInline(data.modified),
      created: cleanInline(data.created),
      sourceSession: cleanInline(data.source_session),
      evidenceSessions: provenanceOf(data).evidenceSessions,
      via: cleanInline(data.via),
      ...(cleanInline(data.origin_project) !== '' ? { originProject: cleanInline(data.origin_project) } : {}),
      ...(wiki ? {
        category: wiki.category,
        hub: wiki.hub,
        wikiVerified: wiki.verified,
        cited: wiki.cited,
        ...(wiki.citedVersions ? { citedVersions: parseSourceVersions(wiki.citedVersions) } : {}),
        ...(wiki.citedQuotes ? { citedQuotes: wiki.citedQuotes } : {}),
      } : {}),
      ...(sourcesOf(data).length > 0 ? { sources: sourcesOf(data) } : {}),
      ...(sourceVersions.length > 0 ? { sourceVersions: parseSourceVersions(sourceVersions) } : {}),
      ...lifecycleOf(data),
      ...(type !== WIKI_TYPE ? useOf(data) : {}),
      bytes: byteLength(raw),
      lines: countLines(raw),
    };
  }

  /**
   * Read one memory file in full.
   * @param {string} file topic file name.
   * @param {'project'} [scope]
   * @returns {Promise<{file:string,scope:string,frontmatter:{name:string,
   *   description:string,type:string,modified:string},body:string,raw:string,bytes:number}>}
   */
  async readEntry(file, scope = 'project') {
    await this._recoverBeforeRead();
    const normalized = normalizeScope(scope);
    const { name, target } = await this._canonicalTarget(file, normalized);
    await this._assertReadableFile(target, name);
    const raw = await this._readContent(target);
    if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${name}`);
    const parsed = parseFrontmatter(raw);
    const meta = this._entryMeta(name, parsed, raw);
    return {
      file: name,
      scope: normalized,
      sourceSession: meta.sourceSession,
      evidenceSessions: meta.evidenceSessions,
      frontmatter: {
        name: meta.name,
        description: meta.description,
        type: meta.type,
        modified: meta.modified,
        created: meta.created,
        source_session: meta.sourceSession,
        ...(meta.evidenceSessions?.length ? { evidence_sessions: meta.evidenceSessions } : {}),
        via: meta.via,
        ...(meta.originProject ? { origin_project: meta.originProject } : {}),
        ...(meta.sources ? { sources: meta.sources } : {}),
        ...(sourceVersionsOf(parsed.data).length > 0 ? { source_versions: sourceVersionsOf(parsed.data) } : {}),
        ...lifecycleOf(parsed.data),
        ...(meta.type !== WIKI_TYPE ? useOf(parsed.data) : {}),
        ...(meta.type === WIKI_TYPE ? (() => {
          const wiki = wikiFieldsOf(parsed.data);
          return {
            category: wiki.category,
            hub: wiki.hub,
            verified: wiki.verified,
            cited: wiki.cited,
            ...(wiki.citedVersions ? { cited_versions: wiki.citedVersions } : {}),
            ...(wiki.citedQuotes ? { cited_quotes: wiki.citedQuotes } : {}),
          };
        })() : {}),
      },
      body: parsed.body,
      raw,
      revision: this._contentCache.get(target)?.revision,
      bytes: byteLength(raw),
    };
  }

  /** Frontmatter fields normalized for safe reuse by update/write paths. */
  _frontmatterOf(data, file, { fallbackName } = {}) {
    const type = noteTypeOf(data.type, file);
    const provenance = provenanceOf(data);
    return {
      name: normalizeName(data.name) || fallbackName || stripExtension(file),
      description: normalizeDescription(data.description),
      type,
      modified: cleanInline(data.modified),
      created: provenance.created,
      sourceSession: provenance.sourceSession,
      via: provenance.via,
    };
  }

  /**
   * Compose one memory file's text, attributing the write when provenance is
   * available.
   *
   * Provenance fields are only written when the caller supplies a `source` or
   * the file already carries them. `created` is the first-write timestamp and
   * survives every later update.
   * @param {{name:string,description:string,type:string,modified:string,
   *   body:string,existing?:Record<string,string>,source?:object}} input
   * @returns {string} memory file text
   */
  _composeFrontmatter({ name, description, type, modified, created: explicitCreated, body, existing, source, sources, sourceVersions, use, lifecycle, wiki, originProject }) {
    const src = normalizeSource(source);
    const prior = existing && typeof existing === 'object' ? existing : {};
    const hadProvenance =
      cleanInline(prior.created) !== '' ||
      cleanInline(prior.via) !== '' ||
      cleanInline(prior.source_session) !== '';
    const wantsProvenance = hadProvenance || src.via !== '' || src.sessionId !== '';
    const fields = { name, description, type, modified };
    // `sources` survives edits that do not name it; an empty list clears it.
    const keptSources = sources === undefined ? sourcesOf(prior) : sources;
    if (keptSources.length > 0) {
      fields.sources = keptSources;
      const keptVersions = sourceVersions === undefined ? sourceVersionsOf(prior) : sourceVersions;
      if (Array.isArray(keptVersions) && keptVersions.length > 0) fields.source_versions = keptVersions;
    }
    // How the note is used: `use` replaces all of these fields, leaving it out keeps them. Wiki pages have none.
    if (type !== WIKI_TYPE) Object.assign(fields, use === undefined ? useOf(prior) : use);
    // Page status and validity: `lifecycle` replaces all of them, leaving it out keeps them.
    Object.assign(fields, lifecycle === undefined ? lifecycleOf(prior) : lifecycle);
    const previousWriter = cleanInline(prior.source_session);
    const evidenceSessions = [...new Set([
      ...provenanceOf(prior).evidenceSessions, ...(src.evidenceSessions ?? []),
      ...(src.sessionId && previousWriter && src.sessionId !== previousWriter ? [previousWriter] : []),
    ])]
      .filter((id) => typeof id === 'string' && id.trim() !== '');
    if (evidenceSessions.length > 0) fields.evidence_sessions = evidenceSessions;
    // Where a shared (user layer) note came from; an update that does not name it keeps the old value.
    const origin = originProject === undefined ? cleanInline(prior.origin_project) : cleanInline(originProject);
    if (origin !== '') fields.origin_project = origin;
    if (type === WIKI_TYPE) {
      // A page keeps its category, hub flag and provenance across rewrites; `wiki` replaces what it names.
      const kept = { ...wikiFieldsOf(prior), ...(wiki ?? {}) };
      const category = cleanInline(kept.category).slice(0, WIKI_CATEGORY_MAX);
      if (category !== '') fields.category = category;
      if (kept.hub === true) fields.hub = 'true';
      if (kept.verified) fields.verified = kept.verified;
      if (Array.isArray(kept.cited) && kept.cited.length > 0) fields.cited = kept.cited;
      if (Array.isArray(kept.citedVersions) && kept.citedVersions.length > 0) fields.cited_versions = kept.citedVersions;
      if (Array.isArray(kept.citedQuotes) && kept.citedQuotes.length > 0) fields.cited_quotes = kept.citedQuotes;
    }
    if (wantsProvenance) {
      // `created` is the first-write timestamp and survives every later update.
      const priorCreated = cleanInline(prior.created);
      const requestedCreated = cleanInline(explicitCreated);
      fields.created = priorCreated || requestedCreated || modified;
      const via = src.via || cleanInline(prior.via);
      if (via !== '') fields.via = via;
      const sessionId = src.sessionId || cleanInline(prior.source_session);
      if (sessionId !== '') fields.source_session = sessionId;
    }
    return stringifyFrontmatter(fields, body);
  }

  /**
   * Scan text for credentials and enforce the v11 severity policy.
   *
   * - `secretScan:'off'` disables the scan entirely;
   * - a deny-severity match (unambiguous credential format) always refuses the
   *   write, even in the default `warn` mode;
   * - warn-severity heuristics (generic assignments, high-entropy blobs) only
   *   add warnings, except in the strict `deny` mode where they refuse too.
   *
   * @param {string} text
   * @returns {{warnings:string[]}} secret warnings to surface on the result.
   * @throws {Error} code `SECRET_DETECTED` when a match must block the write.
   */
  _scanContent(text) {
    const mode = secretScanMode(this.config);
    if (mode === 'off') return { warnings: [] };
    const scan = scanSecrets(typeof text === 'string' ? text : '');
    const decision = secretScanDecision(scan, this.config);
    const warnings = secretWarnings(scan.matches);
    if (decision.block) {
      const error = memoryError(
        SECRET_DETECTED,
        `refusing to write memory: possible secret detected (${warnings.join('; ')})`,
      );
      error.matches = scan.matches;
      error.warnings = warnings;
      throw error;
    }
    return { warnings };
  }

  // ---------------------------------------------------------------------------
  // Overwrite history (v12 design 1)
  // ---------------------------------------------------------------------------

  /**
   * Keep one copy of a memory file's previous content before it is overwritten:
   * `<projectDir>/.history/<file>/<ts>-<hash8>.md`. Enabled by default
   * (`config.keepHistory !== false`); only the newest `historyMaxPerFile`
   * snapshots are retained. Strictly best-effort: a history failure must never
   * block or fail the memory write itself.
   * @param {string} file validated topic file name
   * @param {string|undefined} raw the content that is about to be replaced
   */
  async _recordHistory(file, raw) {
    if (typeof raw !== 'string' || raw === '') return;
    if (!this.keepHistoryEnabled || this.historyMaxPerFile <= 0) return;
    try {
      const dir = path.join(this.historyRoot, file);
      await fs.mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
      const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
      await fs.writeFile(path.join(dir, `${stamp}-${digest}.md`), raw, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await this._pruneHistory(dir);
    } catch (error) {
      warn('memory history', error);
    }
  }

  /**
   * Put a note back to the newest snapshot in its history, when its bytes are still the ones `expectedHash`
   * names (the result of the write being undone). Returns whether it was restored.
   */
  async restoreFromHistory(file, { scope = 'project', expectedHash } = {}) {
    const dir = path.join(this.historyRoot, file);
    const names = (await fs.readdir(dir).catch(() => [])).filter((name) => name.endsWith('.md')).sort();
    const raw = names.length > 0 ? await fs.readFile(path.join(dir, names.at(-1)), 'utf8').catch(() => undefined) : undefined;
    if (raw === undefined) return false;
    const { data, body } = parseFrontmatter(raw);
    await this.writeRawEntry(file, {
      scope, replaceMetadata: true, name: data.name, type: data.type, description: data.description, body,
      created: data.created, modified: data.modified, sources: sourcesOf(data), sourceVersions: sourceVersionsOf(data),
      use: useOf(data), lifecycle: lifecycleOf(data), expectedHash,
    });
    return true;
  }

  /**
   * Delete the oldest snapshots of one history directory down to the configured
   * maximum. Snapshot names start with a timestamp, so lexical order is age
   * order. Best-effort.
   * @param {string} dir history directory for one memory file
   */
  async _pruneHistory(dir) {
    const max = this.historyMaxPerFile;
    let names;
    try {
      names = await fs.readdir(dir);
    } catch {
      return;
    }
    const snapshots = names.filter((name) => name.endsWith('.md')).sort();
    const excess = snapshots.length - max;
    for (const name of snapshots.slice(0, Math.max(0, excess))) {
      try {
        await fs.unlink(path.join(dir, name));
      } catch {
        /* best-effort pruning */
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Writes
  // ---------------------------------------------------------------------------

  /**
   * Create or update one memory from a name/type/description/content.
   *
   * The base file name is `${type}_${slug(name)}.md`. When that file already
   * belongs to a *different* memory name (two names normalizing to the same
   * slug), a `-<sha1(name)[0..6]>` suffix is appended, then `-2`…`-5`; an
   * existing file whose frontmatter name matches is updated in place. This is
   * the P0-2 guarantee: two Chinese memory names must not collapse onto the
   * same `user_memory.md`.
   *
   * @param {{scope?:'project',name:string,type?:string,description?:string,
   *   content?:string}} input
   * @returns {Promise<object>} SaveResult
   */
  saveEntry(input = {}) {
    return this._run(async () => {
      const scope = normalizeScope(input.scope);
      const name = normalizeName(input.name);
      if (name === '') {
        throw memoryError('INVALID_NAME', 'memory name must be a non-empty string');
      }
      const type = normalizeType(input.type ?? DEFAULT_TYPE);
      const description = normalizeDescription(input.description);
      const body = normalizeBody(input.content);
      if (byteLength(body) > this.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.maxContentBytes} bytes`,
        );
      }
      const use = normalizeUse(input.use);
      const lifecycle = normalizeLifecycle(input.lifecycle);
      const scan = this._scanContent(`${name}\n${description}\n${body}${useText(use)}`);
      const { file: chosenFile, created, existing } = await this._chooseSaveFile(scope, type, name);
      if (!created && input.createOnly === true) {
        const err = memoryError('ALREADY_EXISTS', `Read ${chosenFile} and use memory_update to change it.`);
        err.existingFile = chosenFile;
        throw err;
      }
      const { name: file, target } = created
        ? this._entryTarget(chosenFile, scope)
        : await this._canonicalTarget(chosenFile, scope);
      const modified = new Date().toISOString();
      const raw = this._composeFrontmatter({
        name,
        description,
        type,
        modified,
        created: input.created,
        body,
        existing,
        source: input.source,
        sources: input.sources,
        sourceVersions: input.sourceVersions,
        use,
        lifecycle,
        originProject: input.originProject,
      });
      // v12: keep the replaced version before overwriting an existing memory.
      if (!created) await this._recordHistory(file, await this._readSafeText(target, file));
      await this._atomicWrite(target, raw);
      const index = await this._upsertIndexLine(scope, { file, name, description });
      return {
        ok: true,
        file,
        name,
        type,
        created,
        description,
        bodyHash: bodyHashOf(body),
        rulesHash: ruleHashOf(parseFrontmatter(raw).data),
        version: entryVersion({ name, description, body }),
        index,
        ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
        ...(index.warning === undefined ? {} : { warning: index.warning }),
      };
    });
  }

  /**
   * Pick the topic file for one save, keeping colliding names apart.
   * @returns {Promise<{file:string, created:boolean, existing:Record<string,string>|undefined}>}
   */
  async _chooseSaveFile(scope, type, name) {
    const dir = this._scopeDir(scope);
    // A name that already carries the type (`feedback_handover`) keeps a single prefix.
    const slug = slugify(name);
    const base = slug.startsWith(`${type}_`) ? slug : `${type}_${slug}`;
    const digest = createHash('sha1').update(name, 'utf8').digest('hex').slice(0, CONFLICT_HASH_CHARS);
    const candidates = [`${base}.md`, `${base}-${digest}.md`];
    for (let attempt = 2; attempt <= CONFLICT_ATTEMPTS; attempt += 1) {
      candidates.push(`${base}-${digest}-${attempt}.md`);
    }
    for (const candidate of candidates) {
      const target = path.join(dir, candidate);
      if (!(await this._exists(target))) return { file: candidate, created: true, existing: undefined };
      const existing = await this._readEntryData(target);
      if (normalizeName(existing?.name) === name) return { file: candidate, created: false, existing };
    }
    // Five hash/counter collisions: mint a fresh name instead of overwriting.
    const fallback = createHash('sha1')
      .update(`${name}\u0000${Date.now()}\u0000${Math.random()}`)
      .digest('hex')
      .slice(0, 10);
    return { file: `${base}-${fallback}.md`, created: true, existing: undefined };
  }

  /** Parsed frontmatter of a topic file, or `undefined` when unreadable. */
  async _readEntryData(target) {
    try {
      const info = await fs.lstat(target);
      if (info.isSymbolicLink()) {
        throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${path.basename(target)}`);
      }
      if (!info.isFile()) return undefined;
      const raw = await fs.readFile(target, 'utf8');
      return parseFrontmatter(raw).data;
    } catch (error) {
      if (error?.code === 'PATH_ESCAPE') throw error;
      return undefined;
    }
  }

  /**
   * Update the body and/or description of an existing memory in place.
   * @param {string} file topic file name.
   * @param {{scope?:'project',content?:string,description?:string}} [changes]
   * @returns {Promise<object>} SaveResult
   */
  updateEntry(file, changes = {}) {
    return this._run(async () => {
      const scope = normalizeScope(changes.scope);
      const { name, target } = await this._canonicalTarget(file, scope);
      if (name.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      if (isReservedName(name)) {
        throw memoryError('RESERVED_NAME', `${name} is managed by the host; update or delete topic notes instead`);
      }
      const raw = await this._readSafeText(target, name);
      if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${name}`);
      assertExpectedHash(raw, changes.expectedHash, name);
      const parsed = parseFrontmatter(raw);
      const existing = this._frontmatterOf(parsed.data, name);
      if (existing.type === WIKI_TYPE) throw wikiReadonlyError();
      const body = changes.content === undefined ? parsed.body : normalizeBody(changes.content);
      if (byteLength(body) > this.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.maxContentBytes} bytes`,
        );
      }
      const description =
        changes.description === undefined ? existing.description : normalizeDescription(changes.description);
      const use = normalizeUse(changes.use);
      const lifecycle = normalizeLifecycle(changes.lifecycle);
      const scan = this._scanContent(`${existing.name}\n${description}\n${body}${useText(use)}`);
      const modified = new Date().toISOString();
      const next = this._composeFrontmatter({
        name: existing.name,
        description,
        type: existing.type,
        modified,
        body,
        existing: parsed.data,
        source: changes.source,
        sources: changes.sources,
        sourceVersions: changes.sourceVersions,
        use,
        lifecycle,
      });
      // v12: keep the previous version before it is replaced.
      await this._recordHistory(name, raw);
      await this._atomicWrite(target, next);
      const index = await this._upsertIndexLine(scope, {
        file: name,
        name: existing.name,
        description,
      });
      return {
        ok: true,
        file: name,
        name: existing.name,
        type: existing.type,
        created: false,
        description,
        bodyHash: bodyHashOf(body),
        rulesHash: ruleHashOf(parseFrontmatter(next).data),
        version: entryVersion({ name: existing.name, description, body }),
        index,
        ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
        ...(index.warning === undefined ? {} : { warning: index.warning }),
      };
    });
  }

  /**
   * Rename one memory: write a new slug file with the same body, trash the old
   * file (recoverable) and move its index line. Used by memory_update's `name`.
   * @param {string} file old topic file.
   * @param {string} newName new human name; file slug is derived from it.
   * @param {{scope?:'project',source?:string}} [options]
   */
  renameEntry(file, newName, options = {}) {
    return this._run(async () => {
      const scope = normalizeScope(options.scope);
      const { name: oldFile, target } = await this._canonicalTarget(file, scope);
      if (oldFile.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      if (isReservedName(oldFile)) {
        throw memoryError('INVALID_NAME', `refusing to rename reserved memory file: ${oldFile}`);
      }
      const raw = await this._readSafeText(target, oldFile);
      if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${oldFile}`);
      assertExpectedHash(raw, options.expectedHash, oldFile);
      const parsed = parseFrontmatter(raw);
      const existing = this._frontmatterOf(parsed.data, oldFile);
      if (existing.type === WIKI_TYPE) throw wikiReadonlyError();
      const cleanName = normalizeName(newName);
      if (cleanName === '') throw memoryError('INVALID_NAME', 'new name must be a non-empty string');
      const hasBodyChange = options.content !== undefined || options.description !== undefined
        || options.sources !== undefined || options.sourceVersions !== undefined;
      if (cleanName === existing.name && !hasBodyChange) {
        return {
          ok: true,
          file: oldFile,
          name: existing.name,
          type: existing.type,
          description: existing.description,
          body: parsed.body,
          version: entryVersion({
            name: existing.name,
            description: existing.description,
            body: parsed.body,
          }),
          renamed: false,
        };
      }
      const slug = slugify(cleanName);
      const newFile = slug.startsWith(`${existing.type}_`) ? `${slug}.md` : `${existing.type}_${slug}.md`;
      // A case-only rename points at the same file on Windows; rewrite it in
      // place instead of reporting a spurious conflict.
      const sameFile = newFile.toLowerCase() === oldFile.toLowerCase();
      const newTarget = sameFile ? target : this._entryTarget(newFile, scope).target;
      if (!sameFile && (isReservedName(newFile) || newFile.toLowerCase() === WIKI_INDEX_FILE || (await this._exists(newTarget)))) {
        throw memoryError('CONFLICT', `a memory file already exists for name: ${cleanName}`);
      }
      // Validate body/description BEFORE touching disk so a rejected rename
      // cannot leave a renamed file with stale content.
      const body = options.content === undefined ? parsed.body : normalizeBody(options.content);
      if (byteLength(body) > this.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.maxContentBytes} bytes`,
        );
      }
      const description =
        options.description === undefined ? existing.description : normalizeDescription(options.description);
      const use = normalizeUse(options.use);
      const lifecycle = normalizeLifecycle(options.lifecycle);
      const scan = this._scanContent(`${cleanName}\n${description}\n${body}${useText(use)}`);
      const next = this._composeFrontmatter({
        name: cleanName,
        description,
        type: existing.type,
        modified: new Date().toISOString(),
        body,
        existing: parsed.data,
        source: options.source,
        sources: options.sources,
        sourceVersions: options.sourceVersions,
        use,
        lifecycle,
      });
      if (!sameFile) await options.beforeRelink?.(oldFile, newFile);
      await this._recordHistory(oldFile, raw);
      await this._atomicWrite(newTarget, next);
      if (!sameFile) {
        // Inline the trash move: calling trashEntry() would re-enter this._run()
        // and deadlock on the store's write lock.
        const trashDir = path.join(this.trashRoot, trashStamp());
        await fs.mkdir(trashDir, { recursive: true });
        const trashPath = await this._uniqueTrashPath(trashDir, oldFile);
        try {
          await fs.rename(target, trashPath);
        } catch {
          await fs.copyFile(target, trashPath);
          await fs.unlink(target);
        }
        await this._removeIndexLine(scope, oldFile);
        await this._pruneTrash(trashDir);
      }
      const finalFile = sameFile ? oldFile : newFile;
      const index = await this._upsertIndexLine(scope, {
        file: finalFile,
        name: cleanName,
        description,
      });
      // `[[file]]` links point at file names, so a rename would silently break
      // every page that referenced this one. Rewrite them here, inside the same
      // write lock, so a link never dangles.
      const relinked = sameFile
        ? []
        : await this._rewriteLinks(scope, stripExtension(oldFile), stripExtension(finalFile));
      return {
        ok: true,
        file: finalFile,
        ...(sameFile ? {} : { oldFile }),
        name: cleanName,
        type: existing.type,
        description,
        bodyHash: bodyHashOf(body),
        rulesHash: ruleHashOf(parseFrontmatter(next).data),
        version: entryVersion({ name: cleanName, description, body }),
        renamed: true,
        index,
        ...(relinked.length > 0 ? { relinked } : {}),
        ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
      };
    });
  }

  /**
   * Rewrite links and Wiki citations to a note that changed its file name.
   * Called while the store write lock is held; returns the changed file names.
   * @param {'project'} scope
   * @param {string} oldSlug file name without `.md`
   * @param {string} newSlug file name without `.md`
   * @returns {Promise<string[]>}
   */
  async _rewriteLinks(scope, oldSlug, newSlug) {
    if (oldSlug === '' || newSlug === '' || oldSlug === newSlug) return [];
    const dir = this._scopeDir(scope);
    let names;
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const escaped = oldSlug.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const token = new RegExp(`\\[\\[${escaped}(\\.md)?(\\|[^\\]\\n]*)?\\]\\]`, 'gu');
    const oldFile = `${oldSlug}.md`;
    const newFile = `${newSlug}.md`;
    const changed = [];
    for (const name of names.sort()) {
      if (!isMemoryNoteFile(name)) continue;
      const target = path.join(dir, name);
      let raw;
      try {
        raw = await this._readSafeText(target, name);
      } catch (error) {
        if (isMissing(error) || error?.code === 'PATH_ESCAPE') continue;
        throw error;
      }
      if (raw === undefined) continue;
      let next = raw.replace(token, (_match, ext = '', alias = '') => `[[${newSlug}${ext}${alias}]]`);
      if (isWikiFile(name) && next.includes(oldFile)) {
        const parsed = parseFrontmatter(next);
        const cited = parsed.data.cited?.map((value) => {
          const source = parseWikiCitation(value);
          return source.kind === 'note' && source.file === oldFile
            ? `${newFile}${source.correction ? `#${source.correction}` : ''}`
            : value;
        });
        const citedVersions = Array.isArray(parsed.data.cited_versions)
          ? parsed.data.cited_versions.map((item) => {
            const eq = typeof item === 'string' ? item.lastIndexOf('=') : -1;
            if (eq > 0 && item.slice(0, eq).trim() === oldFile) return `${newFile}=${item.slice(eq + 1).trim()}`;
            return item;
          })
          : undefined;
        const citedQuotes = Array.isArray(parsed.data.cited_quotes)
          ? parsed.data.cited_quotes.map((item) => String(item).startsWith(`${oldFile}=`) ? `${newFile}=${item.slice(oldFile.length + 1)}` : item)
          : undefined;
        if (cited?.some((value, i) => value !== parsed.data.cited[i])) {
          next = stringifyFrontmatter({
            ...parsed.data,
            cited: [...new Set(cited)],
            ...(citedVersions ? { cited_versions: citedVersions } : {}),
            ...(citedQuotes ? { cited_quotes: citedQuotes } : {}),
          }, parsed.body);
        }
      }
      if (next === raw) continue;
      await this._atomicWrite(target, next);
      changed.push(name);
    }
    return changed;
  }

  /**
   * Write a memory file with explicit name/type/description/body.
   * Used by the dream engine applying a whole-file plan; the canonical
   * `MEMORY.md` index line is maintained like any other write.
   * @param {string} file topic file name.
   * @param {{scope?:'project',type?:string,name?:string,description?:string,
   *   body?:string,content?:string,createOnly?:boolean}} [input]
   * @param {{preview?:boolean,onMutate?:(raw:string)=>void|Promise<void>}} [options] The callback receives the final bytes before the first mutation.
   * @returns {Promise<object>} SaveResult
   */
  writeRawEntry(file, input = {}, { preview = false, onMutate } = {}) {
    return this._run(async () => {
      const scope = normalizeScope(input.scope);
      const { name: fileName, target } = await this._canonicalTarget(file, scope);
      if (isReservedName(fileName)) {
        throw memoryError('INVALID_NAME', `reserved memory file: ${fileName}`);
      }
      if (fileName.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      const existingRaw = await this._readSafeText(target, fileName);
      if (input.createOnly === true && existingRaw !== undefined) {
        const err = memoryError('ALREADY_EXISTS', `memory already exists: ${fileName}`);
        err.existingFile = fileName;
        throw err;
      }
      // Editor baselines: compare under the store's write lock so a page changed
      // in another window fails here instead of being overwritten.
      assertExpectedHash(existingRaw, input.expectedHash, fileName);
      const existingData = existingRaw === undefined || input.replaceMetadata === true
        ? undefined
        : parseFrontmatter(existingRaw).data;
      const existing = this._frontmatterOf(existingData ?? {}, fileName, {
        fallbackName: stripExtension(fileName),
      });
      const name = normalizeName(input.name) || existing.name;
      // The file name decides: `wiki_*` is always a wiki page, and nothing else may be one.
      let type = normalizeType(input.type, existing.type, { allowWiki: true });
      if (isWikiFile(fileName)) type = WIKI_TYPE;
      else if (type === WIKI_TYPE) throw memoryError('INVALID_TYPE', `a wiki page must be named ${WIKI_PREFIX}<slug>.md: ${fileName}`);
      const description =
        input.description === undefined ? existing.description : normalizeDescription(input.description);
      const body = normalizeBody(input.body !== undefined ? input.body : input.content);
      if (byteLength(body) > this.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.maxContentBytes} bytes`,
        );
      }
      const created = existingRaw === undefined;
      const use = normalizeUse(input.use);
      const lifecycle = normalizeLifecycle(input.lifecycle);
      const scan = this._scanContent(`${name}\n${description}\n${body}${useText(use)}`);
      const restoredModified = cleanInline(input.modified);
      const modified = Number.isFinite(Date.parse(restoredModified)) ? restoredModified : new Date().toISOString();
      let wikiInput = input.wiki;
      if (type === WIKI_TYPE && wikiInput?.citedVersions === undefined) {
        const effectiveCited = wikiInput?.cited ?? wikiFieldsOf(existingData ?? {}).cited;
        const noteSources = wikiNoteSources(effectiveCited);
        if (noteSources.length > 0) {
          const pairs = await Promise.all(noteSources.map(async (noteFile) => {
            const noteTarget = path.join(this._scopeDir(scope), noteFile);
            const noteRaw = await this._readText(noteTarget);
            if (noteRaw === undefined) return '';
            const parsed = parseFrontmatter(noteRaw);
            const hash = wikiSourceVersion(parsed.body, parsed.data);
            return hash ? `${noteFile}=${hash}` : '';
          }));
          const citedVersions = pairs.filter(Boolean);
          if (citedVersions.length > 0) wikiInput = { ...(wikiInput ?? {}), citedVersions };
        }
      }
      const raw = this._composeFrontmatter({
        name,
        description,
        type,
        modified,
        created: input.created,
        body,
        existing: existingData,
        source: input.source,
        sources: input.sources,
        sourceVersions: input.sourceVersions,
        use,
        lifecycle,
        wiki: wikiInput,
        originProject: input.originProject,
      });
      if (preview) return { file: fileName, raw, body, frontmatter: { name, type, description } };
      await onMutate?.(raw);
      // v12: raw dream/apply writes also keep the overwritten version.
      if (existingRaw !== undefined) await this._recordHistory(fileName, existingRaw);
      await this._atomicWrite(target, raw);
      const index = await this._upsertIndexLine(scope, { file: fileName, name, description });
      return {
        ok: true,
        file: fileName,
        name,
        type,
        created,
        description,
        bodyHash: bodyHashOf(body),
        rulesHash: ruleHashOf(parseFrontmatter(raw).data),
        version: entryVersion({ name, description, body }),
        index,
        ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
        ...(index.warning === undefined ? {} : { warning: index.warning }),
      };
    });
  }

  /**
   * Replace one scope's index file with the supplied text.
   * Over-budget text is still written; the returned budget carries the warning.
   * @param {string} text
   * @param {'project'} [scope]
   * @returns {Promise<object>} IndexBudget
   */
  writeIndex(text, scope = 'project') {
    return this._run(async () => {
      const normalized = normalizeScope(scope);
      const content = normalizeNewlines(text === undefined || text === null ? '' : String(text));
      const payload = content === '' || content.endsWith('\n') ? content : `${content}\n`;
      return this._writeIndexLocked(normalized, payload);
    });
  }

  /**
   * Soft-delete one memory: move the file into `paths.trashRoot/<timestamp>/`
   * and remove its index line. The file stays recoverable, which is why the
   * This is the only delete.
   * @param {string} file topic file name.
   * @param {{scope?:'project',reason?:string,onMutate?:()=>void}} [options]
   * @returns {Promise<{trashed:true,file:string,trashPath:string,trashDir:string,reason:string}>}
   */
  trashEntry(file, options = {}) {
    return this._run(async () => {
      const normalized = normalizeScope(options.scope);
      const { name, target } = await this._canonicalTarget(file, normalized);
      if (isReservedName(name)) {
        throw memoryError('INVALID_NAME', `refusing to trash reserved memory file: ${name}`);
      }
      if (name.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      await this._assertReadableFile(target, name);
      if (options.expectedHash !== undefined) assertExpectedHash(await this._readText(target), options.expectedHash, name);
      const trashDir = path.join(this.trashRoot, trashStamp());
      await fs.mkdir(trashDir, { recursive: true });
      const trashPath = await this._uniqueTrashPath(trashDir, name);
      options.onMutate?.();
      try {
        await fs.rename(target, trashPath);
      } catch {
        // Cross-device move or a locked file: copy then unlink.
        await fs.copyFile(target, trashPath);
        await fs.unlink(target);
      }
      const reason = typeof options.reason === 'string' ? options.reason.trim().slice(0, 500) : '';
      if (reason !== '') {
        try {
          await fs.writeFile(`${trashPath}.reason.txt`, `${reason}\n`, 'utf8');
        } catch {
          // The audit sidecar is best-effort; the file is already safe in trash.
        }
      }
      await this._removeIndexLine(normalized, name);
      await this._pruneTrash(trashDir);
      return { trashed: true, file: name, trashPath, trashDir, reason };
    });
  }

  /**
   * Delete trash batches older than `TRASH_KEEP_DAYS`, never the batch just
   * written. Age comes from the batch name, or the folder's mtime when the name
   * carries no time. Best-effort: a failure warns and the trash call still succeeds.
   */
  async _pruneTrash(keepDir) {
    try {
      const cutoff = Date.now() - TRASH_KEEP_DAYS * 24 * 60 * 60 * 1000;
      for (const entry of await fs.readdir(this.trashRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(this.trashRoot, entry.name);
        if (path.resolve(dir) === path.resolve(keepDir)) continue;
        let time = trashBatchTime(entry.name);
        if (!Number.isFinite(time)) time = (await fs.stat(dir)).mtimeMs;
        if (time < cutoff) await fs.rm(dir, { recursive: true, force: true });
      }
    } catch (error) {
      warn('trash cleanup', error);
    }
  }

  /** First free path for one trashed file inside a trash batch directory. */
  async _uniqueTrashPath(dir, file) {
    const stem = stripExtension(file);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = path.join(dir, attempt === 0 ? file : `${stem}-${attempt}.md`);
      if (!(await this._exists(candidate))) return candidate;
    }
    return path.join(dir, `${stem}-${Date.now()}.md`);
  }

  // ---------------------------------------------------------------------------
  // Index consistency (audit / reconcile)
  // ---------------------------------------------------------------------------

  /**
   * Compare the on-disk topic files with the index.
   *
   * - `missing`: topic files that exist but have no `](file)` index line;
   * - `dangling`: index entries whose topic file no longer exists.
   *
   * Link targets that are not plain `.md` file names (headings, external URLs
   * in a hand-written index) are ignored instead of being reported as dangling.
   *
   * @param {'project'} [scope]
   * @param {{entries?:object[]}} [options] Entries already loaded for the same scope.
   * @returns {Promise<{files:string[],missing:Array<{file:string,name:string,
   *   description:string,type:string}>,dangling:string[]}>}
   */
  async auditIndex(scope = 'project', { entries } = {}) {
    const normalized = normalizeScope(scope);
    const listed = entries ?? await this.listEntries(normalized);
    const files = listed.map((entry) => entry.file);
    const disk = new Set(files);
    const lines = splitLines(await this.indexText(normalized));
    const referenced = new Set();
    const dangling = [];
    for (const line of lines) {
      const reference = referencedFile(line);
      if (!isIndexEntryReference(reference) || reference === WIKI_INDEX_FILE) continue;
      if (!disk.has(reference)) {
        if (!dangling.includes(reference)) dangling.push(reference);
        continue;
      }
      referenced.add(reference);
    }
    const missing = [];
    for (const entry of listed) {
      // MEMORY.md lists some wiki pages; the others are in wiki_index.md, not missing.
      if (referenced.has(entry.file) || isWikiFile(entry.file)) continue;
      missing.push({
        file: entry.file,
        name: entry.name,
        description: entry.description,
        type: entry.type,
      });
    }
    return { files, missing, dangling };
  }

  refreshIndex(scope = 'project') {
    return this.reconcileIndex(normalizeScope(scope));
  }

  /**
   * Repair the index: keep lines whose topic file still exists (in their
   * current order), drop dangling entries and append a canonical index line for
   * every missing topic file (ordered by the file `modified` timestamp).
   * @param {'project'} [scope]
   * @returns {Promise<{appended:string[],removed:string[]}>}
   */
  reconcileIndex(scope = 'project') {
    return this._run(async () => {
      const normalized = normalizeScope(scope);
      const audit = await this.auditIndex(normalized);
      const disk = new Set(audit.files);
      const entries = await this.listEntries(normalized);
      const byFile = new Map(entries.map((entry) => [entry.file, entry]));
      const maxLines = Number(this.indexMaxLines) > 0
        ? Number(this.indexMaxLines)
        : Number.POSITIVE_INFINITY;
      const lines = splitLines(await this.indexText(normalized));
      const kept = [];
      const removed = [];
      let pruned = 0;
      // The host owns the wiki lines: a few pages and the index line, rebuilt every time.
      const wikiLines = await this._syncWikiIndexFile();
      for (const line of lines) {
        // A `MOVED TO` stub points at a file that is gone on purpose.
        if (MOVED_TO_RE.test(line)) {
          kept.push(line);
          continue;
        }
        const reference = referencedFile(line);
        if (isWikiName(reference)) continue;
        if (!isIndexEntryReference(reference)) {
          kept.push(line);
          continue;
        }
        if (!disk.has(reference)) {
          if (!removed.includes(reference)) removed.push(reference);
          pruned += 1;
          continue;
        }
        const meta = byFile.get(reference);
        if (meta === undefined) {
          kept.push(line);
          continue;
        }
        // A stale/superseded page has no business taking an index slot; the page
        // stays readable and searchable, it is just no longer advertised.
        let page;
        try {
          page = await this.readEntry(reference, normalized);
        } catch {
          kept.push(line);
          continue;
        }
        if (!isCurrentPage(page)) {
          removed.push(reference);
          pruned += 1;
          continue;
        }
        const tags = indexTags(meta);
        kept.push(line.length > INDEX_LINE_MAX_CHARS || (tags !== '' && !line.includes(tags)) ? indexLine(meta) : line);
      }
      // The wiki section leads, so the caps below drop notes before pages.
      kept.splice(0, kept.length, ...wikiLines, ...kept);
      // Hard line cap: when over it, the entry lines of the least recently
      // modified notes are dropped, not written into the prompt. Wiki lines are
      // dropped only after every note line, last line first. The topic files
      // remain on disk and searchable.
      const isEntryLine = (line) => isIndexEntryReference(referencedFile(line));
      const modifiedByFile = new Map(entries.map((entry) => [entry.file, entry.modified ?? '']));
      const dropEntryLine = () => {
        let dropAt = -1;
        let oldest = '';
        for (let index = 0; index < kept.length; index += 1) {
          const reference = referencedFile(kept[index]);
          if (!isEntryLine(kept[index]) || isWikiName(reference) || reference === WIKI_INDEX_FILE) continue;
          const at = String(modifiedByFile.get(reference) ?? '');
          if (dropAt < 0 || at < oldest) {
            dropAt = index;
            oldest = at;
          }
        }
        for (let index = kept.length - 1; dropAt < 0 && index >= 0; index -= 1) {
          if (isEntryLine(kept[index])) dropAt = index;
        }
        if (dropAt < 0) return false;
        kept.splice(dropAt, 1);
        pruned += 1;
        return true;
      };
      let entryLines = kept.filter(isEntryLine).length;
      while (entryLines > maxLines && dropEntryLine()) entryLines -= 1;
      const missing = audit.missing.slice().sort((left, right) => {
        const leftAt = modifiedByFile.get(left.file) ?? '';
        const rightAt = modifiedByFile.get(right.file) ?? '';
        const byTime = String(rightAt).localeCompare(String(leftAt));
        return byTime !== 0 ? byTime : left.file.localeCompare(right.file);
      });
      const appended = [];
      for (const meta of missing) {
        if (entryLines >= maxLines) break;
        // `audit.missing` is computed before the prune above, so a page whose
        // line was just dropped would be appended back on the next refresh,
        // flipping MEMORY.md every time. Ask the page, not the audit.
        let current = true;
        try {
          current = isCurrentPage(await this.readEntry(meta.file, normalized));
        } catch {
          current = false;
        }
        if (!current) continue;
        kept.push(indexLine(meta));
        appended.push(meta.file);
        entryLines += 1;
      }
      // Byte cap: the prompt reads `indexMaxBytes` too. A 200-line index whose
      // hooks are long enough can silently hide entries past the byte budget,
      // so prune over-budget entry lines here rather than only warning later.
      const render = () => (kept.length > 0 ? `${kept.join('\n')}\n` : '');
      let text = render();
      while (kept.length > 0 && Buffer.byteLength(text, 'utf8') > this.indexMaxBytes) {
        if (!dropEntryLine()) {
          kept.pop();
          pruned += 1;
        }
        text = render();
      }
      await this._writeIndexLocked(normalized, text);
      return { appended, removed, pruned };
    });
  }

  // ---------------------------------------------------------------------------
  // Search and status
  // ---------------------------------------------------------------------------

  /**
   * Ranked keyword search across one scope's memory files (v10).
   *
   * Score whole terms across the name, description, body and filename, with
   * bonuses for query coverage, phrases and complete identifiers. Recency
   * breaks close ties. Only the requested page needs body snippets.
   *
   * @param {string} query
   * @param {{scope?:'project',limit?:number,offset?:number,type?:string,currentOnly?:boolean}} [options]
   *   `currentOnly` scores and snippets only the current content, leaving
   *   superseded values out (automatic recall); explicit search keeps them.
   * @returns {Promise<Array<{file:string,name:string,description:string,type:string,
   *   modified:string,score:number,recency:number,snippets:string[],
   *   via:string,created:string}>>}
   */
  async search(query, options = {}) {
    return (await this.searchPage(query, options)).items;
  }

  async searchPage(query, options = {}) {
    const scope = normalizeScope(options.scope);
    const text = cleanInline(query);
    if (text === '') return { items: [], total: 0 };
    const limitValue = Number(options.limit);
    const limit = Number.isFinite(limitValue) ? Math.max(1, Math.min(200, Math.trunc(limitValue))) : 20;
    const offsetValue = Number(options.offset);
    const offset = Number.isFinite(offsetValue) ? Math.max(0, Math.trunc(offsetValue)) : 0;
    const typeFilter = MEMORY_TYPES.includes(options.type) ? options.type : '';
    const currentOnly = options.currentOnly === true;
    const searchQuery = prepareSearchQuery(text, { aliases: options.aliases });
    const now = Date.now();
    const dir = this._scopeDir(scope);
    const entries = await this.listEntries(scope);
    // The wiki index is not a page, but a search may find it (automatic recall never does).
    const catalog = currentOnly || (typeFilter !== '' && typeFilter !== WIKI_TYPE)
      ? undefined : await this._loadMeta(WIKI_INDEX_FILE, path.join(dir, WIKI_INDEX_FILE), false).catch(() => undefined);
    const all = catalog ? [...entries, catalog] : entries;
    const knownSources = options.wikiCorrections === undefined ? undefined : new Set(entries.map(({ file }) => file));
    const candidates = all.filter(({ type }) => typeFilter === '' || type === typeFilter);
    const loaded = await mapNoteFiles(candidates, async (meta) => {
      if (knownSources && await this.wikiNeedsReview(meta.cited, options.wikiCorrections, knownSources, meta.citedVersions, { sourceRoot: options.sourceRoot, citedQuotes: meta.citedQuotes })) return undefined;
      let raw;
      try {
        raw = await this._readContent(path.join(dir, meta.file));
      } catch {
        return undefined;
      }
      if (raw === undefined) return undefined;
      const parsed = parseFrontmatter(raw);
      // Current-only search excludes retired pages and superseded facts.
      if (currentOnly && !isCurrentPage(parsed.data)) return undefined;
      const body = currentOnly ? currentBody(parsed.body) : parsed.body;
      return { meta, frontmatter: parsed.data, body };
    });
    const idf = buildSearchIdf(loaded.map(({ meta, body }) => [
      meta.name, meta.description, meta.file, meta.category,
      ...(Array.isArray(meta.sources) ? meta.sources : []), body,
    ].filter(Boolean).join('\n')), searchQuery);
    const avgBodyLen = loaded.length > 0
      ? loaded.reduce((sum, { body }) => sum + body.length, 0) / loaded.length
      : 0;
    const hits = await mapNoteFiles(loaded, async ({ meta, frontmatter, body }) => {
      const hit = scoreSearchEntry({ meta, body, query: searchQuery, idf, avgBodyLen, now, includeSnippets: false });
      if (!hit || (options.allowEntry && !await options.allowEntry(meta))) return undefined;
      return { hit, frontmatter, body };
    });
    hits.sort((left, right) => right.hit.score - left.hit.score || left.hit.file.localeCompare(right.hit.file));
    const items = await mapNoteFiles(hits.slice(offset, offset + limit), async ({ hit, frontmatter, body }) => {
      if (options.sourceRoot) {
        const status = await this.checkEntrySources(frontmatter, { sourceRoot: options.sourceRoot });
        if (status.needsReview) return { ...hit, description: '', snippets: [], sourceCheck: status.files };
      }
      hit.snippets = searchSnippets(body, searchQuery, MAX_DESCRIPTION, idf);
      return hit;
    });
    return { items, total: hits.length };
  }

  /**
   * Terms of a search query, from the same tokenizer recall uses: latin words
   * and CJK bigrams (a lone CJK character only when no bigram exists).
   */
  _searchTokens(text) {
    return searchTokens(text);
  }

  /**
   * Up to two body lines that match the query phrase or one of its tokens.
   */
  _snippets(body, tokens, phrase) {
    return buildSearchSnippets(body, tokens, phrase, MAX_DESCRIPTION);
  }

  /**
   * Full status of one scope, for the `memory_status` tool and `/memory json`.
   * @param {'project'} [scope]
   * @returns {Promise<{dir:string,indexFile:string,index:object,entries:object[]}>}
   */
  async status(scope = 'project') {
    const normalized = normalizeScope(scope);
    const dir = this._scopeDir(normalized);
    const indexFile = this._indexFile(normalized);
    const index = this._budget(await this.indexText(normalized));
    const entries = await this.listEntries(normalized);
    return {
      dir,
      indexFile,
      index,
      entries,
      trashRoot: this.trashRoot,
      trashCount: await this.countTrash(),
    };
  }

  /**
   * Number of soft-deleted memory files under `trashRoot`.
   * @returns {Promise<number>}
   */
  async countTrash() {
    const root = this.trashRoot;
    let names;
    try {
      names = await fs.readdir(root);
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    let count = 0;
    for (const name of names) {
      const batch = path.join(root, name);
      let info;
      try {
        info = await fs.stat(batch);
      } catch {
        continue;
      }
      if (!info.isDirectory()) continue;
      let files;
      try {
        files = await fs.readdir(batch);
      } catch {
        continue;
      }
      for (const file of files) if (MEMORY_FILE_RE.test(file)) count += 1;
    }
    return count;
  }

  // ---------------------------------------------------------------------------
  // Dream audit trail
  // ---------------------------------------------------------------------------

  /**
   * Append one section to the dream changelog (`paths.changelogFile`).
   * @param {string} text
   * @returns {Promise<void>}
   */
  writeChangelog(text) {
    return this._run(async () => {
      const payload = typeof text === 'string' ? text : String(text ?? '');
      if (payload === '') return;
      const file = this._paths.changelogFile;
      await fs.mkdir(path.dirname(file), { recursive: true });
      const chunk = payload.endsWith('\n') ? payload : `${payload}\n`;
      await fs.appendFile(file, chunk, 'utf8');
      try {
        const info = await fs.stat(file);
        if (info.size > MAX_CHANGELOG_BYTES) {
          const all = await fs.readFile(file, 'utf8');
          const tail = all.slice(-Math.floor(MAX_CHANGELOG_BYTES * 0.75));
          const cut = tail.indexOf('\n');
          await this._atomicWrite(file, cut >= 0 ? tail.slice(cut + 1) : tail);
        }
      } catch {
        /* best-effort log rotation */
      }
    });
  }
}

// Note sources: repo-relative anchors (`path` or `path#symbol`) a note's facts depend on.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isInside } from './paths.js';

export const MAX_SOURCES = 10;
// Larger files are not read for a symbol; the check says `unknown`, never broken.
const MAX_SYMBOL_FILE_BYTES = 1024 * 1024;

function invalid(message) {
  return Object.assign(new Error(message), { code: 'INVALID_SOURCES' });
}

function hashSnippet(text) {
  return 'v1:' + createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

async function fileFingerprint(file) {
  const hash = createHash('sha256');
  let carriageReturn = '';
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    const text = carriageReturn + chunk;
    carriageReturn = text.endsWith('\r') ? '\r' : '';
    hash.update((carriageReturn ? text.slice(0, -1) : text).replace(/\r\n?/gu, '\n'), 'utf8');
  }
  if (carriageReturn) hash.update('\n');
  return 'v1:' + hash.digest('hex').slice(0, 16);
}

// Fingerprint a source file or symbol region so value edits (e.g.
export function sourceFingerprint(content, symbol = '') {
  const normalized = String(content ?? '').replace(/\r\n?/g, '\n');
  if (symbol === '') return hashSnippet(normalized);
  const lines = normalized.split('\n');
  const selected = new Set();
  const MAX_BODY_LINES = 15;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].includes(symbol)) continue;
    selected.add(i);
    // If this line opens a block (function/class/const object/etc.), include its
    // immediate body lines so edits inside the symbol body change the fingerprint.
    const trimmed = lines[i].trim();
    const opensBlock = /[{([:]\s*$/.test(trimmed) || /^(?:export\s+)?(?:async\s+)?(?:function|class|def|fn|func|interface|type|const|let|var)\b/.test(trimmed);
    if (!opensBlock) continue;
    let depth = (trimmed.match(/\{/g)?.length ?? 0) - (trimmed.match(/\}/g)?.length ?? 0);
    for (let j = i + 1; j < Math.min(lines.length, i + 1 + MAX_BODY_LINES); j += 1) {
      const next = lines[j];
      const nextTrim = next.trim();
      if (nextTrim === '' && depth <= 0) break;
      selected.add(j);
      if (depth > 0) {
        depth += (nextTrim.match(/\{/g)?.length ?? 0) - (nextTrim.match(/\}/g)?.length ?? 0);
        if (depth <= 0) break;
      } else if (/^(?:export\s+)?(?:async\s+)?(?:function|class|def|fn|func)\b/.test(nextTrim)) {
        break;
      }
    }
  }
  const region = [...selected].sort((a, b) => a - b).map((idx) => lines[idx].trim());
  return hashSnippet(region.join('\n'));
}

export function parseSourceVersions(list) {
  const versions = {};
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item !== 'string') continue;
    const eq = item.lastIndexOf('=');
    if (eq <= 0) continue;
    const source = item.slice(0, eq).trim();
    const version = item.slice(eq + 1).trim();
    if (source !== '' && version !== '') versions[source] = version;
  }
  return versions;
}

export function encodeSourceVersions(items) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.source !== 'string' || typeof item.fingerprint !== 'string' || item.fingerprint === '') continue;
    if (item.status !== 'ok' && item.status !== 'changed') continue;
    if (seen.has(item.source)) continue;
    seen.add(item.source);
    out.push(`${item.source}=${item.fingerprint}`);
  }
  return out;
}

export async function captureSourceVersions(root, sources, previous) {
  if (!Array.isArray(sources)) return undefined;
  const known = new Set(previous?.sources ?? []);
  const stored = parseSourceVersions(previous?.source_versions);
  const fresh = await checkSources(root, sources.filter((source) => !known.has(source)));
  return sources.flatMap((source) => {
    if (known.has(source)) return Object.hasOwn(stored, source) ? [`${source}=${stored[source]}`] : [];
    return encodeSourceVersions(fresh.items.filter((item) => item.source === source));
  });
}

// Split `path#symbol` at the first `#`.
export function parseSource(source) {
  const text = String(source ?? '').trim();
  const at = text.indexOf('#');
  return at < 0 ? { path: text, symbol: '' } : { path: text.slice(0, at).trim(), symbol: text.slice(at + 1).trim() };
}

export function normalizeSources(value) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw invalid('sources must be a list of repo-relative paths');
  const clean = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') throw invalid('each source must be a non-empty string');
    const text = item.trim().replace(/\\/g, '/');
    const { path: file } = parseSource(text);
    if (file === '' || path.isAbsolute(file) || /^[A-Za-z]:/.test(file) || file.split('/').includes('..')) {
      throw invalid(`source must be a repo-relative path inside the project: ${item}`);
    }
    if (!clean.includes(text)) clean.push(text);
  }
  if (clean.length > MAX_SOURCES) throw invalid(`at most ${MAX_SOURCES} sources per note`);
  return clean;
}

// Check one source: ok | changed | missing | symbol-missing | outside | unknown.
async function checkOne(root, source, withRevision, expectedVersions) {
  const { path: file, symbol } = parseSource(source);
  if (typeof root?.readAnchor === 'function') {
    const remote = await root.readAnchor(file);
    if (remote.status !== 'ok' || typeof remote.text !== 'string') return { source, status: remote.status === 'ok' ? 'unknown' : remote.status };
    if (symbol && !remote.text.includes(symbol)) return { source, status: 'symbol-missing' };
    const fingerprint = sourceFingerprint(remote.text, symbol);
    const expected = Object.hasOwn(expectedVersions ?? {}, source) ? expectedVersions[source] : '';
    return { source, status: expected && expected !== fingerprint ? 'changed' : 'ok', fingerprint,
      ...(expected ? { expectedFingerprint: expected } : {}), ...(withRevision ? { revision: fingerprint } : {}) };
  }
  const target = path.resolve(root, file);
  if (file === '' || path.isAbsolute(file) || !isInside(root, target)) return { source, status: 'outside' };
  let info;
  let real;
  try {
    const [resolved, realRoot] = await Promise.all([fs.realpath(target), fs.realpath(root)]);
    if (!isInside(realRoot, resolved)) return { source, status: 'outside' };
    real = resolved;
    info = await fs.stat(real);
  } catch {
    return { source, status: 'missing' };
  }
  const details = withRevision ? { source, revision: `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}` } : { source };
  const expected = expectedVersions && Object.hasOwn(expectedVersions, source) ? expectedVersions[source] : '';
  if (!info.isFile()) return { ...details, status: expected ? 'changed' : symbol ? 'unknown' : 'ok' };
  if (symbol && info.size > MAX_SYMBOL_FILE_BYTES) return { ...details, status: 'unknown' };
  try {
    const large = info.size > MAX_SYMBOL_FILE_BYTES;
    const text = large ? '' : await fs.readFile(real, 'utf8');
    if (symbol !== '' && !text.includes(symbol)) return { ...details, status: 'symbol-missing' };
    const fingerprint = large ? await fileFingerprint(real) : sourceFingerprint(text, symbol);
    if (expected && expected !== fingerprint) {
      return { ...details, fingerprint, expectedFingerprint: expected, status: 'changed' };
    }
    return { ...details, fingerprint, status: 'ok' };
  } catch {
    return { source, status: 'missing' };
  }
}

// Sources that prevent model-facing reuse until they can be checked.
export function sourcesNeedingReview(check) {
  return check.items.filter(({ status }) => status !== 'ok');
}

export async function checkSources(root, sources, { withRevision = false, expectedVersions } = {}) {
  const list = Array.isArray(sources) ? sources.slice(0, MAX_SOURCES) : [];
  const remote = typeof root?.readAnchor === 'function';
  if (list.length === 0 || (!remote && (typeof root !== 'string' || !root))) return { items: [], broken: [] };
  const base = remote ? root : path.resolve(root);
  const versions = Array.isArray(expectedVersions) ? parseSourceVersions(expectedVersions) : expectedVersions;
  const items = await Promise.all(list.map((source) => checkOne(base, source, withRevision, versions)));
  return { items, broken: items.filter((item) => item.status !== 'ok' && item.status !== 'unknown') };
}

// Drop anchors a write adds that do not resolve in the workspace now.
export async function dropUnresolvedSources(root, requested, known = []) {
  if (!Array.isArray(requested)) return { sources: requested, dropped: [] };
  const added = requested.filter((source) => !known.includes(source));
  const dropped = (await checkSources(root, added)).broken;
  const skip = new Set(dropped.map(({ source }) => source));
  const kept = requested.filter((source) => !skip.has(source));
  // Nothing usable left: leave the note's anchors as they were.
  return { sources: kept.length === 0 && dropped.length > 0 ? undefined : kept, dropped };
}

// What to do once a note whose source changed has been checked against the current file.
export const RECHECK_HINT = 'Verify the note against the current file, then call memory_update with recheckSources: true (or fix the note).';

export function brokenNote(check) {
  const issues = check ? sourcesNeedingReview(check) : [];
  if (issues.length === 0) return '';
  const heading = check.broken.length ? 'sources changed' : 'sources could not be checked';
  return `${heading}; verify before relying: ${issues.map((item) => `${item.source} (${item.status})`).join(', ')}. ${RECHECK_HINT}`;
}

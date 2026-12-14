// Minimal, dependency-free YAML frontmatter for memory topic files.

// Frontmatter fields in canonical serialization order.
export const FRONTMATTER_FIELDS = Object.freeze([
  'name',
  'description',
  'type',
  'modified',
  'created',
  'source_session',
  'via',
  'status',
  'valid_from',
  'superseded_by',
  'kind',
  'env',
  'not_env',
  'run',
  'lookup',
  'verify',
  'edit',
  'avoid',
]);

const BODY = /^---[ \t]*\r?\n(?:---[ \t]*(?:\r?\n|$)|([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$))/;
const KEY_VALUE = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/;
const NEEDS_QUOTE = /^[-?:,\[\]{}#&*!|>'"%@`]/;
const COLON_SPACE = /:(?:[ \t]|$)/;
const HASH_SPACE = /[ \t]#/;

// Remove a UTF-8 byte-order mark.
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function normalizeNewlines(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n');
}

// Collapse whitespace to single spaces; cut to `max` characters with an ellipsis when `max` is given.
export function oneLine(value, max) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// Decode one plain or quoted frontmatter scalar.
function decodeScalar(raw) {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const decoded = JSON.parse(value);
      return typeof decoded === 'string' ? decoded : String(decoded);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

const LIST_FIELDS = new Set(['sources', 'source_versions', 'cited', 'cited_versions', 'cited_quotes', 'evidence_sessions',
  'env', 'not_env', 'run', 'lookup', 'verify', 'edit', 'avoid']);

function decodeList(raw) {
  const value = raw.trim();
  if (!value.startsWith('[') || !value.endsWith(']')) return decodeScalar(value) === '' ? [] : [decodeScalar(value)];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    /* plain scalars below */
  }
  return value.slice(1, -1).split(',').map(decodeScalar).filter((item) => item !== '');
}

// Parse the `key: value` lines of a frontmatter block.
function parseFields(block) {
  const data = {};
  let list = null;
  for (const line of block.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const item = list === null ? null : /^[ \t]*-[ \t]+(.*)$/.exec(line);
    if (item !== null) {
      const text = decodeScalar(item[1]);
      if (text !== '') list.push(text);
      continue;
    }
    list = null;
    const match = KEY_VALUE.exec(line);
    if (match === null) continue;
    if (LIST_FIELDS.has(match[1])) {
      data[match[1]] = match[2].trim() === '' ? [] : decodeList(match[2]);
      if (match[2].trim() === '') list = data[match[1]];
      continue;
    }
    data[match[1]] = decodeScalar(match[2]);
  }
  return data;
}

// Parse a memory file into its frontmatter fields and body.
export function parseFrontmatter(input) {
  const raw = Buffer.isBuffer(input)
    ? input.toString('utf8')
    : input === undefined || input === null
      ? ''
      : String(input);
  const text = normalizeNewlines(stripBom(raw));
  const match = BODY.exec(text);
  if (match === null) {
    const data = {};
    return {
      data,
      frontmatter: data,
      body: text.replace(/\n+$/, ''),
      hasFrontmatter: false,
      raw,
    };
  }
  const data = parseFields(match[1] ?? '');
  const body = text.slice(match[0].length).replace(/^\n/, '').replace(/\n+$/, '');
  return { data, frontmatter: data, body, hasFrontmatter: true, raw };
}

function encodeScalar(value) {
  let text = String(value ?? '');
  text = normalizeNewlines(text).replace(/\n+/g, ' ').trim();
  if (text === '') return '';
  const needsQuote =
    text !== text.trim() ||
    NEEDS_QUOTE.test(text) ||
    COLON_SPACE.test(text) ||
    HASH_SPACE.test(text) ||
    text.includes('"');
  return needsQuote ? JSON.stringify(text) : text;
}

// Build canonical, stable frontmatter + body text.
export function stringifyFrontmatter(data, body) {
  const fields = [];
  const seen = new Set();
  for (const key of FRONTMATTER_FIELDS) {
    if (data !== null && typeof data === 'object' && data[key] !== undefined && data[key] !== null) {
      fields.push([key, data[key]]);
      seen.add(key);
    }
  }
  if (data !== null && typeof data === 'object') {
    for (const key of Object.keys(data).sort()) {
      if (seen.has(key)) continue;
      if (data[key] === undefined || data[key] === null) continue;
      fields.push([key, data[key]]);
    }
  }
  const header = fields
    .filter(([, value]) => !Array.isArray(value) || value.length > 0)
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? JSON.stringify(value.map(String)) : encodeScalar(value)}`)
    .join('\n');
  const prefix = header === '' ? '---\n---\n' : `---\n${header}\n---\n`;
  const text = normalizeNewlines(String(body ?? '')).replace(/^\n+/, '').replace(/\n+$/, '');
  return text === '' ? prefix : `${prefix}\n${text}\n`;
}

// Pure helpers for the Wiki tab. No imports on purpose: normalize.js calls
// `normalizeWiki`, so this file must not import back from it.

export const WIKI_INDEX_FILE = 'wiki_index.md';
export const WIKI_HEALTH_KINDS = ['orphan', 'stale', 'unverified', 'unused'];
const DAY_MS = 86400000;
const DEFAULT_VERIFY_DAYS = 30;

function num(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function strings(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

/** A wiki page entry (the generated index is not a page). */
export function isWikiPage(entry) {
  return Boolean(entry && entry.type === 'wiki' && entry.file !== WIKI_INDEX_FILE);
}

/** Whole days since a `YYYY-MM-DD` date; null when the date is missing or unreadable. */
export function wikiAgeDays(date, now = Date.now()) {
  const text = typeof date === 'string' ? date.trim() : '';
  if (text === '') return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((now - ms) / DAY_MS));
}

/** Verified more than `verifyDays` ago. A page without a date is unverified, not stale. */
export function isWikiStale(date, verifyDays = DEFAULT_VERIFY_DAYS, now = Date.now()) {
  const age = wikiAgeDays(date, now);
  return age !== null && age > verifyDays;
}

/**
 * The `wiki` block of the status payload. Every part is optional: a backend
 * without it (or with part of it) falls back to what the entries show.
 */
export function normalizeWiki(raw, entries, now = Date.now()) {
  const record = raw && typeof raw === 'object' ? raw : {};
  const pages = (Array.isArray(entries) ? entries : []).filter(isWikiPage);
  const notes = (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.type !== 'wiki');
  const verifyDays = record.verifyDays !== undefined && num(record.verifyDays, 0) > 0
    ? num(record.verifyDays, DEFAULT_VERIFY_DAYS)
    : DEFAULT_VERIFY_DAYS;

  let categories;
  if (Array.isArray(record.categories)) {
    categories = record.categories
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({ name: typeof item.name === 'string' ? item.name : '', files: strings(item.files) }));
  } else {
    const byName = new Map();
    for (const page of pages) {
      const name = typeof page.category === 'string' ? page.category : '';
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(page.file);
    }
    categories = [...byName].map(([name, files]) => ({ name, files }));
  }
  // Named categories alphabetically when we had to build them; Other (name '') last either way.
  if (!Array.isArray(record.categories)) categories.sort((left, right) => left.name.localeCompare(right.name));
  categories = [...categories.filter((item) => item.name !== ''), ...categories.filter((item) => item.name === '')];

  const links = {};
  if (record.links && typeof record.links === 'object') {
    for (const [file, value] of Object.entries(record.links)) {
      if (value && typeof value === 'object') links[file] = { out: strings(value.out), in: strings(value.in) };
    }
  }

  let health;
  if (Array.isArray(record.health)) {
    health = record.health
      .filter((item) => item && typeof item === 'object' && typeof item.file === 'string' && WIKI_HEALTH_KINDS.includes(item.kind))
      .map((item) => ({ file: item.file, kind: item.kind, detail: typeof item.detail === 'string' ? item.detail : '' }));
  } else {
    // Without the backend's lint, the verify date alone gives two of the four signals.
    health = [];
    for (const page of pages) {
      if (!page.wikiVerified) health.push({ file: page.file, kind: 'unverified', detail: '' });
      else if (isWikiStale(page.wikiVerified, verifyDays, now)) health.push({ file: page.file, kind: 'stale', detail: page.wikiVerified });
    }
  }

  const index = record.index && typeof record.index === 'object' ? record.index : {};
  return {
    pages: record.pages !== undefined ? num(record.pages, pages.length) : pages.length,
    chars: record.chars !== undefined ? num(record.chars, 0) : pages.reduce((sum, page) => sum + num(page.bytes, 0), 0),
    notesChars: record.notesChars !== undefined ? num(record.notesChars, 0) : notes.reduce((sum, note) => sum + num(note.bytes, 0), 0),
    pageMaxChars: num(record.pageMaxChars, 0),
    totalMaxChars: num(record.totalMaxChars, 0),
    index: {
      file: typeof index.file === 'string' && index.file !== '' ? index.file : WIKI_INDEX_FILE,
      exists: index.exists === true,
    },
    hubs: Array.isArray(record.hubs) ? strings(record.hubs) : pages.filter((page) => page.hub === true).map((page) => page.file),
    categories,
    links,
    health,
    verifyDays,
  };
}

/** `{out, in}` file lists for one page or note; empty when the backend has none. */
export function wikiLinksOf(wiki, file) {
  const links = wiki && wiki.links && wiki.links[file];
  return { out: links ? links.out : [], in: links ? links.in : [] };
}

/** True when MEMORY.md lists the page, so it loads into every session. */
export function isListedInIndex(wiki, file) {
  return Boolean(wiki && Array.isArray(wiki.hubs) && wiki.hubs.includes(file));
}

/** file -> [{kind, detail}] */
export function healthByFile(wiki) {
  const map = new Map();
  for (const item of wiki && Array.isArray(wiki.health) ? wiki.health : []) {
    if (!map.has(item.file)) map.set(item.file, []);
    map.get(item.file).push({ kind: item.kind, detail: item.detail });
  }
  return map;
}

/** `{orphan, stale, unverified, unused}`: how many of these pages carry each signal. */
export function wikiHealthCounts(wiki, pages) {
  const files = new Set((Array.isArray(pages) ? pages : []).map((page) => page.file));
  const counts = { orphan: 0, stale: 0, unverified: 0, unused: 0 };
  for (const [file, items] of healthByFile(wiki)) {
    if (!files.has(file)) continue;
    for (const kind of new Set(items.map((item) => item.kind))) counts[kind] += 1;
  }
  return counts;
}

/** Search by title/description/category/file, optionally narrowed to one health signal. */
export function filterWikiPages(pages, wiki, options = {}) {
  const needle = String(options.query === undefined || options.query === null ? '' : options.query).trim().toLowerCase();
  const terms = needle.split(/\s+/).filter(Boolean);
  const health = WIKI_HEALTH_KINDS.includes(options.kind) ? healthByFile(wiki) : null;
  return (Array.isArray(pages) ? pages : []).filter((page) => {
    if (health && !(health.get(page.file) || []).some((item) => item.kind === options.kind)) return false;
    if (terms.length === 0) return true;
    const haystack = [page.name, page.description, page.category, page.file].join('\n').toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/**
 * Pages grouped for the list: hubs pinned first (`key: 'hubs'`), then each
 * category in the backend's order, Other (`name: ''`) last. A page appears once.
 */
export function groupWikiPages(pages, wiki) {
  const list = Array.isArray(pages) ? pages : [];
  const byFile = new Map(list.map((page) => [page.file, page]));
  const used = new Set();
  const take = (files) => {
    const out = [];
    for (const file of files) {
      const page = byFile.get(file);
      if (page && !used.has(file)) {
        used.add(file);
        out.push(page);
      }
    }
    return out;
  };
  const groups = [];
  // Only the hub flag pins a page. `wiki.hubs` is what MEMORY.md lists, which is every page of a small wiki.
  const hubs = take(list.filter((page) => page.hub === true).map((page) => page.file));
  if (hubs.length > 0) groups.push({ key: 'hubs', name: '', hub: true, entries: hubs });

  const named = new Map();
  let other = [];
  for (const category of wiki && Array.isArray(wiki.categories) ? wiki.categories : []) {
    const found = take(category.files);
    if (found.length === 0) continue;
    if (category.name === '') other = other.concat(found);
    else named.set(category.name, (named.get(category.name) || []).concat(found));
  }
  // Pages the backend's category list did not mention keep the category on the entry.
  const rest = list
    .filter((page) => !used.has(page.file))
    .sort((left, right) => String(left.name).localeCompare(String(right.name)));
  for (const page of rest) {
    used.add(page.file);
    const name = typeof page.category === 'string' ? page.category : '';
    if (name === '') other.push(page);
    else named.set(name, (named.get(name) || []).concat(page));
  }
  for (const [name, entries] of named) groups.push({ key: 'c:' + name, name, hub: false, entries });
  if (other.length > 0) groups.push({ key: 'other', name: '', hub: false, entries: other });
  return groups;
}

/**
 * Where `[[slug]]` points: `file-name`, `file-name.md` or the slug of a
 * `wiki_slug.md` page. The generated index counts when it exists.
 */
export function resolveWikiLink(entries, slug, indexExists = false) {
  const stem = String(slug === undefined || slug === null ? '' : slug).trim().replace(/\.md$/i, '');
  if (stem === '') return null;
  const list = Array.isArray(entries) ? entries : [];
  const found = list.find((entry) => entry.file === stem + '.md') || list.find((entry) => entry.file === 'wiki_' + stem + '.md');
  if (found) return found;
  if (indexExists && stem === 'wiki_index') return { file: WIKI_INDEX_FILE, name: WIKI_INDEX_FILE, type: 'wiki', description: '', virtual: true };
  return null;
}

/** One `cited` item: `session:<id>`, `agent:<preset>/<file>` or a note file name. */
export function parseCited(item) {
  const value = String(item === undefined || item === null ? '' : item).trim();
  const session = /^session:(.+)$/.exec(value);
  if (session) return { kind: 'session', id: session[1], value };
  const agent = /^agent:(.+)$/.exec(value);
  if (agent) return { kind: 'agent', name: agent[1], value };
  return { kind: 'note', file: value, value };
}

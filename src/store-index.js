// Formatting, ordering and budgeting of the Markdown indexes.

import { MEMORY_FILE_RE, WIKI_INDEX_PAGES, isWikiName, byteLength, splitLines, countLines, truncateBytes } from './store-format.js';

// One index line.
export const INDEX_LINE_MAX_CHARS = 200;
// Short scope tags from frontmatter: `[staging]` (env) and `[not production]` (not_env).
export function indexTags(meta) {
  const list = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item !== '') : []);
  const env = list(meta.env);
  const notEnv = list(meta.not_env);
  return [env.length > 0 ? `[${env.join('/')}]` : '', notEnv.length > 0 ? `[not ${notEnv.join('/')}]` : ''].filter(Boolean).join(' ');
}

export function indexLine(meta, tags = indexTags(meta)) {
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

export const MOVED_TO_RE = /—\s*MOVED TO\s*\[\[[^\]\n]+\]\]/iu;

// Extract the first Markdown link target of one index line.
export function referencedFile(line) {
  const match = /\]\(([^()]*)\)/.exec(line);
  if (match === null) return undefined;
  return match[1].trim();
}

// A compact link must remain readable by memory_read. Keep a human title
// when the filename is opaque and the summary doesn't already say it.
export function compactIndexLine(line, prefix = '') {
  const file = referencedFile(line);
  if (!file || !line.startsWith('- [')) return line;
  const link = line.indexOf('](');
  const title = line.slice(3, link).trim();
  const tail = line.slice(line.indexOf(')', link) + 1);
  const comparable = text => text.toLowerCase().replace(/[\s_.-]/gu, '');
  const label = comparable(title);
  const redundant = comparable(file.slice(0, -3)).includes(label) || comparable(tail).includes(label);
  const lead = '- ' + prefix + file;
  return redundant ? lead + tail : lead + ' — ' + title + tail;
}

// Provenance alone is not a warning.
export const INDEX_MARKERS = Object.freeze({
  sources: ' (source-linked: memory_read checks for changes)',
  evidence: ' (evidence-linked)',
  snapshot: ' (historical observation: verify the current state before use)',
});

function isWikiLine(line) {
  return isWikiName(referencedFile(line));
}

// Wiki pages by category for `wiki_index.md`: named categories A-Z, then the pages without one under `''` (shown as "Other").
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

// The text of `wiki_index.md` (without frontmatter): one section per category.
export function wikiIndexBody(pages) {
  const sections = wikiCategoryGroups(pages).map(({ name, pages: list }) =>
    [`## ${name === '' ? 'Other' : name}`, ...list.map((page) => indexLine(page))].join('\n'));
  return ['# Wiki index', ...sections].join('\n\n');
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DECAY_GRACE_DAYS = 30;
const DECAY_HALF_LIFE_DAYS = 60;

// Smooth exponential decay after a 30-day grace window so old high-read notes
// do not permanently crowd out fresh active notes in the opening index.
export function decayedUsage(reads, modifiedMs, now = Date.now()) {
  const count = Number(reads) || 0;
  if (count <= 0) return 0;
  if (!(modifiedMs > 0) || !(now > modifiedMs)) return count;
  const ageDays = (now - modifiedMs) / DAY_MS;
  if (ageDays <= DECAY_GRACE_DAYS) return count;
  return count * (0.5 ** ((ageDays - DECAY_GRACE_DAYS) / DECAY_HALF_LIFE_DAYS));
}

// The pages MEMORY.md lists: hubs first, then the most used (reads), at most `WIKI_INDEX_PAGES`.
export function wikiListedPages(pages, usage = {}, now = Date.now()) {
  const used = (page) => decayedUsage(usage[page.file], Date.parse(page.modified ?? '') || 0, now);
  return [...pages]
    .sort((a, b) => Number(b.hub === true) - Number(a.hub === true) || used(b) - used(a) || a.file.localeCompare(b.file))
    .slice(0, WIKI_INDEX_PAGES);
}

// True when one link target is a plain memory topic file name.
export function isIndexEntryReference(reference) {
  return typeof reference === 'string' && MEMORY_FILE_RE.test(reference);
}

// Marker line used whenever the injected index is shortened.
export const INDEX_TRUNCATION_MARKER =
  '<!-- … index truncated at the read limit; content past this line is not loaded … -->';

// The index is read from the top and everything past the line or byte limit is dropped, so the first entries are the ones that have to carry the important notes.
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

// Reorder entry lines for an over-budget index without moving any other line: entry lines are permuted among the positions entry lines already occupy.
export function orderByUsage(lines, usage, modified = new Map(), now = Date.now()) {
  const score = (line) => {
    const reference = referencedFile(line);
    return isIndexEntryReference(reference) ? Number(usage[reference]) || 0 : -1;
  };
  const slots = lines.map((line, index) => (score(line) >= 0 ? index : -1)).filter((index) => index >= 0);
  const entries = slots.map((index, order) => {
    const at = Date.parse(modified.get(referencedFile(lines[index])) ?? '') || 0;
    return {
      line: lines[index],
      order,
      used: decayedUsage(score(lines[index]), at, now),
      at,
    };
  });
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

export function buildIndexHead(text, maxLines, maxBytes, usage, modified) {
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

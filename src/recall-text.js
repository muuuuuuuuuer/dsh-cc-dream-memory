/** Read selected notes and assemble the prompt within its character budget. */

import {
  currentBody, currentFactLines, isCurrentPage, MEMORY_CAVEAT_RE as CAVEAT_LINE, memoryBodyLines,
  observedEvidenceSection, stripObservedEvidence,
} from './memory-body.js';
import { tokenize } from './policy.js';
import { wikiNoteSources } from './wiki-citations.js';
import { memoryUseRules, useLine, useOf } from './memory-applicability.js';
import { bodyQueryTerms, manifestDescription, extractTechnicalIdentifiers, MANIFEST_DESCRIPTION_CHARS } from './recall-candidates.js';

export const DEFAULT_MAX_CHARS = 12_000;
const CLIPPED_BODY = '…(use memory_read for the rest)';
export const WRAPPER_OPEN = '<system-reminder>';
export const WRAPPER_INTRO =
  'Earlier memory for context. Current instructions win. Match each fact to its stated field and environment. Leave unsupported facts unknown.';
const FAILURE_WRAPPER_INTRO =
  'Recent tool failure. Follow current instructions. Check scope and verify before relying on this memory.';
export const WRAPPER_CLOSE = '</system-reminder>';
const PASSAGE_BREAK = /^\s*(?:$|#{1,6}\s)/u;

/** Find the source paragraph and any trailing caveats in its section. */
function matchedPassage(lines, match) {
  const breaks = (index) => !lines[index].fenced && PASSAGE_BREAK.test(lines[index].line);
  const caveat = (index) => !lines[index].fenced && CAVEAT_LINE.test(lines[index].line);
  let start = match.line;
  let end = start + 1;
  while (start > 0 && !breaks(start - 1)) start--;
  while (caveat(start)) {
    let before = start - 1;
    while (before >= 0 && lines[before].line.trim() === '') before--;
    if (before < 0 || breaks(before)) break;
    start = before;
    while (start > 0 && !breaks(start - 1)) start--;
  }
  while (end < lines.length && !breaks(end)) end++;
  // A caveat may be separated from its paragraph by a blank line.
  for (let next = end; next < lines.length;) {
    if (lines[next].line.trim() === '') { next++; continue; }
    if (!caveat(next)) break;
    end = next + 1;
    while (end < lines.length && !breaks(end)) end++;
    next = end;
  }
  const excerpt = lines.slice(start, end).map(({ line }) => line).join('\n').trim();
  return { start, end, text: match.heading ? `### ${match.heading}\n${excerpt}` : excerpt };
}

/** Section heading of one attached memory, then its use fields on one line. */
export function recallHeader(item) {
  const updated = typeof item?.modified === 'string' && item.modified !== '' ? ` (updated ${item.modified.slice(0, 10)})` : '';
  const meter = item?.outcomeMeter ? ` ${item.outcomeMeter}` : '';
  const use = [!item?.verifyFirst && useLine(memoryUseRules('', item?.frontmatter)),
    ...(item?.sourceConditions ?? [])].filter(Boolean).join('\n');
  return `## ${item?.scope ? `${item.scope}/` : ''}${String(item?.file ?? '')}${updated}${meter}${use ? `\n${use}` : ''}`;
}

/** Clip raw body text to a character budget, leaving the read-more pointer. */
function clipBody(text, limit) {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  const room = limit - CLIPPED_BODY.length;
  if (room < 0) return '';
  return `${text.slice(0, room).trimEnd()}${CLIPPED_BODY}`;
}

function recallBodyWithinBudget(body, match, limit, applicability = '', whole = false) {
  const text = body.trim();
  if ((whole || !match?.excerptOnly) && text.length <= limit) return { text, mode: 'full' };
  const lines = [...memoryBodyLines(body)];
  const lead = applicability ? `When to use: ${applicability}\n` : '';
  const pointer = { text: lead.length + CLIPPED_BODY.length <= limit ? lead + CLIPPED_BODY : CLIPPED_BODY, mode: 'pointer' };
  // A slice chosen by word overlap can drop the step that answers the question.
  if (whole) return pointer;
  if (match) {
    // A procedure read whole keeps its steps; a slice chosen by keywords can miss them.
    if (match.wholeProse) {
      const prose = `${lead}${stripObservedEvidence(text).trim()}`;
      if (prose.length <= limit) return { text: prose, mode: 'full' };
    }
    const readMore = match.includeReadMore === false ? '' : `\n${CLIPPED_BODY}`;
    const render = (parts) => `${lead}${parts.map((part) => part.text).join('\n\n')}${readMore}`;
    const parts = [matchedPassage(lines, match)];
    if (render(parts).length > limit) return pointer;
    for (const extra of match.extraMatches ?? []) {
      const range = matchedPassage(lines, extra);
      if (parts.some((part) => part.start === range.start && part.end === range.end)) continue;
      const trial = [...parts, range].sort((a, b) => a.start - b.start);
      if (render(trial).length <= limit) parts.splice(0, parts.length, ...trial);
    }
    return { text: render(parts), mode: 'passages', ranges: parts };
  }
  if (applicability || lines.some(({ line, fenced }) => !fenced && CAVEAT_LINE.test(line))) return pointer;
  const prefix = clipBody(text, limit);
  return prefix === CLIPPED_BODY ? pointer : { text: prefix, mode: 'prefix' };
}

/**
 * Render the attached background message.
 *
 * The returned text (wrapper included) is never longer than `maxChars`. An
 * opening recall gives each note whole or as a read-more pointer. A failure
 * recall keeps the selected match and its caveats, which share a source
 * paragraph. A paragraph that cannot fit with its caveats is represented by a
 * read-more pointer.
 *
 * @param {Array<{file:string,scope?:string,modified?:string,body:string}>} items
 * @param {{maxChars?:number,attached?:object[]}} [options] `attached`, when an
 *   array, receives the item and its delivered text, mode and passage locations.
 * @returns {string} the message text, or '' when nothing fits.
 */
/** Neutralize prompt-envelope tags embedded in note bodies or headers so recalled text cannot break out of `<system-reminder>`. */
function escapeRecallTags(text) {
  return String(text ?? '').replace(
    /<(\/?(?:system-reminder|rules|instructions|index|user-index|memory-store|budget-notice|preloaded-notes|transcript)\b)/giu,
    '&lt;$1',
  );
}

export function buildRecallText(items, { maxChars = DEFAULT_MAX_CHARS, attached, failure = false } = {}) {
  const capValue = Number(maxChars);
  const cap = Number.isFinite(capValue) && capValue >= 0 ? Math.trunc(capValue) : DEFAULT_MAX_CHARS;
  if (Array.isArray(attached)) attached.length = 0;
  const present = (Array.isArray(items) ? items : [])
    .filter((item) => typeof item?.body === 'string' && item.body.trim() !== '' && isCurrentPage(item))
    .map((item) => ({ item, header: escapeRecallTags(recallHeader(item)), body: escapeRecallTags(currentBody(item.body)) }))
    .filter(({ body }) => body.trim() !== '');
  if (present.length === 0 || cap === 0) return '';
  const head = `${WRAPPER_OPEN}\n${failure ? FAILURE_WRAPPER_INTRO : WRAPPER_INTRO}\n\n`;
  const tail = `\n${WRAPPER_CLOSE}`;
  // Keep selector order. Drop lower-priority files until every retained file
  // has room for its text or a pointer to the full note.
  while (present.length > 0) {
    const overhead = head.length + tail.length + 2 * (present.length - 1)
      + present.reduce((sum, section) => sum + section.header.length + 1, 0);
    const full = present.map(({ body }) => body.trim().length);
    const floors = full.map((length, index) => present[index].item.match?.excerptOnly
      ? CLIPPED_BODY.length : Math.min(length, CLIPPED_BODY.length));
    let spare = cap - overhead - floors.reduce((sum, value) => sum + value, 0);
    if (spare < 0) {
      present.pop();
      continue;
    }
    // Give each item its evidence before allocating space to lower-priority bodies.
    const sections = present.map(({ body, header, item }, index) => {
      const limit = floors[index] + spare;
      const delivered = item.verifyFirst ? { text: clipBody(escapeRecallTags(item.verifyFirst), limit), mode: 'pointer' }
        : recallBodyWithinBudget(body, item.match, limit, item.applicability, !failure);
      spare -= Math.max(0, delivered.text.length - floors[index]);
      const mode = item.evidenceOnly && delivered.mode === 'full' ? 'evidence' : delivered.mode;
      attached?.push({ item, ...delivered, mode, clipped: mode !== 'full' });
      return `${header}\n${delivered.text}`;
    });
    return `${head}${sections.join('\n\n')}${tail}`;
  }
  return '';
}

/**
 * Check whether a rendered Wiki section practically covers a cited note:
 * every concrete anchor (inline code/commands, technical identifiers, multi-digit
 * numbers/exit codes) from the note's current body must appear in the Wiki text,
 * alongside meaningful content token overlap (so stub/index pages never drop notes).
 */
const CAVEAT_CONSTRAINT_RE = /\b(?:never|do not|don't|only|except|avoid|must not|cannot|can't)\b|不要|不能|禁止|仅限|只在|只限|除外|绝不|千万别/iu;

function wikiCoversNote(wikiText, noteBody) {
  const noteCurrent = currentBody(noteBody);
  const wikiLower = String(wikiText ?? '').toLowerCase();
  const wikiCompact = wikiLower.replace(/\s+/gu, ' ');
  const noteTerms = bodyQueryTerms([...tokenize(noteCurrent)]);
  if (noteTerms.length === 0) return false;

  for (const match of noteCurrent.matchAll(/`([^`\n]{2,})`/gu)) {
    const code = match[1].trim().toLowerCase().replace(/\s+/gu, ' ');
    if (code && !wikiCompact.includes(code)) return false;
  }
  for (const id of extractTechnicalIdentifiers(noteCurrent)) {
    if (!wikiLower.includes(id)) return false;
  }
  for (const match of noteCurrent.matchAll(/\b\d{2,}\b/gu)) {
    const num = match[0];
    if (!new RegExp(`\\b${num}\\b`, 'u').test(wikiLower)) return false;
  }

  const wikiTerms = tokenize(wikiText);
  // Preserve safety caveats: if a direct note carries an explicit caveat or
  // applicability restriction whose substance is absent from the Wiki text,
  // keep the direct note instead of dropping it during Wiki deduplication.
  for (const { line, fenced } of memoryBodyLines(noteCurrent)) {
    if (fenced || !CAVEAT_LINE.test(line) || !CAVEAT_CONSTRAINT_RE.test(line)) continue;
    const caveatTerms = bodyQueryTerms([...tokenize(line)]);
    if (caveatTerms.length >= 2) {
      const caveatShared = caveatTerms.filter((term) => wikiTerms.has(term)).length;
      if (caveatShared / caveatTerms.length < 0.5) return false;
    }
  }

  const shared = noteTerms.filter((term) => wikiTerms.has(term)).length;
  return shared / noteTerms.length >= 0.5;
}

/**
 * Remove a cited note when a rendered Wiki guide already delivers its concrete
 * anchors and core content after budget allocation.
 */
export function renderRecallItems(items, maxChars, failure) {
  const render = (picked) => {
    const attached = [];
    const text = buildRecallText(picked, { maxChars, attached, failure });
    return { attached, text };
  };
  let picked = items;
  let delivery = render(picked);
  if (items.length <= 1 || !items.some((item) => item.citedNotes.length > 0)) return delivery;

  const removed = [];
  for (const item of items) {
    if (item.citedNotes.length > 0) continue;
    const wikis = picked.filter((wiki) => wiki.scope === item.scope && wiki.citedNotes.includes(item.file));
    if (wikis.length === 0) continue;
    if (currentFactLines(item.body).length === 0) continue;
    const remaining = picked.filter((candidate) => candidate !== item);
    const trial = render(remaining);
    const covered = ({ body, wikis }) => trial.attached.some((section) =>
      wikis.includes(section.item)
      && section.mode !== 'pointer'
      && section.mode !== 'prefix'
      && wikiCoversNote(section.text, body));
    const source = { body: item.body, wikis };
    if (covered(source) && removed.every(covered)) {
      removed.push(source);
      picked = remaining;
      delivery = trial;
      continue;
    }
    // Pointer/evidence cooperation: when a rendered Wiki already covers the
    // note's prose and the note only contributes verbatim `## Observed Evidence`
    // anchors not copied into the Wiki, attach only the compact evidence block
    // instead of duplicating the entire prose body.
    const evidenceOnly = observedEvidenceSection(item.body);
    const proseOnly = stripObservedEvidence(item.body);
    if (evidenceOnly !== '' && proseOnly.trim() !== '' && evidenceOnly.length < currentBody(item.body).length) {
      const proseCovered = delivery.attached.some((section) =>
        wikis.includes(section.item)
        && section.mode !== 'pointer'
        && section.mode !== 'prefix'
        && wikiCoversNote(section.text, proseOnly));
      if (proseCovered) {
        const evidenceItem = { ...item, body: evidenceOnly, evidenceOnly: true };
        const compacted = picked.map((candidate) => (candidate === item ? evidenceItem : candidate));
        const compactTrial = render(compacted);
        const stillCovers = compactTrial.attached.some((section) => wikis.includes(section.item)
          && section.mode !== 'pointer' && section.mode !== 'prefix' && wikiCoversNote(section.text, proseOnly));
        if (stillCovers && compactTrial.attached.some(({ item, mode }) => item === evidenceItem && mode === 'evidence')
          && removed.every((entry) => compactTrial.attached.some((section) =>
          entry.wikis.includes(section.item)
          && section.mode !== 'pointer'
          && section.mode !== 'prefix'
          && wikiCoversNote(section.text, entry.body)))) {
          picked = compacted;
          delivery = compactTrial;
        }
      }
    }
  }
  return delivery;
}

/** Read one ranked metadata entry into a recall item carrying its version. */
export async function readRecallItem(store, entry) {
  try {
    // Each layer is its own single-scope store; `entry.scope` only labels it.
    const read = await store.readEntry(entry.file);
    if (!read || typeof read.body !== 'string' || read.body.trim() === '') return null;
    return {
      file: entry.file,
      scope: entry.scope,
      project: entry.project,
      modified: typeof entry.modified === 'string' ? entry.modified : '',
      body: read.body,
      frontmatter: useOf(read.frontmatter),
      citedNotes: wikiNoteSources(entry.cited),
      ...(entry.type === 'wiki' ? { applicability: manifestDescription(entry, MANIFEST_DESCRIPTION_CHARS) } : {}),
      revision: read.revision ?? entry.revision,
    };
  } catch {
    return null;
  }
}

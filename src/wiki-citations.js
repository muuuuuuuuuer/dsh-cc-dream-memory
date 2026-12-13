import { currentBody, currentFactLines, memoryBodyLines, stripObservedEvidence } from './memory-body.js';
import { isMemoryNoteFile, isWikiName } from './store-format.js';
import { isUserLayerFile } from './user-layer.js';
import { memoryUseRules } from './memory-applicability.js';
import { bodyHashOf } from './memory-version.js';
import { parseWikiCitation } from './wiki-reference.js';

export { parseWikiCitation };

export const WIKI_CITED_MAX = 20;

// Keep old body-only versions for plain notes. A matching quote cannot make
// a procedure portable across a change of scope, actions or verification.
export function wikiSourceVersion(body, data = {}) {
  const rules = memoryUseRules(body, data);
  if (data.valid_from) rules.validFrom = data.valid_from;
  const text = bodyHashOf(body);
  return Object.keys(rules).length ? `${text}:${bodyHashOf(JSON.stringify(rules))}` : text;
}

export function sameWikiConditions(before, after) {
  return before.split(':')[1] === after.split(':')[1];
}

/** Ordinary notes that supply evidence, independent of navigation links. */
export function wikiNoteSources(cited) {
  if (!Array.isArray(cited)) return [];
  return [...new Set(cited.map(parseWikiCitation).filter(({ kind }) => kind === 'note').map(({ file }) => file))];
}

/** Existing pages remain held until they cite the latest explicit correction. */
export function wikiCorrectionSources(cited, corrections) {
  if (!cited?.length || !corrections || Object.keys(corrections).length === 0) return [];
  const pending = new Set();
  for (const source of cited) {
    const { kind, file, correction } = parseWikiCitation(source);
    if (kind === 'note' && Object.hasOwn(corrections, file) && corrections[file] !== correction) pending.add(file);
  }
  return [...pending];
}

const LINK_RE = /\[\[([^\]\n|]+?)(?:\|[^\]\n]*)?\]\]/gu;

/**
 * The `[[targets]]` of a body, outside code fences and history (`- Superseded:`
 * lines and anything under `## History`): a page no longer links a file once the
 * link moved into history, so deleting that file must not be blocked by it.
 */
export function wikiLinks(body) {
  const targets = new Set();
  for (const { line, fenced } of memoryBodyLines(currentBody(body))) {
    if (fenced) continue;
    for (const match of line.matchAll(LINK_RE)) targets.add(match[1].trim());
  }
  return [...targets];
}

// A link alone is navigation. Only an active fact copied verbatim from an
// ordinary note establishes a version dependency. Never use this as proof.
function factTexts(body) {
  return currentFactLines(stripObservedEvidence(body)).filter(fact => !fact.fenced)
    .map(({ text, heading }) => heading ? text.slice(heading.length + 3) : text);
}

export async function copiedWikiSources(store, page, { newerOnly = false } = {}) {
  const cited = new Set(wikiNoteSources(page.frontmatter.cited));
  const facts = new Set(factTexts(page.body));
  const versions = new Map();
  for (const target of wikiLinks(page.body)) {
    const file = target.replace(/\.md$/iu, '') + '.md';
    if (!isMemoryNoteFile(file) || isWikiName(file) || isUserLayerFile(file) || cited.has(file)) continue;
    const note = await store.readEntry(file).catch(error => {
      if (error.code !== 'NOT_FOUND') throw error;
    });
    if (!note || cited.has(note.file) || versions.has(note.file)) continue;
    if (newerOnly && !(Date.parse(note.frontmatter.modified) > Date.parse(page.frontmatter.modified))) continue;
    if (factTexts(note.body).some(text => facts.has(text))) {
      versions.set(note.file, wikiSourceVersion(note.body, note.frontmatter));
    }
  }
  return versions;
}

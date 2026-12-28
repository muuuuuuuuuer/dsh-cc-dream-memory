// Wiki pages: the layer only Dream writes.
import { TUNING } from './config.js';
import { currentBody, currentFactsInContext, isCurrentPage } from './memory-body.js';
import { declaredEnvironments, environmentBits, memoryUseRules } from './memory-applicability.js';
import { wikiCorrectionSources, wikiLinks, wikiNoteSources } from './wiki-citations.js';
import { WIKI_INDEX_FILE, WIKI_PREFIX, isWikiFile } from './store-format.js';
import { mapNoteFiles } from './async-io.js';
import { wikiCategoryGroups } from './store-index.js';

// Days after the last cited update before a page is marked `stale`.
export const WIKI_VERIFY_DAYS = 30;
export const WIKI_SUSPECT_PAGES = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

export { wikiLinks };

export function resolveWikiLink(target, files) {
  const stem = String(target).trim().replace(/\.md$/iu, '');
  // The generated index is always there once a page exists, and a page may link it.
  if (`${stem}.md` === WIKI_INDEX_FILE) return WIKI_INDEX_FILE;
  return [`${stem}.md`, `${WIKI_PREFIX}${stem}.md`].find((file) => files.has(file)) ?? '';
}

export function wikiLimits(config) {
  return {
    page: Number(config?.wikiPageMaxChars) > 0 ? Number(config.wikiPageMaxChars) : TUNING.wikiPageMaxChars,
    total: Number(config?.wikiTotalMaxChars) > 0 ? Number(config.wikiTotalMaxChars) : 0,
  };
}

export async function wikiUsage(store, files, known) {
  const names = [...(files ?? (await store.listEntries('project')).map(({ file }) => file))];
  const hidden = new Set();
  const read = async (file) => {
    if (known?.has(file)) return known.get(file);
    const entry = await store.readEntry(file, 'project').catch(() => null);
    if (entry && !isCurrentPage(entry)) hidden.add(file);
    return entry?.body;
  };
  const pages = await mapNoteFiles(names.filter(isWikiFile), async (file) => [file, (await read(file)) ?? '']);
  const notes = await mapNoteFiles(names.filter((file) => !isWikiFile(file) && file !== WIKI_INDEX_FILE), async (file) => [file, (await read(file)) ?? '']);
  const chars = (items) => items.reduce((sum, [, body]) => sum + body.length, 0);
  return { pages: pages.length, chars: chars(pages), notesChars: chars(notes), bodies: new Map(pages), noteBodies: new Map(notes), hidden };
}

// Detect copies without guessing whether two differently worded guides mean the same thing.
export function duplicateWikiBody(body, { bodies, noteBodies, hidden }) {
  const facts = currentFactsInContext(body).join('\n');
  if (!facts) return '';
  for (const entries of [bodies, noteBodies]) {
    for (const [file, existing] of entries) {
      if (!hidden?.has(file) && currentFactsInContext(existing).join('\n') === facts) return file;
    }
  }
  return '';
}

export function wikiUsageLine(usage, config) {
  const { page, total } = wikiLimits(config);
  return `Wiki: ${usage.pages} page(s) hold ${usage.chars} chars; the notes hold ${usage.notesChars ?? 0} chars. One page holds at most ${page} chars${total > 0 ? `, and all pages together at most ${total}` : ''}. A page synthesizes and links; it does not copy notes or transcripts.`;
}

const ENV_MENTION_RE = {
  staging: /\b(?:staging|pre[- ]?prod(?:uction)?|stage environment)\b|预发布|预生产|預發佈|預生產/iu,
  production: /\b(?:production|prod)\b|生产|生產|线上|線上/iu,
  preview: /(?<![\\/])\bpreview\b(?![\\/])|预览环境|預覽環境/iu,
  local: /(?<![\\/])\blocal(?:host| development| environment)?\b(?![\\/])|本地/iu,
};
const EXCLUSION_CUE_RE = /\b(?:not|never|non|no|except|exclude[ds]?|excluding|avoid|forbid(?:den)?|prohibit(?:ed)?|skip|disallowed|unsupported|cannot|can't|must not|do not|don't)\b|非|不(?:要|可|得|能|适用|用于|允许|建议)|禁(?:止|用)|切勿|勿|严禁|排除|除外/iu;
const CLAUSE_SPLIT_RE = /[\r\n。！？；!?;]+/u;
const DISTINCTIVE_CONSTRAINT_RE = /\b(?:[A-Z]{2,}[_-]?\d[\w.-]*|[a-z]+\d[\w.-]*|\d+(?:\.\d+)+)\b/gu;

function normalizeInlineSpace(text) {
  return String(text ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function hasExcludedMention(text, matcher) {
  for (const clause of String(text ?? '').split(CLAUSE_SPLIT_RE)) {
    if (matcher(clause) && EXCLUSION_CUE_RE.test(clause)) return true;
  }
  return false;
}

// WiCER-style deterministic guardrail check: when a Wiki page synthesizes cited
// notes that declare structured `env`, `not_env` or `avoid` rules, those
// constraints must survive into the page instead of being silently dropped.
export function wikiConstraintProblems(wikiText, citedSources = []) {
  const text = String(wikiText ?? '');
  const mentionedEnv = declaredEnvironments(text);
  const problems = [];
  for (const source of citedSources) {
    if (!source) continue;
    const rules = memoryUseRules(source.body, source.frontmatter);
    const missing = [];
    for (const env of rules.env ?? []) {
      const bit = environmentBits([env]);
      if (bit && (mentionedEnv & bit) === 0) missing.push(`env ${env}`);
    }
    for (const env of rules.notEnv ?? []) {
      const re = ENV_MENTION_RE[env];
      if (re && !hasExcludedMention(text, clause => re.test(clause))) {
        missing.push(`not_env ${env} (state the exclusion explicitly)`);
      }
    }
    for (const cmd of rules.avoid ?? []) {
      const needle = normalizeInlineSpace(cmd);
      if (!needle) continue;
      if (!hasExcludedMention(text, clause => normalizeInlineSpace(clause).includes(needle))) {
        missing.push(`avoid \`${cmd}\` (keep the prohibition explicitly)`);
      }
    }
    if (missing.length > 0) {
      problems.push(`dropped source constraint(s) from ${source.file}: ${missing.join(', ')}.`);
    }
  }
  return problems;
}

// Soft completeness warnings for free-form `Applies when:` clauses whose
// distinctive identifiers or versions do not appear in the compiled Wiki text.
export function wikiConstraintWarnings(wikiText, citedSources = []) {
  const lower = String(wikiText ?? '').toLowerCase();
  const warnings = [];
  for (const source of citedSources) {
    if (!source) continue;
    const { appliesWhen } = memoryUseRules(source.body, source.frontmatter);
    if (!appliesWhen) continue;
    const missing = [...new Set([...appliesWhen.matchAll(DISTINCTIVE_CONSTRAINT_RE)].map(m => m[0]))]
      .filter(token => !lower.includes(token.toLowerCase()));
    if (missing.length > 0) {
      warnings.push(`${source.file}: Applies when condition mentions ${missing.join(', ')} not found in Wiki page.`);
    }
  }
  return warnings;
}

export function wikiCreationGuidance() {
  return 'Create a new Wiki guide only when answering a recurring task needs several sources joined. A few related notes can justify a guide when each contributes a decision, and a question one source answers gets no page. Name the task and the lookup saved in rationale. Keep isolated facts, preferences, and one-off fixes in direct notes.';
}

export function affectsWikiLinks(files, changes) {
  return changes.some(({ file }) => isWikiFile(file))
    || (changes.some(({ op }) => op === 'delete') && [...files].some(isWikiFile));
}

// Size problems of one page write: the page cap, and the total budget when one is configured and the write grows the wiki (a shrinking write is always allowed).
export function wikiSizeProblem({ body, previousChars = 0, usage, config, sources = 0 }) {
  const { total } = wikiLimits(config);
  // A page that cites several notes, chapters or sessions directly may be longer: up to half a page more per extra source, at most double.
  const base = wikiLimits(config).page;
  const page = base + Math.min(base, Math.max(0, sources - 1) * Math.floor(base / 2));
  if (body.length > page) {
    return `this page is ${body.length} chars; a page holds at most ${page}${page > base ? ` (${base} plus room for its ${sources} cited sources)` : ''}. Shorten it, or split the topic into pages that link each other.`;
  }
  const after = usage.chars - previousChars + body.length;
  if (total > 0 && after > total && body.length > previousChars) {
    return `the wiki would hold ${after} chars; the budget is ${total} (now ${usage.chars}), set by wikiTotalMaxChars. Shorten this page, or delete or merge another page first.`;
  }
  return '';
}

// Problems of one submit call that no single write can see: links in new page text must resolve once the whole call is applied, and a file the call deletes must not leave a page with a dead link.
export async function wikiBatchProblems({ store, files: before, changes }) {
  const files = new Set(before);
  const deleted = new Set(changes.filter(({ op }) => op === 'delete').map(({ file }) => file));
  for (const { file, op } of changes) if (op !== 'delete') files.add(file);
  for (const file of deleted) files.delete(file);
  const problems = [];
  for (const { file, op, body } of changes) {
    if (op !== 'write' || !isWikiFile(file)) continue;
    const broken = wikiLinks(body).filter((target) => !resolveWikiLink(target, files));
    if (broken.length > 0) {
      problems.push(`${file}: broken link(s) ${broken.map((target) => `[[${target}]]`).join(', ')}: no page or note with that file name exists after this call. Link a file name without .md, e.g. [[feedback_testing]].`);
    }
  }
  if (deleted.size > 0) {
    const bodies = await mapNoteFiles([...before].filter(isWikiFile), async (file) => {
      const entry = await store.readEntry(file, 'project');
      return [file, entry];
    });
    // A page the call rewrites in full is checked above; every other page keeps its old text.
    const rewritten = new Set(changes.filter(({ op }) => op === 'write').map(({ file }) => file));
    const linkers = new Map();
    for (const [page, entry] of bodies) {
      if (deleted.has(page) || rewritten.has(page) || !isCurrentPage(entry)) continue;
      for (const target of wikiLinks(entry.body)) {
        const file = resolveWikiLink(target, before);
        if (!deleted.has(file)) continue;
        if (!linkers.has(file)) linkers.set(file, new Set());
        linkers.get(file).add(page);
      }
    }
    for (const [file, pages] of linkers) {
      problems.push(`${file}: cannot be deleted while ${[...pages].join(', ')} link(s) to it. Run Dream to update or retire those wiki pages before deleting this note.`);
    }
  }
  return problems;
}

// Check ordinary deletes while the caller holds the store write lock.
export async function assertWikiDeletes(store, names) {
  const entries = await store.listEntries('project');
  const files = new Set(entries.map(({ file }) => file));
  const caseInsensitiveNames = (process.platform === 'win32' || process.platform === 'darwin')
    ? new Map([...files].map((file) => [file.toLowerCase(), file])) : null;
  const changes = names.map((file) => ({
    file: files.has(file) ? file : caseInsensitiveNames?.get(file.toLowerCase()) ?? file,
    op: 'delete',
  }));
  if (!affectsWikiLinks(files, changes)) return new Set();
  const problems = await wikiBatchProblems({ store, files, changes });
  if (problems.length > 0) throw Object.assign(new Error(problems.join('\n')), { code: 'WIKI_LINKS' });
  const deleted = new Set(changes.map(({ file }) => file));
  return new Set(entries.filter(({ file }) => !deleted.has(file)).flatMap(({ cited }) => wikiNoteSources(cited))
    .map((file) => caseInsensitiveNames?.get(file.toLowerCase()) ?? file).filter((file) => deleted.has(file)));
}

// Who links whom: one key per page and per file a page links, each with the files it links (`out`, pages only) and the pages that link it (`in`).
export function wikiLinkGraph(bodies, files, broken = new Map()) {
  const graph = {};
  const node = (file) => (graph[file] ??= { out: [], in: [] });
  for (const [page, body] of bodies) {
    node(page);
    for (const target of wikiLinks(body)) {
      const file = resolveWikiLink(target, files);
      if (file === '') {
        if (!broken.has(page)) broken.set(page, []);
        broken.get(page).push(target);
        continue;
      }
      if (file === WIKI_INDEX_FILE || file === page || graph[page].out.includes(file)) continue;
      graph[page].out.push(file);
      node(file).in.push(page);
    }
  }
  for (const item of Object.values(graph)) {
    item.out.sort();
    item.in.sort();
  }
  return graph;
}

// Lint signals of the pages, from what the host knows and nothing it would have to judge: no inbound link, never verified, verified too long ago.
export function wikiHealth({ pages, links, broken = new Map(), corrections, files, modifiedSources = new Map(), sourceReview = new Set(), now = Date.now() }) {
  const health = [];
  for (const page of [...pages].sort((a, b) => a.file.localeCompare(b.file))) {
    const add = (kind, detail) => health.push({ file: page.file, kind, detail });
    const corrected = wikiCorrectionSources(page.cited, corrections);
    const missingSources = files ? wikiNoteSources(page.cited).filter((file) => !files.has(file)) : [];
    const modified = modifiedSources.get(page.file) ?? [];
    const sourceIssues = [
      corrected.length ? 'Cited notes changed: ' + corrected.join(', ') + '.' : '',
      modified.length ? 'Cited notes modified on disk: ' + modified.join(', ') + '.' : '',
      missingSources.length ? 'Cited notes missing: ' + missingSources.join(', ') + '.' : '',
    ].filter(Boolean);
    if (sourceIssues.length) add('needs-review', sourceIssues.join(' '));
    else if (sourceReview.has(page.file)) add('needs-review', 'Check the sources of the cited notes.');
    const missing = broken.get(page.file);
    if (missing?.length) add('broken-link', 'Missing targets: ' + missing.map((target) => `[[${target}]]`).join(', '));
    if (links[page.file]?.in.length === 0 && page.hub !== true) add('orphan', 'no other page links to it');
    const verified = Date.parse(`${page.wikiVerified ?? ''}T00:00:00Z`);
    if (!page.wikiVerified || !Number.isFinite(verified)) add('unverified', 'no cited update recorded');
    else if (now - verified > WIKI_VERIFY_DAYS * DAY_MS) add('stale', `last cited update ${Math.floor((now - verified) / DAY_MS)} days ago`);
  }
  return health;
}

// The pages Dream is told to re-check first: those nothing links to or whose verification is missing or old, broken links first, then the oldest verification.
export function wikiSuspects(health, pages, limit = WIKI_SUSPECT_PAGES) {
  const verified = new Map(pages.map((page) => [page.file, page.wikiVerified ?? '']));
  const byFile = new Map();
  for (const { file, kind, detail } of health) {
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push({ kind, detail });
  }
  const priority = (items) => Number(items.some(({ kind }) => kind === 'broken-link'));
  return [...byFile]
    .sort(([a, left], [b, right]) => priority(right) - priority(left)
      // An empty date sorts first: never verified is the oldest.
      || verified.get(a).localeCompare(verified.get(b)) || a.localeCompare(b))
    .slice(0, limit)
    .map(([file, items]) => ({ file, reasons: items.map(({ detail }) => detail) }));
}

const LINKED_FILE_RE = /\]\(([^()\s]+\.md)\)/u;

// Everything the status payload and Dream's prompt need to know about the wiki.
export async function wikiOverview({ store, entries: known, bodies: readBodies, config, corrections, now = Date.now() }) {
  const entries = known ?? await store.listEntries('project');
  const files = new Set(entries.map(({ file }) => file));
  const usage = await wikiUsage(store, files, readBodies);
  const pages = entries.filter((entry) => isWikiFile(entry.file) && isCurrentPage(entry));
  const bodies = new Map(pages.map(({ file }) => [file, usage.bodies.get(file)]));
  const broken = new Map();
  const links = wikiLinkGraph(bodies, files, broken);
  const { page: pageMaxChars, total: totalMaxChars } = wikiLimits(config);
  const listed = (await store.indexText('project')).split('\n')
    .map((line) => LINKED_FILE_RE.exec(line)?.[1] ?? '').filter((file) => isWikiFile(file));
  const modifiedSources = new Map();
  for (const page of pages) {
    const changed = await store.wikiModifiedSources(page.cited, page.citedVersions, undefined, page.citedQuotes, page);
    if (changed.length > 0) modifiedSources.set(page.file, changed);
  }
  const reviewPages = await mapNoteFiles(pages, async (page) => (!modifiedSources.has(page.file)
    && await store.wikiNeedsReview(page.cited, corrections, files) ? page.file : undefined));
  const health = wikiHealth({ pages, links, broken, corrections, files,
    modifiedSources, sourceReview: new Set(reviewPages), now });
  return {
    usage,
    pages,
    health,
    suspects: wikiSuspects(health, pages),
    summary: {
      pages: pages.length,
      chars: [...bodies.values()].reduce((sum, body) => sum + body.length, 0),
      notesChars: usage.notesChars,
      pageMaxChars,
      totalMaxChars,
      index: { file: WIKI_INDEX_FILE, exists: pages.length > 0 },
      hubs: listed,
      categories: wikiCategoryGroups(pages).map(({ name, pages: list }) => ({ name, files: list.map(({ file }) => file) })),
      links,
      health,
      verifyDays: WIKI_VERIFY_DAYS,
    },
  };
}

// The `wiki` object of a project with no pages (and of a wiki that could not be read).
export function emptyWikiSummary(config) {
  const { page, total } = wikiLimits(config);
  return {
    pages: 0, chars: 0, notesChars: 0, pageMaxChars: page, totalMaxChars: total,
    index: { file: WIKI_INDEX_FILE, exists: false }, hubs: [], categories: [], links: {}, health: [], verifyDays: WIKI_VERIFY_DAYS,
  };
}

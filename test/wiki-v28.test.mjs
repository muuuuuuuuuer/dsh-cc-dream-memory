/**
 * 0.28 wiki: no total cap by default, a generated wiki_index.md and a short list
 * in MEMORY.md, no page-as-evidence, lint signals for Dream, host-set provenance,
 * and the status payload the panel reads. os.tmpdir(); no LLM.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { parseCited, wikiHealthCounts } from '../web/wiki-model.js';
import { checkCitation } from '../src/citation.js';
import { attachRecall } from '../src/recall.js';
import { buildFocus } from '../src/dream-focus.js';
import { recordRead } from '../src/metrics.js';
import { WIKI_INDEX_FILE, WIKI_INDEX_PAGES, isWikiFile } from '../src/store.js';
import {
  WIKI_VERIFY_DAYS, wikiHealth, wikiLinkGraph, wikiOverview, wikiSizeProblem, wikiSuspects, wikiUsage, wikiUsageLine,
} from '../src/wiki.js';
import { importExportModule, makeEnv, mountDreamFixture, streamOf, toolsEnv } from './v10-helpers.mjs';
import { testConfig } from './helpers.mjs';

const USER = 'The release command is pnpm release for production.';
const TESTING = 'Integration tests always hit the real database.';
const DAY = 24 * 60 * 60 * 1000;
const event = (seq, text) => ({
  seq, type: 'user/message', time: Date.UTC(2026, 10, 20, 9, seq),
  data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text }] },
});
const cite = (seq, quote, session_id = 's1') => ({ session_id, seq, quote });
const noteCite = (memory_file, quote) => ({ memory_file, quote });
const page = (over = {}) => ({
  file: 'wiki_release.md', op: 'write', name: 'Release workflow', description: 'How releases are cut and verified',
  body: 'Run pnpm release on the ops box; verify with the smoke suite. See [[project_release]].',
  citations: [cite(0, USER)], ...over,
});
const submit = (invoke, changes, extra = {}) => invoke('dream_submit', { changes, done: true, ...extra });
const lines = async (store) => (await store.indexText()).trim().split('\n').filter(Boolean);
const fileOf = (line) => /\(([^)]+)\)/u.exec(line)?.[1];

async function writePage(store, slug, { body = `About ${slug}.`, ...fields } = {}) {
  const { category, hub, verified, cited, ...rest } = fields;
  return store.writeRawEntry(`wiki_${slug}.md`, {
    description: `Page ${slug}`, body, ...rest, wiki: { category, hub, verified, cited },
  });
}

/** A Dream run with a scripted child, as in wiki.test.mjs. */
async function dreamSetup(t, config = {}) {
  const env = await toolsEnv(t, { autoDreamEnabled: false, ...config });
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 's1', cwd: env.workspaceDir, createdAt: Date.UTC(2026, 10, 1) } }],
    readSession: async () => ({ events: [event(0, USER)] }),
  };
  const parent = { id: 'lead-1', session: { header: { id: 'lead-1', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };
  let play = async () => {};
  const prompts = [];
  env.host.services.subagents = {
    async startActivation(spec) {
      prompts.push(spec.prompt[0].text);
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await play(invoke, spec);
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  await env.pctx.store.writeRawEntry('project_release.md', { type: 'project', description: 'Release command', body: USER });
  await env.pctx.store.writeRawEntry('feedback_testing.md', { type: 'feedback', description: 'Test policy', body: TESTING });
  return {
    ...env, parent, prompts,
    child: (fn) => { play = fn; },
    run: (options = {}) => env.runtime.dream({ pctx: env.pctx, agent: env.parent ?? parent, ...options }),
    pending: () => env.pctx.state.snapshot().dreamPending[0],
  };
}

// --- A: size ------------------------------------------------------------------

test('automatic Dream proposes a recurring workflow from a small store once two sources support it', async (t) => {
  const env = await dreamSetup(t);
  const rationale = 'During each release, check the production command and database test requirement together.';
  env.child(async (invoke) => {
    await invoke('dream_read_note', { file: 'project_release.md' });
    await invoke('dream_read_note', { file: 'feedback_testing.md' });
    const guide = page({ body: [USER, TESTING, 'See [[project_release]] and [[feedback_testing]].'].join('\n\n'),
      rationale, citations: [noteCite('project_release.md', USER)] });
    const rejected = await submit(invoke, [guide]);
    assert.match(rejected, /at least two distinct sessions or notes/u);
    const accepted = await submit(invoke, [{ ...guide, citations: [...guide.citations, noteCite('feedback_testing.md', TESTING)] }]);
    assert.match(accepted, /WROTE wiki_release\.md/u);
  });
  await env.run({ trigger: 'auto', noSessions: true, focus: 'Review the recurring release workflow' });
  assert.equal(env.pending()?.rationales?.['wiki_release.md'], rationale);
  const service = env.mods.status.createStatusService(env.runtime);
  const { state: { dreamProposals } } = await service.status(env.pctx);
  assert.equal(dreamProposals[0].rationales['wiki_release.md'], rationale);
  assert.equal((await service.dreamDiff(env.pctx, dreamProposals[0].runId, 'wiki_release.md')).rationale, rationale);
});

test('there is no total wiki limit by default, and a configured one is still enforced', async (t) => {
  assert.equal(testConfig({}).wikiTotalMaxChars, 0);
  assert.equal(testConfig({ wikiTotalMaxChars: 100 }).wikiTotalMaxChars, 500, 'a limit below a useful page is raised');
  const env = await makeEnv(t);
  await writePage(env.store, 'one', { body: 'x'.repeat(7000) });
  await writePage(env.store, 'two', { body: 'x'.repeat(7000) });
  const usage = await wikiUsage(env.store);
  assert.equal(usage.chars, 14000);
  const open = wikiSizeProblem({ body: 'y'.repeat(7000), usage, config: env.config });
  assert.equal(open, '', 'the total is unlimited');
  assert.match(wikiSizeProblem({ body: 'y'.repeat(8001), usage, config: env.config }), /a page holds at most 8000/u, 'the page cap stays');
  const capped = { ...env.config, wikiTotalMaxChars: 15000 };
  assert.match(wikiSizeProblem({ body: 'y'.repeat(7000), usage, config: capped }), /the budget is 15000/u);
  assert.equal(wikiSizeProblem({ body: 'y'.repeat(500), previousChars: 7000, usage, config: capped }), '', 'shrinking is allowed');
});

test('the usage line shows the ratio of pages to notes and names a total only when one is set', async (t) => {
  const env = await makeEnv(t);
  await env.store.writeRawEntry('project_a.md', { type: 'project', description: 'A', body: 'n'.repeat(300) });
  await writePage(env.store, 'one', { body: 'w'.repeat(120) });
  const usage = await wikiUsage(env.store);
  assert.equal(usage.notesChars, 300);
  const line = wikiUsageLine(usage, env.config);
  assert.match(line, /^Wiki: 1 page\(s\) hold 120 chars; the notes hold 300 chars\. One page holds at most 8000 chars\./u);
  assert.doesNotMatch(line, /together/u);
  assert.match(wikiUsageLine(usage, { ...env.config, wikiTotalMaxChars: 9000 }), /all pages together at most 9000/u);
});

// --- B: two-level index ---------------------------------------------------------

test('wiki_index.md lists pages by category, is removed with the last page, and is not a page', async (t) => {
  const env = await makeEnv(t);
  const { store } = env;
  assert.equal(WIKI_INDEX_FILE, 'wiki_index.md');
  assert.equal(isWikiFile(WIKI_INDEX_FILE), false);
  await writePage(store, 'deploy', { category: 'Ops' });
  await writePage(store, 'release', { category: 'Ops' });
  await writePage(store, 'style', { category: 'Code' });
  await writePage(store, 'misc');
  const index = await store.readEntry(WIKI_INDEX_FILE);
  assert.equal(index.frontmatter.type, 'wiki');
  const headings = index.body.split('\n').filter((line) => line.startsWith('#'));
  assert.deepEqual(headings, ['# Wiki index', '## Code', '## Ops', '## Other']);
  assert.match(index.body, /## Ops\n- \[wiki_deploy\]\(wiki_deploy\.md\) — Page deploy\n- \[wiki_release\]\(wiki_release\.md\) — Page release/u);

  // Not in the listing, so not in size, recall, archive, status entries or export.
  const entries = await store.listEntries('project');
  assert.equal(entries.some(({ file }) => file === WIKI_INDEX_FILE), false);
  assert.equal((await store.listEntries('project', { currentOnly: true })).some(({ file }) => file === WIKI_INDEX_FILE), false);
  assert.equal((await wikiUsage(store)).pages, 4);
  // A search can find it; automatic recall (currentOnly) cannot.
  assert.equal((await store.search('Wiki index')).some(({ file }) => file === WIKI_INDEX_FILE), true);
  assert.equal((await store.search('Wiki index', { currentOnly: true })).some(({ file }) => file === WIKI_INDEX_FILE), false);

  // Changes in the pages show up; a page deleted leaves it.
  await store.trashEntry('wiki_style.md');
  assert.doesNotMatch((await store.readEntry(WIKI_INDEX_FILE)).body, /## Code|wiki_style/u);
  for (const slug of ['deploy', 'release', 'misc']) await store.trashEntry(`wiki_${slug}.md`);
  await assert.rejects(store.readEntry(WIKI_INDEX_FILE), { code: 'NOT_FOUND' });
  assert.doesNotMatch(await store.indexText(), /wiki/u);
});

test('nothing but the host writes wiki_index.md', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: false });
  const { store } = env.pctx;
  await writePage(store, 'one');
  const before = (await store.readEntry(WIKI_INDEX_FILE)).raw;
  await assert.rejects(store.writeRawEntry(WIKI_INDEX_FILE, { body: 'mine' }), { code: 'WIKI_READONLY' });
  await assert.rejects(store.updateEntry(WIKI_INDEX_FILE, { content: 'mine' }), { code: 'WIKI_READONLY' });
  await assert.rejects(store.renameEntry(WIKI_INDEX_FILE, 'Other'), { code: 'WIKI_READONLY' });
  await assert.rejects(store.trashEntry(WIKI_INDEX_FILE), { code: 'WIKI_READONLY' });
  const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };
  const tool = (name, args) => env.definitions.get(name).execute(args, exec);
  const edited = await tool('memory_update', { file: WIKI_INDEX_FILE, content: 'mine', expectedHash: 'x' });
  assert.equal(edited.error, 'WIKI_READONLY');
  const read = await tool('memory_read', { file: WIKI_INDEX_FILE });
  assert.match(JSON.stringify(read), /wiki_one\.md/u, 'the model can read it');
  const service = env.mods.status.createStatusService(env.runtime);
  await assert.rejects(service.writeFile(env.pctx, { file: WIKI_INDEX_FILE, content: 'mine', expectedHash: 'x' }), { code: 'wiki-readonly' });
  assert.equal((await store.readEntry(WIKI_INDEX_FILE)).raw, before);
});

test('an imported wiki_index.md is skipped, and export leaves it out', async (t) => {
  const env = await makeEnv(t);
  const { importClaudeMemory, exportClaudeMemory } = await importExportModule();
  const source = path.join(env.tmp, 'cc-memory');
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'wiki_index.md'), '---\nname: Wiki index\ntype: wiki\n---\n\nstale', 'utf8');
  await fs.writeFile(path.join(source, 'project_x.md'), '---\nname: X\ntype: project\n---\n\nx fact', 'utf8');
  const result = await importClaudeMemory({ paths: env.paths, sourceDir: source, store: env.store });
  assert.deepEqual(result.imported, ['project_x.md']);
  assert.deepEqual(result.skipped, [{ file: 'wiki_index.md', reason: 'generated by the host' }]);
  await writePage(env.store, 'one');
  const target = path.join(env.tmp, 'out');
  const exported = await exportClaudeMemory({ paths: env.paths, targetDir: target, store: env.store });
  assert.equal(exported.exported.includes(WIKI_INDEX_FILE), false);
  await assert.rejects(fs.access(path.join(target, 'memory', WIKI_INDEX_FILE)));
});

test('MEMORY.md lists at most ten pages, hubs first and then the most used, and the index line', async (t) => {
  const env = await makeEnv(t);
  const { store, paths } = env;
  assert.equal(WIKI_INDEX_PAGES, 10);
  await store.saveEntry({ name: 'alpha', type: 'project', description: 'Alpha note', content: 'alpha' });
  for (let n = 1; n <= 12; n += 1) await writePage(store, `p${String(n).padStart(2, '0')}`, { hub: n === 12 });
  await recordRead(paths, 'wiki_p11.md', 's');
  await recordRead(paths, 'wiki_p11.md', 's2');
  await recordRead(paths, 'wiki_p10.md', 's');
  await store.refreshIndex();
  const listed = (await lines(store)).map(fileOf);
  assert.equal(listed.length, 12, 'ten pages, the index line and the note');
  assert.deepEqual(listed.slice(0, 4), ['wiki_p12.md', 'wiki_p11.md', 'wiki_p10.md', 'wiki_p01.md'], 'hub, then reads, then file order');
  assert.equal(listed[10], WIKI_INDEX_FILE);
  assert.equal(listed[11], 'project_alpha.md');
  assert.match((await lines(store))[10], /^- \[Wiki index\]\(wiki_index\.md\) — 12 pages by topic$/u);
  // The pages that did not fit are in the index file, and an audit does not call them missing.
  assert.match((await store.readEntry(WIKI_INDEX_FILE)).body, /wiki_p09\.md/u);
  assert.deepEqual((await store.auditIndex()).missing, []);
  assert.deepEqual((await store.auditIndex()).dangling, []);
});

test('Dream can send category and hub, and the index shows them', async (t) => {
  const env = await dreamSetup(t);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await submit(invoke, [page({ category: '  Release   tooling ', hub: true })]);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).ok, true);
  const written = await env.pctx.store.readEntry('wiki_release.md');
  assert.equal(written.frontmatter.category, 'Release tooling');
  assert.equal(written.frontmatter.hub, true);
  assert.match((await env.pctx.store.readEntry(WIKI_INDEX_FILE)).body, /## Release tooling\n- \[Release workflow\]/u);
  assert.match(await env.pctx.store.indexText(), /\(wiki_release\.md\)[^\n]*\n- \[Wiki index\]/u);
  assert.match(env.prompts[0], /category, a short topic name of at most 40 characters/u);
  assert.match(env.prompts[0], /hub: true/u);
  assert.equal((await env.runtime.undoLastDream(env.pctx)).ok, true);
  await assert.rejects(env.pctx.store.readEntry(WIKI_INDEX_FILE), { code: 'NOT_FOUND' });
});

// --- C: no page as evidence ------------------------------------------------------

test('a citation cannot name a wiki page or the wiki index, but a note stays citable', async (t) => {
  const note = (file) => (file === 'project_release.md' ? USER : 'Some page text that says something.');
  const source = { session: () => undefined, note };
  const quote = 'Some page text that says something.';
  for (const memory_file of ['wiki_release.md', WIKI_INDEX_FILE]) {
    const { evidence, problem } = await checkCitation({ memory_file, quote }, source);
    assert.equal(evidence, undefined);
    assert.match(problem, /wiki pages cannot be cited as evidence; cite the session, tool result or note the page drew on/u);
  }
  assert.equal((await checkCitation({ memory_file: 'project_release.md', quote: USER }, source)).evidence.source, 'memory');
});

test('a Dream change that cites only a wiki page is rejected, and the prompt says so', async (t) => {
  const env = await dreamSetup(t);
  await writePage(env.pctx.store, 'ops', { body: 'Release facts live in [[project_release]].' });
  const replies = [];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    replies.push(await submit(invoke, [{
      file: 'project_release.md', op: 'write', body: 'Release by hand.', citations: [noteCite('wiki_ops.md', 'Release facts live in')],
    }], { done: false }));
    replies.push(await submit(invoke, [{
      file: 'project_release.md', op: 'write', body: 'Release by hand.', citations: [noteCite(WIKI_INDEX_FILE, 'wiki_ops.md')],
    }], { done: false }));
    replies.push(await submit(invoke, [{
      file: 'project_release.md', op: 'write', body: USER, citations: [noteCite('feedback_testing.md', TESTING)],
    }]));
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  assert.match(replies[0], /no valid citation[^\n]*wiki pages cannot be cited as evidence/u);
  assert.match(replies[1], /no valid citation[^\n]*wiki pages cannot be cited as evidence/u);
  assert.match(replies[2], /^UNCHANGED|^WROTE project_release\.md/u, 'a note citation holds');
  assert.match(env.prompts[0], /neither can wiki pages or wiki_index\.md/u);
});

// --- E: provenance ---------------------------------------------------------------

test('the host sets verified and cited on a Dream write; what the model sends for them is ignored', async (t) => {
  const env = await dreamSetup(t);
  const today = new Date().toISOString().slice(0, 10);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await submit(invoke, [page({
      verified: '1999-01-01', cited: ['session:forged'],
      citations: [cite(0, USER), noteCite('feedback_testing.md', TESTING)],
    })]);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).ok, true);
  const { frontmatter } = await env.pctx.store.readEntry('wiki_release.md');
  assert.equal(frontmatter.verified, today);
  assert.deepEqual(frontmatter.cited, ['session:s1#0', 'feedback_testing.md']);
});

test('cited merges new sources ahead of the old ones, unique and at most 20; add and edit set them too', async (t) => {
  const env = await dreamSetup(t);
  const old = Array.from({ length: 25 }, (_, n) => `session:old-${n}`);
  await writePage(env.pctx.store, 'release', { body: 'Run pnpm release on the ops box.', verified: '2026-01-02', cited: ['session:s1', ...old] });
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const { version } = JSON.parse((await invoke('dream_read_note', { file: 'wiki_release.md' })).split('\n')[0]);
    await submit(invoke, [{
      file: 'wiki_release.md', op: 'add', version, body: 'Verify with the smoke suite.',
      citations: [noteCite('feedback_testing.md', TESTING), cite(0, USER)],
    }]);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).ok, true);
  const { frontmatter, body } = await env.pctx.store.readEntry('wiki_release.md');
  assert.match(body, /^Verify with the smoke suite\./u);
  assert.equal(frontmatter.cited.length, 20);
  assert.deepEqual(frontmatter.cited.slice(0, 3), ['feedback_testing.md', 'session:s1#0', 'session:old-0'], 'newest first, no duplicate of session:s1');
  assert.equal(new Set(frontmatter.cited).size, 20);
  assert.equal(frontmatter.verified, new Date().toISOString().slice(0, 10));
});

// --- D: lint signals --------------------------------------------------------------

test('health reports orphan, unverified and stale pages', () => {
  const now = Date.UTC(2026, 10, 26);
  const iso = (days) => new Date(now - days * DAY).toISOString();
  const day = (days) => iso(days).slice(0, 10);
  const pages = [
    { file: 'wiki_hub.md', hub: true, wikiVerified: day(1), modified: iso(1) },
    { file: 'wiki_fresh.md', wikiVerified: day(3), modified: iso(3) },
    { file: 'wiki_old.md', wikiVerified: day(WIKI_VERIFY_DAYS + 5), modified: iso(5) },
    { file: 'wiki_blank.md', modified: iso(5) },
    { file: 'wiki_idle.md', wikiVerified: day(2), modified: iso(100) },
  ];
  const bodies = new Map([
    ['wiki_hub.md', 'See [[wiki_fresh]] and [[wiki_index]] and [[project_a]].'],
    ['wiki_fresh.md', 'See [[wiki_old]] and [[wiki_idle]].'],
    ['wiki_old.md', ''], ['wiki_blank.md', ''], ['wiki_idle.md', ''],
  ]);
  const links = wikiLinkGraph(bodies, new Set([...bodies.keys(), 'project_a.md']));
  assert.deepEqual(links['wiki_hub.md'], { out: ['project_a.md', 'wiki_fresh.md'], in: [] }, 'the index link does not count');
  assert.deepEqual(links['project_a.md'], { out: [], in: ['wiki_hub.md'] });
  assert.deepEqual(links['wiki_old.md'].in, ['wiki_fresh.md']);
  const health = wikiHealth({ pages, links, now });
  const kinds = (file) => health.filter((item) => item.file === file).map(({ kind }) => kind);
  assert.deepEqual(kinds('wiki_hub.md'), [], 'a hub is never an orphan');
  assert.deepEqual(kinds('wiki_fresh.md'), [], 'the hub links it');
  assert.deepEqual(kinds('wiki_old.md'), ['stale']);
  assert.deepEqual(kinds('wiki_blank.md'), ['orphan', 'unverified']);
  assert.deepEqual(kinds('wiki_idle.md'), [], 'a page nobody read lately is not a health problem');
  assert.match(health.find(({ kind }) => kind === 'stale').detail, /^last cited update 35 days ago$/u);
  // Unverified is the oldest, then the oldest date.
  assert.deepEqual(wikiSuspects(health, pages).map(({ file }) => file), ['wiki_blank.md', 'wiki_old.md']);
  assert.equal(wikiSuspects(health, pages, 2).length, 2);
});

test('the Dream prompt lists at most eight suspect wiki pages', async (t) => {
  const env = await dreamSetup(t);
  for (let n = 1; n <= 10; n += 1) await writePage(env.pctx.store, `s${String(n).padStart(2, '0')}`);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await submit(invoke, []);
  });
  await env.run();
  const block = /Suspect wiki pages\.[^\n]*\n((?:- [^\n]*\n?)+)/u.exec(env.prompts[0]);
  assert.ok(block, env.prompts[0].slice(0, 400));
  assert.match(env.prompts[0], /High age, no inbound links or low use are hints/u);
  const items = block[1].trim().split('\n');
  assert.equal(items.length, 8);
  assert.match(items[0], /^- wiki_s\d\d\.md: no other page links to it; no cited update recorded/u);
});

// --- status payload -----------------------------------------------------------------

test('status: wiki entries carry category, hub, verified and cited, and the wiki object has its shape', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: false });
  const { store } = env.pctx;
  const service = env.mods.status.createStatusService(env.runtime);
  const empty = (await service.status(env.pctx)).wiki;
  assert.deepEqual(empty, {
    pages: 0, chars: 0, notesChars: 0, pageMaxChars: 8000, totalMaxChars: 0,
    index: { file: 'wiki_index.md', exists: false }, hubs: [], categories: [], links: {}, health: [], verifyDays: 30,
  });

  await store.writeRawEntry('project_note.md', { type: 'project', description: 'Note', body: 'note body!' });
  await writePage(store, 'alpha', { body: 'Alpha links [[wiki_beta]] and [[project_note]].', category: 'Ops', hub: true, verified: '2026-11-20', cited: ['session:s1'] });
  await writePage(store, 'beta', { body: 'Beta.', verified: '2026-11-21' });
  const status = await service.status(env.pctx);
  const alpha = status.entries.find(({ file }) => file === 'wiki_alpha.md');
  assert.equal(alpha.category, 'Ops');
  assert.equal(alpha.hub, true);
  assert.equal(alpha.verified, '2026-11-20');
  assert.deepEqual(alpha.cited, ['session:s1']);
  const beta = status.entries.find(({ file }) => file === 'wiki_beta.md');
  assert.deepEqual([beta.category, beta.hub, beta.verified, beta.cited], ['', false, '2026-11-21', []]);
  assert.equal(status.entries.some(({ file }) => file === WIKI_INDEX_FILE), false);
  assert.equal(Object.hasOwn(status.entries.find(({ file }) => file === 'project_note.md'), 'category'), false);

  const { wiki } = status;
  assert.equal(wiki.pages, 2);
  assert.equal(wiki.chars, 'Alpha links [[wiki_beta]] and [[project_note]].'.length + 'Beta.'.length);
  assert.equal(wiki.notesChars, 'note body!'.length);
  assert.deepEqual(wiki.index, { file: 'wiki_index.md', exists: true });
  assert.deepEqual(wiki.hubs, ['wiki_alpha.md', 'wiki_beta.md']);
  assert.deepEqual(wiki.categories, [{ name: 'Ops', files: ['wiki_alpha.md'] }, { name: '', files: ['wiki_beta.md'] }]);
  assert.deepEqual(wiki.links['wiki_alpha.md'], { out: ['project_note.md', 'wiki_beta.md'], in: [] });
  assert.deepEqual(wiki.links['wiki_beta.md'], { out: [], in: ['wiki_alpha.md'] });
  assert.deepEqual(wiki.links['project_note.md'], { out: [], in: ['wiki_alpha.md'] });
  assert.equal(wiki.verifyDays, 30);
  assert.ok(Array.isArray(wiki.health));
  // wikiOverview's own view of the same pages.
  const overview = await wikiOverview({ store, config: env.runtime.config, now: Date.UTC(2026, 11, 30) });
  assert.deepEqual(overview.health.map(({ file, kind }) => `${file}:${kind}`), ['wiki_alpha.md:stale', 'wiki_beta.md:stale']);
});

test('ordinary deletion and merge protect wiki links before changing the store', async (t) => {
  const env = await dreamSetup(t);
  const service = env.mods.status.createStatusService(env.runtime);
  await writePage(env.pctx.store, 'release', { body: 'See [[project_release]].' });
  const index = await env.pctx.store.indexText();
  await assert.rejects(service.deleteFile(env.pctx, 'project_release.md', 'project'), /wiki_release[.]md/u);
  const reply = await env.definitions.get('memory_update').execute(
    { file: 'project_release.md', delete: true }, { agent: { id: 'agent-1' }, sessionId: 'sess-1' },
  );
  assert.equal(reply.error, 'WIKI_LINKS');
  assert.match(reply.message, /wiki_release[.]md/u);
  await assert.rejects(service.mergeFiles(env.pctx, {
    files: ['project_release.md', 'feedback_testing.md'], name: 'Combined', type: 'project',
  }), /wiki_release[.]md/u);
  assert.equal(await env.pctx.store.indexText(), index);
  assert.deepEqual((await env.pctx.store.listEntries()).map(({ file }) => file), [
    'feedback_testing.md', 'project_release.md', 'wiki_release.md',
  ]);
});

test('an existing broken link shows in wiki health with its target', async (t) => {
  const env = await dreamSetup(t);
  await writePage(env.pctx.store, 'release', { body: 'See [[project_missing]].' });
  const { health, pages } = await wikiOverview({ store: env.pctx.store, config: env.runtime.config });
  assert.match(health.find(({ kind }) => kind === 'broken-link')?.detail ?? '', /project_missing/u);
  assert.equal(wikiHealthCounts({ health }, pages)['broken-link'], 1);
});

test('Dream can replace a missing Wiki source with cited evidence before the page returns', async (t) => {
  const env = await dreamSetup(t);
  const { store, state } = env.pctx;
  const service = env.mods.status.createStatusService(env.runtime);
  await writePage(store, 'release', { body: 'Use make release.', cited: ['project_release.md'] });
  await service.deleteFile(env.pctx, 'project_release.md');
  assert.match((await buildFocus(env.pctx)).text, /wiki_release\.md: cited notes missing: project_release\.md/u);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const { version } = JSON.parse((await invoke('dream_read_note', { file: 'wiki_release.md' })).split('\n')[0]);
    const reply = await submit(invoke, [page({ op: 'edit', version, old_text: 'Use make release.', body: USER, citations: [cite(0, USER)] })]);
    assert.match(reply, /WROTE wiki_release\.md/u);
  });
  const run = await env.run();
  assert.equal(run.ready, true, JSON.stringify(run));
  const latestIndex = () => store.injectedIndex('project', { wikiCorrections: state.snapshot().wikiCorrections });
  assert.doesNotMatch((await latestIndex()).text, /wiki_release\.md/u);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: run.runId })).ok, true);
  assert.deepEqual((await store.readEntry('wiki_release.md')).frontmatter.cited, ['session:s1#0']);
  assert.match((await latestIndex()).text, /wiki_release\.md/u);
});

test('an unrelated Dream edit keeps a Wiki held until the changed note is actually cited', async (t) => {
  const env = await dreamSetup(t);
  const { store, paths, state } = env.pctx;
  const source = 'project_release.md';
  const file = 'wiki_release.md';
  await store.writeRawEntry(source, { type: 'project', body: 'Staging uses Pine.' });
  await writePage(store, 'release', { body: 'Staging uses Pine.\n\nRead the release checklist.', cited: [source] });
  const entry = () => store.readEntry(file);
  const needsReview = async () => {
    const { frontmatter } = await entry();
    return store.wikiNeedsReview(frontmatter.cited, state.snapshot().wikiCorrections, undefined, frontmatter.cited_versions);
  };
  const priorVersion = (await entry()).frontmatter.cited_versions;
  const raw = await fs.readFile(path.join(paths.memoryDir, source), 'utf8');
  await fs.writeFile(path.join(paths.memoryDir, source), raw.replace('Pine', 'Rowan'), 'utf8');
  assert.equal(await needsReview(), true);

  env.child(async (invoke) => {
    await invoke('dream_read_note', { file: 'feedback_testing.md' });
    const { version } = JSON.parse((await invoke('dream_read_note', { file })).split('\n')[0]);
    const reply = await submit(invoke, [{ file, op: 'edit', version, old_text: 'Read the release checklist.',
      body: TESTING, citations: [noteCite('feedback_testing.md', TESTING)] }]);
    assert.match(reply, /WROTE wiki_release\.md/u);
  });
  const draft = await env.run({ noSessions: true });
  assert.equal(draft.ready, true, JSON.stringify(draft));
  const adopted = await env.runtime.switchDream({ pctx: env.pctx, runId: draft.runId, confirm: [file] });
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(await needsReview(), true);
  assert.ok((await entry()).frontmatter.cited_versions.includes(priorVersion[0]));

  env.child(async (invoke) => {
    await invoke('dream_read_note', { file: source });
    const { version } = JSON.parse((await invoke('dream_read_note', { file })).split('\n')[0]);
    const reply = await submit(invoke, [{ file, op: 'edit', version, old_text: 'Staging uses Pine.',
      body: 'Staging uses Rowan.', citations: [noteCite(source, 'Staging uses Rowan.')] }]);
    assert.match(reply, /WROTE wiki_release\.md/u);
  });
  const fixed = await env.run({ noSessions: true });
  assert.equal(fixed.ready, true, JSON.stringify(fixed));
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: fixed.runId, confirm: [file] })).ok, true);
  assert.equal(await needsReview(), false);
});

test('incremental Wiki feedback checks earlier citations on this file only', async t => {
  const env = await dreamSetup(t);
  const file = 'wiki_release.md';
  const fact = 'Use port 9127.';
  await env.pctx.store.writeRawEntry('project_release.md', { type: 'project', body: fact + '\nOnly for the release check.' });
  env.child(async invoke => {
    await invoke('dream_read_note', { file: 'project_release.md' });
    await invoke('dream_read_note', { file: 'feedback_testing.md' });
    const first = await submit(invoke, [page({ body: fact, citations: [noteCite('project_release.md', fact)] })], { done: false });
    assert.match(first, /WROTE wiki_release/);
    const citations = [noteCite('feedback_testing.md', TESTING)];
    const second = await submit(invoke, [page({ body: fact + '\n' + TESTING, citations }),
      page({ file: 'wiki_other.md', body: 'A different operation uses port 9127.', citations })]);
    assert.doesNotMatch(second, /wiki_release\.md needs claim review/);
    assert.match(second, /wiki_other\.md needs claim review.*9127/);
  });
  const run = await env.run({ noSessions: true });
  assert.equal(run.ready, true, JSON.stringify(run));
  assert.deepEqual(env.pending().proofs.find(item => item.file === file).unsupportedClaims, []);
});

test('a Wiki copying a parameter from a same-batch note tracks its version in either write order', async t => {
  for (const wikiFirst of [true, false]) {
    const env = await dreamSetup(t);
    const { store } = env.pctx;
    const file = 'wiki_release.md';
    const source = 'project_ports.md';
    const fact = '端口：栖河 → `Q7N`；云渡 → `H2V`';
    const writeSource = body => store.writeRawEntry(source, { type: 'project', body });
    env.child(async invoke => {
      await invoke('dream_read_session', { session_id: 's1' });
      const changes = [
        { file: source, op: 'write', type: 'project', description: 'Ports', body: '## 参数\n- ' + fact, citations: [cite(0, USER)] },
        page({ hub: true, body: '## 路由\n- ' + fact + '\n\nSee [[project_ports|ports]] and [[feedback_testing]].' }),
      ];
      const reply = await submit(invoke, wikiFirst ? changes.reverse() : changes);
      assert.match(reply, /WROTE wiki_release/);
    });
    const run = await env.run();
    assert.equal(run.ready, true, JSON.stringify(run));
    const adopted = await env.runtime.switchDream({ pctx: env.pctx, runId: run.runId, confirm: [file, source] });
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    const read = () => env.definitions.get('memory_read').execute({ file }, { sessionId: 's2', agent: { id: 's2' } });
    const original = await read();
    assert.equal(original.applicability.verdict, 'usable');
    assert.ok(!original.frontmatter.cited.includes('feedback_testing.md'));
    await writeSource(fact.replace('Q7N', 'L9K'));
    const after = await read();
    assert.equal(after.wikiNeedsReview, true);
    assert.deepEqual(after.wikiModifiedSources, [source]);
    assert.notEqual(after.applicability.verdict, 'usable');
    assert.doesNotMatch((await store.injectedIndex('project', { wikiCorrections: {} })).text, /wiki_release\.md/);
  }
});

test('legacy Dream links to newer notes trigger review only when a current fact is shared', async t => {
  const env = await dreamSetup(t);
  const { store } = env.pctx;
  const file = 'wiki_release.md';
  const source = 'project_release.md';
  const write = body => writePage(store, 'release', { body: body + '\nSee [[project_release]].',
    cited: ['session:s1#0'], source: { via: 'dream-agent' }, modified: '2026-01-01T00:00:00Z', hub: true });
  const read = () => env.definitions.get('memory_read').execute({ file }, { sessionId: 's2', agent: { id: 's2' } });
  await write('Use the linked guide for deployment.');
  assert.equal((await read()).applicability.verdict, 'usable');
  await write('## Parameters\n- Port: Q7N\n- Ink: M42');
  await store.writeRawEntry(source, { type: 'project', body: 'Port: L9K\nInk: M42' });
  const before = await store.readEntry(file);
  const after = await read();
  assert.deepEqual(after.wikiModifiedSources, [source]);
  assert.equal(after.wikiNeedsReview, true);
  assert.doesNotMatch((await store.injectedIndex('project', { wikiCorrections: {} })).text, /wiki_release\.md/);
  assert.equal((await store.search('Q7N', { wikiCorrections: {} })).some(entry => entry.file === file), false);
  assert.match((await buildFocus(env.pctx)).text, /wiki_release\.md/);
  assert.equal((await store.readEntry(file)).raw, before.raw);
});

test('a Wiki review warns before adoption when a quoted procedure changes scope in the draft', async t => {
  const env = await dreamSetup(t);
  const source = 'project_release.md';
  const file = 'wiki_release.md';
  env.child(async invoke => {
    await invoke('dream_read_note', { file: source });
    const reply = await submit(invoke, [
      page({ citations: [noteCite(source, USER)] }),
      { file: source, op: 'write', body: USER, use: { kind: 'procedure', env: ['production'] }, citations: [noteCite(source, USER)] },
    ]);
    assert.match(reply, /WROTE wiki_release/);
  });
  const run = await env.run({ noSessions: true });
  assert.equal(run.ready, true, JSON.stringify(run));
  const proof = env.pending().proofs.find(item => item.file === file);
  assert.match(proof.unsupportedClaims.join(' '), /project_release\.md/);
  assert.equal(proof.requiresExplicitReview, true);
});

test('a Wiki page and the update to its cited note share one proposal', async (t) => {
  for (const deferNote of [false, true]) {
    const env = await dreamSetup(t);
    const { store, state } = env.pctx;
    const source = 'project_release.md';
    const file = 'wiki_release.md';
    env.child(async (invoke) => {
      await invoke('dream_read_note', { file: 'feedback_testing.md' });
      const { version } = JSON.parse((await invoke('dream_read_note', { file: source })).split('\n')[0]);
      const reply = await submit(invoke, [
        { file: source, op: 'edit', version, old_text: USER, body: `${USER}\n\n${TESTING}`,
          citations: [noteCite('feedback_testing.md', TESTING)] },
        page({ citations: [noteCite(source, USER)] }),
      ]);
      assert.match(reply, /WROTE wiki_release\.md/u);
    });
    const draft = await env.run({ noSessions: true });
    assert.equal(draft.ready, true, JSON.stringify(draft));
    const [group] = state.snapshot().dreamPending[0].groups;
    assert.equal(state.snapshot().dreamPending[0].groups.length, 1);
    assert.deepEqual([...group.files].sort(), [source, file]);
    const adopted = await env.runtime.switchDream({
      pctx: env.pctx, runId: group.id, confirm: [file, source], ...(deferNote ? { defer: [source] } : {}),
    });
    assert.equal(adopted.ok, true, JSON.stringify(adopted));
    if (deferNote) {
      assert.deepEqual([...adopted.deferred].sort(), [source, file]);
      await assert.rejects(store.readEntry(file), { code: 'NOT_FOUND' });
      assert.doesNotMatch((await store.readEntry(source)).body, new RegExp(TESTING, 'u'));
      continue;
    }
    const { frontmatter } = await store.readEntry(file);
    const held = await store.wikiNeedsReview(frontmatter.cited, state.snapshot().wikiCorrections, undefined, frontmatter.cited_versions);
    assert.equal(held, false);
  }
});

test('the Wiki reader understands old and new session citations', () => {
  assert.deepEqual(parseCited('session:s1#0'), { kind: 'session', id: 's1', seq: 0, value: 'session:s1#0' });
  assert.deepEqual(parseCited('session:s1'), { kind: 'session', id: 's1', value: 'session:s1' });
});

test('a confirmed note correction holds its Wiki until a cited revision is adopted', async (t) => {
  const env = await dreamSetup(t, { recallMode: 'model', autoRecallWholeStore: false });
  const store = env.pctx.store;
  const service = env.mods.status.createStatusService(env.runtime);
  await writePage(store, 'release', {
    body: 'The release command is make release for production.',
    cited: ['project_release.md'],
  });
  await store.writeRawEntry('project_release.md', { type: 'project', body: 'Production currently uses make release.' });
  // The only transcript has already been reviewed. The correction must create its own maintenance work.
  await env.pctx.state.completeDreamRun({ runId: 'covered' }, [{ id: 's1', seq: 0, complete: true }]);
  const correct = async (content) => service.writeFile(env.pctx, {
    file: 'project_release.md', content,
    expectedHash: (await service.file(env.pctx, 'project_release.md', 'project')).expectedHash,
  });
  await correct(USER);
  assert.ok((await buildFocus(env.pctx)).files.some(({ file }) => file === 'wiki_release.md'));
  assert.doesNotMatch((await store.injectedIndex('project', { wikiCorrections: env.pctx.state.snapshot().wikiCorrections })).text, /wiki_release[.]md/u);
  assert.ok((await service.status(env.pctx)).wiki.health.some(({ file, kind }) => file === 'wiki_release.md' && kind === 'needs-review'));

  const selectors = [];
  env.host.services.llm = {
    stream(options) {
      selectors.push(options.messages.flatMap(({ content }) => content).map(({ text }) => text).join('\n'));
      return streamOf([{ type: 'text-delta', text: JSON.stringify({ selected_memories: ['wiki_release.md'] }) },
        { type: 'finish', reason: { kind: 'stop' } }]);
    },
  };
  let onStep;
  const agentCtx = { on(_event, handler) { onStep = handler; return () => {}; } };
  env.runtime.forAgent = async () => env.pctx;
  attachRecall({ agent: { id: 's' }, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  const ask = async (id) => {
    const messages = [{ role: 'user', id, content: [{ type: 'text', text: 'What is the production release command?' }], source: { kind: 'user' } }];
    return onStep({ messages }, async () => ({ kind: 'enter', messages }));
  };
  const firstRecall = await ask('q1');
  assert.equal(firstRecall.messages.length, 2);
  assert.match(firstRecall.messages[1].content[0].text, /Check memory sources: wiki_release[.]md/u);
  assert.doesNotMatch(firstRecall.messages[1].content[0].text, /make release/u);
  assert.match(selectors.at(-1), /wiki_release[.]md/u);

  let reply;
  let updatedText = USER;
  env.child(async (invoke) => {
    const { version, cited } = JSON.parse((await invoke('dream_read_note', { file: 'wiki_release.md' })).split('\n')[0]);
    assert.ok(cited.some((source) => source.startsWith('project_release.md')));
    await invoke('dream_read_note', { file: 'project_release.md' });
    reply = await submit(invoke, [page({ op: 'edit', version, old_text: 'The release command is make release for production.',
      body: updatedText, citations: [noteCite('project_release.md', updatedText)] })]);
  });
  const focus = await buildFocus(env.pctx);
  const first = await env.run({ trigger: 'auto', noSessions: true, focus: focus.text, maintenance: focus.maintenance });
  assert.equal(first.ready, true, first.error ?? reply);
  assert.match(env.prompts.at(-1), /wiki_release[.]md:.*project_release[.]md/u);
  assert.match(reply, /^WROTE wiki_release[.]md/u);
  // A second confirmed correction after preview invalidates the old approval.
  updatedText = 'The release command is npm run ship for production.';
  await correct(updatedText);
  const stale = await env.runtime.switchDream({ pctx: env.pctx, runId: first.runId, confirm: ['wiki_release.md'] });
  assert.equal(stale.error, 'conflict');
  await env.runtime.discardDream({ pctx: env.pctx, runId: first.runId });

  const next = await env.run();
  assert.equal(next.ready, true, next.error ?? reply);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: next.runId, confirm: ['wiki_release.md'] })).ok, true);
  const recalled = (await ask('q2')).messages[1].content[0].text;
  assert.match(recalled, /npm run ship/u);
  assert.doesNotMatch(recalled, /make release/u);
  assert.equal((await service.status(env.pctx)).wiki.health.some(({ kind }) => kind === 'needs-review'), false);
  assert.match((await store.injectedIndex('project', { wikiCorrections: env.pctx.state.snapshot().wikiCorrections })).text, /wiki_release[.]md/u);
  assert.equal((await env.runtime.undoLastDream(env.pctx)).ok, true);
  assert.ok((await service.status(env.pctx)).wiki.health.some(({ file, kind }) => file === 'wiki_release.md' && kind === 'needs-review'));
});

test('memory_search offers a Wiki-only filter and excludes a page until its source correction is reviewed', async (t) => {
  const env = await dreamSetup(t);
  const store = env.pctx.store;
  const service = env.mods.status.createStatusService(env.runtime);
  await writePage(store, 'release', { body: 'Release command is make release.', cited: ['project_release.md'] });
  const search = env.definitions.get('memory_search');
  const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };
  assert.ok(search.parameters.properties.type.enum.includes('wiki'));
  assert.deepEqual((await search.execute({ query: 'release', type: 'wiki' }, exec)).items.map(({ file }) => file), ['wiki_release.md']);
  await service.writeFile(env.pctx, {
    file: 'project_release.md', content: 'Release command is npm run ship.',
    expectedHash: (await service.file(env.pctx, 'project_release.md', 'project')).expectedHash,
  });
  assert.deepEqual((await search.execute({ query: 'release', type: 'wiki' }, exec)).items, []);
  const read = await env.definitions.get('memory_read').execute({ file: 'wiki_release.md' }, exec);
  assert.equal(read.wikiNeedsReview, true);
});

test('renaming a source note preserves its Wiki citations and correction hold', async (t) => {
  const env = await dreamSetup(t);
  const { store } = env.pctx;
  const service = env.mods.status.createStatusService(env.runtime);
  const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };
  const update = (args) => env.definitions.get('memory_update').execute(args, exec);
  await store.writeRawEntry('project_release.md', { name: 'Release', type: 'project', body: 'Production uses make release.' });
  await writePage(store, 'release', { body: 'Run make release. See [[project_release.md|command]].', cited: ['project_release.md'] });

  await env.definitions.get('memory_read').execute({ file: 'project_release.md' }, exec);
  const fixed = await update({ file: 'project_release.md', name: 'Shipping', content: USER, citations: [{ seq: 0, quote: USER }] });
  assert.equal(fixed.ok, true, JSON.stringify(fixed));
  assert.equal(fixed.file, 'project_shipping.md');
  const first = await store.readEntry('wiki_release.md');
  assert.deepEqual(first.frontmatter.cited, ['project_shipping.md']);
  assert.ok(first.body.includes('[[project_shipping.md|command]]'));
  const held = async () => (await service.status(env.pctx)).wiki.health.find(({ file, kind }) => file === 'wiki_release.md' && kind === 'needs-review');
  assert.match((await held())?.detail ?? '', /project_shipping/u);

  await env.definitions.get('memory_read').execute({ file: 'project_shipping.md' }, exec);
  const renamed = await update({ file: 'project_shipping.md', name: 'Production shipping' });
  assert.equal(renamed.ok, true, JSON.stringify(renamed));
  assert.match((await held())?.detail ?? '', /project_production_shipping/u);
  assert.match((await buildFocus(env.pctx)).text, /wiki_release[.]md:.*project_production_shipping[.]md/u);
});

test('manual Dream can retry a held Wiki that an automatic review left unresolved', async (t) => {
  const env = await dreamSetup(t);
  const { store } = env.pctx;
  await writePage(store, 'release', { cited: ['project_release.md'] });
  await env.pctx.state.completeDreamRun({ runId: 'covered' }, [{ id: 's1', seq: 0, complete: true }]);
  await env.pctx.state.noteCorrected('project_release.md', { confirmed: true });
  env.child(async (invoke) => {
    await invoke('dream_read_note', { file: 'wiki_release.md' });
    await invoke('dream_read_note', { file: 'project_release.md' });
    await submit(invoke, []);
  });
  const focus = await buildFocus(env.pctx);
  const first = await env.run({ trigger: 'auto', noSessions: true, focus: focus.text, maintenance: focus.maintenance });
  assert.equal(first.skipReason, 'nothing-new');
  assert.ok(!(await buildFocus(env.pctx)).files.some(({ file }) => file === 'wiki_release.md'));
  const count = env.prompts.length;
  await env.run();
  assert.equal(env.prompts.length, count + 1);
  assert.match(env.prompts.at(-1), /wiki_release[.]md:.*project_release[.]md/u);
});

test('Windows Dream uses canonical names for a Wiki change and its cited note', { skip: process.platform !== 'win32' }, async (t) => {
  const env = await dreamSetup(t);
  await writePage(env.pctx.store, 'release', { body: 'Earlier release guide.' });
  let reply;
  env.child(async (invoke) => {
    reply = await submit(invoke, [page({
      file: 'Wiki_Release.md',
      body: 'Run pnpm release on the ops box. See [[project_release]].',
      citations: [noteCite('Project_Release.md', USER)],
    })]);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error ?? reply);
  assert.match(reply, /^WROTE wiki_release[.]md/u);
  assert.ok((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).ok);
  const entry = await env.pctx.store.readEntry('wiki_release.md');
  assert.deepEqual(entry.frontmatter.cited, ['project_release.md']);
});

test('legacy guide tracks a fully replaced link target even without cited', async t => {
  const env = await dreamSetup(t);
  const { store } = env.pctx;
  for (const cited of [[], ['session:s1#0']]) {
    await writePage(store, 'release', { body: 'Use ORCHID-70. See [[project_release]].', cited,
      source: { via: 'dream-agent' }, modified: '2025-01-01T00:00:00Z', hub: true });
    await store.writeRawEntry('project_release.md', { type: 'project', body: 'Use EMERALD-92.' });
    const result = await env.definitions.get('memory_read').execute({ file: 'wiki_release.md' }, { sessionId: 's2', agent: { id: 's2' } });
    assert.equal(result.wikiNeedsReview, true);
    assert.deepEqual(result.wikiModifiedSources, ['project_release.md']);
    assert.doesNotMatch((await store.injectedIndex('project', { wikiCorrections: {} })).text, /wiki_release/);
    assert.equal((await store.searchPage('ORCHID-70', { wikiCorrections: {} })).items.some(x => x.file === 'wiki_release.md'), false);
  }
});

test('Wiki dependencies survive a full citation list and deletion requires review', async t => {
  const env = await dreamSetup(t);
  const { store } = env.pctx;
  const sources = Array.from({ length: 20 }, (_, i) => 'project_part' + i + '.md');
  for (const file of sources) await store.writeRawEntry(file, { type: 'project', body: USER });
  await writePage(store, 'release', { body: 'Release rule.', cited: sources });
  env.child(async invoke => {
    const { version } = JSON.parse((await invoke('dream_read_note', { file: 'wiki_release.md' })).split('\n')[0]);
    await submit(invoke, [page({ version, body: USER + '\n[[project_release]]', citations: [noteCite('project_release.md', USER)] })]);
  });
  const result = await env.run();
  assert.ok(result.ready, JSON.stringify(result));
  await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId, confirm: ['wiki_release.md'] });
  const { frontmatter: fm } = await store.readEntry('wiki_release.md');
  assert.ok(fm.cited_versions.some(line => line.startsWith('project_release.md=')));
  for (const name of [...sources, 'project_release.md']) assert.ok(fm.cited.includes(name));
  await store.writeRawEntry('project_release.md', { body: 'Different command.', type: 'project' });
  assert.ok((await store.wikiModifiedSources(fm.cited, fm.cited_versions)).includes('project_release.md'));
  await store.trashEntry(sources[0]);
  assert.ok((await store.wikiModifiedSources(fm.cited, fm.cited_versions)).includes(sources[0]));
});

test('Dream review warns when a cited note is deleted in the same batch', async t => {
  const env = await dreamSetup(t);
  const file = 'project_release.md';
  env.child(async invoke => {
    const { version } = JSON.parse((await invoke('dream_read_note', { file })).split('\n')[0]);
    const reply = await submit(invoke, [
      page({ body: 'Deploy after checks. Use pnpm release for production.', citations: [noteCite(file, USER)] }),
      { op: 'delete', file, version, citations: [cite(0, USER)] },
    ]);
    assert.match(reply, /WROTE wiki_release/);
  });
  const result = await env.run();
  assert.equal(result.ready, true, JSON.stringify(result));
  const proof = env.pending().proofs.find(x => x.file === 'wiki_release.md');
  assert.match(proof.unsupportedClaims.join(' '), /project_release\.md/);
  assert.equal(proof.requiresExplicitReview, true);
});

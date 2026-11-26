/**
 * 0.28 wiki: no total cap by default, a generated wiki_index.md and a short list
 * in MEMORY.md, no page-as-evidence, lint signals for Dream, host-set provenance,
 * and the status payload the panel reads. os.tmpdir(); no LLM.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '../src/config.js';
import { checkCitation } from '../src/citation.js';
import { recordRead } from '../src/metrics.js';
import { WIKI_INDEX_FILE, WIKI_INDEX_PAGES, isWikiFile } from '../src/store.js';
import {
  WIKI_VERIFY_DAYS, wikiHealth, wikiLinkGraph, wikiOverview, wikiSizeProblem, wikiSuspects, wikiUsage, wikiUsageLine,
} from '../src/wiki.js';
import { importExportModule, makeEnv, mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const USER = 'The release command is pnpm release for production.';
const TESTING = 'Integration tests always hit the real database.';
const DAY = 24 * 60 * 60 * 1000;
const event = (seq, text) => ({
  seq, type: 'user/message', time: Date.UTC(2026, 10, 20, 9, seq),
  data: { message: { role: 'user', content: [{ type: 'text', text }] } },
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
    run: () => env.runtime.dream({ pctx: env.pctx, agent: env.parent ?? parent }),
    pending: () => env.pctx.state.snapshot().shadowPending,
  };
}

// --- A: size ------------------------------------------------------------------

test('there is no total wiki limit by default, and a configured one is still enforced', async (t) => {
  assert.equal(resolveConfig({}).wikiTotalMaxChars, 0);
  assert.equal(resolveConfig({ wikiTotalMaxChars: 100 }).wikiTotalMaxChars, 500, 'a limit below a useful page is raised');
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
  assert.equal((await checkCitation({ memory_file: 'agent:helper/project_x.md', quote: USER }, { ...source, note: () => USER })).evidence.source, 'agent-memory');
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
  assert.deepEqual(frontmatter.cited, ['session:s1', 'feedback_testing.md']);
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
  assert.deepEqual(frontmatter.cited.slice(0, 3), ['feedback_testing.md', 'session:s1', 'session:old-0'], 'newest first, no duplicate of session:s1');
  assert.equal(new Set(frontmatter.cited).size, 20);
  assert.equal(frontmatter.verified, new Date().toISOString().slice(0, 10));
});

// --- D: lint signals --------------------------------------------------------------

test('health reports orphan, unverified, stale and unused pages', () => {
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
  const metrics = { entries: {} };
  const health = wikiHealth({ pages, links, metrics, archiveDays: 60, now });
  const kinds = (file) => health.filter((item) => item.file === file).map(({ kind }) => kind);
  assert.deepEqual(kinds('wiki_hub.md'), [], 'a hub is never an orphan');
  assert.deepEqual(kinds('wiki_fresh.md'), [], 'the hub links it');
  assert.deepEqual(kinds('wiki_old.md'), ['stale']);
  assert.deepEqual(kinds('wiki_blank.md'), ['orphan', 'unverified']);
  assert.deepEqual(kinds('wiki_idle.md'), ['unused']);
  assert.match(health.find(({ kind }) => kind === 'stale').detail, /^verified 35 days ago$/u);
  // Unverified is the oldest, then the oldest date; the unused-only page comes last.
  assert.deepEqual(wikiSuspects(health, pages).map(({ file }) => file), ['wiki_blank.md', 'wiki_old.md', 'wiki_idle.md']);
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
  assert.match(env.prompts[0], /Re-check each against the sessions/u);
  const items = block[1].trim().split('\n');
  assert.equal(items.length, 8);
  assert.match(items[0], /^- wiki_s\d\d\.md: no other page links to it; never verified against a session/u);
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
  const overview = await wikiOverview({ store, metrics: { entries: {} }, config: env.runtime.config, now: Date.UTC(2026, 11, 30) });
  assert.deepEqual(overview.health.map(({ file, kind }) => `${file}:${kind}`), ['wiki_alpha.md:stale', 'wiki_beta.md:stale']);
});

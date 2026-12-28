import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv } from './v10-helpers.mjs';
import { openingDirectories, memoryInstructions } from '../src/opening.js';
import { memorySourcePolicy } from '../src/memory-source-policy.js';
import { workspaceFor } from '../src/dream-workspace.js';

const exec = { agent: { id: 'reader' }, sessionId: 'reader', internal: true, prefetch: true };

test('search permissions and snippets come from the same note revision', async t => {
  const { pctx, definitions } = await toolsEnv(t, { userMemory: 'project' });
  const file = 'project_deploy.md';
  const { store } = pctx;
  await store.writeRawEntry(file, { type: 'project', body: 'Public release.' });
  const listed = await store.listEntries();
  await pctx.state.setSessionFlag('withdrawn', 'learn', false);
  await store.writeRawEntry(file, { type: 'project', body: 'PrivateMarker release.', source: { sessionId: 'withdrawn' } });
  // A writer replaced the file between directory enumeration and loading the body.
  t.mock.method(store.notes, 'listEntries', async () => listed);
  const result = await definitions.get('memory_search').execute({ query: 'PrivateMarker' }, exec);
  assert.equal(result.ok, true);
  assert.deepEqual(result.items, []);
});

test('withdrawn content cannot change visible scores or order', async t => {
  const { pctx, definitions } = await toolsEnv(t, { userMemory: 'project' });
  const search = async () => (await definitions.get('memory_search').execute({ query: 'Cedar' }, exec)).items;
  await pctx.store.writeRawEntry('project_route.md', { type: 'project', body: 'Cedar release.' });
  const visible = await search();
  assert.equal(visible.length, 1);
  await pctx.state.setSessionFlag('withdrawn', 'isolate', true);
  await pctx.store.writeRawEntry('project_private.md', {
    type: 'project', body: 'Cedar '.repeat(150), source: { sessionId: 'withdrawn' },
  });
  assert.deepEqual(await search(), visible);
});

test('read-only recall explains the boundary without inviting writes or a second lookup', () => {
  const prompt = memoryInstructions({ readOnly: true });
  assert.match(prompt, /read-only/i);
  assert.doesNotMatch(prompt, /memory_save|memory_update/);
  assert.doesNotMatch(prompt, /stop searching|another tool/i);
});

test('a child without a registered parent agent inherits read-only memory when reading and writing', async t => {
  const { pctx, definitions } = await toolsEnv(t, { userMemory: 'project', subagentMemory: 'shared' });
  const child = { sessionId: 'new-child', agent: { id: 'new-child', session: { header: { parentSession: 'readonly-parent' } } } };
  const file = 'project_x.md';
  await pctx.store.writeRawEntry(file, { type: 'project', body: 'Unchanged.' });
  await pctx.state.setSessionFlag('readonly-parent', 'learn', false);
  const read = await definitions.get('memory_read').execute({ file }, child);
  assert.equal(read.ok, true);
  const update = await definitions.get('memory_update').execute({ file, expectedHash: read.hash, content: 'Changed.' }, child);
  assert.equal(update.error, 'learn-off');
  const save = await definitions.get('memory_save').execute({ name: 'new', type: 'project', content: 'Example' }, child);
  assert.equal(save.error, 'learn-off');
  assert.equal((await pctx.store.readEntry(file)).body, 'Unchanged.');
  assert.equal((await pctx.store.listEntries()).length, 1);
});

test('a generated Wiki index follows withdrawal without editing the shared file', async t => {
  const { pctx, definitions, runtime } = await toolsEnv(t, { userMemory: 'project', recallMode: 'agent' });
  const { store, state } = pctx;
  const file = 'wiki_index.md';
  await store.writeRawEntry('project_paper.md', { type: 'project', body: 'Case details', source: { sessionId: 'past' } });
  await store.writeRawEntry('wiki_restricted.md', { type: 'wiki', body: 'Private', description: 'PrivateMarker',
    wiki: { category: 'PrivateTopic', cited: ['project_paper.md'] } });
  const open = async () => (await openingDirectories(runtime, pctx, 'agent')).index.text;
  const read = () => definitions.get('memory_read').execute({ file }, exec);
  assert.match((await read()).body, /PrivateMarker/);
  await state.setSessionFlag('past', 'isolate', true);
  assert.doesNotMatch(await open(), /wiki_index|PrivateMarker|wiki_restricted/);
  await store.writeRawEntry('wiki_public.md', { type: 'wiki', body: 'Public', description: 'PublicMarker' });
  const disk = await store.readEntry(file);
  assert.match(disk.body, /PrivateMarker/);
  const main = await store.readEntry('MEMORY.md');
  assert.match(main.body, /PrivateMarker/);
  const allowEntry = await memorySourcePolicy(runtime, pctx);
  const workspace = workspaceFor({ shadowStore: store, liveStore: store, allowNote: allowEntry });
  const directory = await definitions.get('memory_read').execute({ file:'MEMORY.md' },exec);
  const workerDirectory = await workspace.readNote({ file:'MEMORY.md' });
  for (const text of [await open(), JSON.stringify(await read()), await workspace.readNote({ file }), directory.body, workerDirectory]) {
    assert.match(text, /PublicMarker/);
    assert.doesNotMatch(text, /PrivateMarker|wiki_restricted|PrivateTopic|project_paper|2 pages/);
  }
  assert.deepEqual(await store.search('PrivateMarker', { allowEntry }), []);
  assert.equal((await store.readEntry(file)).raw, disk.raw);
  assert.equal((await store.readEntry('MEMORY.md')).raw, main.raw);
  await state.setSessionFlag('past', 'isolate', false);
  assert.match((await read()).body, /PrivateMarker/);
});

test('Wiki tool output reports the source check without presenting internal fingerprints as file revisions', async t => {
  const { pctx, definitions } = await toolsEnv(t, { userMemory:'project' });
  const read = definitions.get('memory_read');
  const source = 'project_rule.md', file = 'wiki_rule.md';
  const put = body => pctx.store.writeRawEntry(source,{ type:'project', body });
  await put('Use the red label.\nDesk A.');
  await pctx.store.writeRawEntry(file, { type:'wiki', body:'Use the red label.',
    wiki:{ cited:[source], citedQuotes:[source+'=Use the red label.'] } });
  for (const [next, review] of [['Use the red label.\nDesk B.',false],['Use the green label.',true]]) {
    await put(next);
    const value = await read.execute({file},exec);
    const output = JSON.parse(read.output.render({file},value)[0].text);
    assert.equal(output.wikiNeedsReview,review);
    assert.equal(output.frontmatter.cited_versions,undefined);
    assert.deepEqual(output.frontmatter.cited_quotes,[source+'=Use the red label.']);
    assert.equal(output.hash, value.hash);
    assert.ok(value.frontmatter.cited_versions.length);
  }
});

test('local save and edit receipts keep the directory out of the model response', async t => {
  const { definitions } = await toolsEnv(t, { userMemory: 'global' });
  for (const type of ['user', 'project']) {
    const save = definitions.get('memory_save');
    const update = definitions.get('memory_update');
    const saved = await save.execute({ name: 'fixture-'+type, type, description: 'Receipt', content: 'Initial value' }, exec);
    assert.equal(saved.ok, true);
    const before = await definitions.get('memory_read').execute({ file: saved.file }, exec);
    assert.equal(before.ok, true);
    const edited = await update.execute({ file: saved.file, expectedHash: before.hash, content: 'New value' }, exec);
    for (const [tool, result] of [[save,saved],[update,edited]]) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.ok(result.scopeDir);
      const visible = JSON.parse(tool.output.render({}, result)[0].text);
      assert.equal(visible.scopeDir, undefined);
      assert.equal(visible.scope, result.scope);
      assert.equal(visible.hash, result.hash);
      if (type === 'user') {
        assert.match(visible.scopeNotice, /shared across all projects/i);
        assert.equal(visible.scopeNotice.includes(result.scopeDir), false);
      }
    }
  }
});

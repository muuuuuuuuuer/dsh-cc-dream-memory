import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { attachRecall } from '../src/recall.js';
import { runAutoExtract } from '../src/auto-extract.js';
import { callHttp, httpEnv, streamOf, toolsEnv } from './v10-helpers.mjs';

test('deleting a corrected source holds its Wiki contents and warns when recall selects it', async (t) => {
  const env = await toolsEnv(t, { recallMode: 'model' });
  const { store, state } = env.pctx;
  const service = env.mods.status.createStatusService(env.runtime);
  await store.writeRawEntry('project_ship.md', { type: 'project', body: 'Run make ship.' });
  await store.writeRawEntry('wiki_ship.md', { description: 'Shipping guide', body: 'Run make ship.', wiki: { cited: ['project_ship.md'] } });
  const { expectedHash } = await service.file(env.pctx, 'project_ship.md');
  await service.writeFile(env.pctx, { file: 'project_ship.md', expectedHash, content: 'Run npm run ship.' });
  await service.deleteFile(env.pctx, 'project_ship.md');
  assert.doesNotMatch((await store.injectedIndex('project', { wikiCorrections: state.snapshot().wikiCorrections })).text, /wiki_ship\.md/u);
  let onStep;
  env.runtime.forAgent = async () => env.pctx;
  env.host.services.llm.stream = () => streamOf([
    { type: 'text-delta', text: '{"selected_memories":["wiki_ship.md"]}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  attachRecall({ agent: { id: 'probe' }, agentCtx: { on(_event, handler) { onStep = handler; } },
    runtime: env.runtime, config: () => env.runtime.config });
  const messages = [{ id: 'q', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'How do we ship?' }] }];
  const decision = await onStep({ messages }, async () => ({ kind: 'enter', messages }));
  assert.equal(decision.messages.length, 2);
  assert.match(decision.messages[1].content[0].text, /Check memory sources: wiki_ship[.]md/u);
  assert.doesNotMatch(decision.messages[1].content[0].text, /Run make ship/u);
  assert.ok((await service.status(env.pctx)).wiki.health.some(({ file, kind, detail }) =>
    file === 'wiki_ship.md' && kind === 'needs-review' && /missing/u.test(detail)));
  await store.writeRawEntry('project_ship.md', { type: 'project', body: 'Use a different command.' });
  assert.equal(await store.wikiNeedsReview(['project_ship.md'], state.snapshot().wikiCorrections), true);
});

test('a capped extract retries the last window across reload without rewriting its saved note', async (t) => {
  const env = await toolsEnv(t, { autoExtract: true, autoExtractMaxItems: 1 });
  const events = [{ seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'Production ships Fridays. Staging uses dataset Birch.' }] } }];
  env.host.services.sessionQuery = { readSession: async () => ({ events }) };
  let calls = 0;
  env.host.services.llm.stream = () => ++calls <= 2 ? streamOf([
    ...['Production schedule', 'Staging dataset'].map((name, index) => ({ type: 'block-end', block: {
      type: 'tool-call', id: 'c' + index, name: 'memory_save', arguments: {
        name: calls === 2 && index === 0 ? 'Renamed production fact' : name, type: 'project', description: name,
        content: index ? 'Staging uses dataset Birch.' : 'Production ships Fridays.',
        citations: [{ seq: 1, quote: index ? 'Staging uses dataset Birch.' : 'Production ships Fridays.' }],
      },
    } })),
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]) : streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]);
  const extract = () => runAutoExtract({ ctx: env.host, runtime: env.runtime, pctx: env.pctx, sessionId: 's1' });
  const out = await extract();
  assert.equal(out.written, 1);
  assert.equal(calls, 1);
  await env.pctx.state.read();
  env.runtime.extractCursors.clear();
  env.runtime.turnState.clear();
  assert.equal(env.pctx.state.snapshot().extractSeqs.s1, undefined);
  assert.equal(env.pctx.state.snapshot().extractIncomplete?.s1, 1);
  assert.equal((await extract()).written, 1);
  assert.equal((await extract()).reason, 'no-writes');
  assert.equal(env.pctx.state.snapshot().extractSeqs.s1, 1);
  assert.deepEqual((await env.pctx.store.listEntries()).map(({ name }) => name).sort(), ['Production schedule', 'Staging dataset']);
});

test('panel creates global user notes and edits them by explicit, collision-safe reference', async (t) => {
  const env = await httpEnv(t, { userMemory: 'global' });
  const post = async (route, body) => (await callHttp(env, { method: 'POST', path: route, body: { sessionId: 's1', ...body } })).json();
  const saved = await post('/file', { name: 'tone', type: 'user', content: 'Prefer concise replies.' });
  assert.equal(saved.ok, true);
  assert.match(saved.file, /^user\/user_tone\.md$/u);
  const bare = saved.file.slice('user/'.length);
  await env.pctx.store.writeRawEntry(bare, { name: 'local', type: 'user', body: 'Local note.' });
  const otherProject = path.join(env.tmp, 'another-project');
  await mkdir(otherProject);
  const other = await env.runtime.storeFor(otherProject);
  const service = env.mods.status.createStatusService(env.runtime);
  const listed = await service.status(other);
  assert.equal(listed.userMemory.entries[0].file, bare);
  assert.match((await service.file(other, saved.file)).body, /Prefer concise/u);
  const updated = await post('/file', { file: saved.file, expectedHash: saved.expectedHash, content: 'Prefer concise Chinese replies.' });
  assert.equal(updated.ok, true);
  assert.match((await service.file(other, saved.file)).body, /concise Chinese/u);
  assert.match((await service.file(env.pctx, bare)).body, /Local note/u);
  const found = (await callHttp(env, { path: '/search?sessionId=s1&q=concise&scope=user' })).json();
  assert.deepEqual(found.items.map(({ file }) => file), [saved.file]);
  assert.equal((await post('/delete', { file: saved.file })).ok, true);
  const trash = (await service.trash(env.pctx)).items.find(({ id }) => id.startsWith('user/'));
  assert.deepEqual((await post('/restore', { kind: 'trash', id: trash.id, file: bare })).restored, [saved.file]);
  assert.match((await service.file(other, saved.file)).body, /concise Chinese/u);
});

test('search reports all matches and can return a page past the first 200', async (t) => {
  const env = await httpEnv(t);
  await Promise.all(Array.from({ length: 205 }, (_, i) => writeFile(path.join(env.pctx.paths.memoryDir, 'project_sample' + i + '.md'),
    '---\nname: sample' + i + '\ntype: project\n---\n\nmarkerpack\n')));
  const result = (await callHttp(env, { path: '/search?sessionId=s1&q=markerpack&limit=20&offset=200' })).json();
  assert.equal(result.total, 205);
  assert.equal(result.items.length, 5);
});

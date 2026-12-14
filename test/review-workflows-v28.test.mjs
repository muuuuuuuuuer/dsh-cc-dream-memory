import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

import { callHttp, httpEnv, streamOf, toolsEnv } from './v10-helpers.mjs';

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

import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { prepareShadow } from '../src/dream-shadow.js';
import { registerInjection } from '../src/inject.js';
import { setOpeningPin } from '../src/verification-ledger.js';
import { memoryHash } from '../src/write-review.js';
import { callHttp, commandEnv, httpEnv } from './v10-helpers.mjs';

function promptAgent(id) {
  return {
    id,
    ctx: {
      get: name => name === 'systemPrompt' ? { context: () => () => {} } : undefined,
      on: () => () => {},
      effect: fn => fn(),
    },
  };
}

async function attachProjects(t, env) {
  const { runtime, host, workspaceDir, tmp } = env;
  const other = path.join(tmp, 'other');
  await mkdir(other);
  host.services.workingDirectory.ensure = async ({ id }) => id === 'other' ? other : workspaceDir;
  const contexts = [env.pctx, await runtime.storeFor(other)];
  assert.notEqual(contexts[0].paths.memoryDir, contexts[1].paths.memoryDir);
  const builds = [0, 0];
  for (const [i, { store }] of contexts.entries()) {
    const file = 'feedback_brief.md';
    await store.writeRawEntry(file, { type: 'feedback', body: 'Keep it brief ' + i });
    await setOpeningPin(store, file, memoryHash((await store.readEntry(file)).raw));
    const read = store.injectedIndex.bind(store);
    store.injectedIndex = (...args) => { builds[i]++; return read(...args); };
  }
  host.services.agents.list = () => ['s1', 'other'].map(promptAgent);
  t.after(registerInjection(host, runtime));
  await runtime.drain();
  assert.match(runtime.getInjectedText('s1'), /Keep it brief 0/);
  assert.match(runtime.getInjectedText('other'), /Keep it brief 1/);
  builds.fill(0);
  return builds;
}

async function pendingEdit(env, file = 'project_note.md') {
  const { pctx, runtime } = env;
  const runId = 'project-scope';
  if (file === 'project_note.md') await pctx.store.writeRawEntry(file, { type: 'project', body: 'Original' });
  const { base, shadowStore } = await prepareShadow({ ...pctx, config: runtime.config, runId });
  await shadowStore.writeRawEntry(file, { type: 'project', body: 'Revised' });
  const revision = memoryHash((await shadowStore.readEntry(file)).raw);
  await pctx.state.enqueueDreamPending({
    runId, base, createdAt: Date.now(), dir: shadowStore.paths.memoryDir,
    files: [{ file, action: 'changed' }], proofs: [{ file, action: 'changed', kind: 'preserved', revision }],
    groups: [{ id: runId + '~1', files: [file], dependencies: [], fingerprint: 'edit' }],
  });
  return { runId, file };
}

test('Dream panel only rebuilds the changed project once, including undo and no-op decisions', async t => {
  const env = await httpEnv(t, { userMemory: 'project' });
  const builds = await attachProjects(t, env);
  const { runId, file } = await pendingEdit(env);
  const request = async (action, options = {}) => {
    builds.fill(0);
    const res = await callHttp(env, { path: '/dream', method: 'POST', body: { sessionId: 's1', action, runId, ...options } });
    assert.equal(res.statusCode, 200);
    assert.match(env.runtime.getInjectedText('other'), /Keep it brief 1/);
    await env.runtime.drain();
    return res.json().result;
  };
  assert.equal((await request('switch', { defer: [file] })).decision, 'deferred');
  assert.deepEqual(builds, [0, 0]);
  assert.equal((await request('switch')).ok, true);
  assert.deepEqual(builds, [1, 0]);
  assert.equal((await request('undo')).ok, true);
  assert.deepEqual(builds, [1, 0]);
  assert.equal((await request('undo')).error, 'no-undoable-batch');
  assert.deepEqual(builds, [0, 0]);
});

test('commands target all attached sessions of the project, even after session lookup eviction', async t => {
  const env = await commandEnv(t, { userMemory: 'project' });
  const builds = await attachProjects(t, env);
  const { runId } = await pendingEdit(env);
  env.runtime.bySession.delete('s1');
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId })).ok, true);
  await env.runtime.drain();
  assert.deepEqual(builds, [1, 0]);
  assert.equal((await env.invokeMemory('undo', { id: 's1' })).kind, 'success');
  await env.runtime.drain();
  assert.deepEqual(builds, [2, 0]);
  assert.equal((await env.invokeMemory('unpin feedback_brief.md', { id: 's1' })).kind, 'success');
  assert.deepEqual(builds, [3, 0]);
  assert.doesNotMatch(env.runtime.getInjectedText('s1'), /Keep it brief 0/);
});

test('undo restores a pin that was temporarily invalidated by a changed note', async t => {
  const env = await commandEnv(t, { userMemory: 'project' });
  const builds = await attachProjects(t, env);
  const { runId } = await pendingEdit(env, 'feedback_brief.md');
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId })).ok, true);
  await env.runtime.drain();
  assert.doesNotMatch(env.runtime.getInjectedText('s1'), /Keep it brief 0/);
  assert.equal((await env.invokeMemory('undo', { id: 's1' })).kind, 'success');
  await env.runtime.drain();
  assert.match(env.runtime.getInjectedText('s1'), /Keep it brief 0/);
  assert.deepEqual(builds, [2, 0]);
});

test('a write during the initial index read cannot publish an obsolete pinned fact', async t => {
  const { runtime, host, pctx } = await commandEnv(t, { userMemory: 'project' });
  const { store } = pctx;
  const file = 'feedback_old.md';
  await store.writeRawEntry(file, { type: 'feedback', body: 'Superseded preference' });
  await setOpeningPin(store, file, memoryHash((await store.readEntry(file)).raw));
  const read = store.injectedIndex.bind(store);
  let reads = 0;
  store.injectedIndex = async (...args) => {
    // The pin has been checked but this first snapshot is still in flight.
    if (++reads === 1) {
      await store.writeRawEntry(file, { type: 'feedback', body: 'Replacement preference' });
      void runtime.invalidateMemory(pctx, 'edit');
    }
    return read(...args);
  };
  host.services.agents.list = () => [promptAgent('s1')];
  t.after(registerInjection(host, runtime));
  await runtime.drain();
  const prompt = runtime.getInjectedText('s1');
  assert.match(prompt, /<index>/);
  assert.doesNotMatch(prompt, /Superseded preference/);
  assert.equal(reads, 2);
});

test('a shared user note still refreshes pinned sessions in both projects', async t => {
  const env = await httpEnv(t, { userMemory: 'global' });
  const builds = await attachProjects(t, env);
  const service = env.mods.status.createStatusService(env.runtime);
  const saved = await service.writeFile(env.pctx, { name: 'Name', type: 'user', content: 'Common preference' });
  assert.match(saved.file, /^user\//);
  assert.deepEqual(builds, [1, 1]);
});

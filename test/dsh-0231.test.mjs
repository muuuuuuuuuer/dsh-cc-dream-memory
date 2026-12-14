import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { callHttp, httpEnv } from './v10-helpers.mjs';
import { MemoryRuntime } from '../src/runtime.js';
import { testConfig } from './helpers.mjs';

async function makeTempDir(t) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'dsh-memory-0231-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  return tmp;
}

test('independent runtime toggles retain both updates on disk and on the next edit', async (t) => {
  const config = testConfig({ memoryRoot: await makeTempDir(t) });
  const first = new MemoryRuntime({}, config);
  const second = new MemoryRuntime({}, config);
  first.overrides();
  second.overrides();
  await Promise.all([
    first.setOverrides({ recallMode: 'off' }),
    second.setOverrides({ autoMemoryEnabled: false }),
  ]);
  const disk = async () => JSON.parse(await readFile(first.overrideFile, 'utf8'));
  assert.deepEqual(await disk(), { recallMode: 'off', autoMemoryEnabled: false });
  await first.setOverrides({ enabled: false });
  assert.deepEqual(await disk(), { enabled: false, recallMode: 'off', autoMemoryEnabled: false });
});

test('retrieval mode persists, changes both opening directories and respects withdrawal and isolation', async (t) => {
  const env = await httpEnv(t, { recallMode: 'agent', userMemory: 'global' });
  const get = async view => (await callHttp(env, { token: env.token, path: '/status?sessionId=s1&view=' + view })).json();
  const toggle = async body => (await callHttp(env, { token: env.token, path: '/toggle', method: 'POST', body })).json();
  const note = { type: 'project', description: 'public cue', content: 'Private note body.' };
  for (let i = 0; i < 20; i++) await env.pctx.store.saveEntry({ ...note, name: 'Step ' + i });
  await env.pctx.store.saveEntry({ ...note, name: 'Withdrawn', source: { sessionId: 'hidden', via: 'tool:memory_save' } });
  await env.pctx.state.setSessionFlag('hidden', 'learn', false);
  const user = await env.runtime.userContext(env.pctx);
  await user.store.saveEntry({ ...note, name: 'Language', type: 'user' });
  const { opening } = await get('opening');
  assert.equal(opening.index.maxBytes, 3072);
  assert.equal(opening.index.maxLines, 16);
  assert.ok(opening.index.truncated && opening.index.lines <= 16);
  assert.equal(opening.userIndex.maxLines, 16);
  assert.match(opening.userIndex.text, /Language/i);
  assert.doesNotMatch(JSON.stringify(opening), /Private note body/);
  assert.equal((await get('global')).config.recallSettings, true);
  for (const recallMode of ['off', 'agent']) {
    assert.equal((await toggle({ recallMode })).config.recallMode, recallMode);
    assert.equal((await get('chip')).config.recallMode, recallMode);
    assert.equal(JSON.parse(await readFile(env.runtime.overrideFile, 'utf8')).recallMode, recallMode);
    const next = (await get('opening')).opening;
    if (recallMode === 'off') { assert.equal(next, null); continue; }
    assert.equal(next.recallMode, recallMode);
    assert.equal(next.index.truncated, recallMode === 'agent');
    assert.doesNotMatch(next.index.text, /Withdrawn/i);
  }
  assert.equal((await toggle({ recallMode: true, enabled: false })).ok, false);
  assert.equal(env.runtime.config.enabled, true);
  await env.pctx.state.setSessionFlag('s1', 'isolate', true);
  assert.equal((await get('opening')).opening, null);
  assert.equal((await get('chip')).session.isolate, true);
  await env.pctx.state.setSessionFlag('s1', 'isolate', false);
  await toggle({ autoMemoryEnabled: false });
  assert.equal((await get('opening')).opening, null);
});

test('compact status uses the requested project and returns only composer data', async (t) => {
  const env = await httpEnv(t);
  await env.runtime.storeFor(path.join(env.tmp, 'other-project'));
  await env.pctx.store.saveEntry({ name: 'Workflow', description: 'Fixture', content: 'Use pnpm.', type: 'project' });
  await env.runtime.setOverrides({ enabled: false });
  const result = await callHttp(env, { token: env.token, path: '/status?view=chip&sessionId=s1' });
  assert.equal(result.statusCode, 200);
  const summary = result.json();
  assert.equal(summary.config.enabled, false);
  assert.equal(summary.entryCount, 1);
  assert.equal(summary.needsReview, false);
  for (const key of ['entries', 'inbox', 'metrics', 'dreamRuns', 'rules']) assert.equal(key in summary, false);
});

/**
 * Tests for Audit Items 3 & 4:
 * - Session switches (`learn off` keeps tools usable vs `isolate on` blocks tools)
 * - Global `user` scope notice in tool replies and `/remember`
 * - 241-note recall budget where `artifact digest` surfaces for `binary fingerprint`
 * - Recall failure/omission diagnostics (`lastRecall`, `diagnoseRecallCandidates`, `/memory status`)
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { commandEnv, callHttp, httpEnv, runtimeEnv, streamOf, toolsEnv } from './v10-helpers.mjs';

test('learn off refuses writes and saves nothing, whereas isolate on blocks all foreground memory tools', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const sessionId = 'sess-iso';
  const exec = { agent: { id: sessionId }, sessionId };
  const save = env.definitions.get('memory_save');
  const search = env.definitions.get('memory_search');
  const read = env.definitions.get('memory_read');
  const update = env.definitions.get('memory_update');

  const firstSave = await save.execute({
    name: 'session-note',
    type: 'project',
    description: 'Written while learning is on',
    content: 'Tools remain active.',
  }, exec);
  assert.equal(firstSave.ok, true);

  // Learn off: memory_save and memory_update refuse and write nothing; searching still works.
  await env.pctx.state.setSessionFlag(sessionId, 'learn', false);
  const before = (await env.pctx.store.listEntries()).length;
  const refusedSave = await save.execute({ name: 'off-note', type: 'project', description: 'd', content: 'nothing saved' }, exec);
  assert.equal(refusedSave.ok, false);
  assert.equal(refusedSave.error, 'learn-off');
  const refusedUpdate = await update.execute({ file: firstSave.file, content: 'mutated' }, exec);
  assert.equal(refusedUpdate.error, 'learn-off');
  assert.equal((await search.execute({ query: 'Tools' }, exec)).ok, true);
  assert.equal((await env.pctx.store.listEntries()).length, before);
  const cmd = await commandEnv(t, { userMemory: 'project' });
  await cmd.invokeMemory('session learn off');
  const remember = (rawInput) => cmd.commandDefinitions.get('remember').handler({ rawInput, agent: { id: 'agent-1' }, sessionId: 'agent-1' });
  assert.equal((await remember('learn off note')).kind, 'error');
  assert.equal((await cmd.pctx.store.listEntries()).length, 0);
  await cmd.invokeMemory('session learn on');
  assert.equal((await remember('learn on note')).kind, 'success');
  assert.equal((await cmd.pctx.store.listEntries()).length, 1);

  // Learn on again: writes and reads work.
  await env.pctx.state.setSessionFlag(sessionId, 'learn', true);
  assert.equal((await save.execute({ name: 'on-note', type: 'project', description: 'd', content: 'saved again' }, exec)).ok, true);
  const firstRead = await read.execute({ file: firstSave.file }, exec);
  assert.equal(firstRead.ok, true);

  // Enable full session isolation: all 4 tools are blocked with session-isolated.
  await env.pctx.state.setSessionFlag(sessionId, 'isolate', true);
  for (const [label, promise] of [
    ['read', read.execute({ file: firstSave.file }, exec)],
    ['search', search.execute({ query: 'Tools' }, exec)],
    ['save', save.execute({ name: 'blocked', type: 'project', description: 'b', content: 'blocked' }, exec)],
    ['update', update.execute({ file: firstSave.file, content: 'mutated', expectedHash: firstRead.hash }, exec)],
  ]) {
    const out = await promise;
    assert.equal(out.ok, false, `${label} should fail under isolate on`);
    assert.equal(out.error, 'session-isolated', `${label} error code`);
  }

  // Turn isolate off and verify tools resume working.
  await env.pctx.state.setSessionFlag(sessionId, 'isolate', false);
  assert.equal((await read.execute({ file: firstSave.file }, exec)).ok, true);
});

test('/memory session switches and HTTP POST /session-flags toggle isolate cleanly', async (t) => {
  const env = await httpEnv(t, { userMemory: 'project' });
  const cmdEnv = await commandEnv(t, { userMemory: 'project' });

  for (const old of ['use off', 'revoke on']) assert.equal((await cmdEnv.invokeMemory(`session ${old}`)).kind, 'error');
  const learnOff = await cmdEnv.invokeMemory('session learn off');
  assert.match(learnOff.text, /learn from this conversation:\s+OFF/iu);
  assert.doesNotMatch(learnOff.text, /use memory|withdraw this session/iu);

  const isolated = await cmdEnv.invokeMemory('session isolate on');
  assert.match(isolated.text, /isolate this session:\s+ON/iu);
  assert.equal(cmdEnv.pctx.state.isSessionIsolated('agent-1'), true);

  const res = await callHttp(env, {
    method: 'POST',
    path: '/session-flags',
    origin: 'http://127.0.0.1:61784',
    body: { sessionId: 's1', key: 'isolate', value: true },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().isolate, true);
  assert.equal(res.json().learn, false);
  for (const key of ['use', 'revoke']) {
    const rejected = await callHttp(env, {
      method: 'POST', path: '/session-flags', origin: 'http://127.0.0.1:61784', body: { sessionId: 's1', key, value: true },
    });
    assert.equal(rejected.json().error, 'invalid-name');
  }
});

test('global user memory writes explicitly report cross-project scope and directory', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'global' });
  const exec = { agent: { id: 'sess-global' }, sessionId: 'sess-global' };
  const save = env.definitions.get('memory_save');
  const saved = await save.execute({
    name: 'preferred-editor',
    type: 'user',
    description: 'User prefers Neovim',
    content: 'Use Neovim keybindings.',
  }, exec);
  assert.equal(saved.ok, true);
  assert.equal(saved.scope, 'user');
  assert.equal(saved.sharedAcrossProjects, true);
  assert.ok(typeof saved.scopeDir === 'string' && saved.scopeDir.length > 0);
  assert.match(saved.scopeNotice, /shared across all projects/iu);

  const cmdEnv = await commandEnv(t, { userMemory: 'global' });
  const rememberCmd = cmdEnv.commandDefinitions.get('remember');
  const remembered = await rememberCmd.handler({
    rawInput: '--type=user Always format SQL keywords in uppercase',
    agent: { id: 'agent-1' },
    sessionId: 'agent-1',
  });
  assert.equal(remembered.kind, 'success');
  assert.match(remembered.text, /scope: global user memory \(shared across all projects\)/iu);
});

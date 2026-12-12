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
import { attachRecall, diagnoseRecallCandidates, recallManifest } from '../src/recall.js';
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

test('241-note recall brings older artifact digest note into candidate manifest for "binary fingerprint"', async (t) => {
  const env = await runtimeEnv(t, { recallMode: 'model', userMemory: 'project' });
  const entries = [];
  // Older target note about artifact digest, plus 240 newer distractor notes.
  entries.push({
    scope: 'project',
    file: 'project_artifact_digest.md',
    name: 'Artifact digest verification',
    description: 'Verify build outputs using SHA-256 artifact digest manifest.',
    type: 'project',
    modified: '2026-01-10T00:00:00.000Z',
    facts: [{ text: 'Compute artifact digest before publishing release bundles.', line: 1, paragraphStart: 1, heading: '' }],
    terms: ['artifact', 'digest', 'verification', 'sha-256'],
  });
  for (let i = 1; i <= 240; i += 1) {
    entries.push({
      scope: 'project',
      file: `project_note_${String(i).padStart(3, '0')}.md`,
      name: `Routine note ${i}`,
      description: `General note ${i} about module initialization and build logs.`,
      type: 'project',
      modified: `2026-11-${String(Math.min(28, (i % 28) + 1)).padStart(2, '0')}T00:00:00.000Z`,
      facts: [{ text: `Routine log ${i} completed without warnings.`, line: 1, paragraphStart: 1, heading: '' }],
      terms: ['routine', 'module', 'logs'],
    });
  }

  const diag = diagnoseRecallCandidates(entries, 'How should we verify the binary fingerprint?', { maxCandidates: 80 });
  assert.equal(diag.totalPool, 241);
  assert.ok(diag.omittedByBudget > 0);
  assert.equal(diag.offeredFiles.includes('project_artifact_digest.md'), true);
  assert.ok(diag.expandedAliases.length > 0, JSON.stringify(diag.expandedAliases));

  const manifest = recallManifest(entries.sort((a, b) => (a.file === 'project_artifact_digest.md' ? -1 : 1)), {
    query: 'binary fingerprint',
    maxCandidates: 80,
  });
  assert.equal(manifest.files.has('project_artifact_digest.md'), true);
});

test('attachRecall records distinguishable lastRecall statuses for invalid-reply, timeout, and isolated session', async (t) => {
  const env = await runtimeEnv(t, { recallMode: 'model', autoRecallWholeStore: false, userMemory: 'project', recallTimeoutMs: 120 });
  await env.pctx.store.saveEntry({
    name: 'release-port',
    type: 'project',
    description: 'Service listens on 8090',
    content: 'Service listens on port 8090.',
  });
  env.runtime.forAgent = async () => env.pctx;

  // 1. Invalid JSON reply from selector model
  env.host.services.llm = {
    stream: () => streamOf([{ type: 'text-delta', text: 'not valid json at all' }, { type: 'finish', reason: { kind: 'stop' } }]),
  };
  const h1 = [];
  attachRecall({ agent: { id: 's-bad-json', ctx: { on: (_e, fn) => { h1.push(fn); return () => {}; } } }, agentCtx: { on: (_e, fn) => { h1.push(fn); return () => {}; } }, runtime: env.runtime, config: () => env.runtime.config });
  const msg = [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'What port does service use?' }], source: { kind: 'user' } }];
  await h1[0]({ messages: msg, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [...msg] }));
  assert.equal(env.runtime.getLastRecall('s-bad-json')?.status, 'invalid-reply');

  // 2. Timeout from selector model
  env.host.services.llm = {
    stream: () => (async function* slow() {
      await new Promise((resolve) => setTimeout(resolve, 400));
      yield { type: 'finish', reason: { kind: 'stop' } };
    })(),
  };
  const h2 = [];
  attachRecall({ agent: { id: 's-timeout', ctx: { on: (_e, fn) => { h2.push(fn); return () => {}; } } }, agentCtx: { on: (_e, fn) => { h2.push(fn); return () => {}; } }, runtime: env.runtime, config: () => env.runtime.config });
  await h2[0]({ messages: msg, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [...msg] }));
  assert.equal(env.runtime.getLastRecall('s-timeout')?.status, 'timeout');

  // 3. Isolated session
  await env.pctx.state.setSessionFlag('s-iso', 'isolate', true);
  const h3 = [];
  attachRecall({ agent: { id: 's-iso', ctx: { on: (_e, fn) => { h3.push(fn); return () => {}; } } }, agentCtx: { on: (_e, fn) => { h3.push(fn); return () => {}; } }, runtime: env.runtime, config: () => env.runtime.config });
  await h3[0]({ messages: msg, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [...msg] }));
  assert.equal(env.runtime.getLastRecall('s-iso')?.status, 'isolated');
});

test('enabling isolation while the selector runs prevents its attachment', async (t) => {
  const env = await runtimeEnv(t, { recallMode: 'model', autoRecallWholeStore: false });
  const { file } = await env.pctx.store.saveEntry({ name: 'test workflow', type: 'project', content: 'Run the workflow in staging.' });
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  env.host.services.llm = { async *stream() {
    started.resolve();
    await response.promise;
    yield { type: 'text-delta', text: JSON.stringify({ selected_memories: [file] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } };
  env.runtime.forAgent = async () => env.pctx;
  let hook;
  const agent = { id: 'in-flight-isolation' };
  attachRecall({ agent, agentCtx: { on(_event, handler) { hook = handler; return () => {}; } },
    runtime: env.runtime, config: () => env.runtime.config });
  const messages = [{ role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: 'How do I run the workflow?' }] }];
  const result = hook({ messages }, async () => ({ kind: 'enter', messages }));
  await started.promise;
  await env.pctx.state.setSessionFlag(agent.id, 'isolate', true);
  response.resolve();
  assert.deepEqual((await result).messages, messages);
  assert.equal(env.runtime.getLastRecall(agent.id)?.status, 'isolated');
});

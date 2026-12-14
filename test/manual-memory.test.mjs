import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createMemoryPlugin } from '../index.js';
import { fakeHost, makeEnv, waitFor, httpEnv, callHttp, toolsEnv, mountDreamFixture } from './v10-helpers.mjs';
import { memoryHash } from '../src/memory-version.js';
import { buildInjectionText } from '../src/opening.js';
import { normalize } from '../src/state-format.js';

test('explicit commands feed the next session without model work or business tool hooks', async t => {
  const { workspaceDir, memoryRoot } = await makeEnv(t);
  const host = fakeHost({ workspaceDir });
  const commands = new Map(), hooks = [], tools = [];
  const subscribe = host.on;
  host.on = (event, handler) => { hooks.push(event); return subscribe(event, handler); };
  host.services.commands = { register: command => commands.set(command.name, command) };
  host.services.tools = { register: tool => tools.push(tool.name) };
  const plugin = createMemoryPlugin(host, { memoryRoot });
  t.after(() => plugin.dispose());
  const command = (name, rawInput) => commands.get(name).handler({ agent: { id: 'first' }, sessionId: 'first', rawInput });
  const note = await command('remember', '--type=project 每周周报使用北京时区。');
  const file = note.text.match(/saved memory: (\S+\.md)/)?.[1];
  assert.ok(file, note.text);
  assert.equal((await command('memory', 'pin ' + file)).kind, 'success');
  let prompt;
  const session = { id: 'second', header: { cwd: workspaceDir } };
  const agent = { id: 'second', session, ctx: {
    get: name => name === 'systemPrompt' ? { context(item) { prompt = item.text; } } : undefined,
    on: name => { hooks.push(name); return () => {}; }, effect: fn => fn(),
  } };
  host.emit('agent/created', { agent });
  await waitFor(() => prompt?.().includes('每周周报使用北京时区。'));
  assert.match(prompt(), /<pinned-facts>/);
  assert.match(prompt(), /history: true/);
  for (const type of ['user/message', 'assistant/message', 'turn/end']) host.emit('session/event', session, { type, data: {} });
  await plugin.runtime.drain();
  assert.deepEqual([...tools].sort(), ['memory_read', 'memory_save', 'memory_search', 'memory_update']);
  assert.equal(host.llmCalls.length + host.dreamStarts.length, 0);
  assert.deepEqual(hooks.filter(name => ['tools/pre-execute', 'tools/post-execute', 'agent/pre-step'].includes(name)), []);
});

const call = async (env, route, body) => (await callHttp(env, {
  token: env.token, path: route, ...(body && { method: 'POST', body: { sessionId: 's1', ...body } }),
})).json();

test('legacy state drops inactive ledgers while retaining an undecided draft and undo receipt', () => {
  const old = { dreamSwitchReceipt: 'commit', dreamPending: [{ dir: 'pending', runId: 'last' }],
    recallExposures: [1], recallOutcomes: [2], extractDaily: { today: 10 }, sessionsSince: ['old'] };
  const next = normalize(old);
  assert.equal(next.dreamSwitchReceipt, 'commit');
  assert.deepEqual(next.dreamPending, old.dreamPending);
  for (const key of ['recallExposures', 'recallOutcomes', 'extractDaily', 'sessionsSince']) assert.ok(!(key in next));
});

test('panel migrates legacy pins, checks the displayed revision and withdraws edited rules', async t => {
  const env = await httpEnv(t, { autoExtract: true, autoDreamEnabled: true, recallMode: 'model' });
  const { store } = env.pctx;
  const { file } = await store.saveEntry({ name: 'Format', type: 'project', content: 'Always use ISO dates.' });
  const hash = memoryHash((await store.readEntry(file)).raw);
  const dir = store.backend.scopeDir('project');
  const legacy = path.join(dir, '.verification.json');
  const original = JSON.stringify({ pins: [{ file, hash }] });
  await fs.writeFile(legacy, original);
  const opening = async () => (await call(env, '/status?view=opening&sessionId=s1')).opening;
  assert.match(buildInjectionText(await opening()), /Always use ISO dates/);
  assert.ok(!buildInjectionText(await opening()).includes(hash));
  assert.equal((await call(env, '/pin', { file, pin: false })).ok, true);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, '.pins.json'), 'utf8')), []);
  assert.equal(await fs.readFile(legacy, 'utf8'), original);
  assert.equal((await call(env, '/pin', { file, pin: true, expectedHash: hash })).ok, true);
  assert.deepEqual((await call(env, '/status?sessionId=s1')).pins, [{ file, hash }]);
  await store.updateEntry(file, { content: 'Use UTC dates.' });
  assert.equal((await call(env, '/pin', { file, pin: true, expectedHash: hash })).ok, false);
  assert.equal((await opening()).pins, undefined);
  assert.deepEqual((await call(env, '/status?sessionId=s1')).pins, []);
  assert.equal(env.runtime.config.recallMode, 'agent');
  assert.equal(env.host.llmCalls.length, 0);
});

function session(env, id, time) {
  return { header: { id, cwd: env.workspaceDir, createdAt: time }, events: [
    { seq: 1, time, type: 'tool/call', data: { callId: 'a', name: 'ops_cli', arguments: '{"command":"npm test"}' } },
    { seq: 2, time: time + 1, type: 'tool/result', data: { message: { toolCallId: 'a',
      content: [{ type: 'text', text: 'delta failed\n[exit code: 9]' }] } } },
  ] };
}

function sessions(env) {
  const logs = [session(env, 'old', 100), session(env, 'new', 200)];
  env.host.services.sessionQuery = {
    filterSessions: async () => logs.map(({ header }) => ({ header })),
    readSession: async id => logs.find(log => log.header.id === id),
  };
  return logs;
}

test('history tab filters and expands a receipt, then refuses it after isolation', async t => {
  const env = await httpEnv(t);
  sessions(env);
  const route = '/history?sessionId=s1&q=delta&command=npm&failed=true&exitCode=9&order=oldest';
  const search = await call(env, route);
  assert.equal(search.ok, true, JSON.stringify(search));
  assert.deepEqual(search.items.map(item => item.file), ['old#2', 'new#2']);
  assert.equal(search.items[0].exitCode, 9);
  const read = () => call(env, '/history?sessionId=s1&reference=old%232');
  const { evidence } = await read();
  assert.equal(evidence.command, 'npm test');
  assert.equal(evidence.exitCode, 9);
  await env.pctx.state.setSessionFlag('old', 'isolate', true);
  assert.ok(!(await read()).evidence);
  assert.deepEqual((await call(env, route)).items.map(item => item.file), ['new#2']);
  assert.equal((await call(env, route + '&order=no')).ok, false);
  await env.pctx.state.setSessionFlag('s1', 'isolate', true);
  assert.equal((await call(env, route)).ok, false);
});

test('manual Dream confines its child to the requested session and checks the receipt again on acceptance', async t => {
  const env = await toolsEnv(t);
  const logs = sessions(env);
  let offered, page, response;
  env.host.services.subagents.startActivation = async spec => {
    const invoke = mountDreamFixture(env.host, spec);
    offered = spec.prompt[0].text;
    page = await invoke('dream_read_session', { session_id: 'old' });
    response = await invoke('dream_submit', { done: true, changes: [{
      file: 'project_delta.md', type: 'project', description: 'Delta failure', op: 'write', body: 'The delta check failed.',
      citations: [{ session_id: 'old', seq: 2, quote: 'delta failed' }],
    }] });
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', structured: { finished: true } }), dispose: async () => {} };
  };
  const run = await env.runtime.dream({ pctx: env.pctx, sourceSession: 'old' });
  assert.match(offered, /^- old \|/m);
  assert.doesNotMatch(offered, /^- new \|/m);
  assert.match(page, /npm test/);
  assert.match(page, /delta failed/);
  assert.equal(run.ready, true, JSON.stringify({ response, run }));
  const apply = () => env.runtime.switchDream({ pctx: env.pctx, runId: run.runId, confirm: ['project_delta.md'] });
  logs[0].events[1].data.message.content[0].text = 'delta passed';
  assert.equal((await apply()).ok, false);
  await assert.rejects(env.pctx.store.readEntry('project_delta.md'), { code: 'NOT_FOUND' });
  logs[0].events[1].data.message.content[0].text = 'delta failed\n[exit code: 9]';
  assert.equal((await apply()).ok, true);
  assert.equal((await env.runtime.undoLastDream(env.pctx)).ok, true);
  await assert.rejects(env.pctx.store.readEntry('project_delta.md'), { code: 'NOT_FOUND' });
});

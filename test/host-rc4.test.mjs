import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { toolsEnv, mountDreamFixture } from './v10-helpers.mjs';
import { SubagentTracker } from '../src/dream-subagent.js';
import { readDreamUsage, totalTokensOf } from '../src/dream-run.js';
import { physicalToolResults } from '../src/tool-results.js';
import { checkSessionCitations } from '../src/citation.js';
import { lookupToolEvidence, readToolEvidenceIndex } from '../src/tool-evidence.js';

test('Dream filters agent-owned registrations at declaration and execution, including late tools', () => {
  const tracker = new SubagentTracker();
  const definitions = new Map();
  const put = name => definitions.set(name, { name });
  put('cua_run_code');
  let root, guard;
  const tools = {
    restrict: filter => { assert.deepEqual(filter, { allow: [] }); },
    register: def => { definitions.set(def.name, def); return () => definitions.delete(def.name); },
    setRoot(registry) {
      root = registry;
      registry.include({ get: name => definitions.get(name), getAll: () => [...definitions.values()] });
      return () => { root = null; };
    },
    guard(fn) { guard = fn; return () => { guard = null; }; },
  };
  const worker = { tools: [{ name: 'dream_submit' }], disposers: [] };
  tracker.workers.set('worker', worker);
  tracker.confine({ id: 'worker', ctx: { tools }, session: { append() {} } });
  put('late_tool');
  put('structured_output');
  assert.deepEqual(root.getAll().map(t => t.name), ['dream_submit', 'structured_output']);
  for (const name of ['cua_run_code', 'late_tool', 'dream_fake']) {
    assert.equal(root.get(name), undefined);
    assert.ok(guard({ name }));
  }
  for (const name of ['dream_submit', 'structured_output']) {
    assert.equal(root.get(name), definitions.get(name));
    assert.equal(guard({ name }), undefined);
  }
  tracker.release(worker);
  assert.equal(root, null);
  assert.equal(guard, null);
});

const user = (seq, content) => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, content } });
const move = (seq, cwd) => ({ type: 'workspace-root/change', seq, data: { cwd } });
const lookup = (env, options) => lookupToolEvidence({ ctx: env.host, pctx: env.pctx, config: env.runtime.config,
  sessionId: 'reader', text: '', maxChars: 6000, ...options });

test('local history, nearby and current-session citations respect project boundaries but keep Git subdirectories', async t => {
  const env = await toolsEnv(t);
  const cwd = env.workspaceDir;
  await mkdir(path.join(cwd, '.git'), { recursive: true });
  const other = path.join(env.tmp, 'other');
  await mkdir(other);
  const header = { id: 'moved', cwd: other };
  const events = [user(0, 'Private lilac original'), move(1, cwd), user(2, 'Public lilac here'),
    move(3, path.join(cwd, 'lib')), user(4, 'Public lilac there')];
  env.host.services.sessionProjections = { getProjectionsFromCache: () => ({ values: { workingDirectory: cwd } }) };
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header }], searchSessions: async () => ({ items: [{ header }] }),
    readSession: async () => ({ session: header, events }),
  };
  assert.equal(await lookup(env, { reference: 'moved#0' }), null);
  const hit = await lookup(env, { reference: 'moved#2', nearby: true });
  assert.deepEqual(hit.nearby.map(row => row.reference), ['moved#4']);
  const found = await lookup(env, { text: 'lilac' });
  assert.deepEqual(found.hits.map(row => row.file), ['moved#4', 'moved#2']);
  const cite = () => checkSessionCitations({ ctx: env.host, sessionId: 'moved',
    citations: [0, 2, 4].map(seq => ({ seq, quote: events[seq].data.content })) });
  assert.deepEqual((await cite()).evidence.map(row => row.seq), [2, 4]);
  events.push(move(5, other), user(6, 'Private lilac twice'), move(7, cwd));
  assert.deepEqual((await cite()).evidence.map(row => row.seq), [2, 4]);
  assert.equal(await lookup(env, { reference: 'moved#6' }), null);
});

function dispatch(seq, command, output, extra = {}) {
  const data = { name: 'pwsh', arguments: { command }, subCallId: 'p:ptc:' + seq, rootCallId: 'p', parentCallId: 'p', ...extra };
  return [{ type: 'tool/ptc-dispatch-start', seq, data },
    { type: 'tool/ptc-dispatch', seq: seq + 1, data: { ...data, content: [{ type: 'text', text: output }], isError: false } }];
}
const ptcEvents = () => [
  { type: 'tool/call', seq: 0, data: { name: 'run_code', callId: 'p', arguments: '{"code":"..."}' } },
  ...dispatch(1, 'cape check', 'Failed receipt RC-717\n[exit code: 7]'),
  ...dispatch(3, 'cape check', 'Success receipt RC-718'),
  ...dispatch(5, 'private', 'Memory receipt RC-719\n[exit code: 0]', { name: 'memory_read' }),
  { type: 'tool/result', seq: 7, data: { message: { toolCallId: 'p', content: 'Outer receipt RC-720\n[exit code: 0]' } } },
];

test('PTC receipts retain subcall sequence, pairing and exit status without trusting the outer program', () => {
  const events = ptcEvents();
  const rows = log => physicalToolResults(log).map(r => [r.seq, r.command, r.exitCode]);
  assert.deepEqual(rows(events), [[2, 'cape check', 7], [4, 'cape check', 0]]);
  assert.deepEqual(rows([events[0], events[1], events[3], events[4], events[2]]),
    [[4, 'cape check', 0], [2, 'cape check', 7]]);
  assert.deepEqual(rows([events[0], events[2]]), []);
  for (const change of [{ arguments: { command: 'other' } }, { name: 'other' }, { rootCallId: 'other' }, { parentCallId: 'other' }]) {
    assert.deepEqual(rows([events[0], events[1], { ...events[2], data: { ...events[2].data, ...change } }]), []);
  }
});

test('unindexed PTC results are searchable, readable and citable, without admitting memory echoes', async t => {
  const env = await toolsEnv(t);
  const header = { id: 'program', cwd: env.workspaceDir, agentPreset: 'ptc' };
  const events = ptcEvents();
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header }], searchSessions: async () => ({ items: [] }),
    readSession: async () => ({ session: header, events }),
  };
  const hits = await lookup(env, { text: 'RC-717' });
  assert.deepEqual(hits?.hits.map(row => row.file), ['program#2']);
  assert.equal(await readToolEvidenceIndex(env.pctx, header.id), null);
  assert.equal((await lookup(env, { reference: 'program#4' })).exitCode, 0);
  assert.equal(await lookup(env, { reference: 'program#6' }), null);
  const citations = [2, 4, 6, 7].map(seq => ({ seq, quote: 'receipt RC-' + ({ 2: 717, 4: 718, 6: 719, 7: 720 })[seq] }));
  const { evidence } = await checkSessionCitations({ ctx: env.host, sessionId: header.id, citations });
  assert.deepEqual(evidence.map(row => [row.seq, row.toolCommand, row.exitCode]), [[2, 'cape check', 7], [4, 'cape check', 0]]);
  assert.ok(evidence.every(row => row.receiptHash && row.role === 'tool-result'));
});

const usage = { inputTokens: 100, outputTokens: 15, cacheReadTokens: 300, cacheWriteTokens: 5, reasoningTokens: 10 };
test('disjoint token buckets, provider totals and unknown usage are distinct', () => {
  assert.equal(totalTokensOf(usage), 420);
  assert.equal(totalTokensOf({ ...usage, totalTokens: 500 }), 500);
  assert.equal(totalTokensOf({ ...usage, totalTokens: null }), 420);
  assert.equal(totalTokensOf({ outputTokens: 1 }), null);
  assert.equal(totalTokensOf({ inputTokens: 0, outputTokens: 0 }), 0);
});

test('usage uses the final report once, counts failed attempts and excludes inherited events', async () => {
  const chunk = totalTokens => ({ type: 'chunk', chunk: { type: 'usage', usage: { totalTokens } } });
  const log = { inheritedEventCount: 1, events: [
    { type: 'assistant/message', data: { usage } },
    { type: 'assistant/attempt', data: { stream: [chunk(5), chunk(12)] } },
    { type: 'assistant/message', data: { usage, stream: [chunk(420)] } },
  ] };
  const ctx = { get: () => ({ readSession: async () => log }) };
  assert.deepEqual(await readDreamUsage(ctx, 'child'), { totalTokens: 432 });
  assert.deepEqual(await readDreamUsage({ get: () => undefined }, 'child'), {});
});

test('failed Dream returns and persists usage from completed calls', async t => {
  const { host, runtime, pctx } = await toolsEnv(t);
  host.services.subagents.startActivation = async spec => {
    mountDreamFixture(host, spec);
    host.dreamUsage.set(spec.childId, usage);
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'max-tokens' }), dispose: async () => {} };
  };
  const run = await runtime.dream({ pctx, noSessions: true });
  assert.equal(run.status, 'failed');
  assert.equal(run.usage?.totalTokens, 420);
  assert.equal((await runtime.dreamRun(pctx, run.runId)).usage.totalTokens, 420);
});

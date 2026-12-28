import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { toolsEnv, commandEnv } from './v10-helpers.mjs';
import { workspaceNotes } from '../src/workspace-notes.js';
import { BackgroundTasks } from '../src/runtime-background.js';
import { prepareReview, dreamModelOptions } from '../src/model-slot.js';
import { createStatusService } from '../src/status.js';
import { sidebarMarkers } from '../src/status-sidebar.js';
import { markerSubscription } from '../web/sidebar.js';
import { registerHistoryHints } from '../src/session-cwd.js';

function projected(host, rows) {
  let state;
  const cache = new Map();
  host.services.sessionData = {
    register(spec) { state = spec; },
    getStatesFromCache: header => cache.get(header.id),
  };
  registerHistoryHints(host);
  for (const { header, events, cut } of rows) {
    const value = events.reduce(state.apply, state.init(header, cut ?? 0));
    cache.set(header.id, { states: { [state.key]: value } });
  }
  return cache;
}

test('anonymous forks inherit live and persisted restrictions transitively, never by cwd or message text', async t => {
  const { runtime, host, workspaceDir, pctx, definitions } = await toolsEnv(t);
  const message = (seq, time) => ({ type: 'user/message', seq, time, data: { id: 'x' + time, content: 'same' } });
  const mark = seq => ({ type: 'session/end-seed', seq, time: 500 + seq, data: { inherited: true } });
  const row = (id, events, cut) => ({ header: { id, version: 4, isSeeded: !!cut, cwd: workspaceDir }, events, cut });
  const root = row('root', [message(0, 10)]);
  const child = row('child', [...root.events, mark(1), message(2, 33)], 1);
  const grand = row('grand', [...child.events, mark(3), message(4, 42)], 3);
  const other = row('other', [message(0, 11)]);
  const sibling = row('sibling', [...other.events, mark(1), message(2, 21)], 1);
  const rows = [root, child, grand, other, sibling];
  const cache = projected(host, rows);
  host.services.sessionQuery = { filterSessions: async () => rows, readSession: () => assert.fail('must not scan transcripts') };
  const agent = { id: 'grand', session: { header: grand.header } };
  const flags = () => runtime.sessionFlags(pctx, agent.id, agent);
  await pctx.state.setSessionFlag('root', 'isolate', true);
  assert.equal((await flags()).isolate, true);
  assert.equal((await runtime.readEvidenceFlags(pctx)).child.isolate, true);
  assert.equal((await runtime.readEvidenceFlags(pctx)).sibling, undefined);
  const write = () => definitions.get('memory_save').execute({ type: 'project', name: 'fork', content: 'only if allowed' }, { agent });
  assert.equal((await write()).error, 'session-isolated');
  await pctx.state.setSessionFlag('root', 'isolate', false);
  await runtime.sourceState().setSessionFlag('child', 'learn', false);
  assert.equal((await flags()).learn, false);
  assert.equal((await runtime.readEvidenceFlags(pctx)).grand.learn, false);
  cache.delete('child');
  assert.equal((await flags()).learn, false);
  await runtime.sourceState().setSessionFlag('child', 'learn', true);
  assert.equal((await flags()).learn, true);
  assert.equal((await write()).written, true);
});

test('complete sessionSearch results can omit long tool tails, even with other hits', async t => {
  const { runtime, pctx, host, workspaceDir, definitions } = await toolsEnv(t);
  const rows = ['long','short','empty'].map(id => ({ header: { id, cwd: workspaceDir }, events: [] }));
  for (const row of rows.slice(0, 2)) {
    const content = (row === rows[0] ? Array.from({ length: 710 }, (_, i) => 'line-' + i).join(' ') : '') + ' TAIL-729\n[exit code: 7]';
    row.events = [
      { type: 'tool/call', seq: 0, time: 100, data: { name: 'check', callId: 'a', arguments: '{"command":"check"}' } },
      { type: 'tool/result', seq: 1, time: 101, data: { message: { toolCallId: 'a', content } } },
    ];
  }
  projected(host, rows);
  host.services.sessionQuery = { filterSessions: async () => rows, readSession: async id => {
    const { header, events } = rows.find(r => r.header.id === id);
    return { session: header, events };
  } };
  host.services.sessionSearch = {
    capabilities: () => ({ enabled: true, indexedFields: ['prompt', 'tool-call', 'tool-result'], maxLimit: 100 }),
    search: async () => ({ items: [{ sessionId: 'short', match: { field: 'tool-result' } }], complete: true, hasMore: false }),
  };
  const find = async () => (await definitions.get('memory_search').execute({ history: true, query: 'TAIL-729' }, { agent: { id: 'reader' } })).history;
  assert.match(await find(), /long#1/);
  assert.match(await find(), /short#1/);
  host.services.sessionSearch.capabilities = () => ({ enabled: true, indexedFields: ['prompt', 'tool-call'], maxLimit: 100 });
  host.services.sessionSearch.search = async () => ({ items: [], complete: true, hasMore: false });
  const read = host.services.sessionQuery.readSession;
  const opened = [];
  host.services.sessionQuery.readSession = id => { opened.push(id); return read(id); };
  assert.match(await find(), /long#1/);
  assert.deepEqual(opened.sort(), ['long', 'short']);
  await runtime.sourceState().setSessionFlag('short', 'learn', false);
  assert.match(await find(), /long#1/);
  delete host.services.sessionSearch;
  assert.match(await find(), /long#1/);
  await pctx.state.setSessionFlag('long', 'isolate', true);
  assert.doesNotMatch(await find(), /long#1/);
});

test('workspace notes require a local member, explicit human sharing and current membership at delivery', async t => {
  const { runtime, host, workspaceDir, commandDefinitions, invokeMemory, definitions } = await commandEnv(t);
  const agent = { id: 'active' };
  const project = await runtime.forAgent(agent);
  const remember = () => commandDefinitions.get('remember').handler({ agent, rawInput: '--workspace Citrus CLIENT-281' });
  assert.equal((await remember()).kind, 'error');
  let id = 'orchard';
  let member = true;
  host.services.workspaceRegistry = {
    resolveBySession: sid => sid === agent.id ? { id, defaultEnvironmentId: 'both' } : undefined,
    environments: { get: () => ({ resources: member ? [{ kind: 'dir', path: workspaceDir }] : [] }) },
  };
  assert.equal(await workspaceNotes(runtime, { ...project, hostKey: 'ssh' }), undefined);
  assert.equal(await workspaceNotes(runtime, project), undefined);
  assert.match((await remember()).text, /workspace\/project_/);
  const layer = await workspaceNotes(runtime, project);
  const search = async () => definitions.get('memory_search').execute({ query: 'CLIENT-281' }, { agent });
  const [hit] = (await search()).items;
  assert.equal(hit.scope, 'workspace');
  assert.equal((await definitions.get('memory_update').execute({ file: hit.file, delete: true }, { agent })).error, 'workspace-readonly');
  member = false;
  assert.equal((await search()).count, 0);
  assert.equal(layer.current(), false);
  assert.equal((await remember()).kind, 'error');
  member = true;
  id = 'unrelated';
  assert.equal((await search()).count, 0);
  assert.equal((await definitions.get('memory_read').execute({ file: hit.file }, { agent })).ok, false);
  id = 'orchard';
  assert.equal((await invokeMemory('workspace remove ' + hit.file, agent)).kind, 'success');
  assert.equal((await search()).count, 0);
});

test('workspace membership resolves both paths and rejects a retargeted directory', async t => {
  const { runtime, host, workspaceDir } = await commandEnv(t);
  const project = await runtime.forAgent({ id: 'alias-reader' });
  const alias = path.join(path.dirname(workspaceDir), 'registered');
  const other = path.join(path.dirname(workspaceDir), 'different');
  await fs.mkdir(other);
  let simulatedTarget;
  try { await fs.symlink(workspaceDir, alias, 'junction'); }
  catch (error) {
    if (error.code !== 'EPERM') throw error;
    // Restricted Windows profiles disallow junctions. Model just the
    // filesystem alias, keeping the same membership and withdrawal checks.
    const native = realpathSync.native;
    simulatedTarget = native(workspaceDir);
    t.mock.method(realpathSync, 'native', file => file === alias ? simulatedTarget : native(file));
  }
  host.services.workspaceRegistry = {
    resolveBySession: () => ({ id: 'alias-test', defaultEnvironmentId: 'local' }),
    environments: { get: () => ({ resources: [{ kind: 'dir', path: alias }] }) },
  };
  const layer = await workspaceNotes(runtime, project, { create: true });
  assert.ok(layer?.current());
  if (simulatedTarget) simulatedTarget = await fs.realpath(other);
  else {
    await fs.unlink(alias);
    await fs.symlink(other, alias, 'junction');
  }
  assert.equal(layer.current(), false);
  assert.equal(await workspaceNotes(runtime, project), undefined);
});

test('independent auxiliary routes preserve per-task effort, active cancellation, legacy overrides and the review cap', async () => {
  const primary = { provider: 'main', model: 'pro' };
  const secondary = { provider: 'aux', model: 'flash' };
  const signal = AbortSignal.timeout(500);
  const llm = {
    prepareCall: async (config, given, configure) => {
      assert.equal(given, signal);
      return { config: configure(config) };
    },
    resolveModelInfo: async (provider, model, given) => {
      assert.deepEqual({ provider, model }, secondary);
      assert.equal(given, signal);
      return {};
    },
  };
  const slot = effort => ({ resolve: async (route, given) => {
    assert.deepEqual(route, primary);
    assert.equal(given, signal);
    return { route: secondary, requestedEffort: effort, configure: opts => ({ ...opts, reasoningEffort: effort }) };
  } });
  const runtime = { ctx: { get: () => llm }, modelSlots: { dream: slot('high') } };
  const parent = { model: { current: () => primary } };
  assert.deepEqual((await prepareReview({ ...primary, llm, slot: slot('off') }, signal)).config,
    { ...secondary, reasoningEffort: 'off', maxTokens: 512 });
  assert.deepEqual(await dreamModelOptions(runtime, parent, {}, signal), { ...secondary, reasoningEffort: 'high' });
  assert.deepEqual(await dreamModelOptions(runtime, parent, { dreamAnalyzerProvider: 'old', dreamAnalyzerModel: 'fixed' }, signal),
    { provider: 'old', model: 'fixed' });
  assert.deepEqual(await dreamModelOptions({}, parent, {}, signal), {});
  await assert.rejects(prepareReview({ ...primary, llm, slot: { resolve: () => new Promise(() => {}) } }, AbortSignal.abort()), /abort/i);
});

test('evidence review switch is opt-in and toggles through the existing settings API', async t => {
  const { runtime } = await toolsEnv(t);
  const settings = createStatusService(runtime);
  assert.equal(settings.globalStatus().config.semanticReview, false);
  await settings.toggle(runtime, { semanticReview: true });
  assert.equal(settings.globalStatus().config.semanticReview, true);
  await settings.toggle(runtime, { semanticReview: false });
  assert.equal(runtime.config.semanticReview, false);
});

test('fiber unload cancels owned work and awaits outstanding cleanup even before disposal', async () => {
  const controller = new AbortController();
  const tasks = [];
  const background = new BackgroundTasks({ fiber: { signal: controller.signal, task: fn => tasks.push(fn()) } }, {});
  let done = false;
  background.track(new Promise(resolve => background.disposeSignal.addEventListener('abort', () => {
    done = true;
    resolve();
  })));
  assert.equal(tasks.length, 1);
  controller.abort();
  await Promise.all(tasks);
  assert.equal(done, true);
  assert.equal(background.pending.size, 0);
  assert.equal((await background.startDream({})).started, false);
});

test('sidebar batches visible rows, ignores unsolicited IDs and gives privacy priority over pending drafts', async t => {
  const { runtime, pctx, host, workspaceDir } = await toolsEnv(t);
  const ids = ['one', 'two', 'three'];
  host.services.sessionQuery = { filterSessions: async () => [...ids, 'other'].map(id => ({ header: { id, cwd: workspaceDir } })) };
  await pctx.state.setSessionFlag('one', 'isolate', true);
  await pctx.state.setSessionFlag('two', 'learn', false);
  await pctx.state.enqueueDreamPending({ runId: 'review', dir: workspaceDir, createdAt: Date.now(), files: [{ file: 'project_a.md', action: 'added' }] });
  const marks = await sidebarMarkers(runtime, ids);
  assert.deepEqual({ ...marks }, { one: 'isolated', two: 'private', three: 'review' });
  let count = 0;
  const seen = new Map();
  const subscribe = markerSubscription({ sidebar: async batch => {
    count++;
    assert.deepEqual(batch, ids);
    return { markers: marks };
  } });
  const unsubscribe = ids.map(id => subscribe(id, state => seen.set(id, state.mark)));
  t.after(() => unsubscribe.forEach(dispose => dispose()));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(count, 1);
  assert.deepEqual(Object.fromEntries(seen), { ...marks });
});

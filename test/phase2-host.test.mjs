import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv } from './v10-helpers.mjs';
import { createStatusService } from '../src/status.js';
import { projectSessions, readSnapshot } from '../src/project-sessions.js';
import { readToolEvidenceIndex } from '../src/tool-evidence.js';
import { checkSessionCitations } from '../src/citation.js';
import { registerInjection } from '../src/inject.js';

const user = (seq, content) => ({ seq, type: 'user/message', time: 1234,
  data: { source: { kind: 'user' }, content } });

test('side and rewind respect unloaded ancestors and cannot cite inherited events as their own', async t => {
  const { runtime, host, workspaceDir, pctx, definitions } = await toolsEnv(t);
  const header = (id, extra) => ({ id, cwd: workspaceDir, version: 4, ...extra });
  const root = header('root');
  const middle = header('middle', { origin: 'rewind', parentSession: root.id });
  const fork = header('fork', { origin: 'side', parentSession: middle.id });
  const agent = { id: fork.id, session: { id: fork.id, header: fork } };
  const snapshot = { session: fork, inheritedEventCount: 1,
    events: [user(1, 'Private original sentence'), user(2, 'A new independent observation')] };
  const query = host.services.sessionQuery = {
    traceSession: async id => {
      assert.equal(id, middle.id);
      return { complete: true, target: { header: middle }, ancestors: [{ header: root }] };
    },
    filterSessions: async () => [root, middle, fork].map(header => ({ header })),
    readSession: async () => snapshot,
  };
  const project = await runtime.forAgent(agent);
  const cite = (seq, quote) => checkSessionCitations({ ctx: host, sessionId: fork.id, citations: [{ seq, quote }] });
  assert.equal((await cite(1, snapshot.events[0].data.content)).evidence.length, 0);
  assert.equal((await cite(2, snapshot.events[1].data.content)).evidence.length, 1);
  assert.deepEqual((await readSnapshot(query, fork.id)).map(item => item.seq), [2]);
  assert.equal((await runtime.sessionFlags(project, fork.id)).learn, true);
  await runtime.sourceState().setSessionFlag('root', 'learn', false);
  assert.equal((await runtime.sessionFlags(project, fork.id)).learn, false);
  assert.equal((await runtime.readEvidenceFlags(pctx)).fork.learn, false);
  const read = await definitions.get('memory_read').execute({ file: 'fork#2' }, { agent: { id: 'third' } });
  assert.equal(read.ok, false);
  await pctx.state.setSessionFlag('root', 'isolate', true);
  assert.ok((await runtime.sessionFlags(project, fork.id)).isolate);
  host.services.sessionQuery.traceSession = async () => ({ complete: false, unresolvedParentId: 'root' });
  assert.ok((await runtime.sessionFlags(project, fork.id)).flagsUnavailable);
});

test('remote host and cwd isolate stores, saved sessions, local global notes and physical history', async t => {
  const { runtime, host, workspaceDir, pctx } = await toolsEnv(t, { projectId: 'forced', userMemory: 'global' });
  let selected;
  const session = { id: 'live', header: { id: 'live', cwd: workspaceDir } };
  const agent = { id: 'live', session };
  const remote = { id: 'ssh-a', cwd: '/srv/app' };
  host.services.workingDirectory.host = () => selected;
  const live = () => runtime.forAgent(agent);
  assert.equal((await live()).store, pctx.store);
  selected = remote;
  const project = await live();
  assert.notEqual(project.store, pctx.store);
  assert.equal(project.paths.workspaceRoot, '');
  assert.equal(await runtime.userContext(project), undefined);
  selected = { ...remote, id: 'ssh-b' };
  assert.notEqual((await live()).store, project.store);
  selected = { ...remote, cwd: '/srv/other' };
  assert.notEqual((await live()).store, project.store);
  selected = remote;
  assert.equal((await live()).store, project.store);
  const headers = ['saved', 'local'].map(id => ({ id, cwd: workspaceDir }));
  const events = [user(0, 'Local fact.'), { type: 'workspace-root/change', seq: 1, data: { cwd: workspaceDir, host: remote } },
    user(2, 'Remote fact.')];
  assert.equal(await runtime.forSessionId('unknown-remote', workspaceDir), undefined);
  host.services.sessionProjections = { getProjectionsFromCache: header => ({
    values: { workingDirectoryHost: header.id === 'saved' ? remote : null },
  }) };
  host.services.sessionQuery = { filterSessions: async () => headers.map(header => ({ header })),
    readSession: async () => ({ session: headers[0], events }) };
  assert.equal((await runtime.forSessionId('saved')).store, project.store);
  const history = pctx => projectSessions({ ctx: host, pctx, config: runtime.config });
  assert.deepEqual((await history(pctx)).sessions.map(item => item.id), ['local']);
  const { sessions, scopeOf } = await history(project);
  assert.deepEqual(sessions.map(item => item.id), ['saved']);
  const read = () => readSnapshot(host.services.sessionQuery, 'saved', undefined,
    (cwd, key) => scopeOf(cwd, key) === project.hostKey);
  assert.deepEqual((await read()).map(item => item.seq), [2]);
  events.push({ type: 'workspace-root/change', seq: 3, data: { cwd: workspaceDir } });
  assert.equal(await read(), null);
  selected = undefined;
  assert.equal((await live()).store, pctx.store);
});

test('native search narrows authorized IDs before opening logs, rejects stale hits and never warms disk', async t => {
  const { host, workspaceDir, definitions, pctx } = await toolsEnv(t);
  const headers = ['allowed', 'withdrawn', 'irrelevant'].map(id => ({ id, cwd: workspaceDir }));
  const reads = [];
  const requests = [];
  const events = [user(0, 'Keep Aquamarine only for preview.')];
  await pctx.state.setSessionFlag('withdrawn', 'learn', false);
  host.services.sessionQuery = {
    filterSessions: async () => headers.map(header => ({ header })),
    searchSessions: async request => {
      requests.push(request);
      return request.cursor ? { items: [{ header: headers[0] }] }
        : { items: [{ header: headers[1] }, { header: { id: 'foreign' } }], nextCursor: 'second' };
    },
    readSession: async id => { reads.push(id); return { session: headers[0], events }; },
  };
  const search = () => definitions.get('memory_search').execute({ query: 'Aquamarine', history: true }, { agent: { id: 'reader' } });
  assert.match((await search()).history, /Aquamarine/);
  assert.deepEqual(reads, ['allowed']);
  assert.ok(requests.every(r => !r.sessionFilters[0].values.includes('withdrawn')));
  assert.equal(await readToolEvidenceIndex(pctx, 'allowed'), null);
  events[0] = user(0, 'No longer available');
  assert.doesNotMatch(JSON.stringify(await search()), /Keep Aquamarine/);
  events[0] = user(0, 'Keep Aquamarine only for preview.');
  host.services.sessionQuery.searchSessions = async () => { throw Error('disabled'); };
  assert.match((await search()).history, /Aquamarine/);
  assert.ok(await readToolEvidenceIndex(pctx, 'allowed'));
});

test('status notices suppressed optional contexts and settings validate the configured runner', async t => {
  const { host, runtime, pctx } = await toolsEnv(t);
  const service = createStatusService(runtime);
  host.services.systemPrompt = { refreshContext: () => ({ contexts: [] }) };
  const status = await service.status(pctx);
  assert.equal(status.injection.includeRuntimeContext, false);
  assert.match(status.health.warnings.join(' '), /includeRuntimeContext/);
  assert.equal(await service.openingPreview(pctx), null);
  host.services.subagents.getProvider = name => name === 'other' ? { continuable: true,
    inheritsParentContext: false, capabilities: { outputSchema: true, agentPreset: true } } : undefined;
  const select = name => service.saveDreamModel({ provider: '', model: '', dreamSubagentProvider: name });
  await assert.rejects(select('bad'), { code: 'invalid-dream-model' });
  await select('other');
  assert.equal(runtime.config.dreamSubagentProvider, 'other');
  await select('');
  assert.equal(runtime.config.dreamSubagentProvider, '');
});

test('propose gets shared context with proposal-specific policy and isolation clears both', async t => {
  const { host, runtime, pctx, workspaceDir } = await toolsEnv(t, { subagentMemory: 'propose' });
  await pctx.store.saveEntry({ type: 'project', name: 'visible', content: 'Shared project note.' });
  let section, context;
  const prompt = { context(def) { context = def; }, section(def) { section = def; } };
  const agent = { id: 'child', session: { id: 'child', header: { id: 'child', parentSession: 'root', origin: 'subagent', cwd: workspaceDir } },
    ctx: { get: name => name === 'systemPrompt' ? prompt : undefined, effect: f => f() } };
  host.services.agents = { get: id => id === agent.id ? agent : undefined, list: () => [agent] };
  t.after(registerInjection(host, runtime));
  await runtime.drain();
  assert.match(section.text(), /only propose/);
  assert.match(context.text(), /project_visible/);
  await createStatusService(runtime).setSessionFlag(pctx, { sessionId: 'root', key: 'isolate', value: true });
  assert.equal(section.text(), '');
  assert.equal(context.text(), '');
});

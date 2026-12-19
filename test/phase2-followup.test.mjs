import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv, commandEnv, mountDreamFixture } from './v10-helpers.mjs';
import { lookupToolEvidence, readToolEvidenceIndex } from '../src/tool-evidence.js';
import { projectSessions } from '../src/project-sessions.js';
import { createStatusService } from '../src/status.js';
import { registerSchedule } from '../src/dream-schedule.js';
import { reviewRisk } from '../src/dream-risk.js';

const header = (env, id) => ({ id, cwd: env.workspaceDir, version: 4 });
const log = (env, id) => ({ session: header(env, id), events: [
  { type: 'tool/call', seq: 1, data: { name: 'ops_cli', callId: 'x', arguments: '{"command":"cargo test"}' } },
  { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'x', content: 'E0373 invalid lifetime\n[exit code: 7]' } } },
] });

test('native history honors a command without lexical overlap and measures search coverage, not hit rate', async t => {
  const env = await toolsEnv(t);
  const rows = Array.from({ length: 10 }, (_, i) => ({ header: header(env, 'session' + i) }));
  const seeds = [];
  let incomplete = false;
  env.host.services.sessionQuery = {
    filterSessions: async () => rows,
    searchSessions: async ({ query }) => {
      seeds.push(query);
      return { items: query === 'cargo test' || query === 'lifetime' ? rows.slice(3, 5) : [],
        ...(incomplete ? { nextCursor: 'more' } : {}) };
    },
    readSession: async id => log(env, id),
  };
  const search = (text, filters) => lookupToolEvidence({ ctx: env.host, pctx: env.pctx, config: env.runtime.config,
    sessionId: 'new', maxChars: 4000, text, filters });
  const found = await search('build error', { command: 'cargo test', failed: true });
  assert.ok(seeds.includes('cargo test'));
  assert.equal(found.hits.length, 2);
  assert.equal(found.partial, false);
  assert.equal((await search('lifetime')).partial, false);
  assert.equal(await search('build error', { command: 'cargo test', failed: false }), null);
  assert.equal(await readToolEvidenceIndex(env.pctx, 'session3'), null);
  incomplete = true;
  assert.equal((await search('lifetime')).partial, true);
});

test('cold host projection is recovered only from matching complete history', async t => {
  const env = await toolsEnv(t);
  env.host.services.workingDirectory.host = () => undefined;
  const records = ['old', 'remote', 'broken', 'wrong'].map(id => ({ header: header(env, id) }));
  env.host.services.sessionQuery = {
    filterSessions: async () => records,
    readSession: async id => {
      if (id === 'broken') throw Error('gone');
      const result = log(env, id === 'wrong' ? 'someone-else' : id);
      if (id === 'remote') result.events.push({ type: 'workspace-root/change', data: { cwd: env.workspaceDir, host: { id: 'ssh', cwd: '/srv' } } });
      return result;
    },
  };
  const { sessions } = await projectSessions({ ctx: env.host, pctx: env.pctx, config: env.runtime.config });
  assert.deepEqual(sessions.map(item => item.id), ['old']);
  assert.equal((await env.runtime.forSessionId('old')).store, env.pctx.store);
  assert.notEqual((await env.runtime.forSessionId('remote')).store, env.pctx.store);
  assert.equal(await env.runtime.forSessionId('wrong'), undefined);
  assert.equal(await env.runtime.forSessionId('broken'), undefined);
});

test('late schedule registration is observed and disposing the plugin removes listeners', async t => {
  const { host, runtime } = await commandEnv(t);
  const dispose = registerSchedule(host, runtime);
  assert.equal(typeof dispose, 'function');
  host.services.schedule = { view: async () => undefined };
  assert.equal(runtime.isScheduledTurn('s1'), false);
  dispose();
  assert.equal(runtime.isScheduledTurn, undefined);
});


test('propose edits bind the reviewed hash and original child quote without admitting delegated history', async t => {
  const env = await toolsEnv(t, { subagentMemory: 'propose' });
  const { pctx, runtime, host, definitions } = env;
  const service = createStatusService(runtime);
  const child = { ...header(env, 'kid'), origin: 'subagent', parentSession: 'main' };
  const exec = { sessionId: 'kid', agent: { id: 'kid', session: { header: child } } };
  const text = 'Use the green label on all returns.';
  const event = { type: 'user/message', seq: 3, data: { role: 'user', content: text, source: { kind: 'user' } } };
  host.services.sessionQuery = { filterSessions: async () => [{ header: child }, { header: header(env, 'main') }],
    readSession: async () => ({ session: child, events: [event] }) };
  const { file } = await pctx.store.saveEntry({ type: 'project', name: 'label', content: 'The old rule.' });
  const read = await definitions.get('memory_read').execute({ file }, exec);
  const update = input => definitions.get('memory_update').execute({ file, expectedHash: read.hash, content: text,
    citations: [{ seq: 3, quote: text }], ...input }, exec);
  assert.equal((await update({ delete: true })).ok, false);
  const proposal = await update();
  assert.equal(proposal.proposed, true, JSON.stringify(proposal));
  assert.equal((await pctx.store.readEntry(file)).body, 'The old rule.');
  const diff = await service.dreamDiff(pctx, proposal.runId, file);
  assert.equal(diff.evidence[0].quote, text);
  assert.equal(diff.evidence[0].sessionId, child.id);
  const apply = () => runtime.switchDream({ pctx, runId: proposal.runId, confirm: [file] });
  event.data.content = 'Different rule';
  assert.equal((await apply()).error, 'evidence-required');
  event.data.content = text;
  assert.ok((await apply()).ok);
  assert.match((await pctx.store.readEntry(file)).body, /green label/);
  assert.equal((await update()).error, 'STALE');
  assert.ok((await runtime.undoLastDream(pctx)).ok);
  assert.equal((await pctx.store.readEntry(file)).body, 'The old rule.');
  assert.ok(!(await projectSessions({ ctx: host, pctx, config: runtime.config })).sessions.some(s => s.id === child.id));
});

test('same-name agent proposals can be merged into one protected draft, settled and undone', async t => {
  const env = await toolsEnv(t, { subagentMemory: 'propose' });
  const { host, runtime, pctx, definitions } = env;
  const file = 'project_route.md';
  const children = ['first', 'second'].map(id => ({ ...header(env, id), origin: 'subagent', parentSession: 'main' }));
  host.services.sessionQuery = { filterSessions: async () => [header(env, 'main'), ...children].map(header => ({ header })) };
  for (const child of children) {
    const saved = await definitions.get('memory_save').execute({ type: 'project', name: 'route', content: child.id + ' route' },
      { agent: { id: child.id, session: { header: child } } });
    assert.ok(saved.proposed);
  }
  const inputs = pctx.state.snapshot().dreamPending;
  host.services.subagents.startActivation = async spec => {
    assert.match(spec.prompt[0].text, /first route.*second route/);
    const invoke = mountDreamFixture(host, spec);
    const submit = f => invoke('dream_submit', { done: true, changes: [{ op: 'write', file: f, type: 'project',
      body: 'Both routes are available.', citations: [] }] });
    assert.match(await submit('project_unrelated.md'), /ERROR/);
    assert.match(await submit(file), /WROTE/);
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', structured: { finished: true } }), async dispose() {} };
  };
  const result = await runtime.dream({ pctx, mergeId: inputs[0].runId });
  assert.ok(result.ready, JSON.stringify(result));
  assert.equal(pctx.state.snapshot().dreamPending.length, 3);
  assert.equal((await runtime.switchDream({ pctx, runId: result.runId })).error, 'evidence-required');
  assert.equal((await pctx.store.listEntries()).length, 0);
  const accept = () => runtime.switchDream({ pctx, runId: result.runId, confirm: [file] });
  await runtime.sourceState().setSessionFlag('first', 'learn', false);
  assert.equal((await accept()).error, 'evidence-required');
  await runtime.sourceState().setSessionFlag('first', 'learn', true);
  assert.equal((await accept()).ok, true);
  assert.equal(pctx.state.snapshot().dreamPending.length, 0);
  assert.equal((await pctx.store.readEntry(file)).body, 'Both routes are available.');
  assert.ok((await runtime.undoLastDream(pctx)).ok);
  assert.equal((await pctx.store.listEntries()).length, 0);
});


test('section-local duplicates can be batched while code, separate sections and steps remain protected', () => {
  const frontmatter = { type: 'project', env: ['staging'] };
  const risk = (before, after) => reviewRisk({ action: 'changed', previous: { body: before, frontmatter },
    page: { body: after, frontmatter }, evidence: [{ memoryFile: 'project_label.md', verified: true }] });
  const example = '## Shipping\n\n- Use the label\n- Use the label\n\n## Notes\n\nHello\nworld\n\nHello\nworld\n\n~~~\nline\nline\n~~~';
  assert.equal(risk(example, example.replace('- Use the label\n', '').replace('Hello\nworld\n\n', '')).removedParagraphs, 2);
  for (const before of ['## A\n\nHello\n\n## B\n\nHello', '~~~\nHello\n\nHello\n~~~', '1. Hello\n\n1. Hello']) {
    assert.equal(risk(before, before.replace('Hello\n\n', '')).highImpact, true);
  }
});

test('an annotated receipt is visibly distinct from its proof, and a pure anchor refresh needs a checked baseline', async t => {
  const env = await toolsEnv(t);
  const { pctx, host, runtime } = env;
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { captureSourceVersions } = await import('../src/sources.js');
  const target = path.join(env.workspaceDir, 'route.js');
  const sources = ['route.js#route'];
  const file = 'project_route.md', body = 'Route is defined by the route module.';
  await fs.writeFile(target, 'const route = 2;');
  await pctx.store.writeRawEntry(file, { type: 'project', body, sources, description: body,
    sourceVersions: await captureSourceVersions(env.workspaceDir, sources) });
  await fs.writeFile(target, 'const route = 3;');
  const snapshot = log(env, 'origin');
  host.services.sessionQuery = { filterSessions: async () => [{ header: snapshot.session }], readSession: async () => snapshot };
  host.services.subagents.startActivation = async spec => {
    const invoke = mountDreamFixture(host, spec);
    const result = await invoke('dream_submit', { done: true, changes: [
      { op: 'write', file, body, sources, citations: [{ memory_file: file, quote: body }] },
      { op: 'write', file: 'project_check.md', type: 'project', description: '测试结果', body: '## 编译检查\n本次测试报错。',
        citations: [{ session_id: 'origin', seq: 2, quote: 'E0373 invalid lifetime' }] },
    ] });
    assert.match(result, /WROTE/);
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', structured: { finished: true } }), async dispose() {} };
  };
  const result = await runtime.dream({ pctx });
  assert.equal(result.ready, true, JSON.stringify(result));
  const proofs = pctx.state.snapshot().dreamPending[0].proofs;
  assert.equal(proofs.find(p => p.file === file).batchReason, 'anchors', JSON.stringify(proofs));
  const annotated = proofs.find(p => p.file === 'project_check.md');
  assert.match(annotated.annotation, /本次测试报错/);
  assert.match(annotated.receiptLines[0], /exit 7.*cargo test.*E0373/);
  const service = createStatusService(runtime);
  await runtime.sourceState().setSessionFlag('origin', 'learn', false);
  const views = (await service.status(pctx)).state.dreamProposals;
  assert.doesNotMatch(JSON.stringify(views), /本次测试报错|E0373/);
  await assert.rejects(service.dreamDiff(pctx, result.runId, 'project_check.md'), { code: 'source-withdrawn' });
  await runtime.sourceState().setSessionFlag('origin', 'learn', true);
  assert.match(JSON.stringify((await service.status(pctx)).state.dreamProposals), /E0373/);
  await fs.writeFile(target, 'const route = 4;');
  const adopt = () => runtime.switchDream({ pctx, runId: result.runId, batchOnly: true });
  assert.equal((await adopt()).error, 'conflict');
  await fs.writeFile(target, 'const route = 3;');
  assert.equal((await adopt()).ok, true);
});

test('database and migration are independent concepts in bilingual lookup', async t => {
  const env = await toolsEnv(t);
  await env.pctx.store.writeRawEntry('project_ops.md', { type: 'project', description: 'Runbook', body: 'Database migration requires card K19.' });
  const result = await env.definitions.get('memory_search').execute({ query: '数据库迁移' }, { agent: { id: 'reader' } });
  assert.match(result.items[0].snippets[0], /K19/);
});

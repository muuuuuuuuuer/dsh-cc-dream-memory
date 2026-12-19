import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { toolsEnv, commandEnv, mountDreamFixture } from './v10-helpers.mjs';
import { createStatusService } from '../src/status.js';
import { registerSchedule } from '../src/dream-schedule.js';
import { newRunId, listRunManifests, writeRunManifest } from '../src/dream-run.js';
import { reviewRisk } from '../src/dream-risk.js';
import { normalizePendingSwitch } from '../web/normalize.js';

function agent(id, cwd, parentSession = 'main') {
  return { id, session: { id, header: { id, cwd, version: 4, origin: 'subagent', parentSession } } };
}

test('propose shares reads, queues concurrent isolated adds, rejects overwrites, handles revocation and undo', async t => {
  const env = await commandEnv(t, { subagentMemory: 'propose' });
  const { runtime, pctx, definitions, host, workspaceDir } = env;
  const people = ['worker-a', 'worker-b'].map(id => agent(id, workspaceDir));
  host.services.sessionQuery = { filterSessions: async () => [{ header: { id: 'main', cwd: workspaceDir } },
    ...people.map(a => ({ header: a.session.header }))] };
  const exec = (agent, tool, input) => definitions.get('memory_' + tool).execute(input, { agent, sessionId: agent.id });
  const save = (worker, name, type = 'project') => exec(worker, 'save', { type, name, content: 'Proposed fact from ' + worker.id });
  const { file } = await pctx.store.saveEntry({ name: 'existing', content: 'Existing team fact', type: 'project' });
  assert.equal((await exec(people[0], 'read', { file })).body, 'Existing team fact');
  assert.equal((await exec(people[0], 'update', { file, content: 'edit' })).error, 'subagent-readonly');
  assert.equal((await save(people[0], 'leak', 'user')).error, 'proposal-project-only');
  host.services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) };
  assert.equal((await save(people[0], 'blocked')).error, 'host-read-only');
  delete host.services.sandboxPolicy;
  const proposed = await Promise.all(people.map(worker => save(worker, 'report')));
  for (const item of proposed) {
    assert.equal(item.proposed, true, JSON.stringify(item));
    assert.equal(item.written, false);
  }
  assert.equal((await pctx.store.listEntries()).length, 1);
  const service = createStatusService(runtime);
  const { state } = await service.status(pctx);
  assert.equal(state.dreamProposals.length, 2);
  assert.ok(state.dreamProposals.every(p => p.overlaps.length === 1));
  const [first, second] = proposed;
  const apply = item => runtime.switchDream({ pctx, runId: item.runId, confirm: [item.file] });
  assert.equal((await runtime.switchDream({ pctx, runId: first.runId })).error, 'evidence-required');
  assert.equal((await service.dream(pctx, { action: 'batch', runId: first.runId })).result.error, 'no-batch-items');
  assert.equal((await apply(first)).ok, true);
  assert.equal((await apply(second)).error, 'conflict');
  assert.equal((await pctx.store.readEntry(first.file)).sourceSession, people[0].id);
  await runtime.sourceState().setSessionFlag('main', 'learn', false);
  assert.equal((await save(people[0], 'other')).error, 'learn-off');
  assert.equal((await exec({ id: 'reader' }, 'read', { file: first.file })).ok, false);
  assert.equal((await env.invokeMemory('undo')).kind, 'success');
  assert.equal((await apply(second)).error, 'evidence-required');
  assert.equal((await pctx.store.listEntries()).length, 1);
  assert.equal((await pctx.store.readEntry(file)).body, 'Existing team fact');
});

test('scheduled draft requires the bound DSH receipt, consumes it once, and can be turned off', async t => {
  const { runtime, host, invokeMemory, definitions, pctx } = await commandEnv(t);
  const parent = host.dreamParent;
  parent.session.id = parent.id;
  let task;
  const command = arg => invokeMemory('dream schedule ' + arg, parent);
  assert.equal((await command('24')).kind, 'error');
  host.services.schedule = {
    create: async request => (task = { ...request, id: 'schedule-1', status: 'active', scheduledAt: 'later' }),
    view: async () => task,
    edit: async request => {
      if (request.action === 'update') return Object.assign(task, request.patch);
      task = null;
      return { deleted: true };
    },
  };
  t.after(registerSchedule(host, runtime));
  assert.equal((await command('0')).kind, 'error');
  assert.equal((await command('24')).kind, 'success');
  assert.equal(task.timing.every_seconds, 86400);
  assert.equal((await command('2')).kind, 'success');
  assert.equal(task.timing.every_seconds, 7200);
  const emit = (id, kind = 'schedule') => host.emit('session/event', parent.session, {
    type: 'user/message', data: { id, source: { kind }, content: [{ type: 'text', text: task.prompt }] },
  });
  task.lastDelivery = { messageId: 'receipt', targetSessionId: parent.id };
  emit('receipt', 'user');
  await runtime.drain();
  assert.equal(host.dreamStarts.length, 0);
  emit('receipt');
  emit('receipt');
  const blocked = await definitions.get('memory_save').execute({ name: 'unsafe', content: 'Never save this' }, { agent: parent });
  assert.equal(blocked.error, 'scheduled-draft-only');
  await runtime.drain();
  assert.equal(host.dreamStarts.length, 1);
  assert.equal((await listRunManifests(pctx.paths))[0].manifest.trigger, 'schedule');
  task.lastDelivery.messageId = 'second';
  await runtime.sourceState().setSessionFlag(parent.id, 'learn', false);
  emit('second');
  await runtime.drain();
  assert.equal(host.dreamStarts.length, 1);
  assert.deepEqual(await pctx.store.listEntries(), []);
  assert.equal((await command('off')).kind, 'success');
  assert.equal(task, null);
});

test('sorting by run time breaks ties in random suffixes within a second', async t => {
  const { pctx } = await toolsEnv(t);
  const prefix = newRunId().slice(0, -6);
  for (const [suffix, startedAt] of [['ffffff', 1], ['000000', 2]]) {
    const runId = prefix + suffix;
    await writeRunManifest(path.join(pctx.paths.dreamsDir, runId), { startedAt, runId });
  }
  assert.equal((await listRunManifests(pctx.paths, 1))[0].manifest.startedAt, 2);
});

test('one batch accepts exact receipts and collapsed duplicates, leaving a rewrite for explicit review', async t => {
  const env = await commandEnv(t);
  const { pctx, host, runtime, workspaceDir } = env;
  const fact = 'Receipt A49 is present.';
  const repeated = 'The brass label is blue.';
  const duplicate = 'project_label.md';
  const rewrite = 'project_policy.md';
  const added = 'project_receipt.md';
  await pctx.store.writeRawEntry(duplicate, { type: 'project', description: repeated, body: repeated + '\n\n' + repeated });
  await pctx.store.writeRawEntry(rewrite, { type: 'project', body: 'Do not publish this label.' });
  const events = [
    { seq: 1, type: 'tool/call', data: { callId: 'x', name: 'ops_cli', arguments: '{"command":"inspect A49"}' } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'x', content: fact + '\n[exit code: 0]' } } },
  ];
  const header = { id: 'receipt', cwd: workspaceDir };
  host.services.sessionQuery = { filterSessions: async () => [{ header }], readSession: async () => ({ session: header, events }) };
  host.services.subagents.startActivation = async spec => {
    const invoke = mountDreamFixture(host, spec);
    await invoke('dream_read_session', { session_id: header.id });
    const citations = [{ session_id: header.id, seq: 2, quote: fact }];
    const result = await invoke('dream_submit', { changes: [
      { file: added, op: 'write', type: 'project', body: fact, citations },
      { file: duplicate, op: 'write', body: repeated, citations: [{ memory_file: duplicate, quote: repeated }] },
      { file: rewrite, op: 'write', body: 'Publish this label.', citations },
    ] });
    assert.match(result, /^WROTE/u);
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', structured: { finished: true } }), async dispose() {} };
  };
  const run = await runtime.dream({ pctx });
  assert.ok(run.ready, JSON.stringify(run));
  const service = createStatusService(runtime);
  const preview = normalizePendingSwitch((await service.status(pctx)).state.dreamProposals[0]);
  assert.deepEqual(preview.quick.map(row => row.batchReason).sort(), ['duplicate', 'receipt']);
  assert.deepEqual(preview.highImpact, [rewrite]);
  const apply = async () => (await service.dream(pctx, { action: 'batch', runId: run.runId })).result;
  events[0].data.arguments = '{"command":"inspect --preview A49"}';
  assert.equal((await apply()).error, 'evidence-required');
  events[0].data.arguments = '{"command":"inspect A49"}';
  events[1].data.message.content = fact + '\n[exit code: 1]';
  assert.equal((await apply()).error, 'evidence-required');
  events[1].data.message.content = fact + '\n[exit code: 0]';
  await pctx.state.noteUserCorrection([{ file: rewrite, hash: 'a'.repeat(64) }]);
  const accepted = await apply();
  assert.deepEqual(accepted.deferred, [rewrite]);
  assert.equal((await pctx.store.readEntry(duplicate)).body, repeated);
  assert.equal((await pctx.store.readEntry(rewrite)).body, 'Do not publish this label.');
  assert.equal((await apply()).error, 'no-batch-items');
  assert.equal((await env.invokeMemory('undo')).kind, 'success');
  assert.equal((await pctx.state.takeUserCorrection()).files[0].file, rewrite);
  await assert.rejects(pctx.store.readEntry(added), { code: 'NOT_FOUND' });
  assert.equal((await pctx.store.readEntry(duplicate)).body, repeated + '\n\n' + repeated);
  assert.equal((await fs.stat(pctx.paths.indexFile)).isFile(), true);
});

test('scope changes, cross-layer evidence and deletions require review, partial quotations cannot batch', () => {
  const previous = { frontmatter: { type: 'project', env: ['staging'] }, body: 'Always check.' };
  const risk = (page, evidence = []) => reviewRisk({ action: 'changed', previous, page, evidence });
  assert.equal(risk({ ...previous, frontmatter: { type: 'project' } }).highImpact, true);
  assert.equal(risk(previous, [{ memoryFile: 'user-layer--user_demo.md' }]).highImpact, true);
  assert.equal(reviewRisk({ action: 'removed' }).highImpact, true);
  const item = { verified: true, toolCommand: 'check', role: 'tool-result', exitCode: 0,
    receiptHash: 'bound', quote: 'passed', observedOutput: 'preview passed' };
  assert.equal(reviewRisk({ action: 'added', page: { frontmatter: { type: 'project' }, body: 'passed' }, evidence: [item] }).batchReason, undefined);
});

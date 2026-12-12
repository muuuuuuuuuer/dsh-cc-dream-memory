import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { MemoryRuntime } from '../src/runtime.js';
import { ProjectState } from '../src/state.js';
import { collectTurnOutcomes } from '../src/recall-events.js';
import { recallOutcomeWeight, verifiedEnvironments, visibleFeedback } from '../src/recall-outcomes.js';
import { makeTempDir, testConfig } from './helpers.mjs';
import { toolsEnv } from './v10-helpers.mjs';

test('one state write commits the entire turn, retries are idempotent and late privacy changes win', async (t) => {
  const paths = { stateFile: path.join(await makeTempDir(t), '.state.json') };
  const state = new ProjectState(paths);
  const other = new ProjectState(paths);
  await state.load();
  const events = ['helped', 'recovered', 'followed'].map((kind) => ({
    file: 'project_fix.md', revision: 'v1', kind, now: 1234, receipt: kind, evidence: { sessionId: 's1', seq: 9 },
  }));
  const write = state._writeState.bind(state);
  state._writeState = async () => { throw new Error('simulated write failure'); };
  await assert.rejects(state.recordRecallOutcomes(events), /simulated write failure/);
  await other.load();
  assert.deepEqual(other.snapshot().recallOutcomes, {});
  assert.deepEqual(state.snapshot().recallOutcomeReceipts, []);
  let writes = 0;
  state._writeState = async (draft) => { writes++; await write(draft); };
  await state.recordRecallOutcomes(events);
  assert.equal(writes, 1);
  await other.recordRecallOutcomes(events);
  assert.deepEqual(other.snapshot().recallOutcomes, state.snapshot().recallOutcomes);
  const row = other.snapshot().recallOutcomes['project_fix.md'];
  assert.deepEqual([row.helped, row.recovered, row.followed], [1, 1, 1]);
  await other.setSessionFlag('s1', 'isolate', true);
  await state.recordRecallOutcomes(events.map((item) => ({ ...item, receipt: 'late:' + item.receipt })));
  assert.deepEqual(state.snapshot().recallOutcomes['project_fix.md'], row);
  assert.equal(state.snapshot().recallOutcomeReceipts.length, 3);
});

test('corrections must point to one note across all failures of the previous message', () => {
  const user = (seq, text) => ({ seq, type: 'user/message', data: { role: 'user', id: 'm' + seq,
    source: { kind: 'user' }, content: [{ type: 'text', text }] } });
  const exposures = ['ORCA-301', 'HERON-503'].map((id, index) => ({ key: 'id:m1', failure: { seq: index + 2 },
    execution: [{ file: id + '.md', revision: 'v1', scope: 'project', correctionAnchors: [id], commands: [] }] }));
  const correct = (text) => {
    const correction = user(10, text);
    return collectTurnOutcomes([user(1, 'Deploy'), correction], exposures, correction);
  };
  assert.deepEqual(correct('Correction: ORCA-301 and HERON-503 both changed.'), []);
  assert.equal(correct('Correction: ORCA-301 changed.')[0].file, 'ORCA-301.md');
});

test('withdrawn evidence cannot promote a procedure and the original ledger stays intact', () => {
  const row = { revision: 'v1', helped: 2, observations: ['a', 'b'].map((sessionId) =>
    ({ kind: 'helped', sessionId, revision: 'v1', environment: 'staging', seq: 2 })) };
  const source = { sessionFlags: { b: { learn: false } }, recallOutcomes: { fix: row } };
  const filtered = visibleFeedback(source).recallOutcomes.fix;
  assert.equal(filtered.helped, 1);
  assert.equal(recallOutcomeWeight(filtered, 'v1', { query: 'staging' }), 0);
  assert.deepEqual(verifiedEnvironments(filtered, 'v1'), []);
  assert.deepEqual(verifiedEnvironments(row, 'v1'), ['staging']);
  assert.equal(row.observations.length, 2);
});

test('late opening notes join every failure identically in the running host and after restart', async (t) => {
  const dir = await makeTempDir(t, 'feedback-restart-');
  const start = () => new MemoryRuntime(null, testConfig({ memoryRoot: path.join(dir, 'store') }));
  const runtime = start();
  const project = await runtime.storeFor(dir);
  const session = 'replay';
  const note = (file, step) => ({ file, revision: 'v1', scope: 'project', step });
  const send = async (patch) => {
    runtime.rememberRecallFeedback(session, 'id:turn', patch, project);
    await runtime.drain();
  };
  await send({ opening: [note('one.md', 0)] });
  await send({ failure: { seq: 2 }, execution: [note('two.md', 1)] });
  await send({ failure: { seq: 6 }, execution: [note('three.md', 2)] });
  await send({ opening: [note('one.md', 3), note('late.md', 3)] });
  const live = runtime.recallFeedback(session, project);
  assert.deepEqual(live.map((item) => item.failure.seq), [2, 6]);
  for (const item of live) assert.deepEqual(item.opening, [note('one.md', 0), note('late.md', 3)]);
  const restarted = start();
  assert.deepEqual(restarted.recallFeedback(session, await restarted.storeFor(dir)), live);
});

test('memory_read warns about the same failed check for a guide and its note without hiding source text', async (t) => {
  const { runtime, pctx, workspaceDir } = await toolsEnv(t);
  const file = 'project_build.md';
  const guide = 'wiki_build.md';
  await pctx.store.writeRawEntry(file, { type: 'project', body: 'Build with make.' });
  await pctx.store.writeRawEntry(guide, { type: 'wiki', body: 'Build with make. See [[project_build]].', wiki: { cited: [file] } });
  const { revision } = await pctx.store.readEntry(file);
  await pctx.state.recordRecallOutcomeSignal([file], 'failed', 1000, { revision, environment: 'staging',
    evidence: { sessionId: 'failed', seq: 4 }, record: { verification: { command: 'make test', exitCode: 5 } } });
  const agent = { id: 'next', session: { header: { id: 'next', cwd: workspaceDir } } };
  const read = (name, context) => runtime.memoryTools.get('memory_read').execute({ file: name, context }, { agent });
  for (const name of [guide, file]) {
    const reply = await read(name, 'Build on staging');
    assert.equal(reply.applicability.verdict, 'verify-first');
    assert.match(reply.applicability.reason, /make test" exited 5/);
    assert.match(reply.body, /Build with make/);
    assert.equal((await read(name, 'Build on production')).applicability.verdict, 'usable');
  }
  assert.equal((await read(file, 'Build on production')).outcomes, undefined);
  assert.equal((await read(file, 'Build on staging')).outcomes.failed, 1);
  await pctx.state.setSessionFlag('failed', 'learn', false);
  assert.equal((await read(guide, 'Build on staging')).applicability.verdict, 'usable');
  assert.equal((await read(file, 'Build on staging')).outcomes, undefined);
});

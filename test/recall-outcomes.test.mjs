import assert from 'node:assert/strict';
import { test } from 'node:test';
import { correctionFeedback, executionFeedback, recalledEvidence, recallOutcomeWeight } from '../src/recall-outcomes.js';
import { buildFocus } from '../src/dream-focus.js';
import { attachRecall, rankForQuery } from '../src/recall.js';
import { registerScheduler } from '../src/scheduler.js';
import { toolsEnv } from './v10-helpers.mjs';

const ev = (seq, type, data) => ({ seq, type, data, time: 1796240000000 + seq });
const user = (seq, id, text) => ev(seq, 'user/message', { message: { id, role: 'user', content: [{ type: 'text', text }] } });
const call = (seq, id, command) => ev(seq, 'tool/call', { id, name: 'shell', arguments: { command } });
const result = (seq, id, code) => ev(seq, 'tool/result', { message: { toolCallId: id, content: [{ type: 'text', text: '[exit code: ' + code + ']' }] } });
const original = 'heron check --env staging';
const repair = 'heron rebuild --env staging';
const attempted = [user(0, 'first', 'Check the staging release.'), call(1, 'initial', original), result(2, 'initial', 17)];
const note = (file, revision = 'v1', text = 'HERON-503: Run `' + repair + '`.\nVerify with: `' + original + '`') =>
  recalledEvidence({ item: { file, scope: 'project', revision }, text, mode: 'passages' });
const exposure = (selected) => ({ key: 'id:first', opening: [],
  execution: [selected], failure: { seq: 2, afterSeq: 2, callId: 'initial', scope: 1 } });
const file = 'project_heron_release.md';

test('attributes the exact recalled action and verifies recovery with the original check', () => {
  const observed = exposure(note(file));
  const unconnected = [...attempted, call(3, 'retry', original), result(4, 'retry', 17),
    call(5, 'report', 'heron export-report'), result(6, 'report', 0)];
  assert.equal(executionFeedback(unconnected, observed), null);
  const performed = [...attempted, call(3, 'fix', repair), result(4, 'fix', 0)];
  assert.equal(executionFeedback(performed, observed)?.kind, 'executed');
  assert.equal(executionFeedback([...performed, call(5, 'check', original), result(6, 'check', 0)], observed)?.kind, 'helped');
  assert.equal(executionFeedback([...performed, call(5, 'other', 'heron apply-alternative'), result(6, 'other', 0),
    call(7, 'check', original), result(8, 'check', 0)], observed)?.kind, 'executed');
  assert.equal(executionFeedback([...performed, call(5, 'check', original), result(6, 'check', 17),
    call(7, 'report', 'heron export-report'), result(8, 'report', 0)], observed)?.kind, 'failed');
  assert.equal(executionFeedback([...attempted, call(3, 'fix', repair), result(4, 'fix', 9)], observed)?.kind, 'failed');
  assert.equal(executionFeedback([...attempted, call(3, 'fix', repair),
    ev(4, 'tool/result', { toolCallId: 'fix', success: true })], observed)?.kind, 'executed');
  assert.equal(executionFeedback([...attempted, call(3, 'fix', repair),
    ev(4, 'tool/result', { toolCallId: 'fix', content: 'Looks good.' })], observed), null);
  assert.equal(executionFeedback([...performed, user(5, 'next', 'New request.')], observed), null);
  assert.equal(executionFeedback(performed, { ...observed, failure: { ...observed.failure, afterSeq: 3 } }), null);
  assert.equal(executionFeedback(performed, exposure(note(file, 'v1', 'Do not run `' + repair + '`.'))), null);
  const wrongScope = 'heron rebuild --env production';
  assert.equal(executionFeedback([...attempted, call(3, 'other', wrongScope), result(4, 'other', 0)],
    exposure(note(file, 'v1', 'Run `' + wrongScope + '`.'))), null);
});

test('attributes a next-turn explicit correction to one note only', () => {
  const notes = [note(file), note('project_cedar.md', 'v1', 'CEDAR-102'), note('project_oak.md', 'v1', 'OAK_CFG_MISSING')];
  const opening = { key: 'id:first', opening: notes };
  const correct = (text, turn = []) => {
    const correction = user(8, 'correction', text);
    return correctionFeedback([...attempted, ...turn, correction], opening, correction);
  };
  assert.equal(correct('Correction: HERON-503 requires a new manifest.')?.file, file);
  assert.equal(correct('Correction: I needed the output in Markdown.'), null);
  assert.equal(correct('Correction: HERON-503 and CEDAR-102 both changed.'), null);
  assert.equal(correct('Correction: HERON-503 requires a new manifest.', [user(7, 'new', 'Check a different fixture.')]), null);
});

test('scheduler persists one receipt and targets only the failed revision for review', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: false, autoExtract: false });
  const session = { id: 'heron-run', header: { id: 'heron-run', cwd: env.workspaceDir } };
  t.after(registerScheduler(env.host, env.runtime));
  await env.pctx.store.writeRawEntry('project_decoy.md', { body: 'Other staging notes', type: 'project' });
  await env.pctx.store.writeRawEntry(file, { body: 'HERON-503 requires `' + repair + '`.', type: 'project' });
  const current = await env.pctx.store.readEntry(file);
  const noteExposure = exposure(note(file, current.revision));
  env.runtime.rememberRecallFeedback(session.id, noteExposure.key, noteExposure);
  const events = [...attempted, call(3, 'fix', repair), result(4, 'fix', 9),
    call(5, 'report', 'heron export-report'), result(6, 'report', 0)];
  env.host.services.sessionQuery = { readSession: async () => ({ events }) };
  const finish = async () => {
    env.host.emit('session/event', session, ev(7, 'turn/end', {}));
    await env.runtime.drain();
  };
  assert.deepEqual((await buildFocus(env.pctx, { onUse: true })).files, []);
  await finish();
  await finish();
  const row = env.pctx.state.snapshot().recallOutcomes[file];
  assert.deepEqual([row.failed, row.helped, row.evidence.seq], [1, 0, 4]);
  assert.equal(env.pctx.state.snapshot().recallOutcomes['project_decoy.md'], undefined);
  const focus = await buildFocus(env.pctx, { onUse: true });
  assert.deepEqual(focus.files, [{ file, reason: 'execution-feedback' }]);
  assert.deepEqual(focus.correctionSessions, [session.id]);
  await env.pctx.store.writeRawEntry(file, { body: 'The documented remediation changed.', type: 'project' });
  const after = await env.pctx.store.readEntry(file);
  assert.notEqual(after.revision, current.revision);
  // An edit outside Dream does not answer the failure: it waits for a finished Dream review.
  const carried = await buildFocus(env.pctx, { onUse: true });
  assert.deepEqual(carried.files, [{ file, reason: 'execution-feedback' }]);
  assert.match(carried.text, /on an earlier version of this note\): after "heron check --env staging" \(exit 17\) failed, ran "heron rebuild --env staging" \(exit 9\)/u);
  await env.pctx.state.markRecallOutcomesReviewed(carried.maintenance);
  assert.deepEqual((await buildFocus(env.pctx, { onUse: true })).files, []);
});

test('a unique remedy in opening recall still earns a receipt after the observed failure and recheck', async (t) => {
  const { runtime, host, pctx, workspaceDir } = await toolsEnv(t, {
    autoRecallWholeStore: true, autoExtract: false, autoDreamEnabled: false, userMemory: 'project',
  });
  await pctx.store.writeRawEntry(file, { type: 'project', body:
    'Memory kind: procedure\nApplies when: staging\n\nHERON-503: Run ' + '`' + repair + '`' + '.',
  });
  const session = { id: 'whole-store-session', header: { cwd: workspaceDir } };
  const agent = { id: session.id, session };
  const listeners = new Map();
  const agentCtx = { on(event, listener) { listeners.set(event, listener); return () => {}; } };
  t.after(attachRecall({ agent, agentCtx, runtime, config: () => runtime.config }));
  t.after(registerScheduler(host, runtime));

  const payload = { turn: 1, step: 0, messages: [attempted[0].data.message] };
  const preStep = (step) => listeners.get('agent/pre-step')({ ...payload, step }, () => ({ kind: 'enter', messages: payload.messages }));
  assert.equal((await preStep(0)).messages.length, 2);
  assert.equal(runtime.recallFeedback(session.id, pctx)[0].opening[0].step, 0);
  const failure = ev(2, 'tool/result', { message: { toolCallId: 'initial', content: [
    { type: 'text', text: 'HERON-503 stale manifest\n[exit code: 17]' },
  ] } });
  for (const event of [attempted[1], failure]) listeners.get('session/event')(session, event);
  assert.equal((await preStep(1)).messages.length, 1);
  assert.equal(runtime.recallFeedback(session.id, pctx)[0].failure.seq, 2);

  const events = [attempted[0], attempted[1], failure, call(3, 'fix', repair), result(4, 'fix', 0),
    call(5, 'verify', original), result(6, 'verify', 0)];
  host.services.sessionQuery = { readSession: async () => ({ events }) };
  host.emit('session/event', session, ev(7, 'turn/end', {}));
  await runtime.drain();
  assert.equal(pctx.state.snapshot().recallOutcomes[file]?.helped, 1);
});

test('verified repeat recoveries break a relevant tie; weak success and stale versions do not', () => {
  const base = { name: 'staging', description: 'HERON-503', modified: '2026-11-30' };
  const newer = { ...base, file: 'project_newer.md', modified: '2026-12-01' };
  const replay = (row, query = 'staging HERON-503') => rankForQuery([
    { ...base, file: 'project_tried.md', outcomeWeight: recallOutcomeWeight(row, 'v1') }, newer,
  ], query)[0].file;
  assert.equal(replay({ revision: 'v1', executed: 3 }), newer.file);
  assert.equal(replay({ revision: 'v0', helped: 3 }), newer.file);
  assert.equal(replay({ revision: 'v1', helped: 2 }), 'project_tried.md');
  assert.equal(replay({ revision: 'v1', helped: 2, failed: 1 }), newer.file);
  assert.equal(replay({ revision: 'v1', helped: 2 }, 'quill'), newer.file);
});

test('Dream receives successes and counterexamples for the same revision and recall keeps the working scope', async (t) => {
  const env = await toolsEnv(t);
  await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'Use the documented workflow.' });
  const { revision } = await env.pctx.store.readEntry(file);
  for (const [kind, environment, sessionId] of [
    ['helped', 'staging', 'staging-first'], ['helped', 'staging', 'staging-second'], ['failed', 'production', 'production-failed'],
  ]) {
    await env.pctx.state.recordRecallOutcomeSignal([file], kind, 100, { revision, environment, evidence: { sessionId, seq: 8 } });
  }
  await env.pctx.state.read();
  const row = env.pctx.state.snapshot().recallOutcomes[file];
  assert.equal(recallOutcomeWeight(row, revision, { query: 'staging release' }), 1);
  assert.equal(recallOutcomeWeight(row, revision, { query: 'production release' }), 0);
  assert.equal(recallOutcomeWeight(row, revision, { query: 'release' }), 0);
  const focus = await buildFocus(env.pctx);
  assert.deepEqual(focus.correctionSessions, ['production-failed', 'staging-first', 'staging-second']);
  assert.match(focus.text, /failed recalled action or verification in production/u);
  assert.match(focus.text, /verified recovery in staging/u);
  assert.match(focus.text, /If the cause is unresolved, preserve the counterexample/u);
});

test('five equal review slots target the five replayed failures without revisiting healthy notes', async (t) => {
  const plain = await toolsEnv(t);
  const ledger = await toolsEnv(t);
  const affected = new Set(Array.from({ length: 5 }, (_, i) => 'project_z_bad_' + i + '.md'));
  const files = [...Array.from({ length: 5 }, (_, i) => 'project_a_good_' + i + '.md'), ...affected];
  for (const env of [plain, ledger]) {
    for (const name of files) await env.pctx.store.writeRawEntry(name, {
      type: 'project', body: affected.has(name) ? 'Use the old manifest builder.' : 'Use the current manifest builder.',
    });
  }
  for (const name of affected) {
    const { revision } = await ledger.pctx.store.readEntry(name);
    const signal = executionFeedback([...attempted, call(3, 'fix', repair), result(4, 'fix', 9)], exposure(note(name, revision)));
    assert.equal(signal.kind, 'failed');
    await ledger.pctx.state.recordRecallOutcomeSignal([name], signal.kind, 1000, {
      revision, receipt: signal.receipt, evidence: { sessionId: name, seq: signal.seq },
    });
  }
  const review = async (env) => {
    const examined = [];
    for (let slot = 0; slot < 5; slot += 1) {
      const { files: focused, maintenance } = await buildFocus(env.pctx, { onUse: true });
      const selected = focused.find(({ file }) => !examined.includes(file))?.file ?? files.find((name) => !examined.includes(name));
      examined.push(selected);
      // A finished Dream review marks the outcome evidence it was given.
      await env.pctx.state.markRecallOutcomesReviewed(maintenance.filter(({ file }) => file === selected));
      // The same deterministic reviewer sees the fixture's current answer for whichever note got the slot.
      if (affected.has(selected)) await env.pctx.store.writeRawEntry(selected, {
        type: 'project', body: 'Use the current manifest builder.',
      });
    }
    const recovered = await Promise.all([...affected].map(async (name) => (await env.pctx.store.readEntry(name)).body));
    return { examined, repaired: recovered.filter((body) => body.includes('current')).length };
  };
  assert.deepEqual(await review(plain), { examined: files.slice(0, 5), repaired: 0 });
  assert.deepEqual(await review(ledger), { examined: [...affected], repaired: 5 });
  assert.deepEqual((await buildFocus(ledger.pctx, { onUse: true })).files, []);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { correctionFeedback, executionFeedback, recalledEvidence, recallOutcomesForContext, recallOutcomeWeight } from '../src/recall-outcomes.js';
import { buildFocus } from '../src/dream-focus.js';
import { annotateTrust } from '../src/status.js';
import { toolsEnv } from './v10-helpers.mjs';

const ev = (seq, type, data) => ({ seq, type, data, time: 1796240000000 + seq });
const user = (seq, id, text) => ev(seq, 'user/message', { message: { id, role: 'user', content: [{ type: 'text', text }] } });
const call = (seq, id, command) => ev(seq, 'tool/call', { id, name: 'shell', arguments: { command } });
const result = (seq, id, code) => ev(seq, 'tool/result', { message: { toolCallId: id, content: [{ type: 'text', text: '[exit code: ' + code + ']' }] } });
const exposure = (note, scope = 1) => ({ key: 'id:first', opening: [], execution: [note], failure: { seq: 2, afterSeq: 2, callId: 'initial', scope } });
const check = 'heron check --env staging';
const repair = 'heron rebuild --env staging';
const staged = [user(0, 'first', 'Check the staging release.'), call(1, 'initial', check), result(2, 'initial', 17)];
const heron = (revision = 'v1') => recalledEvidence({ item: { file: 'project_heron.md', scope: 'project', revision }, mode: 'passages',
  text: 'HERON-503: Run `' + repair + '`.\nVerify with: `' + check + '`' });
const local = (file, revision) => recalledEvidence({ item: { file, scope: 'project', revision }, mode: 'passages',
  text: 'LINT-404: Run `npm run build:manifest`.\nVerify with: `npm test`' });
const localRun = (code) => [user(0, 'first', 'Tests fail with LINT-404.'), call(1, 'initial', 'npm test'), result(2, 'initial', 1),
  call(3, 'fix', 'npm run build:manifest'), result(4, 'fix', 0), call(5, 'chk', 'npm test'), result(6, 'chk', code)];

async function record(env, file, revision, signal, sessionId) {
  await env.pctx.state.recordRecallOutcomeSignal([file], signal.kind, 1000, { revision, receipt: signal.receipt + sessionId,
    environment: signal.environment, record: signal.record, evidence: { sessionId, seq: signal.seq } });
  await env.pctx.state.read();
  return env.pctx.state.snapshot().recallOutcomes[file];
}

test('the recalled command counts when run from a subdirectory, with options appended or as --key=value', () => {
  const run = (command, verify = check) => executionFeedback([...staged, call(3, 'fix', command), result(4, 'fix', 0),
    call(5, 'chk', verify), result(6, 'chk', 0)], exposure(heron()))?.kind ?? null;
  assert.equal(run(repair + ' --force'), 'helped');
  assert.equal(run('heron rebuild --env=staging'), 'helped');
  assert.equal(run('cd svc && ' + repair), 'helped');
  assert.equal(run(repair, 'heron check --env=staging'), 'helped');
  // A different target, a compound command or another environment is not the recalled step.
  assert.equal(run('heron rebuild other-service --env staging'), null);
  assert.equal(run(repair + '; rm -rf build'), null);
  assert.equal(run('heron rebuild --env production'), null);
  // Rerunning the check with different words is not the verification.
  assert.equal(run(repair, check + ' --skip-manifest'), 'executed');
});

test('an outcome record keeps what was run and how it ended, without secrets', async (t) => {
  const env = await toolsEnv(t);
  const file = 'project_heron.md';
  await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'HERON-503: Run `' + repair + '`.' });
  const { revision } = await env.pctx.store.readEntry(file);
  const failed = executionFeedback([...staged, call(3, 'fix', repair), result(4, 'fix', 0), call(5, 'chk', check), result(6, 'chk', 17)],
    exposure(heron(revision)));
  const row = await record(env, file, revision, failed, 'staging-run');
  assert.deepEqual(row.observations, [{ kind: 'failed', environment: 'staging', sessionId: 'staging-run', seq: 6, revision,
    baseline: { command: check, exitCode: 17 }, action: { command: repair, exitCode: 0 }, verification: { command: check, exitCode: 17 } }]);
  const focus = await buildFocus(env.pctx, { onUse: true });
  assert.match(focus.text, /failed recalled action or verification in staging \(session staging-run, seq 6\): after "heron check --env staging" \(exit 17\) failed, ran "heron rebuild --env staging" \(exit 0\), then reran the check "heron check --env staging" \(exit 17\)/u);

  const secret = 'heron rebuild --env staging --token ghp_' + 'a'.repeat(36);
  const leaked = executionFeedback([...staged, call(3, 'fix', secret), result(4, 'fix', 2)], exposure(heron(revision)));
  assert.equal(leaked.record.action.command, '[withheld: possible secret]');

  const correction = user(8, 'correction', 'Correction: HERON-503 needs the manifest from v2.');
  const contradicted = correctionFeedback([...staged, correction], { key: 'id:first', opening: [heron(revision)] }, correction);
  assert.equal(contradicted.record.correction, 'Correction: HERON-503 needs the manifest from v2.');
});

test('each step keeps the end of its output, where versions and error text appear', async (t) => {
  const env = await toolsEnv(t);
  const file = 'project_heron.md';
  await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'HERON-503: Run `' + repair + '`.' });
  const { revision } = await env.pctx.store.readEntry(file);
  const say = (seq, id, text) => ev(seq, 'tool/result', { message: { toolCallId: id, content: [{ type: 'text', text }] } });
  const events = [user(0, 'first', 'Check the staging release.'), call(1, 'initial', check),
    say(2, 'initial', 'heron 2.4.1\nHERON-503 stale manifest\n[exit code: 17]'),
    call(3, 'fix', repair), say(4, 'fix', 'rebuilt manifest using token ghp_' + 'b'.repeat(36) + '\n[exit code: 0]'),
    call(5, 'chk', check), say(6, 'chk', 'heron 2.4.1\n' + 'x'.repeat(400) + ' HERON-503 stale manifest\n[exit code: 17]')];
  const signal = executionFeedback(events, exposure(heron(revision)));
  assert.equal(signal.kind, 'failed');
  assert.equal(signal.record.baseline.output, 'heron 2.4.1 HERON-503 stale manifest');
  assert.equal(signal.record.action.output, '[withheld: possible secret]');
  assert.equal(signal.record.verification.output.length, 160);
  assert.match(signal.record.verification.output, /HERON-503 stale manifest$/u);
  const row = await record(env, file, revision, signal, 'versioned-run');
  assert.equal(row.observations[0].baseline.output, 'heron 2.4.1 HERON-503 stale manifest');
  assert.match((await buildFocus(env.pctx, { onUse: true })).text,
    /after "heron check --env staging" \(exit 17; output ends "heron 2\.4\.1 HERON-503 stale manifest"\) failed/u);
});

test('unreviewed failures survive a note edit and a new revision; counts start over', async (t) => {
  const env = await toolsEnv(t);
  const file = 'project_heron.md';
  await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'HERON-503: Run `' + repair + '`.' });
  const first = (await env.pctx.store.readEntry(file)).revision;
  await record(env, file, first, executionFeedback([...staged, call(3, 'fix', repair), result(4, 'fix', 9)], exposure(heron(first))), 'old-run');
  await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'HERON-503: Run `' + repair + '` (manifest v2).' });
  const second = (await env.pctx.store.readEntry(file)).revision;
  const [entry] = await env.pctx.store.listEntries('project');
  const [trusted] = await annotateTrust(env.pctx.store, [entry], { recallOutcomes: env.pctx.state.snapshot().recallOutcomes });
  assert.deepEqual(trusted.outcomes, { helped: 0, executed: 0, failed: 0, contradicted: 0, verified: false, pendingReview: true });
  assert.equal(trusted.effectiveTrust, 'disputed');

  const helped = executionFeedback([...staged, call(3, 'fix', repair), result(4, 'fix', 0), call(5, 'chk', check), result(6, 'chk', 0)],
    exposure(heron(second)));
  const row = await record(env, file, second, helped, 'new-run');
  assert.deepEqual([row.revision, row.helped, row.failed], [second, 1, 0]);
  assert.deepEqual(row.observations.map(({ kind, sessionId, revision }) => [kind, sessionId, revision]),
    [['failed', 'old-run', first], ['helped', 'new-run', second]]);
  // The old failure does not penalize the new version's ranking, but Dream still sees it.
  assert.deepEqual(recallOutcomesForContext(row, second, { query: 'staging HERON-503' }), { helped: 1, failed: 0, contradicted: 0 });
  const focus = await buildFocus(env.pctx, { onUse: true });
  assert.deepEqual(focus.files, [{ file, reason: 'execution-feedback' }]);
  assert.match(focus.text, /session old-run, seq 4, on an earlier version of this note/u);
  await env.pctx.state.markRecallOutcomesReviewed(focus.maintenance);
  await env.pctx.state.read();
  assert.deepEqual(env.pctx.state.snapshot().recallOutcomes[file].observations.map(({ sessionId }) => sessionId), ['new-run']);
  assert.deepEqual((await buildFocus(env.pctx, { onUse: true })).files, []);
});

test('verified recovery without a named environment counts for tasks that name none', async (t) => {
  const env = await toolsEnv(t);
  const file = 'project_manifest_rebuild.md';
  await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'LINT-404: Run `npm run build:manifest`.\nVerify with: `npm test`' });
  const { revision } = await env.pctx.store.readEntry(file);
  let row;
  for (const sessionId of ['local-a', 'local-b']) {
    row = await record(env, file, revision, executionFeedback(localRun(0), exposure(local(file, revision), 0)), sessionId);
  }
  assert.equal(recallOutcomeWeight(row, revision, { query: 'Tests fail with LINT-404' }), 1);
  assert.deepEqual(recallOutcomesForContext(row, revision, { query: 'Tests fail with LINT-404' }), { helped: 2, failed: 0, contradicted: 0 });
  assert.equal(recallOutcomeWeight(row, revision, { query: 'staging tests fail' }), 0);
  assert.deepEqual(recallOutcomesForContext(row, revision, { query: 'staging and production tests' }), {});
});

test('a procedure verified in two sessions reaches Dream once with a Wiki hint', async (t) => {
  const env = await toolsEnv(t);
  const file = 'project_manifest_rebuild.md';
  await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'LINT-404: Run `npm run build:manifest`.\nVerify with: `npm test`' });
  const { revision } = await env.pctx.store.readEntry(file);
  const signal = executionFeedback(localRun(0), exposure(local(file, revision), 0));
  await record(env, file, revision, signal, 'local-a');
  const [entry] = await env.pctx.store.listEntries('project');
  const trustOf = async () => (await annotateTrust(env.pctx.store, [entry], { recallOutcomes: env.pctx.state.snapshot().recallOutcomes }))[0];
  // One recovery is below the ranking bar: no badge and no Dream target yet.
  assert.equal((await trustOf()).outcomes.verified, false);
  assert.equal((await trustOf()).effectiveTrust, 'unverified');
  assert.deepEqual((await buildFocus(env.pctx, { onUse: true })).files, []);

  await record(env, file, revision, signal, 'local-b');
  assert.equal((await trustOf()).outcomes.verified, true);
  assert.equal((await trustOf()).effectiveTrust, 'verified');
  const focus = await buildFocus(env.pctx, { onUse: true });
  assert.deepEqual(focus.files, [{ file, reason: 'verified-procedure' }]);
  assert.deepEqual(focus.correctionSessions, ['local-a', 'local-b']);
  assert.match(focus.text, /verified recovery in an unconfirmed environment \(session local-a, seq 6\): after "npm test" \(exit 1\) failed, ran "npm run build:manifest" \(exit 0\), then reran the check "npm test" \(exit 0\)/u);
  assert.match(focus.text, /If a Wiki guide covers this task/u);
  assert.equal(focus.bypassMinSessions, false);
  await env.pctx.state.markRecallOutcomesReviewed(focus.maintenance);
  await env.pctx.state.read();
  assert.deepEqual((await buildFocus(env.pctx, { onUse: true })).files, []);
  // Review leaves the ranking evidence alone.
  assert.equal(recallOutcomeWeight(env.pctx.state.snapshot().recallOutcomes[file], revision, { query: 'LINT-404' }), 1);

  // A later failure in the same environment turns the note into a counterexample target instead.
  const failed = executionFeedback(localRun(1), exposure(local(file, revision), 0));
  await record(env, file, revision, failed, 'local-c');
  assert.deepEqual((await buildFocus(env.pctx, { onUse: true })).files, [{ file, reason: 'execution-feedback' }]);
  assert.equal((await trustOf()).outcomes.verified, false);
});

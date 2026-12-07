import assert from 'node:assert/strict';
import test from 'node:test';
import { compareRuns, POLICY_VERSION, summarize } from './metrics.mjs';

const report = (cases) => ({ policyVersion: POLICY_VERSION, fixtureHash: 'abc', model: { temperature: 0 }, cases });
const row = (pass, reads, stage = 'complete') => ({
  id: 'test', tier: 'hard', initialHash: 'same', state: stage,
  qa: { pass, tokens: 10 }, retrieval: { readCalls: reads, directHit: false, targetInRead: reads > 0 },
  usage: { answer: { tokens: 10 }, judge: { tokens: 3 }, dream: { tokens: 8 } },
});

test('reports read recovery, end-to-end tokens, and read and gate deltas per case', () => {
  const before = row(false, 0);
  const after = { ...row(true, 1), gate: {
    attempted: 2, writtenToDraft: 1, writtenToLive: 0, blockedAttempts: 1, heldProposals: 1, proposed: 1,
    blocks: [{ id: 'w', classification: 'format_false_positive' }],
  } };
  const summary = summarize([after]);
  assert.equal(summary.retrieval.recoveredViaRead, 1);
  assert.equal(summary.usage.avgCaseTokens, 21);
  assert.equal(summary.gate.classifications.format_false_positive, 1);
  const [item] = compareRuns(report([before]), report([after]));
  assert.deepEqual([item.change, item.readDelta, item.draftBlockDelta, item.reviewHoldDelta], ['new-pass', 1, 1, 1]);
});

test('repeated attempts separate consistent flips from flaky cases', () => {
  const attempts = (id, passes) => passes.map((pass, repeat) => ({ ...row(pass, 1), id, repeat }));
  const before = report([...attempts('steady', [true, true, true]), ...attempts('mixed', [true, true, true]), ...attempts('fixed', [false, false, false])]);
  const after = report([...attempts('steady', [false, false, false]), ...attempts('mixed', [true, false, true]), ...attempts('fixed', [true, true, true])]);
  const diff = Object.fromEntries(compareRuns(before, after).map((item) => [item.id, item]));
  assert.deepEqual([diff.steady.change, diff.mixed.change, diff.fixed.change], ['regression', 'flaky', 'new-pass']);
  assert.deepEqual([diff.mixed.from, diff.mixed.to, diff.mixed.passes, diff.mixed.graded], ['3/3', '2/3', [3, 2], [3, 3]]);
  const summary = summarize(after.cases);
  assert.deepEqual([summary.repeats, summary.tiers.hard.cases, summary.tiers.hard.passed, summary.tiers.hard.graded], [3, 3, 5, 9]);
  assert.deepEqual(summary.tiers.hard.perRepeat, [2, 1, 2]);
  assert.deepEqual(summary.stability, { stablePass: 1, stableFail: 1, flaky: 1, unscored: 0 });
  assert.throws(() => summarize([...attempts('twice', [true]), ...attempts('twice', [false])]), /Duplicate attempt/u);
});

test('a single-attempt snapshot pairs with a repeated one', () => {
  const after = [0, 1, 2].map((repeat) => ({ ...row(repeat !== 1, 1), repeat }));
  const [item] = compareRuns(report([row(true, 1)]), report(after));
  assert.deepEqual([item.from, item.to, item.change], ['PASS', '2/3', 'flaky']);
});

test('an ungraded case does not count as a regression, and different inputs cannot be paired', () => {
  const before = row(true, 0);
  const after = row(null, 2, 'incomplete');
  assert.equal(compareRuns(report([before]), report([after]))[0].change, 'unscored');
  assert.equal(summarize([after]).tiers.hard.graded, 0);
  assert.throws(() => compareRuns(report([before]), report([{ ...after, initialHash: 'different' }])), /Input mismatch/u);
});

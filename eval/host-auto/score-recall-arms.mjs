// Usage: node eval/host-auto/score-recall-arms.mjs <A> <B> <C> <D> [dream-check]
// Emit only synthetic answers, scores and counts. Do not export paths or raw sessions.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { grade } from './fixture-tideglass.mjs';

const dirs = process.argv.slice(2);
const output = { arms: {} };
const read = dir => {
  const load = name => JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'));
  assert.equal(load('done').complete, true);
  return load('results');
};
for (const [index, arm] of [...'ABCD'].entries()) {
  const report = read(dirs[index]);
  assert.equal(report.arm, arm);
  assert.ok(report.verified && report.fixture === 'tideglass');
  assert.equal(report.trials.length, 10);
  assert.equal(report.recovery.sessionCount, 12);
  const shared = { plugin: report.plugin, dsh: report.dsh, model: report.model,
    historyHash: report.recovery.eventsSha256, questions: report.questions };
  if (!index) output.shared = shared;
  else assert.deepEqual(shared, output.shared);
  const trials = report.trials.map(({ id, text, tools, usage, ms, firstStepMs, recalled, grade: recorded }, i) => {
    const q = shared.questions[i];
    assert.equal(q.id, id);
    const score = grade(q, text);
    assert.ok(tools.every(t => ['memory_read', 'memory_search', ...(q.inspect ? ['inspect_plate'] : [])].includes(t.name)));
    if (q.inspect && (tools[0]?.name !== 'inspect_plate' || tools.filter(t => t.name === 'inspect_plate').length !== 1)) score.status = 'missing-inspection';
    assert.deepEqual(score, recorded);
    assert.ok(usage.totalTokens > 0 && firstStepMs > 0 && firstStepMs <= ms);
    return { id, text, ...score, ms, firstStepMs, tokens: usage.totalTokens, cached: usage.cacheReadTokens,
      attachmentChars: recalled.join('').length, tools: tools.length, historySearches: tools.filter(t =>
        t.name === 'memory_search' && (typeof t.args === 'string' ? JSON.parse(t.args) : t.args).history === true).length };
  });
  const sum = fn => trials.reduce((n, row) => n + fn(row), 0);
  const totals = { correct: sum(t => Number(t.status === 'correct')), fields: sum(t => Object.values(t.fields).filter(Boolean).length),
    possible: report.questions.reduce((n, q) => n + Object.keys(q.expected).length, 0),
    ...Object.fromEntries(['tokens', 'cached', 'attachmentChars', 'tools', 'ms', 'firstStepMs', 'historySearches'].map(k => [k, sum(t => t[k])])),
    overEight: sum(t => Number(t.tools > 8)) };
  output.arms[arm] = { mode: report.mode, notesHash: report.notesSha256, totals, trials };
}
const { A, B, C, D } = output.arms;
assert.equal(A.notesHash, C.notesHash);
assert.equal(B.notesHash, D.notesHash);
assert.notEqual(A.notesHash, B.notesHash);
if (dirs[4]) {
  const check = read(dirs[4]);
  assert.equal(check.recovery.eventsSha256, output.shared.historyHash);
  assert.equal(check.baseline.sha256, A.notesHash);
  assert.ok(check.unchanged && check.dream.status === 'ready');
  const { sessionsReviewed, counts, usage, retryReason, errorDetail } = check.dream;
  output.independentDream = { sessionsReviewed, changedFiles: counts, usage, ms: check.dreamMs,
    retryReason: retryReason ?? errorDetail?.code ?? null, unchanged: check.unchanged };
}
console.log(JSON.stringify(output, null, 2));

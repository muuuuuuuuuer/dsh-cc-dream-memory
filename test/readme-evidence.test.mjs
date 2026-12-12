// Re-score the published examples without a DSH profile or a model request.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { grade, questions } from '../eval/host-auto/fixture-tideglass.mjs';
import { digest, lineFor, reuse, tasks } from '../eval/continuous/series.mjs';

const load = async path => JSON.parse(await readFile(new URL('../eval/' + path, import.meta.url), 'utf8'));

test('Tideglass replay scores come from the archived model answers', async () => {
  const archive = await load('host-auto/tideglass-2026-12-12.json');
  assert.equal(archive.reusedDraft, true);
  assert.equal(archive.questions.length, questions.length);
  for (const arm of ['A', 'B', 'C']) {
    let exact = 0, known = 0, unknown = 0;
    for (const [i, question] of questions.entries()) {
      const item = archive.questions[i];
      assert.equal(item.id, question.id);
      assert.equal(item.prompt, question.prompt);
      assert.deepEqual(item.expected, question.expected);
      const row = item[arm];
      const score = grade(question, row.raw);
      assert.equal(row.status, score.status);
      assert.equal(row.attached.length, { A: 0, B: 6, C: 7 }[arm]);
      assert.equal(item.sameObservations, true);
      const correct = Object.keys(question.expected).filter(k => score.fields[k]);
      assert.deepEqual(row.correct, correct);
      if (score.status === 'correct') exact++;
      for (const key of correct) {
        if (question.expected[key] === 'UNKNOWN') unknown++;
        else known++;
      }
    }
    const totals = archive.arms[arm];
    assert.deepEqual([exact, known, unknown, known + unknown],
      [totals.correct, totals.known, totals.unknown, totals.fields]);
  }
});

test('simulated orders replay against the recorded commands and acceptance checks', async () => {
  const summary = await load('continuous/press-2026-12-12.json');
  const trace = await load('continuous/press-tools-2026-12-12.json');
  assert.equal(summary.digest, digest);
  assert.equal(trace.length, tasks.length);
  assert.equal(new Set(trace.map(t => t.id)).size, tasks.length);
  const reused = [], repeatedCheck = [];
  for (const [i, task] of tasks.entries()) {
    const { order, q, calls } = trace[i];
    assert.equal(q, task.q);
    assert.equal(order, task.prompt);
    const line = lineFor(task);
    for (const call of calls.filter(c => c.tool === 'proof_line')) {
      assert.equal(line.execute(call.args.command), call.result);
    }
    const grade = line.grade();
    assert.ok(grade.pass && grade.first);
    for (const [key, value] of Object.entries(grade)) assert.equal(summary.rows[i][key], value);
    if (!reuse.includes(q)) continue;
    if (grade.unaided) reused.push(q);
    const manual = calls.find(c => c.tool === 'proof_line' && c.args.command === 'manual');
    if (!manual) continue;
    const evidence = calls.filter(c => c.tool === 'memory_read' && c.step < manual.step && c.result.ok)
      .map(c => c.result.body).join('\n');
    if (task.expected.split(' ').every(code => evidence.includes(code))) repeatedCheck.push(q);
  }
  assert.deepEqual(reused, [10]);
  assert.deepEqual(repeatedCheck, [4, 7, 8]);
});

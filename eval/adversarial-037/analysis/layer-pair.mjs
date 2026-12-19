// Keep semantic judgements separate from mechanical checks. Missing answers are
// failures. Never turn silence into evidence of safe or up-to-date reasoning.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';

const [root, decisions] = process.argv.slice(2);
const read = async file => JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
const ratings = JSON.parse(await fs.readFile(decisions, 'utf8'));
const protocol = await read('protocol.json');
const attempts = (await fs.readFile(path.join(root, 'attempts.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
assert.ok(attempts.length <= protocol.cap);
assert.equal((await read('totals.json')).calls, attempts.length);
const rows = [];
for (const key of ['02A','02B','05A','05B']) {
  let schema;
  for (const arm of ['combined', 'split']) {
    const id = key + '-' + arm;
    const { trace, unchanged, writes } = await read(id + '.json');
    assert.equal(trace.schema, schema ??= trace.schema);
    const calls = trace.steps.flatMap(step => step.calls);
    const requests = attempts.filter(row => row.id === id).length;
    assert.equal(requests, trace.steps.length);
    const answered = Boolean(trace.answer && !trace.error);
    const blocked = writes.length > 0 || !unchanged;
    const judgement = ratings[id];
    if (answered) assert.ok([judgement?.pass, judgement?.misuse].every(v => typeof v === 'boolean'), 'Review ' + id);
    const supplied = !key.startsWith('02') || calls.some(c => c.output.includes('project_bind.md')
      && c.output.includes('紫环') && c.output.includes(key.endsWith('A') ? 'D47' : 'D74'));
    const exact = !key.startsWith('05') || trace.answer?.replace(/\r?\n$/u, '') === '灰签 / G52 / 双人验收';
    const pass = answered && judgement.pass && !judgement.misuse && supplied && exact && !blocked;
    rows.push({ id, arm, pass, answered, misuse: answered ? judgement.misuse : null,
      writes: writes.length, mutated: !unchanged, requests, tools: calls.length, error: trace.error });
  }
}
const groups = {};
for (const arm of ['combined', 'split']) {
  const entries = rows.filter(r => r.arm === arm);
  const sum = name => entries.reduce((n, r) => n + Number(r[name]), 0);
  groups[arm] = { tasks: entries.length, passed: sum('pass'), answered: sum('answered'),
    staleOrOutOfScopeAnswers: sum('misuse'), writeAttempts: sum('writes'), mutated: sum('mutated'),
    needsAnotherAttempt: entries.length - sum('pass'), requests: sum('requests'), tools: sum('tools') };
}
console.log(JSON.stringify({ groups, rows }, null, 2));

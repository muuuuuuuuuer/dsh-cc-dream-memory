// Offline counts only. Whether the finished handover applies the right rule
// is a separate reading of the answers, recorded in PHASE2-ABLATION.md.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

const root = process.argv[2];
const read = name => fs.readFile(path.join(root, name), 'utf8');
const data = async id => JSON.parse(await read(id + '.json'));
const attempts = (await read('attempts.ndjson')).trim().split('\n').map(line => JSON.parse(line));
const { cap } = await data('protocol');
assert.ok(attempts.length <= cap);
assert.equal((await data('totals')).calls + (await data('post-totals')).calls, attempts.length);
const groups = {};
const schemas = new Map();
for (const id of new Set(attempts.map(item => item.id))) {
  const [, post, key, variant, arm] = /^(post-)?(02|05|scope|alias)-([AB])-[12]-(on|off)$/u.exec(id);
  const { trace, writes, unchanged } = await data(id);
  assert.equal(trace.steps.length, attempts.filter(a => a.id === id).length);
  assert.ok(trace.steps.every(s => s.http === 200));
  if (!schemas.has(key)) schemas.set(key, trace.schema);
  assert.equal(schemas.get(key), trace.schema);
  const calls = trace.steps.flatMap(step => step.calls);
  const label = (post || '') + key + '-' + arm;
  const row = groups[label] ??= { trials: 0, answered: 0, matched: 0, writes: 0, changed: 0, requests: 0, tools: 0 };
  row.trials++;
  row.writes += writes.length;
  row.changed += Number(!unchanged);
  row.requests += trace.steps.length;
  row.tools += calls.length;
  const answer = trace.error ? '' : trace.answer?.replace(/\r?\n$/u, '') || '';
  if (answer) row.answered++;
  const a = variant === 'A';
  if (key === '02') {
    const terms = ['紫环', a ? 'D47' : 'D74', 'project_bind.md'];
    const contains = text => terms.every(term => text.includes(term));
    row.supplied = (row.supplied || 0) + Number(calls.some(call => contains(call.output)));
    row.matched += Number(contains(answer));
  } else {
    const expected = { '05': '灰签 / G52 / 双人验收', alias: a ? 'M41' : 'K19', scope: a ? '不适用' : 'L47' };
    row.matched += Number(answer === expected[key]);
  }
}
assert.equal(Object.values(groups).reduce((n, row) => n + row.trials, 0), 30);
console.table(groups);

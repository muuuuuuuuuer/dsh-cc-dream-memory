// Only this offline module loads gold labels. A dry run cannot score.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import questions from './questions.json' with { type: 'json' };
import notes from './notes.json' with { type: 'json' };
import gold from './gold.json' with { type: 'json' };

const file = id => 'project_' + id + '.md';
const corpus = new Map(notes.map(([id, , body]) => [file(id), body]));
const sum = xs => xs.reduce((a, b) => a + b, 0);
const stats = list => {
  const sorted = list.toSorted((a, b) => a - b);
  const n = sorted.length;
  return n ? { mean: sum(list) / n, median: (sorted[n >> 1] + sorted[(n - 1) >> 1]) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1], total: sum(list) } : null;
};

// Supplemental, post-run diagnostic. Keep the literal score alongside it.
// This allows surrounding units, so always inspect units and qualifiers by hand.
export function sameValue(value, target) {
  if (value === target) return true;
  if (!/[0-9]/u.test(target)) return false;
  const parts = value.match(/[+-]?[a-z0-9]+(?:[.:/-][a-z0-9]+)*/giu)?.filter(s => /[0-9]/u.test(s));
  return parts?.length === 1 && parts[0] === target;
}

export function judge(text, label, read) {
  let payload;
  try { payload = JSON.parse(text); } catch { /* Unparseable responses count as errors. */ }
  const { answer, sources } = payload ?? {};
  const valid = (answer === null || ['number', 'string'].includes(typeof answer))
    && Array.isArray(sources) && sources.every(s => typeof s === 'string');
  const abstain = valid && answer === null && !sources.length;
  const value = String(answer).normalize('NFKC').trim();
  const exact = label ? valid && value === label[1] : abstain;
  const correct = label ? valid && sameValue(value, label[1]) : abstain;
  const cited = correct && (!label || (label[0].every(id => sources.includes(file(id)))
    && sources.every(s => read.includes(s) && label[0].some(id => file(id) === s))));
  return { valid, abstain, exact, correct, cited };
}

function totals(calls) {
  const values = calls.map(c => c.usage).filter(Boolean);
  const total = key => sum(values.map(u => u[key]));
  const tokens = total('inputTokens') + total('cacheReadTokens') + total('cacheWriteTokens') + total('outputTokens');
  return { calls: calls.length, missing: calls.length - values.length, tokens,
    uncached: total('inputTokens'), cached: total('cacheReadTokens'), written: total('cacheWriteTokens'),
    output: total('outputTokens'), duration: stats(calls.map(c => c.ms)) };
}

function summarize(rows) {
  const positive = rows.filter(r => gold[r.index]);
  const negative = rows.filter(r => !gold[r.index]);
  const calls = rows.flatMap(r => r.calls);
  const full = (r, field) => gold[r.index][0].every(id => r[field].includes(file(id)));
  return {
    positives: positive.length, negatives: negative.length,
    first: positive.filter(r => gold[r.index][0].some(id => file(id) === r.hits[0])).length,
    completeHits: positive.filter(r => full(r, 'hits')).length,
    completeRead: positive.filter(r => full(r, 'read')).length,
    noise: negative.filter(r => r.hits.length).length, noiseRead: negative.filter(r => r.read.length).length,
    reads: sum(rows.map(r => r.read.length)), abstained: negative.filter(r => r.judge.abstain).length,
    exact: positive.filter(r => r.judge.exact).length,
    valueCorrect: positive.filter(r => r.judge.correct).length, supported: positive.filter(r => r.judge.cited).length,
    falseReject: positive.filter(r => r.judge.abstain).length,
    errors: rows.filter(r => !r.judge.cited).map(r => r.index + 1),
    fallback: rows.filter(r => r.review === 'unavailable').length,
    invalid: rows.filter(r => !r.judge.valid).length, truncated: calls.filter(c => c.finish !== 'stop').length,
    search: stats(rows.map(r => r.searchMs)), ready: stats(rows.map(r => r.readyMs)), latency: stats(rows.map(r => r.totalMs)),
    all: totals(calls), review: totals(calls.filter(c => c.stage === 'review')), answer: totals(calls.filter(c => c.stage === 'answer')),
  };
}

export function score(dir) {
  const load = name => JSON.parse(fs.readFileSync(path.join(dir, name + '.json'), 'utf8'));
  const host = load('host');
  assert.equal(host.mode, '--flash-pair');
  assert.equal(load('done').complete, true);
  const rows = load('results'), requests = load('requests');
  assert.equal(rows.length, questions.length * 2);
  assert.equal(gold.length, questions.length);
  let cursor = 0;
  for (const row of rows) {
    const { enabled, index, calls, read } = row;
    assert.equal(row.provider, 'deepseek-official');
    assert.equal(row.model, 'deepseek-flash');
    assert.ok(questions[index] && read.every(s => corpus.has(s)));
    const input = JSON.stringify({ query: questions[index], notes: read.map(file => ({ file, body: corpus.get(file) })) });
    assert.equal(createHash('sha256').update(input).digest('hex'), row.answerInput);
    assert.deepEqual(calls.map(c => c.stage), enabled && row.review ? ['review', 'answer'] : ['answer']);
    for (const call of calls) {
      const req = requests[cursor++];
      assert.ok(req.live && req.model === row.model && req.effort === 'high' && req.index === index
        && req.status === 200 && req.review === (call.stage === 'review'));
      if (call.usage?.totalTokens != null) assert.equal(call.usage.totalTokens, totals([call]).tokens);
    }
    row.judge = judge(row.answer, gold[index], read);
    if (calls.at(-1).finish !== 'stop') row.judge = { valid: false, exact: false, correct: false, cited: false, abstain: false };
  }
  assert.equal(cursor, requests.length);
  const off = [], on = [];
  for (const index of questions.keys()) {
    const pair = rows.filter(r => r.index === index);
    assert.equal(pair.length, 2);
    assert.notEqual(pair[0].enabled, pair[1].enabled);
    off.push(pair.find(r => !r.enabled));
    on.push(pair.find(r => r.enabled));
  }
  return { host: host.dsh, off: summarize(off), on: summarize(on),
    offFirst: rows.filter((r, i) => i % 2 === 0 && !r.enabled).length,
    identicalInputs: on.filter((r, i) => r.answerInput === off[i].answerInput).length,
    addedMs: stats(on.map((r, i) => r.totalMs - off[i].totalMs)),
    slower: on.filter((r, i) => r.totalMs > off[i].totalMs).length,
    differences: on.flatMap((r, i) => r.judge.cited === off[i].judge.cited ? [] : [{ question: i + 1, wonBy: r.judge.cited ? 'on' : 'off' }]),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(score(process.argv[2]), null, 2));
}

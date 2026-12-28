// Offline only. This is the sole owner of answer labels.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arms, digest, maxSteps, tasks, trials } from './plan.mjs';
import { sameValue } from '../flash-pair/score.mjs';
import gold from './gold.json' with { type: 'json' };
import questions from './questions.json' with { type: 'json' };

const sum = (rows, f) => rows.reduce((n, row) => n + f(row), 0);
const count = (rows, f) => rows.filter(f).length;
const timing = values => {
  const sorted = values.toSorted((a, b) => a - b);
  const n = sorted.length;
  return { average: sum(sorted, v => v) / n, median: (sorted[n >> 1] + sorted[(n - 1) >> 1]) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1] };
};
const asFile = id => 'project_' + id + '.md';
const clean = text => String(text).normalize('NFKC').trim().replace(/^《(.+)》$/u, '$1');
const includesAll = (haystack, wanted) => wanted.every(file => haystack.includes(file));

export function grade(row, expected) {
  const calls = row.calls.filter(c => !c.review);
  const complete = row.end === 'completed' && calls.at(-1)?.finish === 'stop';
  const read = row.outputs.flatMap(o => o.file ? [o.file] : []);
  const seen = [...read, ...row.outputs.flatMap(o => o.hits ?? [])];
  const [target, ...ids] = expected ?? [];
  const required = ids.map(asFile);
  let result;
  try { result = JSON.parse(row.answer); } catch { /* never count an error as an abstention */ }
  const { answer, sources } = result ?? {};
  const valid = complete && Array.isArray(sources) && sources.every(x => typeof x === 'string')
    && (answer === null || ['string', 'number'].includes(typeof answer));
  const abstained = valid && answer === null && sources.length === 0;
  const exact = required.length ? valid && String(answer) === target : abstained;
  const correct = required.length ? valid && sameValue(clean(answer), clean(target)) : abstained;
  const supported = correct && includesAll(sources, required) && includesAll(required, sources) && includesAll(seen, required);
  return { valid, abstained, exact, correct, supported, depth: required.length,
    sawAll: required.length > 0 && includesAll(seen, required),
    readAll: required.length > 0 && includesAll(read, required),
    rounds: count(calls, c => c.finish === 'tool-calls'),
    searches: count(row.tools, t => t.name === 'memory_search'), reads: count(row.tools, t => t.name === 'memory_read'),
    tokens: sum(row.calls, c => c.usage.totalTokens), reviews: row.calls.length - calls.length,
    linked: row.outputs.some(o => o.links?.length), followed: row.outputs.some((o, i) =>
      o.links?.some(file => row.outputs.slice(i + 1).some(r => r.file === file))) };
}

function totals(rows) {
  const calls = rows.flatMap(r => r.calls);
  const review = calls.filter(c => c.review);
  return {
    questions: rows.length, exact: count(rows, r => r.exact), correct: count(rows, r => r.correct), supported: count(rows, r => r.supported),
    abstained: count(rows, r => r.abstained), invalid: count(rows, r => !r.valid), sawAll: count(rows, r => r.sawAll),
    readAll: count(rows, r => r.readAll), multiRound: count(rows, r => r.rounds > 1),
    searches: sum(rows, r => r.searches), reads: sum(rows, r => r.reads), offeredLinks: count(rows, r => r.linked),
    laterReadLink: count(rows, r => r.followed), calls: calls.length, reviewCalls: review.length,
    reviewedQuestions: count(rows, r => r.reviews > 0), reviewTokens: sum(review, c => c.usage.totalTokens),
    truncatedReviews: count(review, c => c.finish === 'max-tokens'),
    truncatedReviewTokens: sum(review.filter(c => c.finish === 'max-tokens'), c => c.usage.totalTokens),
    failedTurns: count(rows, r => r.end !== 'completed'), toolErrors: sum(rows, r => count(r.outputs, o => !!o.error)),
    fallback: sum(rows, r => count(r.outputs, o => o.review === 'unavailable')),
    errors: rows.filter(r => !r.supported).map(r => r.index + 1),
    latency: timing(rows.map(r => r.ms)), tokens: sum(rows, r => r.tokens),
    uncached: sum(calls, c => c.usage.inputTokens), cached: sum(calls, c => c.usage.cacheReadTokens),
    written: sum(calls, c => c.usage.cacheWriteTokens), output: sum(calls, c => c.usage.outputTokens),
  };
}

// The portable recording keeps tool actions, selected file IDs and usage.
// Do not copy local host paths, arbitrary logs or raw model streams.
function recording(root) {
  if (fs.statSync(root).isFile()) return JSON.parse(fs.readFileSync(root, 'utf8'));
  const load = name => JSON.parse(fs.readFileSync(path.join(root, name + '.json'), 'utf8'));
  const saved = { inputs: load('inputs') };
  for (const { block, arm } of trials) {
    const prefix = arm + '-' + block + '/';
    const { dsh, mode } = load(prefix + 'host');
    saved[prefix + 'host'] = { dsh, mode };
    for (const name of ['done', 'results', 'requests']) saved[prefix + name] = load(prefix + name);
  }
  return saved;
}

export function score(root) {
  const archive = recording(root);
  const read = name => archive[name];
  const inputs = read('inputs');
  for (const name of ['questions.json', 'notes.json']) {
    const text = fs.readFileSync(new URL(name, import.meta.url), 'utf8');
    assert.ok([digest(text), digest(text.replaceAll('\r\n', '\n'))].includes(inputs[name]));
  }
  assert.equal(questions.length, gold.length);
  const summary = {}, rows = [], directories = new Set(), corpus = new Set(), versions = new Set();
  for (const { block, arm } of trials) {
    const key = arm + '-' + block;
    const host = read(key + '/host');
    versions.add(host.dsh);
    assert.equal(host.mode, '--agent-live=' + key);
    assert.equal(read(key + '/done').complete, true);
    const results = read(key + '/results'), requests = read(key + '/requests');
    assert.deepEqual(results.map(r => r.index), tasks(block).map(t => t.index));
    for (const row of results) {
      assert.equal(row.arm, arm);
      corpus.add(row.corpus);
      const receipts = requests.filter(r => r.index === row.index);
      assert.deepEqual(receipts.map(r => r.review), row.calls.map(c => c.review));
      assert.ok(receipts.some(r => !r.review) && count(receipts, r => !r.review) <= maxSteps);
      for (const r of receipts) {
        assert.ok(r.status === 200 && r.live && r.effort === 'high' && r.model === 'deepseek-flash');
        if (!r.review) {
          assert.ok(r.directory && r.policy && r.max <= 2048);
          directories.add(r.directory);
        }
        else assert.equal(arm, 'demand');
      }
      for (const { usage: u } of row.calls) {
        assert.equal(u.totalTokens, u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens);
      }
      rows.push({ ...row, ...grade(row, gold[row.index]) });
    }
    assert.equal(requests.length, sum(results, r => r.calls.length));
  }
  for (const set of [versions, directories, corpus]) assert.equal(set.size, 1);
  for (const arm of arms) {
    const group = rows.filter(r => r.arm === arm).sort((a, b) => a.index - b.index);
    assert.deepEqual(group.map(r => r.index), questions.map((_, i) => i));
    summary[arm] = {
      all: totals(group), multi: totals(group.filter(r => r.depth > 1)),
      single: totals(group.filter(r => r.depth === 1)), missing: totals(group.filter(r => r.depth === 0)),
    };
  }
  return { summary, rows, archive };
}

function table(rows) {
  const columns = ['题号','问题','组别','所需笔记数','答案原文','值或拒答正确','含引用正确','取得全部文件','工具轮数','搜索','读取','复核','总毫秒','总Token','工具顺序'];
  const data = rows.toSorted((a, b) => a.index - b.index || arms.indexOf(a.arm) - arms.indexOf(b.arm)).map(r =>
    [r.index + 1, questions[r.index], r.arm, r.depth, r.answer, r.correct, r.supported, r.sawAll, r.rounds,
      r.searches, r.reads, r.reviews, r.ms, r.tokens, r.tools.map(t => t.name + JSON.stringify(t.args)).join(' → ')]);
  const escape = value => typeof value === 'string' ? '"' + value.replace(/^[=+@-]/u, "'$&").replaceAll('"', '""') + '"' : value;
  return '\ufeff' + [columns, ...data].map(line => line.map(escape).join(',')).join('\r\n') + '\r\n';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { summary, rows, archive } = score(process.argv[2]);
  console.log(JSON.stringify(summary, null, 2));
  if (process.argv[3]) fs.writeFileSync(process.argv[3], table(rows));
  if (process.argv[4]) {
    const lines = Object.entries(archive).map(([k, v]) => {
      const data = Array.isArray(v) ? '[\n' + v.map(row => JSON.stringify(row)).join(',\n') + '\n]' : JSON.stringify(v);
      return JSON.stringify(k) + ': ' + data;
    });
    const raw = '{\n' + lines.join(',\n') + '\n}\n';
    if (/([A-Z]:[\\/]+Users|\/home\/|\/Users\/|\bsk-|thinking_delta|reasoning_content)/iu.test(raw)) throw Error('Unexpected private data');
    fs.writeFileSync(process.argv[4], raw, { flag: 'wx' });
  }
}

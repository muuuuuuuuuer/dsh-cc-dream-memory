// Offline, two-pass review. Give reviewers only tasks-NN.json. Return the
// same task IDs in answers-NN.json as [{ task, matches: [{ id, quote }] }].
// node eval/retrieval/review.mjs --prepare NAME --independent
// node eval/retrieval/review.mjs --score NAME --independent
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { agentVariant, file, metrics } from './run.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read = async name => JSON.parse((await fs.readFile(name, 'utf8')).replace(/^\uFEFF/u, ''));
const write = (name, data) => fs.writeFile(name, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const group = (dir, prefix, index) => path.join(dir, prefix + '-' + String(index + 1).padStart(2, '0') + '.json');

async function prepare(dir, records, fingerprint) {
  if (!records.length) throw Error('No review calls captured');
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await fs.mkdir(dir);
  // UUID order hides the source ordering. Balance the last group instead
  // of leaving a tiny remainder. Never add synthetic or duplicate tasks.
  records.sort((a, b) => a.task.localeCompare(b.task));
  const count = Math.ceil(records.length / 15);
  const hashes = [];
  for (let i = 0; i < count; i++) {
    const chunk = records.slice(Math.floor(i * records.length / count), Math.floor((i + 1) * records.length / count));
    const tasks = chunk.map(({ task, input }) => ({ task, ...input }));
    await write(group(dir, 'tasks', i), tasks);
    hashes.push(digest(tasks));
  }
  const keys = Object.fromEntries(records.map(({ task, key }) => [task, key]));
  await write(path.join(dir, 'private-index.json'), { fingerprint, hashes, keys });
  return { dir, groups: count, reviewCalls: records.length };
}

async function responses(dir, fingerprint) {
  const index = await read(path.join(dir, 'private-index.json'));
  if (index.fingerprint !== fingerprint) throw Error('Corpus or query order changed since preparation');
  const answers = new Map();
  for (const [i, hash] of index.hashes.entries()) {
    const tasks = await read(group(dir, 'tasks', i));
    if (digest(tasks) !== hash) throw Error('Edited review inputs in group ' + (i + 1));
    const remaining = new Set(tasks.map(item => item.task));
    const batch = await read(group(dir, 'answers', i));
    if (!Array.isArray(batch)) throw Error('Expected an answer array in group ' + (i + 1));
    for (const { task, matches } of batch) {
      const key = index.keys[task];
      if (!remaining.delete(task) || !key || answers.has(key)) throw Error('Unknown or duplicate task in group ' + (i + 1));
      // Leave validation of quotes and candidate IDs to the real tool.
      answers.set(key, { matches });
    }
    if (remaining.size) throw Error('Missing answers in group ' + (i + 1));
  }
  return answers;
}

export async function review({ dir, score, notes, queries }) {
  const fingerprint = digest([notes, queries.map(row => row.query)]);
  const answers = score ? await responses(dir, fingerprint) : null;
  const records = [], results = [];
  let position, call, reviewCalls = 0, invalidReviews = 0, failure;
  const fixture = {
    onResult(result) { if (result.review === 'unavailable') invalidReviews++; },
    async *stream(options) {
      try {
        const { query, candidates } = JSON.parse(options.messages[0].content[0].text);
        const input = { system: options.system, query, candidates: candidates.map(({ id, text }) => ({ id, text })) };
        const key = digest([position, queries[position].query, call++, input]);
        reviewCalls++;
        if (score && !answers.has(key)) throw Error('Review input mismatch at query ' + (position + 1));
        const response = score ? answers.get(key) : { matches: [] };
        if (score) answers.delete(key);
        else records.push({ task: randomUUID(), key, input });
        yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(response) } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } catch (error) {
        // The plugin handles provider errors. Replay mismatches must fail the evaluation.
        failure = error;
        throw error;
      }
    },
  };
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-review-'));
  let agent;
  try {
    agent = await agentVariant(name => import('../../src/' + name + '.js'), tmp, notes, fixture);
    for (position = 0; position < queries.length; position++) {
      call = 0;
      const { items: hits } = await agent.search(queries[position].query);
      if (failure) throw failure;
      results.push(hits.map(hit => hit.file));
    }
  } finally {
    await agent?.dispose?.();
    await fs.rm(tmp, { recursive: true, force: true });
  }
  if (!score) return prepare(dir, records, fingerprint);
  if (answers.size) throw Error('Some reviewed inputs no longer trigger a review');
  // Only after replay has finished can relevance labels enter the calculation.
  const rows = queries.map(({ expected, accepted = [] }, i) => ({
    wanted: expected.map(file), accepted: accepted.map(file), search: results[i],
  }));
  return { ...metrics(rows, 'search'), invalidReviews, reviewCalls };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flag = { type: 'boolean' };
  const { values } = parseArgs({ options: {
    prepare: { type: 'string' }, score: { type: 'string' }, independent: flag, transfer: flag, routing: flag, wiki: flag, 'held-out': flag,
  } });
  const name = values.prepare ?? values.score;
  const sets = ['independent', 'transfer', 'routing', 'wiki'].filter(key => values[key]);
  if (Boolean(values.prepare) === Boolean(values.score) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(name)
    || sets.length > 1 || (values['held-out'] && !values.wiki)) {
    throw Error('Use --prepare NAME or --score NAME and optionally --independent, --transfer, --routing or --wiki --held-out');
  }
  const dataset = await import(sets.length ? './' + sets[0] + '-cases.mjs' : './cases.mjs');
  const dir = fileURLToPath(new URL('../runs/' + name, import.meta.url));
  const result = await review({ dir, score: Boolean(values.score), notes: dataset.notes,
    queries: values['held-out'] ? dataset.heldOut : dataset.queries });
  console.log(JSON.stringify(result, null, 2));
}

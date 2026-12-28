import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from './helpers.mjs';
import { evaluate } from '../eval/retrieval/run.mjs';
import { notes, queries } from '../eval/retrieval/cases.mjs';

// A distinct registration makes a silent fallback to the current tree observable.
async function referenceWithTool(t, response) {
  const root = await makeTempDir(t);
  const src = path.join(root, 'src');
  await mkdir(src);
  await writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  for (const mod of ['config', 'runtime', 'store']) {
    const url = new URL('../src/' + mod + '.js', import.meta.url);
    await writeFile(path.join(src, mod + '.js'), 'export * from ' + JSON.stringify(url.href));
  }
  await writeFile(path.join(src, 'tools.js'), `
    export function registerTools(ctx, runtime) {
      return ctx.get('tools').register({
        name: 'memory_search',
        async execute(args, exec) {
          if (Object.keys(args).join() !== 'query' || exec.internal || !exec.agent?.id
            || runtime.config.recallMode !== 'agent') throw Error('expected a normal foreground query');
          return ${JSON.stringify(response)};
        },
      });
    }`);
  return root;
}

test('agent mode uses each version’s registered foreground tool and scores empty results separately', async t => {
  const reference = await referenceWithTool(t, { ok: true, items: [] });
  const { current, reference: empty } = await evaluate({ agent: true, reference });
  assert.equal(current.rows.length, queries.length);
  assert.ok(current.search.mrr > 0);
  assert.ok(current.search.top1 > empty.search.top1);
  assert.equal(empty.search.falseRejectQueries, queries.filter(q => q.expected.length).length);
  assert.equal(empty.search.falsePositiveQueries, 0);
  assert.equal(empty.search.mrr, 0);
  assert.deepEqual(empty.rows.map(row => row.query), current.rows.map(row => row.query));
});

test('a failed search cannot score as a correct abstention', async t => {
  const reference = await referenceWithTool(t, { ok: false, error: 'probe-failed' });
  await assert.rejects(evaluate({ agent: true, reference }), /probe-failed/u);
});

test('routing evaluation checks original snippets as well as files, with no glossary supplied by the runner', async () => {
  const { current } = await evaluate({ agent: true, routing: true });
  assert.equal(current.byKind.glossary.top1, current.byKind.glossary.positives);
  assert.equal(current.byKind.wrong_code.falsePositiveQueries, 0);
  assert.equal(current.byKind.ambiguous.falsePositiveQueries, 0);
  assert.deepEqual(current.snippets, { hits: 10, total: 10 });
  await assert.rejects(evaluate({ routing: true, independent: true }), /choose one corpus/u);
});

test('count weak pointers separately and report their cost on unanswerable questions', async t => {
  const related = [{ file: 'project_' + notes[0][0] + '.md', name: 'topic' }];
  const reference = await referenceWithTool(t, { ok: true, items: [], related });
  const { reference: result } = await evaluate({ agent: true, reference });
  assert.equal(result.search.top1, 0);
  assert.equal(result.search.falsePositiveQueries, 0);
  assert.ok(result.withRelated.top1 > 0);
  assert.equal(result.withRelated.falsePositiveRate, 1);
});

test('a fourth-place result contributes to reciprocal rank but never to recall at three', async t => {
  const fourth = 'project_' + notes[0][0] + '.md';
  const items = ['unused-a.md', 'unused-b.md', 'unused-c.md', fourth].map(file => ({ file, snippets: [] }));
  const reference = await referenceWithTool(t, { ok: true, items });
  const { reference: { search, rows } } = await evaluate({ agent: true, reference });
  const matched = rows.filter(row => row.wanted.includes(fourth)).length;
  assert.ok(matched > 0);
  assert.equal(search.meanRecallAt3, 0);
  assert.equal(search.mrr, matched / 4 / search.positives);
  assert.equal(search.falsePositiveRate, 1);
  assert.equal(search.falseRejectQueries, 0);
  assert.equal(search.missedPositiveQueries, search.positives - matched);
  assert.equal(search.returned, 4 * rows.length);
});

/**
 * Page status lives in the frontmatter only (`status`, `valid_from`, `superseded_by`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseFrontmatter } from '../src/frontmatter.js';
import { isCurrentPage, memoryStatusOf } from '../src/memory-body.js';
import { toolsEnv } from './v10-helpers.mjs';

test('status comes from the frontmatter only', () => {
  assert.equal(memoryStatusOf({ status: 'Superseded' }), 'superseded');
  assert.equal(isCurrentPage({ frontmatter: { status: 'historical' } }), false);
  assert.equal(isCurrentPage({ body: 'STATUS: retired\nold' }), true, 'a body line no longer decides');
});

test('lifecycle fields survive updates that do not name them; lifecycle replaces them', async (t) => {
  const env = await toolsEnv(t);
  const { store } = env.pctx;
  const saved = await store.saveEntry({ name: 'rule', type: 'project', content: 'Use npm.',
    lifecycle: { status: 'superseded', valid_from: '2026-01-01', superseded_by: 'project_rule_2.md' } });
  assert.deepEqual(
    Object.fromEntries(['status', 'valid_from', 'superseded_by'].map((key) => [key, (parseFrontmatter(readFileSyncOf(store, saved.file)).data[key])])),
    { status: 'superseded', valid_from: '2026-01-01', superseded_by: 'project_rule_2.md' });
  await store.updateEntry(saved.file, { content: 'Use pnpm.' });
  assert.equal((await store.readEntry(saved.file)).frontmatter.status, 'superseded');
  await store.updateEntry(saved.file, { lifecycle: {} });
  const back = await store.readEntry(saved.file);
  assert.equal(back.frontmatter.status, undefined);
  assert.equal(back.frontmatter.superseded_by, undefined);
});

test('index lines carry env and not_env tags and stay within the line budget', async (t) => {
  const env = await toolsEnv(t);
  const { store } = env.pctx;
  await store.saveEntry({ name: 'deploy', type: 'project', description: 'How to deploy', content: 'Run make deploy.',
    use: { env: ['staging'], not_env: ['production'] } });
  await store.saveEntry({ name: 'long', type: 'project', description: 'x'.repeat(400), content: 'Long.', use: { env: ['local'] } });
  const lines = (await store.indexText('project')).split('\n').filter(Boolean);
  assert.match(lines.find((line) => line.includes('project_deploy.md')), /\) — \[staging\] \[not production\] How to deploy$/u);
  const long = lines.find((line) => line.includes('project_long.md'));
  assert.match(long, /— \[local\] x+/u);
  assert.ok(long.length <= 200);
});

import { readFileSync } from 'node:fs';
function readFileSyncOf(store, file) {
  return readFileSync(path.join(store.paths.memoryDir, file), 'utf8');
}

test('status measures: six counts from the data already kept', async () => {
  const { statusMeasures } = await import('../src/status.js');
  const measures = statusMeasures({
    snapshot: {
      counters: { blockDenied: 3, blockRerouted: 2, blockRecovered: 1, blockWrong: 1 },
      recallOutcomes: { 'a.md': { contradicted: 2, helped: 1, followed: 2, followedAfterFailure: 1, recovered: 1, executed: 1, failed: 1 }, 'b.md': { contradicted: 1, followed: 1 } },
    },
    metrics: { entries: { 'a.md': { recalls: 5 }, 'b.md': { recalls: 2 } } },
    dreamRuns: [{ status: 'done' }, { status: 'failed', errorDetail: { code: 'MALFORMED_RESPONSE' } }, { status: 'failed', error: 'checkpoint-unavailable' }, { status: 'running' }],
    wiki: { pages: 2, chars: 500, notesChars: 1000, health: [{ kind: 'orphan' }, { kind: 'needs-review' }, { kind: 'stale' }] },
  });
  assert.equal(measures.repeatedCorrections, 1);
  assert.deepEqual(measures.blocks, { denied: 3, rerouted: 2, recovered: 1, stillFailing: 0, wrong: 1, held: 0 });
  assert.deepEqual(measures.positive, { followedAndPassed: 3, followedAfterEarlierFailure: 1, originalCheckRecovered: 1 });
  assert.deepEqual(measures.funnel, { recalled: 7, acted: 6, passed: 4, failed: 1 });
  assert.deepEqual(measures.dream, { runs: 3, succeeded: 1, errors: { MALFORMED_RESPONSE: 1, 'checkpoint-unavailable': 1 } });
  assert.deepEqual(measures.wiki, { pages: 2, charsPerNoteChars: 0.5, invalidFacts: 2 });
});

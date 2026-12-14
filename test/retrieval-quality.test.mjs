import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { evaluate } from '../eval/retrieval/run.mjs';
import { prepareSearchQuery, scoreSearchEntry, searchTokens } from '../src/store-search.js';
import { boundaryBigrams, expandQueryTerms } from '../src/recall-aliases.js';

import { currentFactLines } from '../src/memory-body.js';
import { retrievalTokens } from '../src/retrieval-terms.js';
import { MemoryStore } from '../src/store.js';
import { buildPaths } from '../src/paths.js';
import { testConfig } from './helpers.mjs';

async function makeTempStore(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-retrieval-test-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const workspaceDir = path.join(tmp, 'ws');
  const memoryRoot = path.join(tmp, 'mem');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(memoryRoot, { recursive: true });
  const config = testConfig({ memoryRoot });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });
  return { store, paths, config };
}

test('ranked search retrieves the labeled notes', async () => {
  const { current } = await evaluate();
  for (const row of current.rows) {
    if (!row.wanted.length) {
      assert.deepEqual(row.search, [], row.query);
      continue;
    }
    for (const hits of [row.search]) {
      assert.ok(row.wanted.includes(hits[0]), row.query + ': ' + hits);
      for (const wanted of row.wanted) assert.ok(hits.includes(wanted), row.query + ': ' + wanted);
    }
    assert.notEqual(row.snippet, false, row.query);
  }
});

test('exact symbols retain significant punctuation and explicit search honors the alias switch', () => {
  const hit = (query, body, options) => scoreSearchEntry({
    meta: { file: 'project_notes.md' }, body, query: prepareSearchQuery(query, options),
  });
  assert.ok(hit('v2.4.3', 'Pin v2.4.3.'));
  assert.equal(hit('v2.4.3', 'Available versions: v2.3.4 and v2.4.30.'), null);
  assert.ok(hit('lib\\core.ts', 'See lib/core.ts.'));
  assert.ok(hit('café', '这里的CAFÉ很好。'));
  assert.equal(hit('sum', 'résumé'), null);
  assert.ok(hit('缓存回滚', 'Clear the cache on rollback.'));
  assert.equal(hit('缓存回滚', 'Clear the cache on rollback.', { aliases: false }), null);
  assert.equal(hit('缓存回滚', 'The cache TTL enables invalidation.'), null);
  assert.ok(retrievalTokens('api.parsePageSize()').has('i:parsepagesize'));
  assert.ok(retrievalTokens('parse-page-size').has('i:parsepagesize'));
  assert.ok(hit('++', 'Use ++ for increment.'));
  assert.equal(hit('请问怎么照料北极狐？', '请问怎么安排值班？'), null);
  assert.ok(hit('请问怎么安排值班？', '周末值班名单在门口。'));
  // Stemming, decomposed code identifiers, and same-language technical equivalents.
  assert.ok(hit('rollback snapshot', 'Keep the last 7 rollback snapshots.'));
  assert.ok(hit('receipt window', 'The parser calls billing.parseReceiptWindow().'));
  assert.ok(hit('max connections', 'Temporarily raised max_connections to 200000.'));
  assert.ok(hit('artifact digest', 'Verify the binary fingerprint before promotion.'));
  assert.equal(hit('Java', 'JavaScript uses the pine toolchain.'), null);
  assert.equal(hit('port', 'The airport shuttle uses a transport pass.'), null);
});

test('explicit search indexes sources/category and uses corpus IDF to surface rare codes over noisy distractors', async (t) => {
  const { store } = await makeTempStore(t);
  for (let i = 0; i < 20; i += 1) {
    await store.writeRawEntry(`project_noise_${String(i).padStart(2, '0')}.md`, {
      type: 'project',
      name: `Staging deploy check ${i}`,
      description: 'Routine staging deploy check and verification',
      body: 'Standard staging deploy check runs every week.',
    });
  }
  await store.writeRawEntry('project_pollen.md', {
    type: 'project',
    name: 'Pollen gate',
    description: 'Gate recovery note',
    body: 'On POLLEN_GATE_STALE rebuild the manifest.',
  });
  await store.writeRawEntry('project_anchored.md', {
    type: 'project',
    name: 'Gateway settings',
    description: 'Default ingress behavior',
    sources: ['src/edge-settings.js#DEFAULT_ROUTE'],
    body: 'Keep the ingress aligned with the workspace constant.',
  });
  await store.writeRawEntry('wiki_triage.md', {
    type: 'wiki',
    name: 'Incident handbook',
    description: 'Step-by-step response workflow',
    wiki: { category: 'troubleshooting', hub: true, cited: ['project_pollen.md'] },
    body: 'Follow the triage checklist.',
  });

  const rareHits = await store.search('staging deploy check POLLEN_GATE_STALE', { currentOnly: true, limit: 3 });
  assert.equal(rareHits[0].file, 'project_pollen.md');

  const sourceHits = await store.search('src/edge-settings.js', { currentOnly: true, limit: 3 });
  assert.equal(sourceHits[0].file, 'project_anchored.md');

  const categoryHits = await store.search('troubleshooting', { currentOnly: true, limit: 3 });
  assert.equal(categoryHits[0].file, 'wiki_triage.md');
});

test('a store with Dream Wiki guides ranks the guide and the cited notes for questions in either language', async () => {
  const { current } = await evaluate({ wiki: true });
  for (const metric of [current.search]) {
    assert.equal(metric.top1, metric.positives, JSON.stringify(metric));
    assert.ok(metric.meanRecallAt3 >= 0.98, JSON.stringify(metric));
  }
  assert.equal(current.search.falsePositiveQueries, 0);
});

test('query analysis ignores word-boundary bigrams, one-letter words, type prefixes and restated inflections', () => {
  const junk = boundaryBigrams('线上出问题了怎么回滚');
  assert.ok(junk.has('c:上出') && !junk.has('c:回滚') && !junk.has('c:线上'));
  assert.ok(boundaryBigrams('令牌过期时间是多久').has('c:间是'));
  assert.deepEqual(searchTokens('How do I set a flag?'), ['set', 'flag']);
  assert.equal(retrievalTokens('See [[project_ci_oom]].').has('d:project'), false);
  const hit = (query, meta, body) => scoreSearchEntry({ meta: { file: 'project_note.md', ...meta }, body, query: prepareSearchQuery(query) });
  // 上出 spans 线上|出问题 and must not match 晚上出事.
  assert.equal(hit('线上出问题了怎么回滚？', {}, '上次周五晚上出事拖到周一。'), null);
  // A translation in the title is what the note is about; one in the body alone is not enough.
  assert.ok(hit('怎么回滚？', { name: 'Rollback command' }, 'Run the script.'));
  assert.equal(hit('怎么回滚？', { name: 'Notes' }, 'Run the rollback script.'), null);
  // Every project note's file name starts with project_.
  assert.equal(hit('project', {}, 'Unrelated text.'), null);
  // "out of memory" is one concept, not the word memory.
  const oom = expandQueryTerms('tests run out of memory in CI').matchedAliases;
  assert.ok(oom.includes('oom') && !oom.includes('wiki'));
  // stage restates staging rather than adding a second concept.
  assert.ok(expandQueryTerms('staging deploy').groups.flat().every((term) => term !== 'w:stage'));
});

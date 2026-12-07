import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { evaluate } from '../eval/retrieval/run.mjs';
import { prepareSearchQuery, scoreSearchEntry, searchTokens } from '../src/store-search.js';
import { boundaryBigrams, expandQueryTerms } from '../src/recall-aliases.js';
import { attachRecall, diagnoseRecallCandidates, rankForQuery, recallManifest, RECALL_SOURCE_KIND } from '../src/recall.js';
import { currentFactLines } from '../src/memory-body.js';
import { retrievalTokens } from '../src/retrieval-terms.js';
import { MemoryStore } from '../src/store.js';
import { buildPaths } from '../src/paths.js';
import { resolveConfig } from '../src/config.js';

async function makeTempStore(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-retrieval-test-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const workspaceDir = path.join(tmp, 'ws');
  const memoryRoot = path.join(tmp, 'mem');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(memoryRoot, { recursive: true });
  const config = resolveConfig({ memoryRoot });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });
  return { store, paths, config };
}

test('ranked search and the three-slot recall manifest retrieve the labeled notes', async () => {
  const { current } = await evaluate();
  for (const row of current.rows) {
    if (!row.wanted.length) {
      assert.deepEqual(row.search, [], row.query);
      continue;
    }
    for (const hits of [row.search, row.offered]) {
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

test('the selector sees the actual matching symbol on a long line and distinguishes exact filenames', () => {
  const body = 'Background from last meeting. '.repeat(16) + 'Restore state.CURSOR_RESUME_OFFSET.';
  const entries = [{ file: '恢复手册.md', facts: currentFactLines(body), bodyTerms: retrievalTokens(body) },
    { file: '交接手册.md', facts: [], bodyTerms: new Set() }];
  const manifest = recallManifest(entries, { query: 'cursorResumeOffset' });
  assert.match(manifest.files.get('恢复手册.md').excerpt, /CURSOR_RESUME_OFFSET/u);
  assert.equal(manifest.files.has('交接手册.md'), false);
  const files = diagnoseRecallCandidates(entries, '恢复手册.md');
  assert.deepEqual(files.offeredFiles, ['恢复手册.md']);
  assert.equal(files.lookup('交接手册.md').reason, 'identifier-mismatch');
  const exact = scoreSearchEntry({ meta: entries[0], body, query: prepareSearchQuery('恢复手册.md') });
  assert.equal(exact.file, '恢复手册.md');
});

test('explicit search indexes sources/category and uses corpus IDF to surface rare codes over noisy distractors', async (t) => {
  const { store } = await makeTempStore(t);
  for (let i = 0; i < 20; i += 1) {
    await store.writeRawEntry(`project_noise_${String(i).padStart(2, '0')}.md`, {
      type: 'project',
      name: `Staging deploy check ${i}`,
      description: 'Routine staging deploy check and verification',
      body: 'STATUS: current\nStandard staging deploy check runs every week.',
    });
  }
  await store.writeRawEntry('project_pollen.md', {
    type: 'project',
    name: 'Pollen gate',
    description: 'Gate recovery note',
    body: 'STATUS: current\nOn POLLEN_GATE_STALE rebuild the manifest.',
  });
  await store.writeRawEntry('project_anchored.md', {
    type: 'project',
    name: 'Gateway settings',
    description: 'Default ingress behavior',
    sources: ['src/edge-settings.js#DEFAULT_ROUTE'],
    body: 'STATUS: current\nKeep the ingress aligned with the workspace constant.',
  });
  await store.writeRawEntry('wiki_triage.md', {
    type: 'wiki',
    name: 'Incident handbook',
    description: 'Step-by-step response workflow',
    wiki: { category: 'troubleshooting', hub: true, cited: ['project_pollen.md'] },
    body: 'STATUS: current\nFollow the triage checklist.',
  });

  const rareHits = await store.search('staging deploy check POLLEN_GATE_STALE', { currentOnly: true, limit: 3 });
  assert.equal(rareHits[0].file, 'project_pollen.md');

  const sourceHits = await store.search('src/edge-settings.js', { currentOnly: true, limit: 3 });
  assert.equal(sourceHits[0].file, 'project_anchored.md');

  const categoryHits = await store.search('troubleshooting', { currentOnly: true, limit: 3 });
  assert.equal(categoryHits[0].file, 'wiki_triage.md');
});

test('rankForQuery boosts 1-hop Wiki/cited neighbors, caps synonym flooding, and manifest exposes wiki covers', async (t) => {
  const { store, paths } = await makeTempStore(t);
  for (let i = 0; i < 15; i += 1) {
    await store.writeRawEntry(`project_flood_${String(i).padStart(2, '0')}.md`, {
      type: 'project',
      name: `Deploy release publish ${i}`,
      description: '发布 部署 上线 deploy release rollout publish checklist',
      body: 'STATUS: current\nDeploy release rollout ship publish 发布 部署 上线.',
    });
  }
  await store.writeRawEntry('project_heron_raw.md', {
    type: 'project',
    name: 'Heron error observation',
    description: 'Exact HERON-503 purge command',
    body: 'STATUS: current\nWhen HERON-503 fires, run `heron-cache purge --scope=edge-manifest`.',
  });
  await store.writeRawEntry('wiki_heron_guide.md', {
    type: 'wiki',
    name: 'Heron operator handbook',
    description: 'End-to-end Heron rollout verification and escalation guide',
    wiki: { category: 'operations', hub: true, cited: ['project_heron_raw.md'] },
    body: 'STATUS: current\nSee [[project_heron_raw]] for exact purge flags and verify edge health after rollout.',
  });

  const entries = (await store.listEntries('project', { currentOnly: true }))
    .map((e) => ({ ...e, scope: 'project', project: paths.projectDir }));

  // Direct hit on HERON-503 stays #1, and the citing Wiki guide is 1-hop boosted to #2 above 15 distractors.
  const ranked = rankForQuery([...entries], 'HERON-503 rollout');
  assert.equal(ranked[0].file, 'project_heron_raw.md');
  assert.equal(ranked[1].file, 'wiki_heron_guide.md');

  // Manifest line for the Wiki guide surfaces `| covers: project_heron_raw.md` so the selector sees the link.
  const manifest = recallManifest(ranked, { query: 'HERON-503 rollout', maxCandidates: 5 });
  const wikiLine = manifest.text.split('\n').find((line) => line.includes('wiki_heron_guide.md'));
  assert.ok(wikiLine?.includes('| covers: project_heron_raw.md'), `expected covers hint on wiki line: ${wikiLine}`);

  // Pure zero-overlap paraphrase prioritizes Wiki hubs so handbooks survive tight manifest cutoffs.
  const paraphrase = rankForQuery([...entries], 'completely unrelated quantum zebra question');
  assert.equal(paraphrase[0].file, 'wiki_heron_guide.md');
});

test('recall preserves direct note caveats omitted by Wiki, normalizes selector refs, and recovers sentence-embedded symbols on fallback', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('project_lock_note.md', {
    type: 'project',
    name: 'Lock force clear',
    description: 'HERON-409 lock clearing rule',
    body: [
      'STATUS: current',
      'On HERON-409 run `heron-lock clear --owner ci-bot --force`.',
      'Caveat: Never force-unlock when held by an individual engineer; ping #heron-ops first.',
    ].join('\n'),
  });
  await store.writeRawEntry('wiki_lock_guide.md', {
    type: 'wiki',
    name: 'Lock guide',
    description: 'Use for HERON-409 lock contention',
    wiki: { cited: ['project_lock_note.md'], category: 'ops' },
    body: 'STATUS: current\nOn HERON-409 run `heron-lock clear --owner ci-bot --force`.',
  });
  await store.writeRawEntry('project_receipt_parser.md', {
    type: 'project',
    name: 'Receipt wire contract',
    description: 'Mobile receipt parser contract',
    body: 'STATUS: current\nThe parser calls `billing.parseReceiptWindow()` to read the receipt deadline.',
  });

  const runRecall = async (query, streamImpl) => {
    const cfg = resolveConfig({
      memoryRoot: path.dirname(path.dirname(paths.projectDir)),
      recallMode: 'model',
      autoRecallWholeStore: false,
      recallWaitMs: 0,
    });
    let handler;
    let lastRecall;
    attachRecall({
      agent: { id: 'sess-retrieval-test' },
      agentCtx: { on(name, fn) { if (name === 'agent/pre-step') handler = fn; return () => {}; } },
      runtime: {
        ctx: {
          get: (name) => (name === 'llm' ? { stream: streamImpl }
            : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'mock', model: 'fast' }) } : undefined),
        },
        forAgent: async () => ({
          store,
          paths,
          state: { readRecallDismissals: async () => new Set(), snapshot: () => ({ wikiCorrections: {} }), noteRecallSourceCheck: async () => {} },
        }),
        userContext: async () => null,
        sessionFlags: () => ({ use: true }),
        setLastRecall: (_id, info) => { lastRecall = info; },
        track: () => {},
      },
      config: () => cfg,
    });
    const messages = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: query }] }];
    const decision = await handler({ messages }, async () => ({ kind: 'enter', messages: [...messages] }));
    const text = decision.messages.find((m) => m?.source?.kind === RECALL_SOURCE_KIND)?.content?.[0]?.text ?? '';
    return { text, lastRecall };
  };

  // 1. Selector returns backticked / project-prefixed / extensionless names -> normalized cleanly;
  //    Wiki dedup keeps project_lock_note.md because wiki_lock_guide.md omitted its safety Caveat.
  const normStream = () => (async function* () {
    yield { type: 'text-delta', text: JSON.stringify({ selected_memories: ['`wiki_lock_guide`', 'project/project_lock_note.md'] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const caveatRes = await runRecall('How do we clear HERON-409?', normStream);
  assert.match(caveatRes.text, /wiki_lock_guide\.md/u);
  assert.match(caveatRes.text, /Never force-unlock when held by an individual engineer/u);

  // 2. Selector fails on a full sentence containing a snake_case/camelCase symbol -> fallback recovers it.
  const badStream = () => (async function* () {
    yield { type: 'text-delta', text: 'not valid json' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const fallbackRes = await runRecall('What does parse_receipt_window return for mobile clients?', badStream);
  assert.deepEqual(fallbackRes.lastRecall.attached, ['project_receipt_parser.md']);
  assert.match(fallbackRes.text, /parseReceiptWindow/u);
});

test('a store with Dream Wiki guides ranks the guide and the cited notes for questions in either language', async () => {
  const { current } = await evaluate({ wiki: true });
  for (const metric of [current.search, current.offered]) {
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

test('a linked Wiki page and note cannot pass a note that matches the question better than both', () => {
  const entry = (file, name, description, body, extra = {}) => ({ file, name, description, type: file.startsWith('wiki_') ? 'wiki' : 'project',
    facts: currentFactLines(body), bodyTerms: retrievalTokens(body), ...extra });
  const entries = [
    entry('project_region.md', 'Deploy region', 'Cloud region for all services', 'All services run in eu-central-1.'),
    entry('project_cluster.md', 'Staging cluster', 'Where staging runs', 'Apply manifests with `kubectl apply -k deploy/staging` on the pine cluster.'),
    entry('wiki_release.md', 'Release process', 'Tag and verify a version', 'Check the build on staging ([[project_cluster]]) before the deploy.',
      { cited: ['project_cluster.md'], wikiLinks: ['project_cluster'] }),
    ...Array.from({ length: 6 }, (_, i) => entry(`project_other_${i}.md`, `Other ${i}`, 'Unrelated', `Note ${i} about lunch.`)),
  ];
  assert.equal(rankForQuery(entries, 'which region do we deploy to')[0].file, 'project_region.md');
});

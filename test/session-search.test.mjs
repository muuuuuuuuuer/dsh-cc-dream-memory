import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolsEnv } from './v10-helpers.mjs';
import { lookupToolEvidence, readToolEvidenceIndex } from '../src/tool-evidence.js';

const fields = ['prompt', 'tool-call', 'tool-result'];
const prompt = content => ({ type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content } });
const receipt = [
  { type: 'tool/call', seq: 2, data: { name: 'ops_cli', callId: 'a', arguments: '{"command":"check route"}' } },
  { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'a', content: 'ACTUAL-782\n[exit code: 9]' } } },
];
const hits = (...ids) => ({ complete: true, hasMore: false,
  items: ids.map(sessionId => ({ sessionId, match: { field: 'prompt', snippet: 'invented search preview', seq: 91 } })) });

async function fixture(t, count = 3) {
  const env = await toolsEnv(t);
  const { host, workspaceDir, runtime, pctx } = env;
  const rows = Array.from({ length: count }, (_, i) => ({ header: { id: 'log-' + i, cwd: workspaceDir, createdAt: count - i } }));
  const reads = [], requests = [];
  const logs = new Map();
  host.services.sessionQuery = {
    filterSessions: async () => rows,
    readSession: async id => {
      reads.push(id);
      return { session: rows.find(row => row.header.id === id)?.header, events: logs.get(id) ?? [] };
    },
  };
  const provider = {
    capabilities: () => ({ enabled: true, indexedFields: ['title', 'response', 'thinking', ...fields], maxLimit: 7 }),
    search: async (request, options) => {
      requests.push({ request, options });
      return hits('log-2');
    },
  };
  host.services.sessionSearch = provider;
  const lookup = (text, filters) => lookupToolEvidence({ ctx: host, pctx, config: runtime.config, text, filters,
    sessionId: 'reader', readFlags: () => runtime.readEvidenceFlags(pctx), maxChars: 3600 });
  return { ...env, rows, reads, requests, logs, provider, lookup };
}

test('standalone search limits IDs and fields, then rechecks only authorized matching logs', async t => {
  const { runtime, pctx, host, rows, logs, definitions, reads, requests, provider } = await fixture(t);
  rows.push({ header: { id: 'reader', cwd: pctx.workspaceDir } },
    { header: { id: 'foreign', cwd: pctx.paths.memoryDir + '-other' } });
  await runtime.sourceState().setSessionFlag('log-0', 'learn', false);
  logs.set('log-2', [prompt('The true Orchid rule.')]);
  const original = provider.search;
  provider.search = async (...args) => {
    await original(...args);
    return hits('log-2', 'log-0', 'foreign', 'reader', 'log-2');
  };
  let legacy = 0;
  host.services.sessionQuery.searchSessions = async () => { legacy++; return { items: rows }; };
  const search = () => definitions.get('memory_search').execute({ history: true, query: 'Orchid' }, { agent: { id: 'reader' } });
  const result = await search();
  assert.equal(result.ok, true);
  assert.match(result.history, /log-2#1.*true Orchid/su);
  assert.doesNotMatch(result.history, /invented|#91|partial/u);
  assert.deepEqual(reads, ['log-2']);
  assert.equal(legacy, 0);
  assert.ok(requests.length);
  for (const { request, options } of requests) {
    assert.deepEqual(request.includeSessionIds, ['log-1', 'log-2']);
    assert.deepEqual(request.fields, fields);
    assert.ok(request.limit <= 7);
    assert.ok(options.signal instanceof AbortSignal);
  }
  logs.set('log-2', [prompt('Unrelated'), { type: 'assistant/message', seq: 2, data: { message: { content: 'Orchid' } } }]);
  assert.equal((await search()).history, '');
  assert.equal(await readToolEvidenceIndex(pctx, 'log-2'), null);
});

test('a command-only lookup requests tool fields and checks the original exit status', async t => {
  const { requests, provider, logs, lookup } = await fixture(t);
  logs.set('log-2', receipt);
  provider.search = async (request, options) => {
    requests.push({ request, options });
    return { complete: true, hasMore: false, items: [{ sessionId: 'log-2', match: { field: 'tool-call' } }] };
  };
  const result = await lookup('unrelated', { command: 'check route', failed: true });
  assert.equal(result.hits[0].file, 'log-2#3');
  assert.equal(result.hits[0].exitCode, 9);
  assert.equal(requests[0].request.query, 'check route');
  assert.deepEqual(requests[0].request.fields, ['tool-call', 'tool-result']);
  assert.equal(await lookup('unrelated', { command: 'check route', exitCode: 0 }), null);
});

test('missing result fields, unfinished indexing and hit overflow preserve both hits and older receipts', async t => {
  const { provider, logs, host, lookup, rows, reads, pctx } = await fixture(t, 38);
  logs.set('log-36', [prompt('ACTUAL-782 in the prompt')]);
  logs.set('log-37', receipt);
  host.services.sessionQuery.searchSessions = async () => ({ items: [rows[37]] });
  for (const mode of ['missing', 'indexing', 'overflow']) {
    provider.capabilities = () => ({ enabled: true, indexedFields: mode === 'missing' ? fields.slice(0, 2) : fields, maxLimit: 24 });
    provider.search = async () => ({ ...hits('log-36', ...rows.slice(0, 23).map(r => r.header.id)),
      complete: mode !== 'indexing', hasMore: mode === 'overflow' });
    const result = await lookup('ACTUAL-782');
    assert.deepEqual(result.hits.map(hit => hit.file).sort(), ['log-36#1', 'log-37#3']);
    assert.ok(reads.length <= 24);
    assert.equal(reads.splice(0).length, 24);
    assert.equal(result.partial, true);
  }
  assert.equal(await readToolEvidenceIndex(pctx, 'log-37'), null);
});

test('incomplete standalone results aid local rotation when the older service is unavailable', async t => {
  const { provider, logs, lookup, reads } = await fixture(t, 42);
  logs.set('log-41', [prompt('ACTUAL-782 is relevant')]);
  logs.set('log-0', receipt);
  provider.search = async () => ({ ...hits('log-41'), complete: false });
  const result = await lookup('ACTUAL-782');
  assert.deepEqual(result.hits.map(hit => hit.file).sort(), ['log-0#3', 'log-41#1']);
  assert.equal(result.partial, true);
  assert.equal(reads.length, 24);
  assert.equal(new Set(reads).size, 24);
});

test('Chinese substrings survive verification and a longer error number is not the requested one', async t => {
  const { provider, logs, host, lookup } = await fixture(t);
  logs.set('log-0', [prompt('日志显示AZ-4070尚未修复。')]);
  logs.set('log-1', [prompt('上次同步任务报错AZ-407后完成重跑。')]);
  provider.search = async () => hits('log-0', 'log-1');
  for (const native of [true, false]) {
    if (!native) delete host.services.sessionSearch;
    assert.equal((await lookup('同步任务')).hits[0].file, 'log-1#1');
    assert.deepEqual((await lookup('AZ-407')).hits.map(hit => hit.file), ['log-1#1']);
    assert.deepEqual((await lookup('报错 AZ-407', { order: 'newest' })).hits.map(hit => hit.file), ['log-1#1']);
  }
});

test('absent capabilities and provider failures fall back to the scoped legacy search', async t => {
  const { provider, logs, host, lookup, rows, reads } = await fixture(t);
  logs.set('log-0', receipt);
  host.services.sessionQuery.searchSessions = async ({ sessionFilters, eventFilters }) => {
    assert.deepEqual(sessionFilters[0].values, ['log-0', 'log-1', 'log-2']);
    assert.deepEqual(eventFilters[0].values, ['user/message', 'tool/call', 'tool/result']);
    return { items: [rows[0]] };
  };
  let attempts = 0;
  provider.search = async () => { attempts++; throw Error('index unavailable'); };
  for (const caps of [undefined, { enabled: false }, { enabled: true, indexedFields: ['thinking', 'title'], maxLimit: 24 },
    { enabled: true, indexedFields: fields, maxLimit: 24 }]) {
    provider.capabilities = caps ? () => caps : undefined;
    assert.equal((await lookup('ACTUAL-782')).hits[0].file, 'log-0#3');
    assert.deepEqual(reads.splice(0), ['log-0']);
  }
  assert.equal(attempts, 1);
});

test('withdrawal while the provider runs prevents even the direct log read', async t => {
  const { provider, logs, runtime, pctx, lookup, reads } = await fixture(t);
  logs.set('log-2', [prompt('Orchid')]);
  // Persist both states before the timed search. A slow disk write inside
  // the provider would instead test the local fallback after its deadline.
  const before = await runtime.readEvidenceFlags(pctx);
  await runtime.sourceState().setSessionFlag('log-2', 'learn', false);
  const readCurrent = runtime.readEvidenceFlags.bind(runtime);
  let withdrawn = false;
  t.mock.method(runtime, 'readEvidenceFlags', context => withdrawn ? readCurrent(context) : before);
  provider.search = async request => {
    assert.ok(request.includeSessionIds.includes('log-2'));
    withdrawn = true;
    return hits('log-2');
  };
  assert.deepEqual((await lookup('Orchid'))?.hits ?? [], []);
  assert.equal(withdrawn, true);
  assert.deepEqual(reads, []);
});

test('standalone search timeout falls back without reading a withdrawn log', async t => {
  const { provider, logs, runtime, lookup, reads } = await fixture(t);
  logs.set('log-0', [prompt('Orchid is blue')]);
  logs.set('log-2', [prompt('Orchid is red')]);
  const readCurrent = runtime.readEvidenceFlags.bind(runtime);
  let withdrawn = false;
  t.mock.method(runtime, 'readEvidenceFlags', async context => ({
    ...await readCurrent(context), ...(withdrawn ? { 'log-2': { learn: false } } : {}),
  }));
  provider.search = async () => {
    withdrawn = true;
    return new Promise(resolve => setTimeout(() => resolve(hits('log-2')), 750));
  };
  const result = await lookup('Orchid');
  assert.equal(withdrawn, true);
  assert.deepEqual(result.hits.map(hit => hit.file), ['log-0#1']);
  assert.deepEqual(reads.sort(), ['log-0', 'log-1']);
});

test('a complete empty search still checks program logs and skips unrelated sessions', async t => {
  const { provider, logs, lookup, reads, rows } = await fixture(t);
  rows[1].header.agentPreset = 'ptc';
  logs.set('log-1', receipt);
  provider.search = async () => hits();
  assert.equal((await lookup('ACTUAL-782')).hits[0].file, 'log-1#3');
  assert.deepEqual(reads, ['log-1']);
});

test('a full page of prompt-only hits leaves room for log-only program receipts', async t => {
  const { provider, logs, host, lookup, reads, rows } = await fixture(t, 30);
  rows[29].header.agentPreset = 'ptc';
  logs.set('log-29', receipt);
  provider.capabilities = () => ({ enabled: true, indexedFields: ['prompt'], maxLimit: 24 });
  provider.search = async () => hits(...rows.slice(0, 24).map(row => row.header.id));
  host.services.sessionQuery.searchSessions = async () => ({ items: [] });
  const result = await lookup('ACTUAL-782');
  assert.equal(result.hits[0]?.file, 'log-29#3');
  assert.equal(result.partial, true);
  assert.equal(reads.length, 24);
});

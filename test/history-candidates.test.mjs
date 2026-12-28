import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { toolsEnv } from './v10-helpers.mjs';
import { linkRecoveries, lookupToolEvidence, readToolEvidenceIndex } from '../src/tool-evidence.js';
import { evidenceTokens } from '../src/history-candidates.js';

const message = (seq, content) => ({ type: 'user/message', seq, time: 1000 + seq, data: { source: { kind: 'user' }, content } });

async function corpus(t, count, events, { native = false } = {}) {
  const env = await toolsEnv(t);
  const rows = Array.from({ length: count }, (_, i) => ({
    header: { id: 'log-' + i, cwd: env.workspaceDir, createdAt: count - i },
  }));
  const reads = [];
  env.host.services.sessionQuery = {
    filterSessions: async () => rows,
    ...(native ? { searchSessions: async () => ({ items: rows }) } : {}),
    readSession: async id => {
      reads.push(id);
      return { session: rows.find(row => row.header.id === id).header, events: events(id) };
    },
  };
  const lookup = (text, options) => lookupToolEvidence({ ctx: env.host, pctx: env.pctx, config: env.runtime.config,
    sessionId: 'reader', text, maxChars: 3600, ...options });
  return { ...env, rows, reads, lookup };
}

test('a single noisy session cannot crowd out the precise result before the history limit', async t => {
  const noisy = Array.from({ length: 20 }, (_, i) => message(i + 2, 'build in progress'));
  const { lookup, pctx } = await corpus(t, 2, id => id === 'log-0' ? noisy
    : [message(1, 'Cedar build ERR-713 requires queue.drain()')], { native: true });
  const first = await lookup('Cedar build ERR-713', { limit: 1 });
  assert.equal(first.hits[0].file, 'log-1#1');
  assert.equal((await lookup('Cedar build ERR-713', { filters: { order: 'newest' }, limit: 1 })).hits[0].file, 'log-0#21');
  assert.equal(await readToolEvidenceIndex(pctx, 'log-1'), null);
});

test('full phrases break term-coverage ties, while explicit time order still wins', async t => {
  for (const native of [true, false]) {
    const { lookup } = await corpus(t, 2, id => [id === 'log-0'
      ? message(2, 'build running on Cedar') : message(1, 'Cedar build must wait for queue.drain()')], { native });
    assert.equal((await lookup('Cedar build', { limit: 1 })).hits[0].file, 'log-1#1');
    assert.equal((await lookup('Cedar build', { limit: 1, filters: { order: 'newest' } })).hits[0].file, 'log-0#2');
  }
});

test('long uninterrupted output does not consume the search deadline or hide dotted identifiers', () => {
  const start = performance.now();
  const terms = evidenceTokens('build ' + 'A'.repeat(31000) + ' ERR-713 beta.v2');
  assert.deepEqual(terms.filter(key => key.startsWith('id:')), ['id:err-713', 'id:beta.v2']);
  assert.ok(performance.now() - start < 1000, 'a single line exhausted the event matching budget');
});

test('unindexed PTC logs rotate when more than one page of programs is eligible', async t => {
  const { host, rows, reads, lookup } = await corpus(t, 25, id => [message(1, id === 'log-24' ? 'RC-713' : 'other')], { native: true });
  for (const { header } of rows) header.agentPreset = 'ptc';
  host.services.sessionQuery.searchSessions = async () => ({ items: [] });
  assert.equal((await lookup('RC-713')).partial, true);
  assert.equal(reads.splice(0).length, 24);
  assert.equal((await lookup('RC-713')).hits[0].file, 'log-24#1');
  assert.equal(reads.length, 24);
});

test('the old host rotates past the first 24 logs and discloses an incomplete miss to both consumers', async t => {
  const { definitions, reads, lookup } = await corpus(t, 25, id => [message(1, id === 'log-24' ? 'RC-713' : 'other')]);
  const first = await lookup('RC-713');
  assert.equal(reads.length, 24);
  const second = await lookup('RC-713');
  assert.equal(second?.hits[0]?.file, 'log-24#1');
  assert.equal(first?.partial, true);
  assert.deepEqual(first.hits, []);
  const miss = await definitions.get('memory_search').execute({ query: 'missing', history: true }, { agent: { id: 'reader' } });
  assert.match(miss.history, /Coverage is partial/);
});

test('cached matches are rechecked inside the log budget and rotation covers every older session', async t => {
  const { lookup, reads } = await corpus(t, 49, id => [message(1, id === 'log-17' ? 'Cedar' : 'Maple')]);
  const visited = new Set();
  for (let i = 0; i < 4; i++) {
    const found = await lookup('Cedar');
    assert.equal(found?.hits[0]?.file, 'log-17#1');
    assert.ok(reads.length <= 24, 'expected at most 24 event reads, got ' + reads.length);
    for (const id of reads.splice(0)) visited.add(id);
  }
  assert.equal(visited.size, 49);
});

test('an unreadable log makes an empty compatibility search partial, an empty log does not', async t => {
  let available = false;
  const { lookup } = await corpus(t, 1, () => {
    if (!available) throw Error('log unavailable');
    return [];
  });
  assert.equal((await lookup('missing'))?.partial, true);
  available = true;
  assert.equal(await lookup('missing'), null);
});

test('a cache write failure does not discard an already authorized log or trigger a second read', async t => {
  const { reads, lookup, pctx } = await corpus(t, 1, () => [message(1, 'Cedar build')]);
  await writeFile(path.join(pctx.paths.projectDir, '.tool-observations'), 'unavailable');
  const result = await lookup('Cedar');
  assert.equal(result?.hits[0]?.file, 'log-0#1');
  assert.equal(result.partial, true);
  assert.deepEqual(reads, ['log-0']);
});

test('a long recovery trail cannot make a verified execution vanish from a small response', async t => {
  const command = 'cedar check';
  const events = [command, 'auxiliary ' + 'x'.repeat(1550), command].flatMap((value, i) => [
    { type: 'tool/call', seq: i * 2, data: { callId: String(i), name: 'pwsh', arguments: { command: value } } },
    { type: 'tool/result', seq: i * 2 + 1, data: { message: { toolCallId: String(i),
      content: i ? 'ok' : 'ERR-713\n[exit code: 7]' } } },
  ]);
  const { lookup } = await corpus(t, 1, () => events, { native: true });
  const found = await lookup(command, { filters: { failed: true }, maxChars: 1000 });
  assert.equal(found?.hits[0]?.file, 'log-0#1');
  assert.match(found.text, /ERR-713/);
  assert.ok(found.text.length <= 1000);
});

test('retries bind to the next completed check and do not rescan the transcript for each failure', () => {
  let reads = 0;
  const failures = Array.from({ length: 500 }, (_, i) => ({
    get seq() { reads++; return i + 1; }, command: 'npm test', failed: true, exitCode: 1,
  }));
  const passed = { seq: 501, command: 'npm test', failed: false, exitCode: 0 };
  linkRecoveries([...failures, passed, { ...passed, seq: 503 }], [
    { seq: 0, files: ['before'] }, { seq: 502, files: ['after'] },
  ]);
  assert.ok(failures.every(row => !row.recovery));
  assert.ok(reads < 100 * failures.length, 'sequence reads: ' + reads);
});

test('failure context omits conflicting runs and sensitive paths and points to the passing check', async t => {
  const run = (seq, name, args, content) => [
    { type: 'tool/call', seq, data: { callId: String(seq), name, arguments: args } },
    { type: 'tool/result', seq: seq + 1, data: { message: { toolCallId: String(seq), content } } },
  ];
  const events = [
    ...run(1, 'pwsh', { command: 'cedar check' }, 'ERR-713\n[exit code: 7]'),
    ...run(3, 'edit', { file_path: 'src/index.js' }, 'updated'),
    ...run(5, 'edit', { file_path: 'token=not-a-public-path' }, 'updated'),
    ...run(7, 'pwsh', { command: 'publish --env staging' }, 'Environment: production'),
    ...run(9, 'pwsh', { command: 'cedar check' }, 'ok'),
  ];
  const { lookup } = await corpus(t, 1, () => events, { native: true });
  const result = await lookup('cedar', { filters: { failed: true } });
  assert.doesNotMatch(result.text, /not-a-public-path|publish/);
  assert.match(result.text, /src\/index.js/);
  assert.equal(result.hits[0].recheck, 'log-0#10');
});

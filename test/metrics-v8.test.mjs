/**
 * Usage counters: src/metrics.js keeps `entries[file] = { reads, recalls, lastRecallAt }`
 * for ranking and nothing else. Every test uses os.tmpdir(); no LLM is invoked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { callHttp, httpEnv, makeEnv, toolsEnv, waitFor } from './v10-helpers.mjs';

test('metrics: a missing file reads as empty entries', async (t) => {
  const env = await makeEnv(t);
  const metrics = await env.mods.metrics.readMetrics(env.paths);
  assert.deepEqual(metrics.entries, {});
});

test('metrics: a corrupt file reads as empty without throwing', async (t) => {
  const env = await makeEnv(t);
  await mkdir(path.dirname(env.paths.metricsFile), { recursive: true });
  await writeFile(env.paths.metricsFile, '{ this is not json', 'utf8');
  assert.deepEqual((await env.mods.metrics.readMetrics(env.paths)).entries, {});
});

test('metrics: reads and recalls accumulate and persist, and concurrent writes merge', async (t) => {
  const env = await makeEnv(t);
  const { readMetrics, recordRead, recordRecall } = env.mods.metrics;
  await Promise.all([
    recordRead(env.paths, 'user_a.md'),
    recordRead(env.paths, 'user_a.md'),
    recordRecall(env.paths, ['user_a.md', 'user_b.md']),
    recordRecall(env.paths, ['user_b.md']),
  ]);
  const metrics = await readMetrics(env.paths);
  assert.equal(metrics.entries['user_a.md'].reads, 2);
  assert.equal(metrics.entries['user_a.md'].recalls, 1);
  assert.equal(metrics.entries['user_b.md'].reads, 0);
  assert.equal(metrics.entries['user_b.md'].recalls, 2);
  assert.ok(metrics.entries['user_b.md'].lastRecallAt > 0);
  assert.deepEqual(JSON.parse(await readFile(env.paths.metricsFile, 'utf8')).entries, metrics.entries);

  await Promise.all(Array.from({ length: 20 }, () => recordRead(env.paths, 'user_a.md')));
  assert.equal((await readMetrics(env.paths)).entries['user_a.md'].reads, 22, 'concurrent writes must merge, not overwrite');
});

test('metrics: fields older versions wrote are ignored on read and dropped on the next write', async (t) => {
  const env = await makeEnv(t);
  const { readMetrics, recordRead } = env.mods.metrics;
  await writeFile(env.paths.metricsFile, JSON.stringify({
    version: 1,
    since: 5,
    updatedAt: 6,
    injections: { count: 4, lastAt: 7 },
    entries: { 'a.md': { reads: 2, writes: 1, lastReadAt: 8, lastWriteAt: 9, recalls: 3, lastRecallAt: 10, dismissals: 1 } },
    searches: { count: 1, hits: 2 },
    recalls: { count: 1, files: 1, lastAt: 3, dismissed: 1 },
    dreams: { proposed: 0, applied: 1, rejected: 0, failed: 0 },
  }), 'utf8');

  const loaded = await readMetrics(env.paths);
  assert.deepEqual(loaded.entries, { 'a.md': { reads: 2, recalls: 3, lastRecallAt: 10 } });
  for (const key of ['since', 'updatedAt', 'injections', 'searches', 'recalls', 'dreams']) assert.equal(key in loaded, false, key);

  await recordRead(env.paths, 'a.md');
  const onDisk = JSON.parse(await readFile(env.paths.metricsFile, 'utf8'));
  assert.deepEqual(Object.keys(onDisk).sort(), ['entries', 'version']);
  assert.deepEqual(onDisk.entries, { 'a.md': { reads: 3, recalls: 3, lastRecallAt: 10 } });
});

test('metrics: memory_read counts one read and memory_save, memory_search count nothing', async (t) => {
  const env = await toolsEnv(t);
  const exec = { agent: { id: 'agent-tools' }, sessionId: 'sess-tools' };
  const saved = await env.definitions.get('memory_save').execute(
    { name: 'metrics tool note', type: 'project', description: 'd', content: 'body', force: true },
    exec,
  );
  assert.equal(saved.ok, true, JSON.stringify(saved));
  await env.definitions.get('memory_search').execute({ query: 'metrics' }, exec);
  await env.definitions.get('memory_read').execute({ file: saved.file }, exec);
  await waitFor(async () => (await env.mods.metrics.readMetrics(env.paths)).entries[saved.file]?.reads === 1);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(env.paths.metricsFile, 'utf8')).entries[saved.file]).sort(), ['lastRecallAt', 'reads', 'recalls']);
});

test('metrics: the status payload carries no metrics block and GET /metrics is gone', async (t) => {
  const env = await httpEnv(t);
  const status = await callHttp(env, { path: '/status' });
  assert.equal(status.statusCode, 200);
  assert.equal('metrics' in status.json(), false);
  assert.equal((await callHttp(env, { path: '/metrics' })).statusCode, 404);
});

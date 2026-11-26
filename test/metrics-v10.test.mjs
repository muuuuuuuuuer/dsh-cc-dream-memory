/**
 * Metrics: what an old `.metrics.json` may still hold, and the metrics report.
 * os.tmpdir(); mock LLM.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { commandEnv, httpEnv, callHttp, makeEnv } from './v10-helpers.mjs';

test('metrics: keys older versions wrote (daily, adoptions, costs, quality) load as ignored and drop on the next write', async (t) => {
  const env = await makeEnv(t);
  const { readMetrics, recordInjection, metricsSummary } = env.mods.metrics;
  await writeFile(env.paths.metricsFile, JSON.stringify({
    version: 1,
    since: 5,
    updatedAt: 6,
    injections: { count: 4, lastAt: 7 },
    entries: { 'a.md': { reads: 2, writes: 1, lastReadAt: 8, lastWriteAt: 9 } },
    searches: { count: 1, hits: 2 },
    dreams: { proposed: 0, applied: 1, rejected: 0, failed: 0, appliedOps: 3, quality: { appliedOps: 3, planOps: 5, dropped: 1, rollbacks: 1 } },
    costs: { lastDurationMs: 900, lastInputChars: 1, lastOutputChars: 2, lastUsage: { totalTokens: 9 } },
    daily: { '2026-11-01': { injections: 1, reads: 0, writes: 0, searches: 0, adopted: 0, dreams: {} } },
    adoptions: { count: 1, lastAt: 3, sessions: { s: ['a.md'] } },
  }), 'utf8');

  const loaded = await readMetrics(env.paths);
  assert.equal(loaded.injections.count, 4);
  assert.equal(loaded.entries['a.md'].reads, 2);
  assert.equal(loaded.dreams.appliedOps, 3);
  for (const key of ['daily', 'adoptions', 'costs']) assert.equal(key in loaded, false, key);
  assert.equal('quality' in loaded.dreams, false);
  const summary = metricsSummary(loaded);
  for (const key of ['adoptions', 'costs']) assert.equal(key in summary, false, key);
  assert.equal('quality' in summary.dreams, false);
  assert.equal('neverRead' in summary.reads, false);

  await recordInjection(env.paths);
  const onDisk = JSON.parse(await readFile(env.paths.metricsFile, 'utf8'));
  assert.equal(onDisk.injections.count, 5);
  for (const key of ['daily', 'adoptions', 'costs']) assert.equal(key in onDisk, false, key);
  assert.equal('quality' in onDisk.dreams, false);
});

test('metrics: GET /metrics and the status metricsReport carry the summary without trend or quality', async (t) => {
  const env = await httpEnv(t);
  const { recordInjection, recordDream } = env.mods.metrics;
  await recordInjection(env.paths);
  await recordDream(env.paths, { event: 'applied', ops: 3, planOps: 5 });
  const res = await callHttp(env, { path: '/metrics?days=7' });
  assert.equal(res.statusCode, 200, res.bodyText());
  const body = res.json();
  assert.equal(body.ok, true);
  assert.equal(body.summary.injections.count, 1);
  assert.equal(body.summary.dreams.appliedOps, 3);
  assert.equal(body.metrics.injections.count, 1);
  assert.equal('trend' in body, false);
  assert.equal('quality' in body, false);
});

test('metrics: status metricsReport returns the summary and the status view', async (t) => {
  const env = await commandEnv(t);
  const service = env.mods.status.createStatusService(env.runtime);
  await env.mods.metrics.recordInjection(env.paths);
  const report = await service.metricsReport(env.pctx);
  assert.equal(report.summary.injections.count, 1);
  assert.equal(report.metrics.inject.count, 1);
  assert.match((await env.invokeMemory('metrics')).text, /unknown \/memory subcommand/);
});

test('automatic recalls are counted in metricsSummary and /metrics', async (t) => {
  const env = await httpEnv(t);
  await env.mods.metrics.recordRecall(env.paths, 2);
  await env.mods.metrics.recordRecall(env.paths, 1);
  const summary = env.mods.metrics.metricsSummary(await env.mods.metrics.readMetrics(env.paths));
  assert.equal(summary.recalls.count, 2);
  assert.equal(summary.recalls.files, 3);
  const res = await callHttp(env, { path: '/metrics' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().metrics.recalls.count, 2);
  assert.equal(res.json().metrics.recalls.files, 3);
});

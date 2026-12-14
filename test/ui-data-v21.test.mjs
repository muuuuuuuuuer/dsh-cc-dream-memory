/**
 * Read-only data the redesigned Memory page needs: per-entry trust facts on
 * `/status` (hot set, host ledger, page status), pending-write details and
 * the Dream v2 coverage carried by the plan preview.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { callHttp, httpEnv, memoryFile, writePlan } from './v10-helpers.mjs';

import { shapeManifest, writeRunManifest } from '../src/dream-run.js';

async function seed(env, file, meta, body) {
  await writeFile(path.join(env.pctx.paths.memoryDir, file), memoryFile(meta, body), 'utf8');
}

test('status: carries the UI data contract version', async (t) => {
  const env = await httpEnv(t);
  const status = (await callHttp(env, { path: '/status?sessionId=s1' })).json();
  const { UI_API } = await import('../src/status.js');
  assert.equal(status.uiApi, UI_API);
});

test('status: dream runs carry each run status and counts', async (t) => {
  const env = await httpEnv(t);
  const runId = '2026-11-12T09-00-00-abcdef';
  await writeRunManifest(
    path.join(env.pctx.paths.dreamsDir, runId),
    shapeManifest({ runId, status: 'failed', stage: 'analyze', counts: { done: 1, failed: 2, pending: 0 } }),
  );
  const res = await callHttp(env, { token: env.token, path: '/status?sessionId=s1' });
  assert.equal(res.statusCode, 200, res.bodyText());
  const [run] = res.json().dreamRuns;
  assert.equal(run.runId, runId);
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.counts, { done: 1, failed: 2, pending: 0 });
});

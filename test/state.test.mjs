/**
 * Tests for src/state.js (Lead-owned module, already implemented).
 *
 * Contract: INTERFACES.md "src/state.js" — durable per-project dream state with
 * session de-duplication, atomic persistence and a snapshot view.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadModule, makeTempDir } from './helpers.mjs';
import { dreamReadiness } from '../src/readiness.js';

let stateModulePromise;

function stateModule() {
  if (!stateModulePromise) {
    stateModulePromise = loadModule('../src/state.js', { requireExports: ['ProjectState'] });
  }
  return stateModulePromise;
}

async function newState(t) {
  const { ProjectState } = await stateModule();
  const tmp = await makeTempDir(t);
  const paths = { stateFile: path.join(tmp, 'project', '.state.json') };
  const state = new ProjectState(paths);
  await state.load();
  return { state, paths, tmp };
}

test('load() on a missing state file yields the default snapshot', async (t) => {
  const { state } = await newState(t);
  const snapshot = state.snapshot();
  assert.equal(snapshot.lastDreamAt, 0);
  assert.equal(snapshot.lastDreamAttemptAt, 0);
  assert.equal(snapshot.lastScanAt, 0);
  assert.deepEqual(snapshot.sessionsSince, []);
  assert.equal(typeof snapshot.counters, 'object');
  assert.equal(snapshot.counters.dreams, 0);
});

test('load() on a corrupt state file falls back to defaults instead of throwing', async (t) => {
  const { ProjectState } = await stateModule();
  const tmp = await makeTempDir(t);
  const stateFile = path.join(tmp, 'project', '.state.json');
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, '{ this is not json ', 'utf8');
  const state = new ProjectState({ stateFile });
  await state.load();
  assert.deepEqual(state.snapshot().sessionsSince, []);
  assert.equal(state.snapshot().lastDreamAt, 0);
});

test('legacy excerpt watermarks suppress repeat triggers without claiming full Dream coverage', async (t) => {
  const { state, paths } = await newState(t);
  await mkdir(path.dirname(paths.stateFile), { recursive: true });
  await writeFile(paths.stateFile, JSON.stringify({ microDreamSeqs: { prior: 12, invalid: -1 } }));
  await state.load();
  await state.ensureSession('new');
  assert.deepEqual(state.snapshot().legacyDreamTriggerSeqs, { prior: 12 });
  assert.deepEqual(state.snapshot().dreamProcessedSessions, []);
});

test('a busy state lock rejects a competing mutation instead of losing a successful write', async (t) => {
  const { state, paths } = await newState(t);
  const { ProjectState } = await stateModule();
  const other = new ProjectState(paths);
  let acquired;
  let release;
  const ready = new Promise((resolve) => { acquired = resolve; });
  const hold = new Promise((resolve) => { release = resolve; });
  const first = state._mutate(async (draft) => {
    acquired();
    await hold;
    draft.correctedFiles.push('first.md');
  });
  await ready;
  try {
    await assert.rejects(other.noteCorrected('second.md'), { code: 'LOCK_BUSY' });
  } finally {
    release();
    await first;
  }
  await other.noteCorrected('second.md');
  await state.read();
  assert.deepEqual(state.snapshot().correctedFiles, ['first.md', 'second.md']);
});

test('session opt-outs survive more than 200 settings and reload without counting learning-off sessions', async (t) => {
  const { state, paths } = await newState(t);
  const { ProjectState } = await stateModule();
  await state.setSessionFlag('original', 'learn', false);
  await state.setSessionFlag('original', 'use', false);
  await state.ensureSession('original');
  for (let index = 0; index < 200; index++) await state.setSessionFlag('session-' + index, 'learn', false);
  const reopened = new ProjectState(paths);
  await reopened.load();
  assert.deepEqual(reopened.flagsOf('original'), { learn: false, use: false });
  const config = { autoDreamEnabled: true, minSessions: 1 };
  assert.equal(dreamReadiness({ state: reopened }, { config }).gates.minSessions.current, 0);
  await reopened.setSessionFlag('original', 'learn', true);
  assert.deepEqual(reopened.flagsOf('original'), { learn: true, use: false });
  assert.equal(dreamReadiness({ state: reopened }, { config }).gates.minSessions.current, 1);
});

test('a long single session satisfies minSessions once cumulative turns reach the volume threshold', async (t) => {
  const { state } = await newState(t);
  const config = { autoDreamEnabled: true, minSessions: 5 };
  for (let i = 0; i < 19; i += 1) await state.ensureSession('marathon', 1000 + i);
  let r = dreamReadiness({ state }, { config });
  assert.equal(r.gates.minSessions.current, 1);
  assert.equal(r.gates.minSessions.turns, 19);
  assert.equal(r.gates.minSessions.ok, false);

  await state.ensureSession('marathon', 2000);
  r = dreamReadiness({ state }, { config });
  assert.equal(r.gates.minSessions.turns, 20);
  assert.equal(r.gates.minSessions.ok, true);
  assert.equal(r.eligible, true);
});

test('ensureSession de-duplicates session ids and persists them', async (t) => {
  const { state, paths } = await newState(t);
  await state.ensureSession('session-a', 1000);
  await state.ensureSession('session-b', 2000);
  await state.ensureSession('session-a', 3000);
  const snapshot = state.snapshot();
  assert.deepEqual(
    snapshot.sessionsSince.map((entry) => entry.id),
    ['session-a', 'session-b'],
  );
  assert.deepEqual(
    snapshot.sessionsSince.map((entry) => entry.at),
    [1000, 2000],
    'a duplicate ensureSession must not update the timestamp',
  );
  const onDisk = JSON.parse(await readFile(paths.stateFile, 'utf8'));
  assert.deepEqual(
    onDisk.sessionsSince.map((entry) => entry.id),
    ['session-a', 'session-b'],
    'sessions must be persisted atomically to the state file',
  );

  // A fresh instance loading the same file sees the persisted sessions.
  const { ProjectState } = await stateModule();
  const reloaded = new ProjectState(paths);
  await reloaded.load();
  assert.deepEqual(
    reloaded.snapshot().sessionsSince.map((entry) => entry.id),
    ['session-a', 'session-b'],
  );
});

test('dream lifecycle markers update the snapshot', async (t) => {
  const { state } = await newState(t);
  await state.markDreamStart();
  assert.ok(state.snapshot().lastDreamAttemptAt > 0);

  await state.markDreamDone({ sessions: 3, ops: 4, files: 2, summary: 'merged duplicates' });
  const done = state.snapshot();
  assert.ok(done.lastDreamAt > 0);
  assert.equal(done.lastDreamSessions, 3);
  assert.equal(done.lastDreamOps, 4);
  assert.match(done.lastDreamSummary, /merged duplicates/);
  assert.equal(done.lastError, '');
  assert.equal(done.counters.dreams, 1);

  await state.markDreamFailed(new Error('llm exploded'));
  const failed = state.snapshot();
  assert.match(failed.lastError, /llm exploded/);
  assert.equal(failed.counters.failures, 1);
});

test('extract lifecycle markers update the snapshot', async (t) => {
  const { state } = await newState(t);
  await state.markExtractResult({ ok: true, reason: 'direct' });
  const done = state.snapshot();
  assert.ok(done.lastExtractAt > 0);
  assert.equal(done.lastExtractReason, 'direct');

  await state.markExtractResult({ ok: false, reason: 'timeout' });
  const failed = state.snapshot();
  assert.equal(failed.lastExtractReason, 'timeout');
});

test('daily extraction counts distinguish capped runs with and without writes', async (t) => {
  const { state } = await newState(t);
  await state.markExtractResult({ ok: true, reason: 'direct', written: 1,
    extraction: { stopped: 'max-turns', explicitRequests: 1, explicitOpen: 0 } });
  await state.markExtractResult({ ok: false, reason: 'max-turns',
    extraction: { stopped: 'max-turns', explicitRequests: 2, explicitOpen: 1 } });
  await state.markExtractResult({ ok: false, reason: 'no-new-events' });
  await state.read();
  const counts = Object.values(state.snapshot().extractDaily).reduce((total, day) => ({
    attempts: total.attempts + day.attempts,
    maxTurns: total.maxTurns + day.maxTurns,
    maxTurnsWithoutWrites: total.maxTurnsWithoutWrites + day.maxTurnsWithoutWrites,
    explicitRequests: total.explicitRequests + day.explicitRequests,
    explicitOpen: total.explicitOpen + day.explicitOpen,
  }), { attempts: 0, maxTurns: 0, maxTurnsWithoutWrites: 0, explicitRequests: 0, explicitOpen: 0 });
  assert.deepEqual(counts, { attempts: 2, maxTurns: 2, maxTurnsWithoutWrites: 1, explicitRequests: 3, explicitOpen: 1 });
});

test('snapshot() is a defensive copy', async (t) => {
  const { state } = await newState(t);
  const snapshot = state.snapshot();
  snapshot.sessionsSince.push({ id: 'injected-by-test', at: 0 });
  snapshot.counters.dreams = 999;
  assert.deepEqual(state.snapshot().sessionsSince, []);
  assert.equal(state.snapshot().counters.dreams, 0);
});

test('a pending dream copy persists until the human settles it', async (t) => {
  const { state, paths } = await newState(t);
  const pending = { dir: 'C:/data/.dreams/shadow', createdAt: '2026-11-13T10:00:00.000Z', runId: 'run-1', counts: { added: 1, changed: 0, removed: 0 } };
  await state.setShadowPending(pending);
  assert.deepEqual(state.snapshot().shadowPending, pending);
  const onDisk = JSON.parse(await readFile(paths.stateFile, 'utf8'));
  assert.deepEqual(onDisk.shadowPending, pending);
  await state.settleShadowPending('run-1', 'rejected');
  assert.equal(state.snapshot().shadowPending, null);
});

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
  assert.deepEqual(snapshot.dreamPending, []);
});

test('load() on a corrupt state file falls back to defaults instead of throwing', async (t) => {
  const { ProjectState } = await stateModule();
  const tmp = await makeTempDir(t);
  const stateFile = path.join(tmp, 'project', '.state.json');
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, '{ this is not json ', 'utf8');
  const state = new ProjectState({ stateFile });
  await state.load();
  assert.deepEqual(state.snapshot().dreamPending, []);
  assert.equal(state.snapshot().lastDreamAt, 0);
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

test('dream lifecycle markers update the snapshot', async (t) => {
  const { state } = await newState(t);

  await state.markDreamDone({ sessions: 3, ops: 4, files: 2, summary: 'merged duplicates' });
  const done = state.snapshot();
  assert.ok(done.lastDreamAt > 0);
  assert.equal(done.lastDreamSessions, 3);
  assert.equal(done.lastDreamOps, 4);
  assert.match(done.lastDreamSummary, /merged duplicates/);
  assert.equal(done.lastError, '');

  await state.markDreamFailed(new Error('llm exploded'));
  const failed = state.snapshot();
  assert.match(failed.lastError, /llm exploded/);
});

test('snapshot() is a defensive copy', async (t) => {
  const { state } = await newState(t);
  const snapshot = state.snapshot();
  snapshot.dreamPending.push({ id: 'injected-by-test', at: 0 });
  assert.deepEqual(state.snapshot().dreamPending, []);
});

test('a pending dream copy persists until the human settles it', async (t) => {
  const { state, paths } = await newState(t);
  const pending = { dir: 'C:/data/.dreams/shadow', createdAt: '2026-11-13T10:00:00.000Z', runId: 'run-1', counts: { added: 1, changed: 0, removed: 0 } };
  await state.enqueueDreamPending(pending);
  assert.deepEqual(state.snapshot().dreamPending[0], pending);
  const onDisk = JSON.parse(await readFile(paths.stateFile, 'utf8'));
  assert.deepEqual(onDisk.dreamPending[0], pending);
  await state.settleShadowPending('run-1', 'rejected');
  assert.equal(state.snapshot().dreamPending.length, 0);
});

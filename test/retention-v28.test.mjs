/**
 * Retention: `.dreams/` keeps the newest 30 switch batches and run folders,
 * `.trash/` drops batches older than 30 days when a file is trashed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadModule, makeTempDir, testConfig } from './helpers.mjs';

const exists = (target) => access(target).then(() => true, () => false);

async function setup(t) {
  const { MemoryStore } = await loadModule('../src/store.js', { requireExports: ['MemoryStore'] });
  const { buildPaths } = await loadModule('../src/paths.js', { requireExports: ['buildPaths'] });
  const { resolveConfig } = await loadModule('../src/config.js', { requireExports: ['resolveConfig'] });
  const { pruneDreams } = await loadModule('../src/dream.js', { requireExports: ['pruneDreams'] });
  const tmp = await makeTempDir(t);
  const workspaceDir = path.join(tmp, 'workspace');
  await mkdir(workspaceDir, { recursive: true });
  const config = testConfig({ memoryRoot: path.join(tmp, 'memory-root') });
  const paths = buildPaths({ memoryRoot: config.memoryRoot, homeDir: path.join(tmp, 'home'), workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });
  await store.ensure();
  return { store, paths, pruneDreams };
}

const day = (n) => String(n).padStart(2, '0');

test('after a switch only the newest 30 switch batches and 30 runs stay; shadow and live runs are kept', async (t) => {
  const { paths, pruneDreams } = await setup(t);
  const switches = [];
  const runs = [];
  for (let i = 1; i <= 33; i += 1) {
    const sw = `2026-10-${day(i % 28 + 1)}T10-${day(i)}-00-000Z`;
    switches.push({ name: sw, appliedAt: Date.UTC(2026, 9, 1, 0, i) });
    await mkdir(path.join(paths.dreamsDir, sw, 'memory'), { recursive: true });
    await writeFile(path.join(paths.dreamsDir, sw, 'meta.json'),
      JSON.stringify({ kind: 'dream-switch', appliedAt: Date.UTC(2026, 9, 1, 0, i) }), 'utf8');
    const run = `2026-09-01T09-${day(i)}-00-${String(i).padStart(6, '0').replace(/\d/g, 'a')}`;
    runs.push(run);
    await mkdir(path.join(paths.dreamsDir, run), { recursive: true });
    await writeFile(path.join(paths.dreamsDir, run, 'manifest.json'), JSON.stringify({ runId: run, status: 'done' }), 'utf8');
  }
  // The oldest run is still running, the second oldest is paused: both survive.
  await writeFile(path.join(paths.dreamsDir, runs[0], 'manifest.json'), JSON.stringify({ status: 'running' }), 'utf8');
  await writeFile(path.join(paths.dreamsDir, runs[1], 'manifest.json'), JSON.stringify({ status: 'paused' }), 'utf8');
  await mkdir(path.join(paths.dreamsDir, 'shadow'), { recursive: true });
  await mkdir(path.join(paths.dreamsDir, 'unrelated'), { recursive: true });

  await pruneDreams(paths);

  for (const { name } of switches.slice(0, 3)) assert.equal(await exists(path.join(paths.dreamsDir, name)), false, `${name} is beyond 30`);
  for (const { name } of switches.slice(3)) assert.equal(await exists(path.join(paths.dreamsDir, name)), true, `${name} is within 30`);
  assert.equal(await exists(path.join(paths.dreamsDir, runs[0])), true, 'running run kept');
  assert.equal(await exists(path.join(paths.dreamsDir, runs[1])), true, 'paused run kept');
  assert.equal(await exists(path.join(paths.dreamsDir, runs[2])), false, 'old finished run removed');
  assert.equal(await exists(path.join(paths.dreamsDir, runs[3])), true, 'within the newest 30');
  assert.equal(await exists(path.join(paths.dreamsDir, 'shadow')), true);
  assert.equal(await exists(path.join(paths.dreamsDir, 'unrelated')), true);
});

test('trashing a file removes trash batches older than 30 days and keeps fresh ones', async (t) => {
  const { store, paths } = await setup(t);
  const stale = path.join(paths.trashRoot, '2020-01-01T00-00-00-000Z');
  const staleByMtime = path.join(paths.trashRoot, 'manual-batch');
  const fresh = path.join(paths.trashRoot, new Date(Date.now() - 5 * 86_400_000).toISOString().replace(/[:.]/g, '-'));
  for (const dir of [stale, staleByMtime, fresh]) {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'old.md'), 'x', 'utf8');
  }
  const old = new Date(Date.now() - 90 * 86_400_000);
  await utimes(staleByMtime, old, old);

  const saved = await store.saveEntry({ name: 'note one', description: 'first note', type: 'project', content: 'Body text.' });
  const trashed = await store.trashEntry(saved.file, { scope: 'project', reason: 'test' });

  assert.equal(await exists(stale), false, 'named batch older than 30 days removed');
  assert.equal(await exists(staleByMtime), false, 'unnamed batch falls back to mtime');
  assert.equal(await exists(fresh), true, 'recent batch kept');
  assert.equal(await exists(trashed.trashPath), true, 'the batch just written is kept');
});

test('retention leaves old run-shaped folders with unreadable manifests untouched', async (t) => {
  const { paths, pruneDreams } = await setup(t);
  const missing = path.join(paths.dreamsDir, '2026-01-01T00-00-00-001abc');
  const invalid = path.join(paths.dreamsDir, '2026-01-02T00-00-00-002abc');
  for (const dir of [missing, invalid]) {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'checkpoint.json'), 'saved draft', 'utf8');
  }
  await writeFile(path.join(invalid, 'manifest.json'), '{interrupted write', 'utf8');
  for (let i = 0; i < 30; i += 1) {
    const dir = path.join(paths.dreamsDir, '2026-02-01T00-' + day(i) + '-00-111abc');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ status: 'done' }), 'utf8');
  }
  await pruneDreams(paths);
  for (const dir of [missing, invalid]) assert.equal(await exists(path.join(dir, 'checkpoint.json')), true);
});

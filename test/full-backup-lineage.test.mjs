import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { BACKUP_MANIFEST, importFullBackup } from '../src/import-export.js';
import { createStatusService } from '../src/status.js';
import { runtimeEnv } from './v10-helpers.mjs';

async function backup(t, ids) {
  const source = await runtimeEnv(t);
  const target = await runtimeEnv(t);
  const dir = path.join(source.tmp, 'backup');
  const manifestFile = path.join(dir, BACKUP_MANIFEST);
  const manifest = async () => JSON.parse(await readFile(manifestFile, 'utf8'));
  const save = () => createStatusService(source.runtime).exportMemory(source.pctx, { format: 'full', targetDir: dir });
  const restore = () => createStatusService(target.runtime).importMemory(target.pctx, { format: 'full', sourceDir: dir });
  for (const id of ids) {
    await source.pctx.store.writeRawEntry('project_' + id + '.md', {
      type: 'project', body: 'A private project note.', source: { via: 'command:/remember', sessionId: id },
    });
  }
  const rows = [
    { id: 'fork', parentSession: 'middle' }, { id: 'middle', parentSession: 'parent' },
    { id: 'nested', parentSession: 'isolated' }, { id: 'both', parentSession: 'fork' },
  ];
  source.host.services.sessionQuery = { filterSessions: async () => rows.map(header => ({ header })) };
  return { source, target, dir, manifestFile, manifest, save, restore };
}

test('full backup carries a withdrawn ancestor to the cited fork without exporting unrelated session IDs', async t => {
  const { source, target, manifest, save, restore } = await backup(t, ['fork', 'open']);
  await source.runtime.sourceState().setSessionFlag('parent', 'learn', false);
  await source.runtime.sourceState().setSessionFlag('other', 'learn', false);
  assert.equal((await source.runtime.readEvidenceFlags(source.pctx)).fork.learn, false);
  await save();
  assert.deepEqual((await manifest()).learnOffSessions, ['fork']);
  const { sourceAvailability } = await restore();
  assert.equal(sourceAvailability.available, 1);
  assert.deepEqual(sourceAvailability.unavailable, [
    { file: 'project_fork.md', reason: 'source-withdrawn', sessions: ['fork'] },
  ]);
  assert.deepEqual(await target.runtime.sourceState().readSessionFlags(), { fork: { learn: false } });
});

test('local isolation and inherited learn-off remain independent after transfer', async t => {
  const { source, target, manifest, save, restore } = await backup(t, ['isolated', 'nested', 'both']);
  await source.runtime.sourceState().setSessionFlag('parent', 'learn', false);
  await source.pctx.state.setSessionFlag('isolated', 'isolate', true);
  await source.pctx.state.setSessionFlag('both', 'isolate', true);
  await target.pctx.state.setSessionFlag('preserve', 'learn', false);
  await save();
  const data = await manifest();
  assert.deepEqual(data.learnOffSessions, ['both']);
  assert.deepEqual(data.isolatedSessions.sort(), ['both', 'isolated', 'nested']);
  assert.equal((await restore()).sourceAvailability.unavailable.length, 3);
  assert.deepEqual(await target.runtime.sourceState().readSessionFlags(), { both: { learn: false } });
  await target.pctx.state.setSessionFlag('both', 'isolate', false);
  assert.deepEqual(await target.pctx.state.readSessionFlags(), {
    preserve: { learn: false }, both: { learn: false }, isolated: { isolate: true }, nested: { isolate: true },
  });
});

test('invalid isolation metadata fails before any consent or note is changed', async t => {
  const { source, target, dir, manifestFile, manifest, save } = await backup(t, ['fork']);
  await source.pctx.state.setSessionFlag('fork', 'learn', false);
  await save();
  await writeFile(manifestFile, JSON.stringify({ ...await manifest(), isolatedSessions: [null] }));
  assert.equal((await importFullBackup({ ...target.pctx, sourceDir: dir })).error, 'invalid-backup-format');
  assert.deepEqual(await target.pctx.state.readSessionFlags(), {});
  assert.deepEqual(await target.runtime.sourceState().readSessionFlags(), {});
  assert.deepEqual(await target.pctx.store.listEntries(), []);
});

test('an unavailable host lineage check does not publish a new backup manifest', async t => {
  const { source, manifest, save } = await backup(t, ['fork']);
  await save();
  const previous = await manifest();
  await source.runtime.sourceState().setSessionFlag('parent', 'learn', false);
  source.host.services.sessionQuery.filterSessions = async () => { throw Error('lineage unavailable'); };
  await assert.rejects(save(), /lineage unavailable/);
  assert.deepEqual(await manifest(), previous);
});

test('if the local consent write fails, no files land and durable profile restrictions invalidate cached openings', async t => {
  const { source, target, save, restore } = await backup(t, ['fork']);
  await source.runtime.sourceState().setSessionFlag('fork', 'learn', false);
  await save();
  const events = [];
  t.after(target.runtime.onInvalidate(event => { events.push(event); }));
  t.mock.method(target.pctx.state, 'restoreRevocations', async () => { throw Error('local write failed'); });
  await assert.rejects(restore(), /local write failed/);
  assert.deepEqual(await target.pctx.store.listEntries(), []);
  assert.equal((await target.runtime.sourceState().readSessionFlags()).fork.learn, false);
  assert.ok(events.some(event => event.all && event.reason === 'source-revocation'));
});

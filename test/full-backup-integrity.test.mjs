import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { makeEnv } from './v10-helpers.mjs';
import { exportFullBackup, importFullBackup } from '../src/import-export.js';
import { memorySourceStatus } from '../src/memory-source-policy.js';

async function roundTrip(t, source) {
  const target = await makeEnv(t);
  const dir = path.join(source.tmp, 'backup');
  await exportFullBackup({ ...source.pctx, targetDir: dir });
  const result = await importFullBackup({ ...target.pctx, sourceDir: dir });
  assert.ok(result.ok);
  assert.deepEqual(result.errors, []);
  return target;
}

test('a full restore preserves procedure restrictions, indentation and intentionally empty fields', async t => {
  const source = await makeEnv(t);
  const first = await source.store.saveEntry({
    type: 'reference', name: 'Canary', description: '', content: '    inspect --canary',
    use: {
      kind: 'procedure', env: ['staging'], not_env: ['production'], run: ['inspect --canary'],
      verify: ['check the exit status'], avoid: ['do not publish'], edit: ['canary.json'],
      lookup: ['consult the guide if the exit status is nonzero'],
    },
    source: { via: 'tool:memory_save', sessionId: 'canary-session' },
  });
  const empty = await source.store.saveEntry({
    type: 'project', name: 'No observations', content: '', source: { via: 'tool:memory_save' },
  });
  const target = await roundTrip(t, source);
  for (const { file } of [first, empty]) {
    assert.equal((await target.store.readEntry(file)).raw, (await source.store.readEntry(file)).raw);
  }
});

test('a full restore preserves withdrawals for direct Wiki citations without evidence_sessions', async t => {
  const source = await makeEnv(t);
  const file = 'wiki_release.md';
  await source.store.writeRawEntry(file, {
    type: 'wiki', body: 'A release note.', wiki: { cited: ['session:withdrawn#7'] },
  });
  await source.state.setSessionFlag('withdrawn', 'learn', false);
  const target = await roundTrip(t, source);
  for (const { pctx, store } of [source, target]) {
    const status = await memorySourceStatus({}, pctx);
    assert.deepEqual(await status(await store.readEntry(file)), { reason: 'source-withdrawn', sessions: ['withdrawn'] });
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { commandEnv } from './v10-helpers.mjs';
import { memoryHash } from '../src/memory-version.js';

const exec = { agent: { id: 'agent-1' }, sessionId: 'agent-1' };
const correction = 'Install dependencies with npm ci.';

async function setup(t, options = {}) {
  const env = await commandEnv(t, options);
  const { pctx, definitions } = env;
  env.host.services.sessionQuery = {
    filterSessions: async () => ['seed', 'receipt', exec.sessionId].map(id => ({ header: { id } })),
    readSession: async id => ({
      session: { id }, events: [{ type: 'user/message', seq: 1, time: Date.now(),
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: correction }] } }],
    }),
  };
  const { file } = await pctx.store.saveEntry({
    type: 'project', name: 'install', content: 'Install dependencies with pnpm.',
    source: { sessionId: 'seed', via: 'memory_save', evidenceSessions: ['receipt'] },
  });
  const read = () => definitions.get('memory_read').execute({ file }, exec);
  const update = async (changes = {}) => {
    assert.ok((await read()).ok);
    const result = await definitions.get('memory_update').execute({
      file, content: correction, citations: [{ quote: correction }], ...changes,
    }, exec);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
  };
  return { ...env, file, read, update, store: pctx.store, state: pctx.state };
}

test('undo restores the original source restrictions, including withdrawn evidence', async t => {
  const { file, store, state, update, read, invokeMemory } = await setup(t);
  const original = await store.readEntry(file);
  await update();
  await state.setSessionFlag('receipt', 'learn', false);
  assert.equal((await read()).error, 'SOURCE_WITHDRAWN');
  assert.equal((await invokeMemory('undo')).kind, 'success');
  assert.equal((await read()).error, 'SOURCE_WITHDRAWN');
  assert.equal((await store.readEntry(file)).raw, original.raw);
});

test('a competing edit after commit is never attributed to the user correction', async t => {
  const { file, store, state, update } = await setup(t);
  const save = store.updateEntry.bind(store);
  store.updateEntry = async (...args) => {
    const result = await save(...args);
    await save(file, { content: 'A later edit.' });
    return result;
  };
  const result = await update();
  const receipt = await state.takeUserCorrection();
  assert.equal(receipt.files[0].hash, result.hash);
  await assert.rejects(store.restoreFromHistory(file, { expectedHash: receipt.files[0].hash }), { code: 'STALE_WRITE' });
  assert.equal((await store.readEntry(file)).body, 'A later edit.');
});

test('changing the recorded snapshot after a correction cannot change what undo restores', async t => {
  const { file, store, update, invokeMemory } = await setup(t);
  const { hash } = await update();
  const dir = path.join(store.historyRoot, file);
  const [snapshot] = await readdir(dir);
  await writeFile(path.join(dir, snapshot), 'unrelated old text');
  assert.notEqual((await invokeMemory('undo')).kind, 'success');
  assert.equal(memoryHash((await store.readEntry(file)).raw), hash);
});

test('history disabled or a move to another filename cannot promise a one-file undo', async t => {
  for (const rename of [true, false]) {
    const { update, state } = await setup(t, { keepHistory: rename });
    const result = await update(rename ? { name: 'installation instructions' } : {});
    assert.doesNotMatch(result.notice ?? '', /memory undo/u);
    assert.equal(await state.takeUserCorrection(), null);
  }
});

test('undo selects the recorded version even when another snapshot sorts last', async t => {
  const { file, store, update, invokeMemory } = await setup(t);
  const original = await store.readEntry(file);
  const result = await update();
  assert.equal(result.history, undefined, 'private snapshot metadata stays out of tool results');
  const unrelated = 'Some other version.';
  const name = `2099-01-01T00-00-00-000Z-${memoryHash(unrelated).slice(0, 8)}.md`;
  await writeFile(path.join(store.historyRoot, file, name), unrelated);
  assert.equal((await invokeMemory('undo')).kind, 'success');
  assert.equal((await store.readEntry(file)).raw, original.raw);
});

test('older correction receipts without a snapshot still restore the prior note', async t => {
  const { file, store, state, invokeMemory } = await setup(t);
  const original = await store.readEntry(file);
  const { hash } = await store.updateEntry(file, { content: correction });
  await state.noteUserCorrection([{ file, hash }]);
  assert.equal((await invokeMemory('undo')).kind, 'success');
  assert.equal((await store.readEntry(file)).raw, original.raw);
});

test('a successor must be another note, excluding the directory and aliases of the same file', async t => {
  const { file, store, definitions } = await setup(t);
  const original = await store.readEntry(file);
  for (const successor of ['MEMORY.md', file.toUpperCase().replace(/\.MD$/u, '.md')]) {
    const result = await definitions.get('memory_update').execute({
      file, superseded_by: successor, citations: [{ quote: correction }],
    }, exec);
    assert.equal(result.error, 'CORRECTION_EVIDENCE', successor);
  }
  assert.equal((await store.readEntry(file)).raw, original.raw);
});

test('a successor changed after validation cannot retire the old note', async t => {
  const { file, store, definitions } = await setup(t);
  const original = await store.readEntry(file);
  const next = await store.saveEntry({ type: 'project', name: 'replacement', content: correction });
  const read = store.readEntry.bind(store);
  store.readEntry = async (...args) => {
    const entry = await read(...args);
    if (entry.file === next.file) {
      store.readEntry = read;
      await store.updateEntry(next.file, { lifecycle: { status: 'historical' } });
    }
    return entry;
  };
  const result = await definitions.get('memory_update').execute({
    file, superseded_by: next.file, citations: [{ quote: correction }],
  }, exec);
  assert.equal(result.error, 'STALE_WRITE');
  assert.equal((await store.readEntry(file)).raw, original.raw);
});

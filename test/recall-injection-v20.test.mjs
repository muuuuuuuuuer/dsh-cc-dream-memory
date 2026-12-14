import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/store.js';
import { isCurrentPage } from '../src/memory-body.js';
import { recordVerification, verifiedPage } from '../src/verification-ledger.js';

import { makeTempDir } from './helpers.mjs';

test('the host ledger vouches only for the exact content it recorded', async (t) => {
  const root = await makeTempDir(t);
  const entry = { file: 'a.md', name: 'A', description: 'first' };
  const body = 'fact';
  const store = new MemoryStore({ paths: { memoryDir: root }, getConfig: () => ({}) });
  await recordVerification({ store, scope: 'project', file: entry.file, name: entry.name, description: entry.description, body });
  assert.equal(await verifiedPage({ store, scope: 'project', entry, body }), true);
  // A hand-written stamp proves nothing; any edit voids the record until the host verifies it again.
  assert.equal(await verifiedPage({ store, scope: 'project', entry, body: `${body}\nVERIFIED: 2026-11-11\nedited` }), false);
  assert.equal(await verifiedPage({ store, scope: 'project', entry: { ...entry, description: 'renamed' }, body }), false);
});

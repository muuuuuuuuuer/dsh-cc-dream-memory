import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { isCurrentPage } from '../src/memory-body.js';
import { recordVerification, verifiedPage } from '../src/verification-ledger.js';
import { buildRecallText } from '../src/recall.js';
import { makeTempDir } from './helpers.mjs';

test('recall excludes superseded/stale notes and carries exceptions', () => {
  assert.equal(isCurrentPage('STATUS: current\nfact'), true);
  assert.equal(isCurrentPage('STATUS: superseded\nold'), false);
  assert.equal(isCurrentPage('STATUS: review-needed\nunverified'), false);
  assert.equal(isCurrentPage('STATUS: disputed'), false);
  const text = buildRecallText([
    { file: 'feedback_route.md', body: 'STATUS: current\n- Rule. ^[s1#1]\nAPPLIES WHEN: changing a route registration\nVERIFY: hit the real entry point\nEXCEPTION: trailing slash is legal' },
    { file: 'feedback_old.md', body: 'STATUS: superseded\n- Old rule.' },
  ], { maxChars: 2000 });
  assert.match(text, /feedback_route/);
  assert.doesNotMatch(text, /feedback_old/);
  assert.match(text, /APPLIES WHEN: changing a route registration\nVERIFY: hit the real entry point\nEXCEPTION: trailing slash is legal/);
  assert.match(text, /Match each fact to its stated field and environment/);
});

test('the host ledger vouches only for the exact content it recorded', async (t) => {
  const root = await makeTempDir(t);
  const entry = { file: 'a.md', name: 'A', description: 'first' };
  const body = 'STATUS: current\nfact';
  const store = { _scopeDir: () => root, _atomicWrite: (file, data) => writeFile(file, data, 'utf8') };
  await recordVerification({ store, scope: 'project', file: entry.file, name: entry.name, description: entry.description, body });
  assert.equal(await verifiedPage({ store, scope: 'project', entry, body }), true);
  // A hand-written stamp proves nothing; any edit voids the record until the host verifies it again.
  assert.equal(await verifiedPage({ store, scope: 'project', entry, body: `${body}\nVERIFIED: 2026-11-11\nedited` }), false);
  assert.equal(await verifiedPage({ store, scope: 'project', entry: { ...entry, description: 'renamed' }, body }), false);
});

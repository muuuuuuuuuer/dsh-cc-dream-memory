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
  assert.equal(isCurrentPage('STATUS: current\n## STATUS: historical\nold'), false);
  assert.equal(isCurrentPage('## STATUS: retired\nold'), false);
  assert.equal(isCurrentPage('STATUS: current\n## Topic\nActive fact.\n## STATUS: historical\nexample'), true);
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

test('recall gives a short note its text and hands the unused budget to the next selected note', () => {
  const conventions = `STATUS: current\n- staging target: heron-stg-east\n${'- convention line.\n'.repeat(40)}`;
  const runLog = `STATUS: current\n# Heron staging runs\n${'- earlier run detail.\n'.repeat(55)}- HERON-503 means cached sc-v7, expected sc-v9.\n`;
  const guide = `STATUS: current\n# Heron staging troubleshooting\n${'- branch step.\n'.repeat(140)}`;
  assert.ok(conventions.length < 900 && runLog.length > 1100 && guide.length > 1900, 'an even split would clip the run log');
  const attached = [];
  const text = buildRecallText([
    { file: 'project_conventions.md', body: conventions },
    { file: 'project_run_log.md', body: runLog },
    { file: 'wiki_heron.md', body: guide, applicability: 'Heron staging deploy fails.' },
  ], { maxChars: 3000, attached });
  assert.ok(text.length <= 3000, String(text.length));
  assert.match(text, /cached sc-v7, expected sc-v9/u, 'the selected run log arrives whole');
  assert.match(text, /When to use: Heron staging deploy fails\.\n…\(use memory_read for the rest\)/u);
  assert.deepEqual(attached.map(({ clipped }) => clipped), [false, false, true]);
});

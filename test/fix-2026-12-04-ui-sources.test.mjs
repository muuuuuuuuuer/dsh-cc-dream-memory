import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { initializeReact } from '../web/react.js';
import { TrustLine } from '../web/memories-tab.js';
import { trustOf } from '../web/model.js';
import { toolsEnv } from './v10-helpers.mjs';

const exec = { agent: { id: 'sess-fix-sources' }, sessionId: 'sess-fix-sources' };

function textOf(node) {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  return textOf(node.children);
}

test('trust line renders a note verified by outcomes alone without a ledger record', () => {
  initializeReact({
    Component: class {},
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    Fragment: 'Fragment',
  });
  const entry = { name: 'n', type: 'project', verified: null, outcomes: { helped: 2, verified: true } };
  assert.equal(trustOf(entry), 'verified');
  assert.equal(trustOf({ ...entry, outcomes: { helped: 1, verified: false } }), 'unverified');
  assert.equal(trustOf({ ...entry, outcomes: { helped: 0, pendingReview: true } }), 'changed');
  const t = (key, vars) => key + (vars ? JSON.stringify(vars) : '');
  const tree = TrustLine({ entry, t });
  const text = textOf(tree);
  assert.match(text, /detail\.verifiedByOutcome/u);
  assert.match(text, /detail\.outcomesLine.*detail\.outcomeHelped/u);
});

async function sourcesNote(t) {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const file = path.join(env.workspaceDir, 'a.txt');
  await writeFile(file, 'one\n');
  const saved = await env.definitions.get('memory_save').execute({
    name: 'anchor-note', type: 'project', description: 'anchored note', content: 'Uses a.txt.', sources: ['a.txt'],
  }, exec);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  await writeFile(file, 'two\n');
  return { env, saved };
}

const update = async (env, saved, extra) => {
  const read = await env.definitions.get('memory_read').execute({ file: saved.file }, exec);
  const result = await env.definitions.get('memory_update').execute(
    { file: saved.file, content: 'Uses a.txt, edited.', expectedHash: read.hash, ...extra }, exec);
  assert.equal(result.ok, true, JSON.stringify(result));
  return env.definitions.get('memory_read').execute({ file: saved.file }, exec);
};

test('memory_update that restates sources keeps the old fingerprints, so the change stays reported', async (t) => {
  const { env, saved } = await sourcesNote(t);
  const before = (await env.pctx.store.readEntry(saved.file)).frontmatter.source_versions;
  const read = await update(env, saved, { sources: ['a.txt'] });
  assert.deepEqual((await env.pctx.store.readEntry(saved.file)).frontmatter.source_versions, before);
  assert.deepEqual(read.sourcesCheck.map((item) => item.status), ['changed']);
});

test('memory_update without sources keeps the old fingerprints, so the change stays reported', async (t) => {
  const { env, saved } = await sourcesNote(t);
  const before = (await env.pctx.store.readEntry(saved.file)).frontmatter.source_versions;
  const read = await update(env, saved, {});
  assert.deepEqual((await env.pctx.store.readEntry(saved.file)).frontmatter.source_versions, before);
  assert.deepEqual(read.sourcesCheck.map((item) => item.status), ['changed']);
});

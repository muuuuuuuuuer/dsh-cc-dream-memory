/**
 * Regression tests for the store/state fixes of 2026-12-04: evidence_sessions
 * roundtrip, reserved files, index cap policy, and state-file safety.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseFrontmatter, stringifyFrontmatter } from '../src/frontmatter.js';
import { exportFullBackup, importFullBackup } from '../src/import-export.js';
import { memorySourcePolicy } from '../src/memory-source-policy.js';
import { buildPaths } from '../src/paths.js';
import { saveRulesFile } from '../src/rules.js';
import { ProjectState } from '../src/state.js';
import { MemoryStore } from '../src/store.js';
import { testConfig } from './helpers.mjs';

async function makeStore(t, overrides = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-fix1204-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const workspaceDir = path.join(tmp, 'ws');
  const memoryRoot = path.join(tmp, 'mem');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(memoryRoot, { recursive: true });
  const config = testConfig({ memoryRoot, ...overrides });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });
  await store.ensure();
  return { tmp, paths, store };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('evidence_sessions survives a frontmatter roundtrip as a list', () => {
  const text = stringifyFrontmatter({ name: 'n', evidence_sessions: ['a', 'b'] }, 'body');
  assert.deepEqual(parseFrontmatter(text).data.evidence_sessions, ['a', 'b']);
});

test('updateEntry keeps evidence sessions, and the source policy hides a note with a revoked one', async (t) => {
  const { store } = await makeStore(t);
  const saved = await store.saveEntry({
    name: 'Evidence note', type: 'project', description: 'd', content: 'first',
    source: { via: 'dream-agent', evidenceSessions: ['s1', 's2'] },
  });
  await store.updateEntry(saved.file, { content: 'second' });
  const read = await store.readEntry(saved.file);
  assert.deepEqual(read.frontmatter.evidence_sessions, ['s1', 's2']);

  const query = { filterSessions: async () => [{ header: { id: 's1' } }, { header: { id: 's2' } }] };
  const ctx = { get: name => name === 'sessionQuery' ? query : undefined };
  const policy = await memorySourcePolicy({ readEvidenceFlags: async () => ({ s2: { learn: false } }), ctx }, {});
  assert.equal(await policy(read), false);
  const clean = await memorySourcePolicy({ readEvidenceFlags: async () => ({}), ctx }, {});
  assert.equal(await clean(read), true);
});

test('a full backup restore carries evidence_sessions through', async (t) => {
  const src = await makeStore(t);
  const saved = await src.store.saveEntry({
    name: 'Evidence note', type: 'project', description: 'd', content: 'body',
    source: { via: 'dream-agent', evidenceSessions: ['s1'] },
  });
  const state = new ProjectState(src.paths);
  const targetDir = path.join(src.tmp, 'backup');
  await exportFullBackup({ paths: src.paths, targetDir, store: src.store, state });
  const dst = await makeStore(t);
  const dstState = new ProjectState(dst.paths);
  const imported = await importFullBackup({ paths: dst.paths, sourceDir: targetDir, store: dst.store, state: dstState });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.deepEqual((await dst.store.readEntry(saved.file)).frontmatter.evidence_sessions, ['s1']);
});

test('entry operations refuse the index and other reserved files, leaving the index untouched', async (t) => {
  const { store, paths } = await makeStore(t);
  await store.saveEntry({ name: 'Keep', type: 'project', description: 'd', content: 'body' });
  const before = await fs.readFile(paths.indexFile, 'utf8');
  for (const name of ['MEMORY.md', 'memory.md', 'SKILL.md', 'wiki_index.md']) {
    await assert.rejects(store.renameEntry(name, 'notes'), (error) => ['INVALID_NAME', 'WIKI_READONLY', 'RESERVED_NAME'].includes(error?.code) || /wiki|reserved/iu.test(error?.message), name);
    await assert.rejects(store.updateEntry(name, { content: 'x' }), Error, name);
    await assert.rejects(store.trashEntry(name), Error, name);
  }
  assert.equal(await fs.readFile(paths.indexFile, 'utf8'), before);
  assert.deepEqual((await fs.readdir(paths.memoryDir)).filter((f) => /^project_notes/u.test(f)), []);
});

test('over the line cap the oldest notes leave the index and the newest save stays', async (t) => {
  const { store, paths } = await makeStore(t, { indexMaxLines: 3 });
  const files = [];
  for (const name of ['One', 'Two', 'Three', 'Four']) {
    files.push((await store.saveEntry({ name, type: 'project', description: name, content: `body ${name}` })).file);
    await sleep(15);
  }
  await store.reconcileIndex();
  const index = await fs.readFile(paths.indexFile, 'utf8');
  assert.doesNotMatch(index, new RegExp(files[0], 'u'));
  for (const file of files.slice(1)) assert.match(index, new RegExp(file, 'u'));
});

test('a corrupt state file is copied aside, then the next mutation starts a fresh state that records the recovery', async (t) => {
  const { paths } = await makeStore(t);
  await fs.mkdir(path.dirname(paths.stateFile), { recursive: true });
  const corrupt = '{"dreamPending": [oops';
  await fs.writeFile(paths.stateFile, corrupt, 'utf8');
  const state = new ProjectState(paths);
  // A corrupt file used to reject every later mutation forever; it is now replaced.
  await state.markDreamDone({summary:'s1'});
  const copies = (await fs.readdir(path.dirname(paths.stateFile))).filter((f) => f.includes('.state.json.corrupt-'));
  assert.equal(copies.length, 1);
  assert.equal(await fs.readFile(path.join(path.dirname(paths.stateFile), copies[0]), 'utf8'), corrupt);
  const written = JSON.parse(await fs.readFile(paths.stateFile, 'utf8'));
  assert.equal(written.lastDreamSummary, 's1');
  assert.equal(written.stateRecovery.backup, path.join(path.dirname(paths.stateFile), copies[0]));
});

test('a missing state file is created by the first mutation; session flags go to their own file', async (t) => {
  const { paths } = await makeStore(t);
  await fs.rm(paths.stateFile, { force: true });
  const state = new ProjectState(paths);
  await state.setSessionFlag('s1', 'isolate', true);
  const flagsFile = path.join(path.dirname(paths.stateFile), '.session-flags.json');
  assert.equal(JSON.parse(await fs.readFile(flagsFile, 'utf8')).sessionFlags.s1.isolate, true);
  await state.markDreamDone({summary:'s1'});
  assert.equal('sessionFlags' in JSON.parse(await fs.readFile(paths.stateFile, 'utf8')), false);
  assert.equal(state.flagsOf('s1').isolate, true);
});

test('saveRulesFile leaves no temp file when the rename fails', async (t) => {
  const { tmp } = await makeStore(t);
  const target = path.join(tmp, 'rules-dir');
  await fs.mkdir(target);
  await assert.rejects(saveRulesFile(target, 'rule'));
  assert.deepEqual((await fs.readdir(tmp)).filter((f) => f.includes('.tmp-')), []);
});

/**
 * Targeted regression tests for bugs audited and fixed after 2089889.
 */
import assert from 'node:assert/strict';
import fs, { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { startRestoreJournal, dreamSwitchJournalPath } from '../src/dream-shadow.js';
import { ProjectState } from '../src/state.js';
import { commandEnv, toolsEnv } from './v10-helpers.mjs';

const exists = (target) => access(target).then(() => true, () => false);

test('backups and restore handle Dream switch memory/ backups and ignore shadow and run directories', async (t) => {
  const env = await commandEnv(t);
  const service = env.mods.status.createStatusService(env.runtime);
  const { store, paths } = env.pctx;

  await store.writeRawEntry('project_deploy.md', {
    name: 'Deploy',
    type: 'project',
    description: 'Deploy command',
    body: 'Before switch: use make deploy.',
  });
  await store.writeRawEntry('wiki_ops.md', {
    name: 'Ops wiki',
    type: 'wiki',
    description: 'Operations overview',
    body: 'Before switch: ops guide citing [[project_deploy]].',
    wiki: { category: 'Ops', verified: '2026-11-20', cited: ['project_deploy.md'] },
  });
  await store.reconcileIndex('project');

  // Seed a realistic switch backup + run folder + shadow folder.
  const stamp = '2026-11-26T10-00-00-123Z';
  const runId = '2026-11-26T09-59-00-abcdef';
  const backupMemoryDir = path.join(paths.dreamsDir, stamp, 'memory');
  await mkdir(backupMemoryDir, { recursive: true });
  await mkdir(path.join(paths.dreamsDir, 'shadow'), { recursive: true });
  await mkdir(path.join(paths.dreamsDir, runId), { recursive: true });
  await writeFile(path.join(paths.dreamsDir, 'shadow', 'project_unreviewed.md'), 'pending draft', 'utf8');
  await writeFile(path.join(paths.dreamsDir, runId, 'manifest.json'), JSON.stringify({ runId, status: 'done' }), 'utf8');

  const appliedAt = Date.UTC(2026, 10, 26, 10, 0, 0, 123);
  await writeFile(
    path.join(paths.dreamsDir, stamp, 'meta.json'),
    JSON.stringify({ kind: 'dream-switch', stamp, appliedAt, runId }),
    'utf8',
  );
  for (const name of ['project_deploy.md', 'wiki_ops.md', 'MEMORY.md', 'wiki_index.md']) {
    const content = await readFile(path.join(paths.memoryDir, name), 'utf8');
    await writeFile(path.join(backupMemoryDir, name), content, 'utf8');
  }
  await writeFile(path.join(backupMemoryDir, 'diagnostics.json'), '{}', 'utf8');
  // Live files move on after the switch.
  await store.writeRawEntry('project_deploy.md', {
    name: 'Deploy',
    type: 'project',
    description: 'Deploy command',
    body: 'After switch: broken command.',
  });

  const listed = await service.backups(env.pctx);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].id, stamp);
  assert.equal(listed.items[0].at, appliedAt);
  assert.deepEqual(listed.items[0].files, ['project_deploy.md', 'wiki_ops.md']);

  for (const nonBackupId of ['shadow', runId]) {
    await assert.rejects(
      service.restore(env.pctx, { kind: 'backup', id: nonBackupId }),
      (error) => error?.code === 'not-found',
    );
  }

  const single = await service.restore(env.pctx, { kind: 'backup', id: stamp, file: 'project_deploy.md' });
  assert.deepEqual(single.restored, ['project_deploy.md']);
  assert.match((await store.readEntry('project_deploy.md')).body, /Before switch: use make deploy\./u);
  assert.equal(await exists(path.join(paths.memoryDir, 'meta.json')), false);

  const full = await service.restore(env.pctx, { kind: 'backup', id: stamp });
  assert.deepEqual(full.restored, ['project_deploy.md', 'wiki_ops.md']);
  assert.equal(await exists(path.join(paths.memoryDir, 'diagnostics.json')), false);
  assert.equal(await exists(path.join(paths.memoryDir, 'meta.json')), false);
  assert.match(await store.indexText('project'), /project_deploy\.md/u);
});

test('rejecting a Dream proposal increments metrics.dreams.rejected while deferring or undoing does not write metrics', async (t) => {
  const env = await commandEnv(t);
  const { paths, state } = env.pctx;
  const shadowDir = path.join(paths.dreamsDir, 'shadow');
  const writeProposed = async () => {
    await mkdir(shadowDir, { recursive: true });
    await writeFile(
      path.join(shadowDir, 'project_b.md'),
      '---\nname: b\ndescription: b\ntype: project\nmodified: 2026-11-26T00:00:00.000Z\n---\nNew fact.\n',
      'utf8',
    );
  };

  const pending = {
    dir: shadowDir,
    runId: 'run-reject-metrics',
    summary: 'Add project_b.md',
    base: {},
    files: [{ file: 'project_b.md', action: 'added' }],
    counts: { added: 1, changed: 0, removed: 0 },
    sessions: ['s1'],
    reviewRecords: [{ id: 's1', seq: 0, complete: true, coverageVersion: 2 }],
    proposals: { 'project_b.md': ['added project_b.md: New fact.'] },
    proofs: [{ file: 'project_b.md', action: 'added', kind: 'citation', unsupportedClaims: [], revision: 'rev-b' }],
    evidence: [{ file: 'project_b.md', sessionId: 's1', seq: 0, role: 'user', quote: 'New fact.', verified: true }],
    links: {},
  };
  await writeProposed();
  await state.setShadowPending(pending, { runId: pending.runId, status: 'ready', finishedAt: Date.now() });

  // Deferring must leave no spurious metrics file and zero rejected count.
  const deferred = await env.runtime.discardDream({ pctx: env.pctx, runId: pending.runId });
  assert.equal(deferred.decision, 'deferred');
  assert.equal(await exists(paths.metricsFile), false);

  // Recreate shadow & reject all changes via switchDream(reject).
  await writeProposed();
  await state.setShadowPending(pending, { runId: pending.runId, status: 'ready', finishedAt: Date.now() });

  const rejected = await env.runtime.switchDream({ pctx: env.pctx, runId: pending.runId, reject: ['project_b.md'] });
  assert.equal(rejected.decision, 'rejected');

  const metrics = await env.mods.metrics.readMetrics(paths);
  assert.equal(metrics.dreams.rejected, 1);
  assert.equal(metrics.dreams.applied, 0);
});

test('memory_update carryWikiCorrection survives cross-process corrections and case-insensitive input filenames', async (t) => {
  const env = await toolsEnv(t);
  const { store, paths } = env.pctx;
  const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };

  await store.writeRawEntry('project_release.md', {
    name: 'Release',
    type: 'project',
    description: 'Release command',
    body: 'Use make release.',
  });
  await store.writeRawEntry('wiki_release.md', {
    name: 'Release wiki',
    type: 'wiki',
    description: 'Release guide',
    body: 'See [[project_release]].',
    wiki: { category: 'Ops', verified: '2026-11-20', cited: ['project_release.md'] },
  });

  // Simulate another runtime/panel process recording the confirmed correction on disk.
  const externalState = new ProjectState(paths);
  await externalState.load();
  await externalState.noteCorrected('project_release.md', { confirmed: true });

  await env.definitions.get('memory_read').execute({ file: 'project_release.md' }, exec);
  const updated = await env.definitions.get('memory_update').execute(
    { file: process.platform === 'win32' ? 'Project_Release.md' : ' project_release.md ', name: 'Shipping flow' },
    exec,
  );
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.file, 'project_shipping_flow.md');

  await env.pctx.state.read();
  assert.equal(typeof env.pctx.state.snapshot().wikiCorrections['project_shipping_flow.md'], 'string');
  const wiki = await store.readEntry('wiki_release.md');
  assert.deepEqual(wiki.frontmatter.cited, ['project_shipping_flow.md']);
  assert.match(wiki.body, /\[\[project_shipping_flow\]\]/u);
});

test('/memory dream switch returns error result and leaves prompt cache intact when switch fails', async (t) => {
  const env = await commandEnv(t);
  let invalidated = 0;
  env.runtime.onInvalidate(() => {
    invalidated += 1;
  });
  env.runtime.switchDream = async () => ({
    ok: false,
    error: 'evidence-required',
    files: ['project_release.md'],
  });

  const out = await env.invokeMemory('dream switch');
  assert.equal(out.kind, 'error');
  assert.match(out.text, /dream switch: not switched/u);
  assert.match(out.text, /project_release\.md/u);
  assert.equal(invalidated, 0);
});

test('reading existing notes uses their exact Windows spelling without enumerating the memory directory', async (t) => {
  const { pctx } = await commandEnv(t);
  const { store, paths } = pctx;
  await store.writeRawEntry('project_release.md', { description: 'Release', body: 'Use make release.' });
  const original = fs.readdir;
  let scans = 0;
  fs.readdir = function (dir, ...args) {
    if (dir === paths.memoryDir) scans += 1;
    return original(dir, ...args);
  };
  try {
    assert.equal((await store.readEntry('project_release.md')).file, 'project_release.md');
    if (process.platform === 'win32') assert.equal((await store.readEntry('Project_Release.md')).file, 'project_release.md');
    assert.equal(scans, 0);
  } finally {
    fs.readdir = original;
  }
});

test('a failed backup restore rolls back files and leaves the prior index intact', async (t) => {
  const env = await commandEnv(t);
  const { pctx } = env;
  const { store, paths } = pctx;
  const service = env.mods.status.createStatusService(env.runtime);
  const stamp = '2026-11-18T09-00-00-000Z';
  const root = path.join(paths.dreamsDir, stamp, 'memory');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(path.dirname(root), 'meta.json'), JSON.stringify({ kind: 'dream-switch' }));
  const files = ['project_alpha.md', 'project_beta.md'];
  for (const name of files) {
    const old = '---\nname: backup\ndescription: Backup\ntype: project\n---\nBefore switch.\n';
    await writeFile(path.join(root, name), old, 'utf8');
    await store.writeRawEntry(name, { description: 'Current note', body: 'Current version.' });
  }
  const originalIndex = await store.indexText();
  const originalCopies = await Promise.all(files.map((name) => store.readEntry(name)));
  const first = path.join(paths.memoryDir, files[0]);
  const second = path.join(paths.memoryDir, files[1]);
  const originalCopy = fs.copyFile;
  const originalWrite = store._atomicWrite.bind(store);
  let appliedFirst = false;
  const fail = () => Object.assign(new Error('simulated restore IO failure'), { code: 'EIO' });
  fs.copyFile = async (source, target, ...args) => {
    if (target === second && path.dirname(source) === root) throw fail();
    const result = await originalCopy(source, target, ...args);
    if (target === first && path.dirname(source) === root) appliedFirst = true;
    return result;
  };
  store._atomicWrite = async (target, raw) => {
    if (target === second && String(raw).includes('Before switch.')) throw fail();
    const result = await originalWrite(target, raw);
    if (target === first && String(raw).includes('Before switch.')) appliedFirst = true;
    return result;
  };
  try {
    await assert.rejects(service.restore(pctx, { kind: 'backup', id: stamp }), /simulated restore IO failure/u);
    assert.equal(appliedFirst, true, 'the fault occurs after an earlier file was restored');
    for (const entry of originalCopies) assert.equal((await store.readEntry(entry.file)).raw, entry.raw);
    assert.equal(await store.indexText(), originalIndex);
  } finally {
    fs.copyFile = originalCopy;
    store._atomicWrite = originalWrite;
  }
});

test('memory search can look up a literal code token shorter than recall tokens', async (t) => {
  const env = await toolsEnv(t);
  await env.pctx.store.writeRawEntry('reference_native.md', { description: 'Native integration', body: 'The connector is written in C++.' });
  const search = env.definitions.get('memory_search');
  const result = await search.execute({ query: 'C++' }, { agent: { id: 'agent-1' }, sessionId: 'sess-1' });
  assert.deepEqual(result.items.map(({ file }) => file), ['reference_native.md']);
});

test('a failed trash restore index update keeps the trash and restores the prior catalog', async (t) => {
  const env = await commandEnv(t);
  const { pctx } = env;
  const service = env.mods.status.createStatusService(env.runtime);
  const { store, paths } = pctx;
  await store.writeRawEntry('wiki_ops.md', { description: 'Operations', body: 'An operations page.' });
  const trashed = await store.trashEntry('wiki_ops.md', { reason: 'test case' });
  const before = await store.indexText();
  const reconcile = store.reconcileIndex.bind(store);
  store.reconcileIndex = async (scope) => {
    await reconcile(scope);
    throw new Error('simulated index write failure');
  };
  try {
    await assert.rejects(service.restore(pctx, { kind: 'trash', id: path.basename(trashed.trashDir) }), /simulated index write failure/u);
    assert.equal(await exists(trashed.trashPath), true);
    assert.equal(await exists(trashed.trashPath + '.reason.txt'), true);
    assert.equal(await exists(path.join(paths.memoryDir, 'wiki_ops.md')), false);
    assert.equal(await exists(path.join(paths.memoryDir, 'wiki_index.md')), false);
    assert.equal(await store.indexText(), before);
  } finally {
    store.reconcileIndex = reconcile;
  }
});

test('an interrupted restore journals prior bytes until the next store read', async (t) => {
  const { pctx } = await toolsEnv(t);
  const { store, paths } = pctx;
  const name = 'project_restore_receipt.md';
  await store.writeRawEntry(name, { type: 'project', body: 'Original local note.' });
  const original = (await store.readEntry(name)).raw;
  const target = path.join(paths.memoryDir, name);
  const revised = original.replace('Original local note.', 'Uncommitted restore.');
  await store.withWriteTransaction(async () => {
    await startRestoreJournal(store, [{ name, previous: Buffer.from(original), next: Buffer.from(revised) }]);
    await store._atomicWrite(target, revised);
  });
  assert.equal(await exists(dreamSwitchJournalPath(paths)), true);
  assert.equal((await store.readEntry(name)).raw, original);
  assert.equal(await exists(dreamSwitchJournalPath(paths)), false);
});

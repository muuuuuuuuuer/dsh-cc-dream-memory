/**
 * 2026-12-05: index lines of source-linked notes, index ordering, origin
 * project, project directory identity, user-layer routing and source recheck.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ProjectState } from '../src/state.js';
import { BACKUP_MANIFEST, exportFullBackup, importFullBackup, importLegacyProject } from '../src/import-export.js';
import { buildUserPaths, buildPaths, canonicalProjectRoot, projectDirNameOf, projectSlug } from '../src/paths.js';
import { prepareProjectDir } from '../src/project-dir.js';
import { resolveConfig } from '../src/config.js';
import { MemoryStore } from '../src/store.js';
import { toolsEnv } from './v10-helpers.mjs';

async function tmpDir(t, prefix = 'cc-memory-fix1205-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  return dir;
}

async function storeIn(t) {
  const tmp = await tmpDir(t);
  const memoryRoot = path.join(tmp, 'mem');
  const workspaceDir = path.join(tmp, 'ws');
  await fs.mkdir(workspaceDir, { recursive: true });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => resolveConfig({ memoryRoot }) });
  await store.ensure();
  return { tmp, paths, store, memoryRoot, workspaceDir };
}

// ---------------------------------------------------------------- A: index --

test('a source-, evidence- or snapshot-linked note keeps its own index line plus a marker', async (t) => {
  const { store } = await storeIn(t);
  await store.writeRawEntry('project_deploy.md', {
    type: 'project', name: 'Deploy', description: 'Production deploys run make release',
    body: 'Run make release.', sources: ['Makefile'],
  });
  await store.writeRawEntry('project_audit.md', {
    type: 'project', name: 'Audit', description: 'Audit finding on the login flow',
    body: 'Finding.', source: { via: 'dream-agent', evidenceSessions: ['s1'] },
  });
  await store.writeRawEntry('project_build.md', {
    type: 'project', name: 'Build', description: 'Preview build 8812',
    body: 'Memory kind: snapshot\nObservation: build 8812.\nApplies when: preview\nVerify with: check the log.',
  });
  await store.writeRawEntry('project_plain.md', { type: 'project', name: 'Plain', description: 'A plain note', body: 'Body.' });
  const head = await store.injectedIndex('project');
  const lines = head.text.trim().split('\n');
  const line = (file) => lines.find((item) => item.includes(`(${file})`));
  assert.equal(line('project_deploy.md'), '- [Deploy](project_deploy.md) — Production deploys run make release (source-linked: check the current source before use)');
  assert.match(line('project_audit.md'), /^- \[Audit\]\(project_audit\.md\) — Audit finding on the login flow \(evidence-linked: inspect its sources before use\)$/u);
  assert.match(line('project_build.md'), /Preview build 8812 \(historical observation: verify the current state before use\)$/u);
  assert.match(line('project_plain.md'), /A plain note$/u);
  assert.doesNotMatch(head.text, /Source-linked note|Evidence-linked note/u);
});

test('an over-budget index alternates the most used and the most recently modified notes', async (t) => {
  const { store } = await storeIn(t);
  const files = [];
  for (let i = 0; i < 8; i += 1) {
    files.push(`project_n${i}.md`);
    await store.writeRawEntry(files[i], { type: 'project', name: `n${i}`, description: `note ${i}`, body: `Body ${i}` });
  }
  // File order n0..n7. n3 and n4 are the most used; n7 was modified last, n6 just before it.
  const rewrite = async (file, iso) => {
    const target = path.join(store.paths.memoryDir, file);
    const raw = await fs.readFile(target, 'utf8');
    await fs.writeFile(target, raw.replace(/modified: .*/u, `modified: ${iso}`), 'utf8');
  };
  for (let i = 0; i < 8; i += 1) await rewrite(files[i], `2026-01-0${i + 1}T00:00:00.000Z`);
  const usage = { 'project_n3.md': 9, 'project_n4.md': 5 };
  const head = await store.injectedIndex('project', { maxLines: 6, usage });
  const kept = head.text.trim().split('\n').filter((line) => line.startsWith('- '));
  const names = kept.map((line) => /\((project_n\d)\.md\)/u.exec(line)[1]);
  // 5 entry lines fit next to the truncation marker: use, date, use, date, use.
  assert.deepEqual(names, ['project_n3', 'project_n7', 'project_n4', 'project_n6', 'project_n0']);
  assert.equal(head.overflow, true);
});

test('originProject is stored, kept by a later write that omits it, and survives export and import', async (t) => {
  const first = await storeIn(t);
  const root = path.join(first.tmp, 'some repo');
  await first.store.saveEntry({ name: 'Pref', type: 'user', description: 'Prefers tabs', content: 'Use tabs.', originProject: root });
  const file = 'user_pref.md';
  assert.equal((await first.store.readEntry(file)).frontmatter.origin_project, root);
  assert.equal((await first.store.listEntries('project')).find((item) => item.file === file).originProject, root);
  await first.store.saveEntry({ name: 'Pref', type: 'user', description: 'Prefers tabs', content: 'Use tabs always.' });
  assert.equal((await first.store.readEntry(file)).frontmatter.origin_project, root, 'an undefined origin keeps the old one');
  await first.store.updateEntry(file, { content: 'Use tabs, 2 wide.' });
  assert.equal((await first.store.readEntry(file)).frontmatter.origin_project, root);
  await first.store.writeRawEntry(file, { type: 'user', name: 'Pref', description: 'Prefers tabs', body: 'Raw.' });
  assert.equal((await first.store.readEntry(file)).frontmatter.origin_project, root, 'raw writes keep it too');

  const target = path.join(first.tmp, 'backup');
  await exportFullBackup({ paths: first.paths, targetDir: target, store: first.store });
  const second = await storeIn(t);
  const imported = await importFullBackup({ sourceDir: target, paths: second.paths, store: second.store });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal((await second.store.readEntry(file)).frontmatter.origin_project, root);
});

// ------------------------------------------------------ D: project identity --

test('two roots whose slugs collide get different directories', () => {
  const a = path.resolve('/work/my-app/api');
  const b = path.resolve('/work/my/app-api');
  assert.equal(projectSlug(a), projectSlug(b), 'the legacy slug is lossy');
  assert.notEqual(projectDirNameOf(a), projectDirNameOf(b));
  assert.match(projectDirNameOf(a), /^--.+-[0-9a-f]{8}--$/u);
});

test('on a case-insensitive platform one repository named in two cases has one directory', { skip: !['win32', 'darwin'].includes(process.platform) }, async (t) => {
  const tmp = await tmpDir(t);
  await fs.mkdir(path.join(tmp, 'Me', 'Repo'), { recursive: true });
  // Existing directory: the true on-disk case names it.
  assert.equal(projectDirNameOf(path.join(tmp, 'Me', 'Repo')), projectDirNameOf(path.join(tmp, 'ME', 'repo')));
  // Not on disk: case is folded.
  assert.equal(projectDirNameOf(path.join(tmp, 'Gone', 'Repo')), projectDirNameOf(path.join(tmp, 'GONE', 'repo')));
  assert.equal(canonicalProjectRoot(path.join(tmp, 'x')).slice(0, 1), canonicalProjectRoot(path.join(tmp, 'x')).slice(0, 1).toUpperCase());
});

test('an explicit project id keeps naming the directory as before and needs no migration', async (t) => {
  const tmp = await tmpDir(t);
  const paths = buildPaths({ memoryRoot: path.join(tmp, 'mem'), workspaceDir: tmp, projectId: 'shared id' });
  assert.equal(paths.projectDirName, 'shared-id');
  assert.equal(paths.legacyProjectDirName, undefined);
  assert.equal(await prepareProjectDir(paths), paths);
});

test('the legacy-named directory is moved to the new name once, with its notes, and marked with the root', async (t) => {
  const tmp = await tmpDir(t);
  const memoryRoot = path.join(tmp, 'mem');
  const workspaceDir = path.join(tmp, 'ws');
  await fs.mkdir(workspaceDir, { recursive: true });
  const planned = buildPaths({ memoryRoot, workspaceDir });
  const legacyDir = path.join(memoryRoot, 'projects', planned.legacyProjectDirName);
  await fs.mkdir(path.join(legacyDir, 'memory'), { recursive: true });
  await fs.writeFile(path.join(legacyDir, 'memory', 'project_old.md'), '---\nname: Old\ntype: project\n---\nBody\n');
  const opened = await prepareProjectDir(planned);
  assert.equal(opened.projectDir, planned.projectDir);
  assert.notEqual(planned.projectDir, legacyDir);
  await assert.rejects(fs.stat(legacyDir));
  assert.match(await fs.readFile(path.join(planned.projectDir, 'memory', 'project_old.md'), 'utf8'), /Body/u);
  assert.equal((await fs.readFile(path.join(planned.projectDir, '.project-root'), 'utf8')).trim(), planned.canonicalRoot);
  // Opening again changes nothing.
  assert.equal((await prepareProjectDir(planned)).projectDir, planned.projectDir);
});

test('a legacy directory marked as belonging to another root is not taken', async (t) => {
  const tmp = await tmpDir(t);
  const memoryRoot = path.join(tmp, 'mem');
  const workspaceDir = path.join(tmp, 'ws');
  await fs.mkdir(workspaceDir, { recursive: true });
  const planned = buildPaths({ memoryRoot, workspaceDir });
  const legacyDir = path.join(memoryRoot, 'projects', planned.legacyProjectDirName);
  await fs.mkdir(legacyDir, { recursive: true });
  await fs.writeFile(path.join(legacyDir, '.project-root'), path.join(tmp, 'another-root'));
  await fs.writeFile(path.join(legacyDir, 'keep.txt'), 'x');
  const opened = await prepareProjectDir(planned);
  assert.equal(opened.projectDir, planned.projectDir);
  await fs.stat(path.join(legacyDir, 'keep.txt'));
  await assert.rejects(fs.stat(path.join(planned.projectDir, 'keep.txt')));
});

test('long and Unicode roots are migrated from the exact directory used by older releases', async (t) => {
  const tmp = await tmpDir(t);
  const memoryRoot = path.join(tmp, 'mem');
  for (const parts of [['a'.repeat(32), 'b'.repeat(49)], ['项目'.repeat(31), 'c'.repeat(32)]]) {
    const workspaceDir = path.join(tmp, ...parts);
    await fs.mkdir(workspaceDir, { recursive: true });
    const paths = buildPaths({ memoryRoot, workspaceDir });
    const stem = paths.projectRoot.replace(/^([A-Za-z]):/, '$1').replace(/[\\/]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    const digest = createHash('sha1').update(paths.projectRoot).digest('hex').slice(0, 10);
    const basename = '--' + (stem.length <= 120 ? stem : stem.slice(0, 109) + '-' + digest) + '--';
    const legacy = path.join(memoryRoot, 'projects', basename);
    await fs.mkdir(legacy, { recursive: true });
    await fs.writeFile(path.join(legacy, 'old.txt'), 'existing memory');
    const opened = await prepareProjectDir(paths);
    assert.equal(opened.projectDir, paths.projectDir);
    assert.equal(await fs.readFile(path.join(opened.projectDir, 'old.txt'), 'utf8'), 'existing memory');
    await assert.rejects(fs.stat(legacy), { code: 'ENOENT' });
  }
});

test('opening either project cannot claim an unmarked legacy directory shared by two roots', async (t) => {
  const tmp = await tmpDir(t);
  const memoryRoot = path.join(tmp, 'mem');
  const projects = [path.join(tmp, 'app-api', 'src'), path.join(tmp, 'app', 'api-src')];
  await Promise.all(projects.map((dir) => fs.mkdir(dir, { recursive: true })));
  const planned = projects.map((workspaceDir) => buildPaths({ memoryRoot, workspaceDir }));
  assert.equal(planned[0].legacyProjectDirName, planned[1].legacyProjectDirName);
  const legacy = path.join(memoryRoot, 'projects', planned[0].legacyProjectDirName);
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, 'old.txt'), 'legacy memory with unknown ownership');
  const opened = await Promise.all([prepareProjectDir(planned[1]), prepareProjectDir(planned[0])]);
  for (const project of opened) {
    assert.match(project.migrationWarning, /ambiguous project ownership/u);
    await assert.rejects(fs.stat(path.join(project.projectDir, 'old.txt')), { code: 'ENOENT' });
  }
  assert.equal(await fs.readFile(path.join(legacy, 'old.txt'), 'utf8'), 'legacy memory with unknown ownership');
});

test('legacy collision inspection follows original ancestors even when their alias is not listed', async (t) => {
  const tmp = await tmpDir(t);
  const long = path.join(tmp, 'long-name');
  const alias = path.join(tmp, 'short');
  await fs.mkdir(path.join(long, 'app-api', 'src'), { recursive: true });
  await fs.mkdir(path.join(long, 'app', 'api-src'), { recursive: true });
  await fs.symlink(long, alias, 'junction');
  const paths = buildPaths({ memoryRoot: path.join(tmp, 'mem'), workspaceDir: path.join(alias, 'app-api', 'src') });
  const legacy = path.join(paths.root, 'projects', paths.legacyProjectDirName);
  await fs.mkdir(legacy, { recursive: true });
  const readDir = fs.readdir.bind(fs);
  t.mock.method(fs, 'readdir', async (dir, options) => {
    const entries = await readDir(dir, options);
    return dir === tmp ? entries.filter(({ name }) => name !== 'short') : entries;
  });

  assert.match((await prepareProjectDir(paths)).migrationWarning, /ambiguous project ownership/u);
  assert.equal((await fs.stat(legacy)).isDirectory(), true);
});

test('a legacy directory that cannot be moved stays in use and the failure is reported', async (t) => {
  const tmp = await tmpDir(t);
  const memoryRoot = path.join(tmp, 'mem');
  const workspaceDir = path.join(tmp, 'ws');
  await fs.mkdir(workspaceDir, { recursive: true });
  const planned = buildPaths({ memoryRoot, workspaceDir });
  const legacyDir = path.join(memoryRoot, 'projects', planned.legacyProjectDirName);
  await fs.mkdir(legacyDir, { recursive: true });
  // A directory with the target name that is a file makes the rename fail.
  await fs.mkdir(path.dirname(planned.projectDir), { recursive: true });
  const rename = fs.rename;
  const warnings = [];
  const warn = console.warn;
  fs.rename = async (from, to) => {
    if (from === legacyDir) throw Object.assign(new Error('locked'), { code: 'EACCES' });
    return rename(from, to);
  };
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { fs.rename = rename; console.warn = warn; });
  const opened = await prepareProjectDir(planned);
  fs.rename = rename;
  console.warn = warn;
  assert.equal(opened.projectDir, legacyDir);
  assert.equal(opened.stateFile, path.join(legacyDir, '.state.json'));
  assert.ok(warnings.some((line) => /using the old directory/u.test(line)), warnings.join('|'));
});

test('opening a project through the runtime migrates before any file is created in the new directory', async (t) => {
  const env = await toolsEnv(t, {});
  assert.equal(env.pctx.paths.projectDirName, projectDirNameOf(env.pctx.paths.projectRoot));
  assert.equal((await fs.readFile(path.join(env.pctx.paths.projectDir, '.project-root'), 'utf8')).trim(), env.pctx.paths.canonicalRoot);
});

// ------------------------------------------------ D: user layer and recheck --

const exec = { agent: { id: 'lead-1' }, sessionId: 'lead-1' };

test('a user note with sources stays in the project; one without goes to the shared layer with its origin', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'global' });
  await fs.writeFile(path.join(env.workspaceDir, 'a.txt'), 'one\n');
  const save = env.definitions.get('memory_save');
  const anchored = await save.execute({ name: 'anchored-pref', type: 'user', description: 'pref about a.txt', content: 'See a.txt.', sources: ['a.txt'] }, exec);
  assert.equal(anchored.ok, true, JSON.stringify(anchored));
  assert.equal(anchored.scope, 'project');
  assert.match(anchored.scopeNotice, /project-specific/u);
  assert.ok(await env.pctx.store.readEntry(anchored.file));

  const shared = await save.execute({ name: 'shared-pref', type: 'user', description: 'prefers tabs', content: 'Use tabs.' }, exec);
  assert.equal(shared.scope, 'user');
  assert.equal(shared.sharedAcrossProjects, true);
  assert.match(shared.scopeNotice, /every project/u);
  const user = await env.runtime.userContext(env.pctx);
  const note = await user.store.readEntry(shared.file);
  assert.equal(note.frontmatter.origin_project, env.pctx.paths.canonicalRoot);
  await assert.rejects(env.pctx.store.readEntry(shared.file));
});

test('recheckSources re-records the fingerprints after the model verified a changed note', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const file = path.join(env.workspaceDir, 'a.txt');
  await fs.writeFile(file, 'one\n');
  const saved = await env.definitions.get('memory_save').execute({
    name: 'anchor-note', type: 'project', description: 'anchored note', content: 'Uses a.txt.', sources: ['a.txt'],
  }, exec);
  await fs.writeFile(file, 'two\n');
  const read = () => env.definitions.get('memory_read').execute({ file: saved.file }, exec);
  const first = await read();
  assert.deepEqual(first.sourcesCheck.map((item) => item.status), ['changed']);
  assert.match(first.sourcesNote, /memory_update with recheckSources: true/u);
  const before = (await env.pctx.store.readEntry(saved.file)).frontmatter.source_versions;
  const result = await env.definitions.get('memory_update').execute({ file: saved.file, recheckSources: true, expectedHash: first.hash }, exec);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.notDeepEqual((await env.pctx.store.readEntry(saved.file)).frontmatter.source_versions, before);
  const after = await read();
  assert.deepEqual(after.sourcesCheck.map((item) => item.status), ['ok']);
  assert.equal(after.sourcesNote, undefined);
});

test('recheckSources fails clearly and writes nothing when a source is unavailable', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const file = path.join(env.workspaceDir, 'a.txt');
  await fs.writeFile(file, 'one\n');
  const saved = await env.definitions.get('memory_save').execute({
    name: 'anchor-note', type: 'project', description: 'anchored note', content: 'Uses a.txt.', sources: ['a.txt'],
  }, exec);
  await fs.rm(file);
  const rawBefore = (await env.pctx.store.readEntry(saved.file)).raw;
  const result = await env.definitions.get('memory_update').execute({ file: saved.file, recheckSources: true, description: 'new summary' }, exec);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'SOURCE_UNAVAILABLE');
  assert.match(result.message, /a\.txt \(missing\)/u);
  assert.equal((await env.pctx.store.readEntry(saved.file)).raw, rawBefore);
  const none = await env.definitions.get('memory_save').execute({ name: 'plain', type: 'project', description: 'plain', content: 'No anchors.' }, exec);
  assert.equal((await env.definitions.get('memory_update').execute({ file: none.file, recheckSources: true }, exec)).error, 'NO_SOURCES');
});

test('full backup carries relevant project and profile revocations and preserves target consent', async (t) => {
  const from = await storeIn(t);
  const to = await storeIn(t);
  const state = new ProjectState(from.paths);
  const profile = (env) => new ProjectState(buildUserPaths({ memoryRoot: env.memoryRoot }));
  await state.setSessionFlag('local', 'revoke', true);
  await profile(from).setSessionFlag('global', 'revoke', true);
  await profile(from).setSessionFlag('unrelated', 'revoke', true);
  const target = new ProjectState(to.paths);
  await target.setSessionFlag('local', 'learn', false);
  const note = await from.store.saveEntry({ type: 'project', name: 'both', description: 'test', content: 'body',
    source: { sessionId: 'global', evidenceSessions: ['local'] } });
  const backup = path.join(from.tmp, 'backup');
  await exportFullBackup({ ...from, state, targetDir: backup });
  const manifestPath = path.join(backup, BACKUP_MANIFEST);
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  assert.deepEqual(manifest.revokedSessions.sort(), ['global', 'local']);
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, revokedSessions: [null] }));
  assert.equal((await importFullBackup({ ...to, sourceDir: backup })).error, 'invalid-backup-format');
  assert.equal((await to.store.listEntries()).length, 0);
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  assert.equal((await importFullBackup({ ...to, sourceDir: backup })).ok, true);
  assert.deepEqual((await target.readSessionFlags()).local, { learn: false, revoke: true });
  assert.equal((await profile(to).readSessionFlags()).global.revoke, true);
  assert.equal((await to.store.readEntry(note.file)).frontmatter.source_session, 'global');
  delete manifest.revokedSessions;
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, version: 2 }));
  const older = await storeIn(t);
  assert.equal((await importFullBackup({ ...older, sourceDir: backup })).ok, true);
});

test('restoring an index retains manual order and hooks while protecting existing destination entries', async (t) => {
  const from = await storeIn(t);
  for (const name of ['alpha', 'beta']) {
    await from.store.saveEntry({ type: 'project', name, description: 'generated', content: 'body' });
  }
  const beta = '- [Do this first](project_beta.md) — bespoke hook B';
  const alpha = '- [Next](project_alpha.md) — bespoke hook A';
  const curated = ['# Field guide', beta, '## Later', alpha].join('\n');
  await from.store.writeIndex(curated);
  const backup = path.join(from.tmp, 'backup');
  await exportFullBackup({ ...from, targetDir: backup });
  const to = await storeIn(t);
  await importFullBackup({ ...to, sourceDir: backup });
  assert.equal((await to.store.indexText()).trim(), curated);
  const mixed = await storeIn(t);
  await mixed.store.saveEntry({ type: 'project', name: 'alpha', description: 'local', content: 'keep local' });
  const local = '- [Existing](project_alpha.md) — keep my local hook';
  await mixed.store.writeIndex(local);
  const result = await importFullBackup({ ...mixed, sourceDir: backup });
  assert.ok(result.skipped.some((entry) => entry.file === 'project_alpha.md'));
  assert.deepEqual((await mixed.store.indexText()).trim().split('\n'), [local, beta]);
});

test('confirmed legacy ownership adopts an empty placeholder and merges safely into a populated store', async (t) => {
  for (const populated of [false, true]) {
    const env = await storeIn(t);
    const { paths, store } = env;
    const legacy = path.join(paths.root, 'projects', paths.legacyProjectDirName);
    await fs.mkdir(path.join(legacy, 'memory'), { recursive: true });
    for (const file of ['project_conflict.md', 'project_legacy.md']) {
      await fs.writeFile(path.join(legacy, 'memory', file), '---\nname: Legacy\ntype: project\n---\nOriginal body.\n');
    }
    await fs.writeFile(path.join(paths.projectDir, '.project-root'), paths.canonicalRoot);
    await fs.writeFile(path.join(legacy, '.project-root'), paths.canonicalRoot);
    if (populated) await store.saveEntry({ type: 'project', name: 'conflict', description: 'local', content: 'Keep local' });
    const opened = await prepareProjectDir(paths);
    if (populated) {
      assert.match(opened.migrationWarning, /--format=legacy/u);
      const result = await importLegacyProject({ paths, store, sourceDir: legacy });
      assert.deepEqual(result.imported, ['project_legacy.md']);
      assert.ok(result.skipped.some((entry) => entry.file === 'project_conflict.md'));
      assert.match((await store.readEntry('project_conflict.md')).body, /Keep local/u);
      assert.ok((await fs.stat(legacy)).isDirectory());
    } else {
      assert.equal(opened.migrationWarning, undefined);
      await assert.rejects(fs.stat(legacy), { code: 'ENOENT' });
      assert.deepEqual((await fs.readdir(paths.root)).filter((f) => f.startsWith('.migration-')), []);
    }
    assert.match((await store.readEntry('project_legacy.md')).body, /Original body/u);
  }
});

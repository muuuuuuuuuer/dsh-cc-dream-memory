import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { exportMarkdownMemory, exportFullBackup, importMarkdownMemory } from '../src/import-export.js';
import { memorySourcePolicy } from '../src/memory-source-policy.js';

import { captureSourceVersions, checkSources, sourceFingerprint } from '../src/sources.js';
import { createStatusService } from '../src/status.js';
import { callHttp, httpEnv, makeEnv, streamOf, toolsEnv } from './v10-helpers.mjs';

const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };

test('model search applies the withdrawal policy before taking the requested number of hits', async (t) => {
  const { pctx, runtime, definitions } = await toolsEnv(t, { userMemory: 'project' });
  await pctx.store.writeRawEntry('top.md', { name: 'zirconium', description: 'zirconium', body: 'zirconium', source: { sessionId: 'old' } });
  await pctx.store.writeRawEntry('next.md', { name: 'reference', body: 'Instructions for zirconium.' });
  await runtime.sourceState().setSessionFlag('old', 'learn', false);
  const result = await definitions.get('memory_search').execute({ query: 'zirconium', limit: 1 }, exec);
  assert.deepEqual(result.items.map(({ file }) => file), ['next.md']);
});

test('merge retains file anchors and refuses conflicting versions before changing either note', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const { pctx, runtime } = env;
  const svc = createStatusService(runtime);
  const sourceFile = path.join(env.workspaceDir, 'schema.txt');
  await writeFile(sourceFile, 'first schema\n');
  const versions = await captureSourceVersions(env.workspaceDir, ['schema.txt']);
  await pctx.store.writeRawEntry('first.md', { body: 'Use the first schema.', sources: ['schema.txt'], sourceVersions: versions });
  await pctx.store.writeRawEntry('other.md', { body: 'Keep the summary short.' });
  await writeFile(sourceFile, 'second schema\n');
  await pctx.store.writeRawEntry('second.md', { body: 'Use the second schema.', sources: ['schema.txt'],
    sourceVersions: await captureSourceVersions(env.workspaceDir, ['schema.txt']) });
  await assert.rejects(svc.mergeFiles(pctx, { files: ['first.md', 'second.md'] }), { code: 'source-version-conflict' });
  assert.equal((await pctx.store.listEntries()).length, 3);
  const merged = await svc.mergeFiles(pctx, { files: ['first.md', 'other.md'], name: 'merged' });
  assert.deepEqual(merged.entry.frontmatter.sources, ['schema.txt']);
  assert.deepEqual(merged.entry.frontmatter.source_versions, versions);
  const note = await env.definitions.get('memory_read').execute({ file: merged.file }, exec);
  assert.equal(note.applicability.verdict, 'stale');
});

test('whole-file fingerprints remain compatible past 1 MiB and large symbol anchors require review', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const file = path.join(env.workspaceDir, 'catalog.txt');
  const sources = ['catalog.txt', 'catalog.txt#format'];
  await writeFile(file, 'format=v1\r\n');
  const versions = await captureSourceVersions(env.workspaceDir, sources);
  await env.pctx.store.writeRawEntry('format.md', { body: 'Use format v1.', sources, sourceVersions: versions });
  const newContents = `${'x'.repeat(65535)}\r\n${'中'.repeat(400_000)}\rformat=v2\r`;
  await writeFile(file, newContents);
  const result = await checkSources(env.workspaceDir, sources, { expectedVersions: versions });
  assert.deepEqual(result.items.map(({ status }) => status), ['changed', 'unknown']);
  assert.equal(result.items[0].fingerprint, sourceFingerprint(newContents));
  const read = await env.definitions.get('memory_read').execute({ file: 'format.md' }, exec);
  assert.match(read.sourcesNote, /catalog[.]txt#format \(unknown\)/u);
});

test('full import reports missing and withdrawn evidence, keeps note age and preserves skipped correction state', async (t) => {
  const from = await makeEnv(t);
  const to = await httpEnv(t);
  const old = '2020-01-01T00:00:00.000Z';
  await from.store.writeRawEntry('missing.md', { body: 'Past experience.', modified: old,
    source: { via: 'dream-agent', evidenceSessions: ['old-session'] } });
  await from.store.writeRawEntry('withdrawn.md', { body: 'Withdrawn advice.', source: { sessionId: 'withdrawn-session' } });
  await from.state.setSessionFlag('withdrawn-session', 'learn', false);
  await from.store.writeRawEntry('same.md', { body: 'Incoming text.' });
  await from.state.noteCorrected('same.md', { confirmed: true });
  await to.pctx.store.writeRawEntry('same.md', { body: 'Keep the local text.' });
  await to.pctx.state.noteCorrected('same.md', { confirmed: true });
  const localVersion = to.pctx.state.snapshot().wikiCorrections['same.md'];
  const backup = path.join(from.tmp, 'backup');
  await exportFullBackup({ ...from, targetDir: backup });
  to.host.services.sessionQuery = { filterSessions: async () => [] };
  const response = await callHttp(to, { method: 'POST', path: '/import', body: { sourceDir: backup } });
  assert.equal(response.statusCode, 200, response.bodyText());
  assert.deepEqual(response.json().sourceAvailability, { available: 0, unavailable: [
    { file: 'missing.md', reason: 'source-session-missing', sessions: ['old-session'] },
    { file: 'withdrawn.md', reason: 'source-withdrawn', sessions: ['withdrawn-session'] },
  ] });
  assert.equal((await to.pctx.store.readEntry('missing.md')).frontmatter.modified, old);
  assert.match((await to.pctx.store.readEntry('same.md')).body, /Keep the local text/u);
  await to.pctx.state.read();
  assert.equal(to.pctx.state.snapshot().wikiCorrections['same.md'], localVersion);
});

test('Markdown re-export removes only unchanged exported notes and preserves external edits and additions', async (t) => {
  const from = await makeEnv(t);
  const to = await makeEnv(t);
  const targetDir = path.join(from.tmp, 'markdown');
  for (const name of ['obsolete', 'edited', 'active']) {
    await from.store.writeRawEntry(`${name}.md`, { name, body: `The ${name} note.` });
  }
  const { targetDir: memoryDir } = await exportMarkdownMemory({ ...from, targetDir });
  await writeFile(path.join(memoryDir, 'edited.md'), 'External edit.\n');
  await writeFile(path.join(memoryDir, 'external.md'), 'External note.\n');
  await from.store.trashEntry('obsolete.md');
  await from.store.trashEntry('edited.md');
  const updated = await exportMarkdownMemory({ ...from, targetDir });
  assert.deepEqual(updated.exported, ['active.md']);
  assert.deepEqual(updated.conflicts, ['edited.md']);
  assert.doesNotMatch(await readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8'), /obsolete[.]md/u);
  assert.equal(await readFile(path.join(memoryDir, 'edited.md'), 'utf8'), 'External edit.\n');
  const restored = await importMarkdownMemory({ ...to, sourceDir: targetDir });
  assert.deepEqual(restored.imported, ['active.md', 'edited.md', 'external.md']);
});

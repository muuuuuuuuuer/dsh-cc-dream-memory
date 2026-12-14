import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { runAutoExtract } from '../src/auto-extract.js';
import { buildFocus } from '../src/dream-focus.js';
import { exportClaudeMemory, exportFullBackup, importClaudeMemory } from '../src/import-export.js';
import { memorySourcePolicy } from '../src/memory-source-policy.js';
import { attachRecall } from '../src/recall.js';
import { captureSourceVersions, checkSources, sourceFingerprint } from '../src/sources.js';
import { createStatusService } from '../src/status.js';
import { callHttp, httpEnv, makeEnv, streamOf, toolsEnv } from './v10-helpers.mjs';

const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };

test('extraction excludes withdrawn note titles and descriptions from both indexes', async (t) => {
  const env = await toolsEnv(t, { autoExtract: true, userMemory: 'global' });
  const { runtime, pctx, host } = env;
  const user = await runtime.userContext(pctx);
  for (const [layer, label] of [[pctx, 'project'], [user, 'profile']]) {
    await layer.store.writeRawEntry('visible.md', { name: `Visible ${label}`, body: 'Available note.' });
    await layer.store.writeRawEntry('withdrawn.md', { name: `Withdrawn ${label}`, description: `Private ${label} description`,
      body: 'Retained on disk.', source: { sessionId: 'withdrawn' } });
  }
  await runtime.sourceState().setSessionFlag('withdrawn', 'learn', false);
  const events = [{ seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'For future release notes, put the date on the first line.' }] } }];
  host.services.sessionQuery = { readSession: async () => ({ events }) };
  let prompt = '';
  host.services.llm.stream = ({ messages }) => {
    prompt = JSON.stringify(messages);
    return streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]);
  };
  const result = await runAutoExtract({ runtime, ctx: host, pctx, sessionId: exec.sessionId });
  assert.equal(result.reason, 'no-writes');
  assert.match(prompt, /Visible project/u);
  assert.match(prompt, /Visible profile/u);
  assert.doesNotMatch(prompt, /Withdrawn (project|profile)|Private (project|profile) description|withdrawn[.]md/u);
});

test('learn off withdraws the session as a source and stops extraction; learn on restores it', async (t) => {
  const env = await toolsEnv(t, { autoExtract: true, userMemory: 'global' });
  const { runtime, pctx, host } = env;
  const service = createStatusService(runtime);
  await pctx.store.writeRawEntry('from-w.md', { name: 'From w', body: 'Body.', source: { sessionId: 'w' } });
  await service.setSessionFlag(pctx, { sessionId: 'w', key: 'learn', value: false });
  assert.deepEqual(await runtime.sourceState().readSessionFlags(), { w: { learn: false } });
  assert.equal((await runtime.readEvidenceFlags(pctx)).w.learn, false);
  assert.equal(runtime.sessionFlags(pctx, 'w').learn, false);
  const allow = await memorySourcePolicy(runtime, pctx);
  assert.equal(await allow(await pctx.store.readEntry('from-w.md')), false);
  assert.equal((await runAutoExtract({ runtime, ctx: host, pctx, sessionId: 'w' })).reason, 'learn-off');

  await service.setSessionFlag(pctx, { sessionId: 'w', key: 'learn', value: true });
  assert.deepEqual(await runtime.sourceState().readSessionFlags(), {});
  assert.deepEqual(await pctx.state.readSessionFlags(), {});
  assert.equal(runtime.sessionFlags(pctx, 'w').learn, true);
  const allowAgain = await memorySourcePolicy(runtime, pctx);
  assert.equal(await allowAgain(await pctx.store.readEntry('from-w.md')), true);
  await assert.rejects(service.setSessionFlag(pctx, { sessionId: 'w', key: 'revoke', value: true }), { code: 'invalid-name' });
  await assert.rejects(service.setSessionFlag(pctx, { sessionId: 'w', key: 'use', value: false }), { code: 'invalid-name' });
});

test('a cited file change withholds the Wiki in recall and the old steps in model search', async (t) => {
  const env = await toolsEnv(t, { recallMode: 'model', userMemory: 'project' });
  const { pctx, runtime, definitions } = env;
  const configFile = path.join(env.workspaceDir, 'queue.conf');
  await writeFile(configFile, 'queue=alpha\n');
  await pctx.store.writeRawEntry('queue.md', { name: 'queue config', description: 'Queue is alpha',
    body: 'Use queue alpha.', sources: ['queue.conf'], sourceVersions: await captureSourceVersions(env.workspaceDir, ['queue.conf']) });
  await pctx.store.writeRawEntry('wiki_queue.md', { name: 'queue guide', body: 'Deploy using queue alpha.', wiki: { cited: ['queue.md'] } });
  const read = (file) => definitions.get('memory_read').execute({ file }, exec);
  assert.equal((await read('wiki_queue.md')).applicability.verdict, 'usable');
  await writeFile(configFile, 'queue=beta\n');
  assert.equal((await read('queue.md')).applicability.verdict, 'stale');
  assert.equal((await read('wiki_queue.md')).applicability.verdict, 'stale');
  const search = await definitions.get('memory_search').execute({ query: 'queue' }, exec);
  assert.deepEqual(search.items.map(({ file }) => file), ['queue.md']);
  assert.deepEqual(search.items[0].snippets, []);
  assert.equal(search.items[0].description, '');
  assert.match(search.items[0].sourcesNote, /queue[.]conf \(changed\)/u);
  const status = await createStatusService(runtime).status(pctx);
  assert.ok(status.wiki.health.some(({ file, kind }) => file === 'wiki_queue.md' && kind === 'needs-review'));
  assert.match((await buildFocus(pctx)).text, /wiki_queue[.]md: repository anchors need review for queue[.]md/u);
  let onStep;
  runtime.forAgent = async () => pctx;
  t.after(attachRecall({ agent: exec.agent, agentCtx: { on(_event, handler) { onStep = handler; } }, runtime, config: () => runtime.config }));
  const messages = [{ id: 'q', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'How do we deploy with the queue?' }] }];
  const result = await onStep({ messages }, async () => ({ kind: 'enter', messages }));
  const injected = JSON.stringify(result.messages.slice(1));
  assert.match(injected, /Check memory sources:.*wiki_queue[.]md/u);
  assert.doesNotMatch(injected, /using queue alpha/u);
});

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

test('Claude re-export removes only unchanged exported notes and preserves external edits and additions', async (t) => {
  const from = await makeEnv(t);
  const to = await makeEnv(t);
  const targetDir = path.join(from.tmp, 'claude');
  for (const name of ['obsolete', 'edited', 'active']) {
    await from.store.writeRawEntry(`${name}.md`, { name, body: `The ${name} note.` });
  }
  const { targetDir: memoryDir } = await exportClaudeMemory({ ...from, targetDir });
  await writeFile(path.join(memoryDir, 'edited.md'), 'External edit.\n');
  await writeFile(path.join(memoryDir, 'external.md'), 'External note.\n');
  await from.store.trashEntry('obsolete.md');
  await from.store.trashEntry('edited.md');
  const updated = await exportClaudeMemory({ ...from, targetDir });
  assert.deepEqual(updated.exported, ['active.md']);
  assert.deepEqual(updated.conflicts, ['edited.md']);
  assert.doesNotMatch(await readFile(path.join(memoryDir, 'MEMORY.md'), 'utf8'), /obsolete[.]md/u);
  assert.equal(await readFile(path.join(memoryDir, 'edited.md'), 'utf8'), 'External edit.\n');
  const restored = await importClaudeMemory({ ...to, sourceDir: targetDir });
  assert.deepEqual(restored.imported, ['active.md', 'edited.md', 'external.md']);
});

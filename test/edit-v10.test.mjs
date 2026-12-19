/**
 * v10 P1-7: edit / merge / file history (status service + HTTP + commands).
 * Contract §2. os.tmpdir() only; no LLM.
 */
import { test } from 'node:test';
import { memorySourcePolicy } from '../src/memory-source-policy.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runtimeEnv, commandEnv, httpEnv, callHttp, exists } from './v10-helpers.mjs';
import { loadModule } from './helpers.mjs';

async function statusService(env) {
  return env.mods.status.createStatusService(env.runtime);
}

async function seed(env, name, { type = 'user', description = `${name} description`, content = `${name} body` } = {}) {
  const saved = await env.pctx.store.saveEntry({ name, type, description, content });
  return saved;
}

test('v10 edit: a stale baseline cannot overwrite a newer body', async (t) => {
  const env = await runtimeEnv(t);
  const service = await statusService(env);
  const note = await seed(env, 'two windows', { content: 'first body' });

  // Both windows open the page at the same version.
  const windowA = await service.file(env.pctx, note.file, 'project');
  const windowB = await service.file(env.pctx, note.file, 'project');
  const savedA = await service.writeFile(env.pctx, {
    file: note.file,
    name: 'two windows',
    type: 'user',
    description: 'A description',
    content: 'body written by window A',
    expectedHash: windowA.expectedHash,
  });
  assert.equal(savedA.ok, true, JSON.stringify(savedA));

  // B's baseline is older now: the store refuses the write and A's text stays.
  await assert.rejects(
    service.writeFile(env.pctx, {
      file: note.file,
      name: 'two windows',
      type: 'user',
      description: 'B description',
      content: 'body written by window B',
      expectedHash: windowB.expectedHash,
    }),
    (error) => {
      assert.equal(error.code, 'STALE_WRITE');
      return true;
    },
  );
  const afterB = await env.pctx.store.readEntry(note.file);
  assert.match(afterB.body, /body written by window A/);
  assert.equal(afterB.frontmatter.description, 'A description');

  // A page deleted meanwhile is not recreated by an editor holding its baseline.
  await service.deleteFile(env.pctx, note.file, 'project');
  await assert.rejects(
    service.writeFile(env.pctx, {
      file: note.file,
      name: 'two windows',
      type: 'user',
      description: 'A description',
      content: 'zombie body',
      expectedHash: savedA.expectedHash,
    }),
    (error) => {
      assert.equal(error.code, 'stale-write');
      return true;
    },
  );
  assert.equal(await exists(path.join(env.pctx.paths.memoryDir, note.file)), false);
});

test('v10 edit: mergeFiles writes a merged file, trashes the originals and reconciles the index', async (t) => {
  const env = await runtimeEnv(t);
  const service = await statusService(env);
  const first = await seed(env, 'merge a', { content: 'body of file A' });
  const second = await seed(env, 'merge b', { content: 'body of file B' });

  const merged = await service.mergeFiles(env.pctx, {
    files: [first.file, second.file],
    name: 'merged notes',
    type: 'project',
    description: 'both notes merged',
  });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(await exists(path.join(env.pctx.paths.memoryDir, merged.file)), true);
  const read = await env.pctx.store.readEntry(merged.file);
  assert.match(read.body, /## .*merge a/, 'merged body has a section per source file');
  assert.match(read.body, /body of file A/);
  assert.match(read.body, /body of file B/);
  assert.deepEqual(merged.trashed.sort(), [first.file, second.file].sort());
  const entries = await env.pctx.store.listEntries();
  assert.equal(entries.some((entry) => entry.file === first.file || entry.file === second.file), false, 'originals are trashed');
  assert.equal(entries.some((entry) => entry.file === merged.file), true);
  const audit = await env.pctx.store.auditIndex();
  assert.equal(audit.missing.length, 0, 'the index is reconciled after a merge');

  await assert.rejects(
    service.mergeFiles(env.pctx, { files: [first.file], name: 'too few', type: 'user' }),
    (error) => {
      assert.match(String(error.code ?? error.message), /invalid|files|merge/i);
      return true;
    },
  );
});

test('v10 edit: fileHistory reports provenance, changelog lines and dream plan references', async (t) => {
  const env = await runtimeEnv(t);
  const service = await statusService(env);
  const saved = await env.pctx.store.saveEntry({
    name: 'history note',
    type: 'user',
    description: 'history description',
    content: 'history body',
    source: { sessionId: 'sess-history', via: 'tool:memory_save' },
  });
  await env.pctx.store.writeChangelog(`## 2026-11-07T00:00:00.000Z\n- dream wrote ${saved.file}\n`);
  const batchDir = path.join(env.pctx.paths.dreamsDir, '2026-11-07T09-00-00');
  await mkdir(batchDir, { recursive: true });
  await writeFile(
    path.join(batchDir, 'meta.json'),
    JSON.stringify({ kind: 'dream-switch', stamp: '2026-11-07T09-00-00', appliedAt: Date.now(), files: [saved.file] }),
    'utf8',
  );

  const history = await service.fileHistory(env.pctx, saved.file);
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.file, saved.file);
  assert.equal(history.provenance.via, 'tool:memory_save');
  assert.equal(history.provenance.sourceSession, 'sess-history');
  assert.match(history.provenance.created, /^\d{4}-\d{2}-\d{2}T/);
  const changelog = Array.isArray(history.changelog) ? history.changelog.join('\n') : String(history.changelog ?? '');
  assert.match(changelog, /dream wrote/);
  const refs = JSON.stringify(history.planRefs ?? []);
  assert.match(refs, /2026-11-07T09-00-00/, 'dream plan references are reported');
});

test('v10 edit: HTTP file/merge/file-history endpoints and commands', async (t) => {
  const env = await httpEnv(t);
  const service = await statusService(env);
  await seed(env, 'http edit base', { content: 'http base body' });

  const savedByApi = await callHttp(env, {
    method: 'POST',
    path: '/file',
    body: { name: 'http edit', type: 'user', description: 'edited over http', content: 'http edited body long enough' },
    origin: 'http://127.0.0.1:61784',
  });
  assert.equal(savedByApi.statusCode, 200, savedByApi.bodyText());
  assert.equal(savedByApi.json().ok, true);
  const apiFile = savedByApi.json().file;
  assert.ok(apiFile);

  const history = await callHttp(env, { path: `/file-history?file=${encodeURIComponent(apiFile)}` });
  assert.equal(history.statusCode, 200, history.bodyText());
  assert.equal(history.json().ok, true);

  const a = await seed(env, 'http merge a', { content: 'http A' });
  const b = await seed(env, 'http merge b', { content: 'http B' });
  const merged = await callHttp(env, {
    method: 'POST',
    path: '/merge',
    body: { files: [a.file, b.file], name: 'http merged', type: 'project', description: 'merged over http' },
  });
  assert.equal(merged.statusCode, 200, merged.bodyText());
  assert.equal(merged.json().ok, true);
  assert.ok(merged.json().file);

  assert.equal((await callHttp(env, { path: '/file-history?file=x.md', token: 'bad-token' })).statusCode, 401);

  const commandEnvV = await commandEnv(t);
  const cmdService = await statusService(commandEnvV);
  const seedA = await seed(commandEnvV, 'cmd merge a', { content: 'cmd A' });
  const seedB = await seed(commandEnvV, 'cmd merge b', { content: 'cmd B' });

  const historyOut = await cmdService.fileHistory(commandEnvV.pctx, seedA.file);
  assert.equal(historyOut.ok, true);
  assert.equal(historyOut.file, seedA.file);

  const mergeOut = await cmdService.mergeFiles(commandEnvV.pctx, {
    files: [seedA.file, seedB.file],
    name: 'cmd merged',
    type: 'project',
    description: 'merged via status service',
  });
  assert.equal(mergeOut.ok, true);
  assert.ok(mergeOut.file);

  for (const retired of [`history ${seedA.file}`, `merge ${seedA.file} ${seedB.file}`]) {
    const res = await commandEnvV.invokeMemory(retired);
    assert.equal(res.kind, 'error');
    assert.match(res.text, /unknown \/memory subcommand/);
  }
});

test('editing then merging a note keeps all sessions able to withdraw its content', async (t) => {
  const env = await runtimeEnv(t);
  const { store, state } = env.pctx;
  const a = await store.saveEntry({ name: 'first', type: 'project', description: 'first', content: 'First body',
    source: { sessionId: 'original' } });
  await store.updateEntry(a.file, { content: 'First body, edited', source: { sessionId: 'editor' } });
  const b = await store.saveEntry({ name: 'second', type: 'project', description: 'second', content: 'Second body',
    source: { sessionId: 'writer', evidenceSessions: ['evidence'] } });
  const svc = await statusService(env);
  const out = await svc.mergeFiles({ ...env.pctx, sessionId: 'merger' }, { files: [a.file, b.file], name: 'combined' });
  const page = await store.readEntry(out.file);
  assert.equal(page.frontmatter.source_session, 'merger');
  assert.deepEqual(page.frontmatter.evidence_sessions.sort(), ['editor', 'evidence', 'original', 'writer']);
  const query = { filterSessions: async () => ['merger', 'original', 'editor', 'writer', 'evidence'].map(id => ({ header: { id } })) };
  const policyRuntime = {
    readEvidenceFlags: () => env.runtime.readEvidenceFlags(env.pctx),
    ctx: { get: (name) => name === 'sessionQuery' ? query : undefined },
  };
  assert.equal(await (await memorySourcePolicy(policyRuntime, env.pctx))(page), true);
  await state.setSessionFlag('original', 'learn', false);
  assert.equal(await (await memorySourcePolicy(policyRuntime, env.pctx))(page), false);
});

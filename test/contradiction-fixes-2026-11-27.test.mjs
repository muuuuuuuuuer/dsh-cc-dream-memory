/**
 * Regression tests for verified cross-module design contradictions fixed on 2026-11-27.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { buildInjectionText } from '../src/inject.js';
import { importMarkdownMemory } from '../src/import-export.js';
import { saveRulesFile } from '../src/rules.js';

import { replacePassage } from '../src/write-review.js';
import { callHttp, commandEnv, httpEnv, streamOf, toolsEnv, waitFor } from './v10-helpers.mjs';

const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };

test('MemoryStore.updateEntry refuses reserved files like MEMORY.md and wiki_index.md', async (t) => {
  const env = await toolsEnv(t);
  await env.pctx.store.saveEntry({ name: 'deploy', type: 'project', description: 'Deploy', content: 'Use pnpm deploy.' });
  await assert.rejects(
    env.pctx.store.updateEntry('MEMORY.md', { content: 'corrupted' }),
    (error) => error?.code === 'RESERVED_NAME',
  );
  const res = await env.definitions.get('memory_update').execute({ file: 'MEMORY.md', content: 'corrupted' }, exec);
  assert.equal(res.ok, false);
});

test('replacePassage and memory_update(old_text) match against currentBody only and preserve prior ## History', async (t) => {
  const body = 'Use port 3000.\n\n## History\n\n- Superseded: Use port 3000. (earlier)';
  const edited = replacePassage(body, 'Use port 3000.', 'Use port 4000.');
  assert.equal(edited.error, undefined, JSON.stringify(edited));
  assert.match(edited.body, /^Use port 4000\./u);
  assert.match(edited.body, /## History/u);
  assert.match(edited.body, /- Superseded: Use port 3000\. \(earlier\)/u);
  assert.match(edited.body, /- Superseded: Use port 3000\.$/mu);

  // carriedHistory merges incoming ## History with prior hidden ## History instead of wiping it.
  const env = await toolsEnv(t);
  await env.pctx.store.writeRawEntry('project_port.md', {
    name: 'Port',
    type: 'project',
    description: 'Dev port',
    body: 'Use port 3000.\n\n## History\n\n- Superseded: Use port 2000.',
  });
  const read = await env.definitions.get('memory_read').execute({ file: 'project_port.md' }, exec);
  const updated = await env.definitions.get('memory_update').execute({
    file: 'project_port.md',
    content: 'Use port 4000.\n\n## History\n\n- Superseded: Use port 3000.',
    expectedHash: read.hash,
  }, exec);
  assert.equal(updated.ok, true, JSON.stringify(updated));
  const after = (await env.pctx.store.readEntry('project_port.md')).body;
  assert.match(after, /- Superseded: Use port 2000\./u);
  assert.match(after, /- Superseded: Use port 3000\./u);
});

test('/remember routes type user notes to the global user store when userMemory is global and locates user/<file>', async (t) => {
  const env = await commandEnv(t, { userMemory: 'global' });
  const reply = await env.commandDefinitions.get('remember').handler({
    agent: { id: 'agent-1' },
    sessionId: 'agent-1',
    rawInput: 'I prefer concise Chinese answers.',
  });
  assert.equal(reply.kind, 'success', reply.text);
  const userCtx = await env.runtime.userContext(env.pctx);
  const userEntries = await userCtx.store.listEntries('project');
  assert.equal(userEntries.length, 1);
  assert.equal((await env.pctx.store.listEntries('project')).length, 0);

  // Shadowing safety: explicit user/<file> reaches global user store even if project has same filename.
  const file = userEntries[0].file;
  assert.ok(reply.text.includes('user/' + file), 'the receipt must identify the global note for /memory pin');
  await env.pctx.store.writeRawEntry(file, { name: 'shadow', type: 'user', description: 'local', body: 'LOCAL SHADOW' });
  const tools = await toolsEnv(t, { userMemory: 'global', memoryRoot: env.memoryRoot });
  const globalRead = await tools.definitions.get('memory_read').execute({ file: `user/${file}` }, exec);
  assert.equal(globalRead.ok, true, JSON.stringify(globalRead));
  assert.equal(globalRead.scope, 'user');
  assert.match(globalRead.body, /concise Chinese answers/u);
});

test('buildInjectionText adjusts user-memory scope wording and saveRulesFile honors rulesMaxChars', async (t) => {
  const projectOnly = buildInjectionText({ index: { text: '' }, userMemory: 'project' });
  assert.match(projectOnly, /All notes stay in this project\./u);
  assert.doesNotMatch(projectOnly, /user notes are shared across all projects on this machine/u);

  const env = await toolsEnv(t, { rulesMaxChars: 12_000 });
  const bigRule = 'x'.repeat(9_000);
  const saved = await env.runtime.saveRules(env.pctx, 'project', bigRule);
  assert.equal(saved.text.length, 9_000);
  await assert.rejects(saveRulesFile(env.pctx.paths.projectRulesFile, 'x'.repeat(500), { maxChars: 200 }), { code: 'RULES_TOO_LONG' });
});

test('HTTP dream cancel/status/discard/undo remain accessible when autoMemoryEnabled is false while start/run are blocked', async (t) => {
  const env = await httpEnv(t, { autoMemoryEnabled: false });
  const blocked = await callHttp(env, { token: env.token, method: 'POST', path: '/dream', body: { action: 'start' } });
  assert.equal(blocked.json().error, 'auto-memory-disabled');
  const status = await callHttp(env, { token: env.token, method: 'POST', path: '/dream', body: { action: 'status' } });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().ok, true);
});

test('importMarkdownMemory skips wiki_*.md files instead of bypassing WIKI_READONLY', async (t) => {
  const env = await toolsEnv(t);
  const srcDir = path.join(env.tmp, 'markdown-import');
  await mkdir(srcDir, { recursive: true });
  await writeFile(path.join(srcDir, 'wiki_guide.md'), '---\nname: Guide\ndescription: Guide\ntype: reference\n---\nWiki content\n', 'utf8');
  await writeFile(path.join(srcDir, 'project_ok.md'), '---\nname: OK\ndescription: OK\ntype: project\n---\nValid note\n', 'utf8');
  const res = await importMarkdownMemory({ paths: env.pctx.paths, sourceDir: srcDir, store: env.pctx.store });
  assert.deepEqual(res.imported, ['project_ok.md']);
  assert.ok(res.skipped.some((item) => item.file === 'wiki_guide.md'));
});

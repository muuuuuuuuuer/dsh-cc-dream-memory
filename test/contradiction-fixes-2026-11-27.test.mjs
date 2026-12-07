/**
 * Regression tests for verified cross-module design contradictions fixed on 2026-11-27.
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { buildInjectionText } from '../src/inject.js';
import { importClaudeMemory } from '../src/import-export.js';
import { saveRulesFile } from '../src/rules.js';
import { registerScheduler } from '../src/scheduler.js';
import { readLedger } from '../src/verification-ledger.js';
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
  await env.pctx.store.writeRawEntry(file, { name: 'shadow', type: 'user', description: 'local', body: 'LOCAL SHADOW' });
  const tools = await toolsEnv(t, { userMemory: 'global', memoryRoot: env.memoryRoot });
  const globalRead = await tools.definitions.get('memory_read').execute({ file: `user/${file}` }, exec);
  assert.equal(globalRead.ok, true, JSON.stringify(globalRead));
  assert.equal(globalRead.scope, 'user');
  assert.match(globalRead.body, /concise Chinese answers/u);
});

test('own-memory subagents cannot invoke /memory dream or /memory undo against shared project state', async (t) => {
  const env = await commandEnv(t, { subagentMemory: 'own' });
  const child = {
    id: 'sub-1',
    session: { header: { id: 'sub-1', cwd: env.workspaceDir, parentSession: 'parent-1', agentPreset: 'reviewer' } },
  };
  const dreamRes = await env.invokeMemory('dream status', child);
  assert.equal(dreamRes.kind, 'error');
  assert.match(dreamRes.text, /subagent-dream-disallowed/u);
  const undoRes = await env.invokeMemory('undo', child);
  assert.equal(undoRes.kind, 'error');
  assert.match(undoRes.text, /subagent-dream-disallowed/u);
});

test('deleting a note clears both wikiCorrections and its verification ledger entry', async (t) => {
  const env = await toolsEnv(t);
  const saved = await env.definitions.get('memory_save').execute({
    name: 'release',
    type: 'project',
    description: 'Release',
    content: 'Use pnpm release.',
  }, exec);
  await env.pctx.state.noteCorrected(saved.file, { confirmed: true });
  const { recordVerification } = await import('../src/verification-ledger.js');
  await recordVerification({
    store: env.pctx.store,
    file: saved.file,
    name: 'release',
    description: 'Release',
    body: 'Use pnpm release.',
    source: 'user-citation',
  });
  assert.ok(env.pctx.state.snapshot().wikiCorrections[saved.file]);
  assert.ok((await readLedger(env.pctx.store, 'project')).entries[saved.file]);

  const del = await env.definitions.get('memory_update').execute({ file: saved.file, delete: true }, exec);
  assert.equal(del.ok, true);
  await env.pctx.state.read();
  assert.equal(env.pctx.state.snapshot().wikiCorrections[saved.file], undefined);
  assert.equal((await readLedger(env.pctx.store, 'project')).entries[saved.file], undefined);
});

test('auto-extract schedules a continuation after the write cap, even with Dream off', async (t) => {
  const env = await toolsEnv(t, { autoExtract: true, autoExtractEveryTurns: 1, autoExtractIdleMs: 50, autoExtractMaxItems: 1, autoDreamEnabled: false });
  let calls = 0;
  env.host.services.llm.stream = () => {
    calls += 1;
    if (calls === 1) {
      return streamOf([
        { type: 'block-end', block: { type: 'tool-call', id: 'c1', name: 'memory_save', arguments: { name: 'first', type: 'project', description: 'First', content: 'First durable fact.', citations: [{ seq: 5, quote: 'First durable fact.' }] } } },
        { type: 'block-end', block: { type: 'tool-call', id: 'c2', name: 'memory_save', arguments: { name: 'second', type: 'project', description: 'Second', content: 'Second durable fact.', citations: [{ seq: 5, quote: 'Second durable fact.' }] } } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    if (calls === 2) {
      return streamOf([
        { type: 'block-end', block: { type: 'tool-call', id: 'c3', name: 'memory_save', arguments: { name: 'second', type: 'project', description: 'Second', content: 'Second durable fact.', citations: [{ seq: 5, quote: 'Second durable fact.' }] } } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    return streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]);
  };
  env.host.services.sessionQuery = {
    filterSessions: async () => [],
    readSession: async (id) => ({
      session: { id, cwd: env.workspaceDir },
      events: [{ seq: 5, type: 'user/message', time: Date.now(), data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'First durable fact. Second durable fact.' }] } } }],
    }),
  };
  const dispose = registerScheduler(env.host, env.runtime);
  t.after(() => dispose?.());
  env.host.emit('session/event', { id: 's1', header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: Date.now() });
  await waitFor(() => env.pctx.state.snapshot().extractSeqs.s1 === 5);
  assert.equal(calls, 3);
  assert.deepEqual((await env.pctx.store.listEntries()).map(({ name }) => name).sort(), ['first', 'second']);
  assert.equal(env.pctx.state.snapshot().extractIncomplete.s1, undefined);
});

test('buildInjectionText adjusts user-memory scope wording and saveRulesFile honors rulesMaxChars', async (t) => {
  const projectOnly = buildInjectionText({ index: { text: '' }, userMemory: 'project' });
  assert.match(projectOnly, /Stored with this project\./u);
  assert.doesNotMatch(projectOnly, /user notes are shared across all projects on this machine/u);

  const subagentOnly = buildInjectionText({ index: { text: '' }, agentMemory: true });
  assert.match(subagentOnly, /Private to this subagent\./u);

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

test('importClaudeMemory skips wiki_*.md files instead of bypassing WIKI_READONLY', async (t) => {
  const env = await toolsEnv(t);
  const srcDir = path.join(env.tmp, 'claude-import');
  await mkdir(srcDir, { recursive: true });
  await writeFile(path.join(srcDir, 'wiki_guide.md'), '---\nname: Guide\ndescription: Guide\ntype: reference\n---\nWiki content\n', 'utf8');
  await writeFile(path.join(srcDir, 'project_ok.md'), '---\nname: OK\ndescription: OK\ntype: project\n---\nValid note\n', 'utf8');
  const res = await importClaudeMemory({ paths: env.pctx.paths, sourceDir: srcDir, store: env.pctx.store });
  assert.deepEqual(res.imported, ['project_ok.md']);
  assert.ok(res.skipped.some((item) => item.file === 'wiki_guide.md'));
});

test('scheduler resumes a paused automatic Dream checkpoint instead of deadlocking forever', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: true, autoExtract: false, minHours: 0, minSessions: 1, scanThrottleMs: 1000 });
  const runId = '2026-11-27T01-00-00-abc123';
  const runDir = path.join(env.pctx.paths.dreamsDir, runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, 'manifest.json'), JSON.stringify({
    kind: 'dream', mode: 'v2', formatVersion: 2, runId, trigger: 'auto', status: 'paused', error: 'subagent-error',
  }), 'utf8');
  await writeFile(path.join(runDir, 'checkpoint.json'), JSON.stringify({
    version: 2, capturedAt: Date.now(), sessionIds: ['s1'], ranges: [{ id: 's1', lastSeq: 1, fingerprint: 'fp', readSeq: null }],
    work: [], bases: [], draft: { index: '', pages: [] }, evidence: [],
  }), 'utf8');
  const calls = [];
  env.runtime.startDream = async (_pctx, opts) => {
    calls.push(opts);
    return { ok: true, started: true, runId: opts.runId, done: Promise.resolve({ ok: true, ready: true }) };
  };
  const dispose = registerScheduler(env.host, env.runtime);
  t.after(() => dispose?.());
  env.host.emit('session/event', { id: 's1', header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: Date.now() });
  await waitFor(() => calls.length === 1);
  assert.equal(calls[0].resume, true);
  assert.equal(calls[0].runId, runId);
});

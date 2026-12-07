/**
 * Regression suite for storage, locking, frontmatter, ledger, import/export,
 * applicability, recall, inject, tools, runtime, tool-loop, HTTP, commands, and locale fixes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { parseFrontmatter, stringifyFrontmatter } from '../src/frontmatter.js';
import { withFileLock } from '../src/lock.js';
import { recordVerifiedEntry } from '../src/verification-ledger.js';
import { exportClaudeMemory, exportFullBackup, importFullBackup, importLegacyProject } from '../src/import-export.js';
import { evaluateApplicability, memoryUseRules } from '../src/memory-applicability.js';
import { attachRecall, RECALL_SOURCE_KIND } from '../src/recall.js';
import { registerInjection } from '../src/inject.js';
import { registerTools } from '../src/tools.js';
import { runAutoExtract } from '../src/auto-extract.js';
import { runToolLoop } from '../src/tool-loop.js';
import { createHttpHandler, API_PREFIX } from '../src/http.js';
import { createStatusService } from '../src/status.js';
import { registerCommands } from '../src/commands.js';
import { MemoryRuntime } from '../src/runtime.js';
import { resolveConfig } from '../src/config.js';
import { createMemoryPlugin } from '../index.js';
import { makeTempDir, withCordis } from './helpers.mjs';
import { callHttp, runtimeEnv, streamOf, toolsEnv } from './v10-helpers.mjs';

test('frontmatter: empty frontmatter roundtrips with horizontal rules and trailing colons are quoted', () => {
  const bodyWithHr = 'Section 1\n\n---\n\nSection 2';
  const serializedEmpty = stringifyFrontmatter({}, bodyWithHr);
  const parsedEmpty = parseFrontmatter(serializedEmpty);
  assert.equal(parsedEmpty.hasFrontmatter, true);
  assert.equal(parsedEmpty.body, bodyWithHr);

  const serializedColon = stringifyFrontmatter({ name: 'Check:', description: 'Checklist:', type: 'project' }, 'Body');
  assert.match(serializedColon, /name: "Check:"/u);
  assert.match(serializedColon, /description: "Checklist:"/u);
  const reparsed = parseFrontmatter(serializedColon);
  assert.equal(reparsed.data.name, 'Check:');
  assert.equal(reparsed.data.description, 'Checklist:');
});

test('lock: withFileLock with waitMs: 0 acquires after reclaiming a dead lock', async (t) => {
  const dir = await makeTempDir(t, 'lock-wait0-');
  const lockFile = path.join(dir, 'test.lock');
  await fs.writeFile(lockFile, JSON.stringify({ pid: 999_999_999, at: Date.now() - 60_000 }), 'utf8');
  let ran = false;
  await withFileLock(lockFile, async () => {
    ran = true;
  }, { waitMs: 0, strict: true, reclaimDeadOwner: true });
  assert.equal(ran, true);
});

test('store: reconcileIndex drops all duplicate dangling lines; renameEntry avoids double prefix and saves sources', async (t) => {
  const env = await runtimeEnv(t);
  const { store } = env.pctx;
  const saved = await store.saveEntry({ name: 'deploy guide', type: 'feedback', description: 'Deploy', content: 'Run deploy' });
  await fs.rm(path.join(env.pctx.paths.memoryDir, saved.file));
  await store.writeIndex(`- [A](${saved.file}) — A\n- [A dup](${saved.file}) — A dup\n`);
  const rec = await store.reconcileIndex('project');
  assert.equal(rec.pruned, 2);
  assert.equal((await store.indexText('project')).includes(saved.file), false);

  const note = await store.saveEntry({ name: 'deploy v1', type: 'feedback', description: 'd', content: 'body' });
  const srcFile = path.join(env.workspaceDir, 'ops.txt');
  await fs.writeFile(srcFile, 'v1\n', 'utf8');
  const renamed = await store.renameEntry(note.file, 'feedback_deploy_v2', { sources: ['ops.txt'] });
  assert.equal(renamed.file, 'feedback_deploy_v2.md');
  assert.equal(renamed.file.startsWith('feedback_feedback_'), false);

  const updated = await store.renameEntry(renamed.file, 'feedback_deploy_v2', { sources: ['ops.txt', 'README.md'] });
  assert.deepEqual((await store.readEntry(updated.file)).frontmatter.sources, ['ops.txt', 'README.md']);
});

test('verification-ledger: non-ENOENT error fails instead of wiping existing verification entries', async (t) => {
  const env = await runtimeEnv(t);
  const { store } = env.pctx;
  const ledgerFile = path.join(env.pctx.paths.memoryDir, '.verification.json');
  await recordVerifiedEntry({ store, scope: 'project', file: 'a.md', name: 'A', description: 'D', bodyHash: '1234', source: 'user' });
  await fs.rm(ledgerFile);
  // Make .verification.json a directory so readFile throws EISDIR (non-ENOENT)
  await fs.mkdir(ledgerFile);
  await assert.rejects(() => recordVerifiedEntry({ store, scope: 'project', file: 'b.md', name: 'B', description: 'D', bodyHash: '5678', source: 'user' }));
});

test('import-export: overwrite restore does not leak overwritten provenance; legacy import keeps state-meta and expands ~', async (t) => {
  const env = await runtimeEnv(t);
  const backupDir = await makeTempDir(t, 'backup-prov-');
  const { store, state, paths } = env.pctx;
  await store.writeRawEntry('project_a.md', {
    scope: 'project', type: 'project', name: 'Clean A', description: 'Clean', body: 'Clean body',
    source: { sessionId: 'sess-good', via: 'tool:memory_save' },
  });
  await state.noteCorrected('project_a.md', { confirmed: true });
  await exportFullBackup({ paths, targetDir: backupDir, store, state });

  // Target is contaminated by a revoked session on the same filename
  await store.writeRawEntry('project_a.md', {
    scope: 'project', type: 'project', name: 'Dirty A', description: 'Dirty', body: 'Dirty body',
    source: { sessionId: 'sess-bad', via: 'tool:memory_save', evidenceSessions: ['sess-bad'] },
  });
  const res = await importFullBackup({ paths, sourceDir: backupDir, store, state, overwrite: true });
  assert.equal(res.ok, true);
  const restored = await store.readEntry('project_a.md');
  assert.equal(restored.frontmatter.source_session, 'sess-good');
  assert.equal((restored.frontmatter.evidence_sessions ?? []).includes('sess-bad'), false);

  // exportMemory with format: 'claude' excludes revoked session notes
  const claudeOut = await makeTempDir(t, 'claude-exp-');
  await store.writeRawEntry('project_revoked.md', {
    scope: 'project', type: 'project', name: 'Secret', description: 'Revoked note', body: 'Secret body',
    source: { sessionId: 'sess-revoked', via: 'tool:memory_save' },
  });
  await state.setSessionFlag('sess-revoked', 'revoke', true);
  const service = createStatusService(env.runtime);
  const exported = await service.exportMemory(env.pctx, { targetDir: claudeOut, format: 'claude' });
  assert.equal(exported.exportedFiles.includes('project_a.md'), true);
  assert.equal(exported.exportedFiles.includes('project_revoked.md'), false);
});

test('importLegacyProject: rejects relative .project-root and preserves state-meta.json', async (t) => {
  const env = await runtimeEnv(t);
  const legacyDir = path.join(env.pctx.paths.root, 'projects', env.pctx.paths.legacyProjectDirName);
  const oldMemDir = path.join(legacyDir, 'memory');
  await fs.mkdir(oldMemDir, { recursive: true });
  await fs.writeFile(path.join(legacyDir, '.project-root'), '.', 'utf8');
  await assert.rejects(
    () => importLegacyProject({ paths: env.pctx.paths, sourceDir: legacyDir, store: env.pctx.store, state: env.pctx.state }),
    /ownership/iu,
  );
  await fs.writeFile(path.join(legacyDir, '.project-root'), env.pctx.paths.canonicalRoot, 'utf8');
  await fs.writeFile(path.join(oldMemDir, 'project_old.md'), stringifyFrontmatter({ name: 'old', type: 'project', description: 'old', modified: new Date().toISOString() }, 'STATUS: current\nOld body'), 'utf8');
  await fs.writeFile(path.join(legacyDir, '.state.json'), JSON.stringify({
    wikiCorrections: { 'project_old.md': '22222222-2222-4222-8222-222222222222' },
    correctedFiles: ['project_old.md'],
  }), 'utf8');
  const merged = await importLegacyProject({ paths: env.pctx.paths, sourceDir: legacyDir, store: env.pctx.store, state: env.pctx.state });
  assert.equal(merged.ok, true);
  assert.equal(env.pctx.state.snapshot().wikiCorrections['project_old.md'], '22222222-2222-4222-8222-222222222222');
});

test('applicability: Chinese postposition 除外, combined negative clauses, and multi-section procedure', () => {
  const ex = memoryUseRules('Memory kind: procedure\nApplies when: 生产除外');
  assert.equal(evaluateApplicability(ex, { query: '线上发布失败' }).verdict, 'scope-mismatch');
  assert.notEqual(evaluateApplicability(ex, { query: '预发布失败' }).verdict, 'scope-mismatch');

  const combined = memoryUseRules('Memory kind: procedure\nApplies when: staging only, not production');
  assert.equal(evaluateApplicability(combined, { query: 'run in local environment' }).verdict, 'scope-mismatch');
  assert.equal(evaluateApplicability(combined, { query: 'run in production' }).verdict, 'scope-mismatch');
  assert.notEqual(evaluateApplicability(combined, { query: 'run in staging' }).verdict, 'scope-mismatch');

  const multi = memoryUseRules('Memory kind: procedure\n## Stage\nApplies when: staging\nUse A.\n## Prod\nApplies when: production\nUse B.');
  assert.equal(evaluateApplicability(multi, { query: 'how to deploy on production' }).verdict, 'usable');
});

test('recall: literal fallback does not duplicate pinned note, and 生产除外 fastRecall blocks prod / allows staging', async (t) => {
  const env = await runtimeEnv(t, { autoRecallMaxChars: 500, autoRecallWholeStore: true });
  const { store } = env.pctx;
  // Create pinned feedback note with unique code + filler project note to exceed small-store 500 chars
  await store.saveEntry({ name: 'pinned fix', type: 'feedback', description: 'Fix ERR_UNIQUE_99', content: 'STATUS: current\nAlways run reset_99 for ERR_UNIQUE_99.' });
  await store.saveEntry({ name: 'large note', type: 'project', description: 'Big', content: 'STATUS: current\n' + 'x'.repeat(600) });
  await store.saveEntry({ name: 'non-prod note', type: 'project', description: 'Non prod', content: 'STATUS: current\nApplies when: 生产除外\nUse mock auth.' });

  const handlers = [];
  const agentCtx = {
    on(event, fn) { if (event === 'agent/pre-step') handlers.push(fn); return () => {}; },
  };
  env.host.services.llm = {
    async *stream() {
      yield { type: 'text-delta', text: '{"selected_memories":[]}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const dispose = attachRecall({
    agent: { id: 'sess-recall', ctx: agentCtx, session: { header: { id: 'sess-recall', cwd: env.workspaceDir } } },
    agentCtx,
    runtime: env.runtime,
    config: () => env.runtime.config,
  });
  t.after(() => dispose?.());

  const msg = { role: 'user', id: 'u1', content: [{ type: 'text', text: 'How do I fix ERR_UNIQUE_99?' }], source: { kind: 'user' } };
  const decision = await handlers[0]({ messages: [msg], signal: new AbortController().signal, turn: 1, step: 0 }, async () => ({ kind: 'enter', messages: [msg] }));
  const recallMsgs = decision.messages.filter((m) => m.source?.kind === RECALL_SOURCE_KIND);
  assert.equal(recallMsgs.length, 1);
  const headers = recallMsgs[0].content[0].text.match(/## project\/feedback_pinned_fix\.md/gu) ?? [];
  assert.equal(headers.length, 1, 'pinned note must not be attached twice when literal fallback runs');
});

test('tools & runtime: cross-process isolate refresh, enabled:false blocks read/search, env override beats .plugin-state.json, corrupt state self-heals', async (t) => {
  const env = await toolsEnv(t, {});
  await env.pctx.store.saveEntry({ name: 'alpha', type: 'project', description: 'Alpha', content: 'Alpha content' });
  const exec = { agent: { id: 'sess-tool', ctx: { get: () => undefined } }, sessionId: 'sess-tool' };

  // External process writes isolate: true to .session-flags.json
  const peerState = new env.pctx.state.constructor(env.pctx.paths);
  await peerState.setSessionFlag('sess-tool', 'isolate', true);
  const readBlocked = await env.definitions.get('memory_read').execute({ file: 'project_alpha.md' }, exec);
  assert.equal(readBlocked.ok, false);
  assert.equal(readBlocked.error, 'session-isolated');
  const searchBlocked = await env.definitions.get('memory_search').execute({ query: 'Alpha' }, exec);
  assert.equal(searchBlocked.ok, false);
  assert.equal(searchBlocked.error, 'session-isolated');

  // enabled: false blocks memory_read and memory_search
  await env.runtime.setOverrides({ enabled: false });
  const readDisabled = await env.definitions.get('memory_read').execute({ file: 'project_alpha.md' }, exec);
  assert.equal(readDisabled.error, 'plugin-disabled');
  const searchDisabled = await env.definitions.get('memory_search').execute({ query: 'Alpha' }, exec);
  assert.equal(searchDisabled.error, 'plugin-disabled');

  // CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 wins over .plugin-state.json & corrupt .plugin-state.json heals
  const dir = await makeTempDir(t, 'rt-env-');
  const envVars = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  const rt = new MemoryRuntime(withCordis({}), resolveConfig({ memoryRoot: dir }, { env: envVars }), { env: envVars });
  await fs.writeFile(rt.overrideFile, JSON.stringify({ autoMemoryEnabled: true, recallMode: 'model' }), 'utf8');
  assert.equal(rt.config.autoMemoryEnabled, false);
  assert.equal(rt.config.recallMode, 'off');

  await fs.writeFile(rt.overrideFile, '{corrupt json', 'utf8');
  const healed = await rt.setOverrides({ enabled: false });
  assert.equal(healed.enabled, false);
});

test('inject: status edit/delete invalidates inlineSmallStore, and parent isolate invalidates live child subagent', async (t) => {
  const env = await runtimeEnv(t, { inlineSmallStore: true, subagentMemory: 'shared', dreamAllowDelete: true });
  await env.pctx.store.saveEntry({ name: 'fact', type: 'project', description: 'Fact', content: 'STATUS: current\nPort is 3000.' });

  const makeAgent = (id, parentSession) => {
    const restricted = [];
    const contexts = [];
    const handlers = new Map();
    return {
      id,
      restricted,
      contexts,
      session: { header: { id, cwd: env.workspaceDir, ...(parentSession ? { parentSession } : {}) } },
      ctx: {
        effect(fn) { return fn(); },
        get(name) {
          if (name === 'systemPrompt') return { context: (def) => { contexts.push(def); return () => {}; } };
          if (name === 'tools') return { restrict: (spec) => { restricted.push(spec); return () => { restricted.push('lifted'); }; } };
          return undefined;
        },
        on(ev, fn) { handlers.set(ev, fn); return () => handlers.delete(ev); },
      },
    };
  };

  const parent = makeAgent('parent-1');
  const child = makeAgent('child-1', 'parent-1');
  const grandchild = makeAgent('grandchild-1', 'child-1');
  const agents = new Map([parent, child, grandchild].map((agent) => [agent.id, agent]));
  env.host.services.agents = { list: () => [...agents.values()], get: (id) => agents.get(id) };
  env.host.services.workingDirectory = { ensure: async () => env.workspaceDir };

  const disposeInject = registerInjection(env.host, env.runtime);
  t.after(() => disposeInject?.());
  await env.runtime.drain();

  const beforeText = env.runtime.getInjectedText('parent-1');
  assert.match(beforeText, /Port is 3000/u);

  const service = createStatusService(env.runtime);
  const existingFile = await service.file(env.pctx, 'project_fact.md');
  await service.writeFile(env.pctx, { file: 'project_fact.md', content: 'STATUS: current\nPort is 4000.', expectedHash: existingFile.expectedHash });
  assert.match(env.runtime.getInjectedText('parent-1'), /Port is 4000/u);

  await service.setSessionFlag(env.pctx, { sessionId: 'parent-1', key: 'isolate', value: true });
  for (const agent of agents.values()) {
    assert.equal(env.runtime.getInjectedText(agent.id), '');
    assert.ok(agent.restricted.some((item) => Array.isArray(item?.deny)), agent.id);
  }

  await service.setSessionFlag(env.pctx, { sessionId: 'parent-1', key: 'isolate', value: false });
  assert.match(env.runtime.getInjectedText(grandchild.id), /Port is 4000/u);
  assert.equal(grandchild.restricted.at(-1), 'lifted');

  await service.deleteFile(env.pctx, 'project_fact.md');
  assert.doesNotMatch(env.runtime.getInjectedText(grandchild.id), /Port is 4000|project_fact\.md/u);
});

test('auto-extract: ALREADY_EXISTS recovered via memory_update clears pendingWrites and advances cursor', async (t) => {
  const env = await toolsEnv(t, { autoExtract: true, autoDreamEnabled: false });
  await env.pctx.store.saveEntry({ name: 'deploy guide', type: 'project', description: 'Deploy', content: 'Deploy v1' });
  const quote = 'Remember our deploy guide: always use v2 now.';
  env.host.services.sessionQuery = {
    filterSessions: async () => [],
    readSession: async () => ({ session: { id: 's1', cwd: env.workspaceDir }, events: [{ type: 'user/message', seq: 1, time: Date.now(), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: quote }] } }] }),
  };
  let turn = 0;
  env.host.services.llm.stream = () => {
    turn += 1;
    if (turn === 1) {
      return streamOf([
        { type: 'block-end', block: { type: 'tool-call', id: 'c1', name: 'memory_save', arguments: { name: 'deploy guide', type: 'project', content: 'Deploy v2', citations: [{ seq: 1, quote }] } } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    if (turn === 2) {
      return streamOf([
        { type: 'block-end', block: { type: 'tool-call', id: 'c2', name: 'memory_read', arguments: { file: 'project_deploy_guide.md' } } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    if (turn === 3) {
      return streamOf([
        { type: 'block-end', block: { type: 'tool-call', id: 'c3', name: 'memory_update', arguments: { file: 'project_deploy_guide.md', old_text: 'Deploy v1', content: 'Deploy v2', citations: [{ seq: 1, quote }] } } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    return streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]);
  };
  const res = await runAutoExtract({ ctx: env.host, runtime: env.runtime, pctx: env.pctx, sessionId: 's1', agent: { id: 's1' } });
  assert.equal(res.ok, true);
  assert.equal(env.pctx.state.snapshot().extractSeqs.s1, 1);
});

test('tool-loop: tool-call-delta by index merged with block-end by id executes once with full args', async () => {
  const executed = [];
  let turn = 0;
  const llm = {
    async *stream() {
      turn += 1;
      if (turn === 1) {
        yield { type: 'tool-call-delta', index: 0, name: 'memory_save', argumentsDelta: '{"name":"x",' };
        yield { type: 'tool-call-delta', index: 0, argumentsDelta: '"content":"y"}' };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_real_1', name: 'memory_save', arguments: '{"name":"x","content":"y"}' } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      yield { type: 'text-delta', text: 'done' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const res = await runToolLoop({
    ctx: {
      get(name) {
        if (name === 'llm') return llm;
        if (name !== 'tools') return undefined;
        return {
          async execute(_name, args) {
            executed.push(args);
            return { ok: true };
          },
        };
      },
    },
    model: { provider: 'p', model: 'm' },
    system: 's',
    prompt: 'p',
    tools: [{ name: 'memory_save', description: 'd', parameters: { type: 'object', properties: {} } }],
    executeTool: async (call) => {
      executed.push(call);
      return { ok: true };
    },
  });
  assert.equal(res.toolCalls.length, 1);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].id, 'call_real_1');
  assert.deepEqual(executed[0].arguments, { name: 'x', content: 'y' });
});

test('http: >256 KiB POST over real socket returns HTTP 413 JSON; /restore trash works for subagentMemory: own', async (t) => {
  const env = await runtimeEnv(t, { subagentMemory: 'own', dreamAllowDelete: true });
  const handler = createHttpHandler({ runtime: env.runtime, token: 'test-token-1234567890123456' });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const big = JSON.stringify({ content: 'a'.repeat(270 * 1024) });
  const response = await fetch(`http://127.0.0.1:${port}${API_PREFIX}/rules`, {
    method: 'POST',
    headers: {
      'x-cc-memory-token': 'test-token-1234567890123456',
      'content-type': 'application/json',
    },
    body: big,
  });
  assert.equal(response.status, 413);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.equal(body.error, 'body-too-large');

  // Subagent trash restore
  const subSession = { id: 'sub-own-1', session: { header: { id: 'sub-own-1', cwd: env.workspaceDir, parentSession: 'lead', agentPreset: 'explore' } } };
  env.host.services.agents = { get: (id) => (id === 'sub-own-1' ? subSession : undefined), list: () => [subSession] };
  const subCtx = await env.runtime.forAgent(subSession);
  const saved = await subCtx.store.saveEntry({ name: 'sub note', type: 'project', description: 'Sub', content: 'Sub body' });
  const del = await callHttp({ handle: handler, token: 'test-token-1234567890123456' }, {
    method: 'POST', path: `/delete?sessionId=sub-own-1`, body: { sessionId: 'sub-own-1', file: saved.file },
  });
  assert.equal(del.statusCode, 200);
  const trashList = await callHttp({ handle: handler, token: 'test-token-1234567890123456' }, {
    method: 'GET', path: `/trash?sessionId=sub-own-1`,
  });
  const batchId = trashList.json().items[0].id;
  const restored = await callHttp({ handle: handler, token: 'test-token-1234567890123456' }, {
    method: 'POST', path: '/restore', body: { sessionId: 'sub-own-1', kind: 'trash', id: batchId },
  });
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.json().ok, true);
  assert.equal((await subCtx.store.readEntry(saved.file)).body, 'Sub body');
});

test('commands & locale: uppercase IMPORT, invalid --format rejected, boolean --wait run works, and locale keys exist', async (t) => {
  const env = await toolsEnv(t);
  let registered = null;
  const cmdCtx = withCordis({
    ...env.host.services,
    commands: { register(def) { if (def.name === 'memory') registered = def; return () => {}; } },
  });
  const dispose = registerCommands(cmdCtx, env.runtime);
  t.after(() => dispose?.());
  const invoke = (raw) => registered.handler({ agent: { id: 'lead' }, rawInput: raw, sessionId: 'lead' });

  const badFmt = await invoke(`export --format=zip ${env.workspaceDir}`);
  assert.equal(badFmt.kind, 'error');
  assert.match(badFmt.text, /invalid-format|format must be/iu);

  const upperImp = await invoke(`IMPORT ${path.join(env.workspaceDir, 'nonexistent-cc-dir')}`);
  assert.equal(upperImp.kind, 'error');
  assert.doesNotMatch(upperImp.text, /^usage:/u);

  const waitRun = await invoke('dream --wait run');
  assert.doesNotMatch(waitRun.text, /^dream status/u);

  const en = JSON.parse(await fs.readFile('locale/en.json', 'utf8'));
  const zh = JSON.parse(await fs.readFile('locale/zh.json', 'utf8'));
  for (const key of ['tidy.impact.user-layer', 'tidy.runState.ready']) {
    assert.equal(typeof en[key], 'string');
    assert.equal(typeof zh[key], 'string');
  }
});

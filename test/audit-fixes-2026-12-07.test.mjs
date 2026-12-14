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

import { exportClaudeMemory, exportFullBackup, importFullBackup } from '../src/import-export.js';
import { evaluateApplicability, memoryUseRules } from '../src/memory-applicability.js';

import { registerInjection } from '../src/inject.js';
import { registerTools } from '../src/tools.js';

import { createHttpHandler, API_PREFIX } from '../src/http.js';
import { createStatusService } from '../src/status.js';
import { registerCommands } from '../src/commands.js';
import { MemoryRuntime } from '../src/runtime.js';
import { createMemoryPlugin } from '../index.js';
import { makeTempDir, withCordis, testConfig } from './helpers.mjs';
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

test('import-export: overwrite restore does not leak overwritten provenance', async (t) => {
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
  await state.setSessionFlag('sess-revoked', 'learn', false);
  const service = createStatusService(env.runtime);
  const exported = await service.exportMemory(env.pctx, { targetDir: claudeOut, format: 'claude' });
  assert.equal(exported.exportedFiles.includes('project_a.md'), true);
  assert.equal(exported.exportedFiles.includes('project_revoked.md'), false);
});

test('applicability is set operations on the use fields; prose is not read for environments', () => {
  const rules = (data, body = '') => memoryUseRules(body, data);
  const verdict = (data, query, body) => evaluateApplicability(rules(data, body), { query }).verdict;
  const staging = { kind: 'procedure', env: ['staging'] };
  const notProd = { kind: 'procedure', not_env: ['production'] };
  // Each row of the table in .planning/structured-use-2026-12-09/plan.md.
  assert.equal(evaluateApplicability(rules(staging), { query: 'staging', current: false }).verdict, 'stale');
  assert.equal(evaluateApplicability(rules(staging), { query: 'staging', sourceChanged: true }).verdict, 'stale');
  assert.equal(verdict(notProd, '线上发布失败'), 'scope-mismatch');
  assert.equal(verdict(staging, 'deploy to production'), 'scope-mismatch');
  assert.equal(verdict({ kind: 'snapshot' }, 'staging'), 'verify-first');
  assert.equal(verdict(staging, 'deploy the release'), 'verify-first');
  assert.equal(verdict(notProd, 'deploy the release'), 'verify-first');
  assert.equal(verdict(staging, '预发布失败'), 'usable');
  assert.equal(verdict(notProd, 'run in staging'), 'usable');
  // A fact carries its declared scope even without a procedure or a command.
  assert.equal(verdict({ env: ['staging'] }, 'deploy the release'), 'verify-first');
  assert.equal(verdict({ env: ['staging'] }, 'deploy to staging'), 'usable');
  assert.equal(verdict({ env: ['staging'] }, 'deploy to production'), 'scope-mismatch');
  // Words in the body no longer decide anything: neither negations nor environments.
  assert.equal(verdict({ kind: 'procedure' }, 'deploy to production', 'Applies when: staging only, not production'), 'usable');
  assert.equal(verdict({ kind: 'procedure', env: ['staging'] }, 'staging', 'Applies when: exit code is non-zero'), 'usable');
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
  const rt = new MemoryRuntime(withCordis({}), testConfig({ memoryRoot: dir }, { env: envVars }), { env: envVars });
  await fs.writeFile(rt.overrideFile, JSON.stringify({ autoMemoryEnabled: true, recallMode: 'model' }), 'utf8');
  assert.equal(rt.config.autoMemoryEnabled, false);
  assert.equal(rt.config.recallMode, 'off');

  await fs.writeFile(rt.overrideFile, '{corrupt json', 'utf8');
  const healed = await rt.setOverrides({ enabled: false });
  assert.equal(healed.enabled, false);
});

test('inject: parent isolate invalidates live child subagents', async (t) => {
  const env = await runtimeEnv(t, { subagentMemory: 'shared' });
  await env.pctx.store.saveEntry({ name: 'fact', type: 'project', description: 'Fact', content: 'Port is 3000.' });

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

  assert.match(env.runtime.getInjectedText('parent-1'), /project_fact\.md/u);

  const service = createStatusService(env.runtime);

  await service.setSessionFlag(env.pctx, { sessionId: 'parent-1', key: 'isolate', value: true });
  for (const agent of agents.values()) {
    assert.equal(env.runtime.getInjectedText(agent.id), '');
    assert.ok(agent.restricted.some((item) => Array.isArray(item?.deny)), agent.id);
  }

  await service.setSessionFlag(env.pctx, { sessionId: 'parent-1', key: 'isolate', value: false });
  assert.match(env.runtime.getInjectedText(grandchild.id), /project_fact\.md/u);
  assert.equal(grandchild.restricted.at(-1), 'lifted');
});

test('http: >256 KiB POST over real socket returns HTTP 413 JSON', async (t) => {
  const env = await runtimeEnv(t);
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

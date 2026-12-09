import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { IMMEDIATE_DREAM, latestDreamTrigger } from '../src/dream-trigger.js';
import { listRunManifests, newRunId, runDirOf, writeRunCheckpoint, writeRunManifest } from '../src/dream-run.js';
import { registerScheduler } from '../src/scheduler.js';
import { evaluateApplicability, memoryUseRules } from '../src/memory-applicability.js';
import { mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const event = (seq, type, data) => ({ seq, type, data, time: 1796240000000 + seq });
const message = (seq, text) => event(seq, 'user/message', { role: 'user', content: [{ type: 'text', text }] });
const call = (seq, command) => event(seq, 'tool/call', { id: String(seq), name: 'shell', arguments: { command } });
const reply = (seq, id, text, exit) => event(seq, 'tool/result', { toolCallId: String(id), content: [{ type: 'text', text: text + '\n[exit code: ' + exit + ']' }] });
const execute = promisify(execFile);

test('Dream detects scoped recoveries and explicit corrections after the review watermark', () => {
  const events = [
    message(1, 'Can you check staging?'),
    call(2, 'heron validate --env staging'), reply(3, 2, 'HERON-503 stale schema', 3),
    call(4, 'heron validate --env prod'), reply(5, 4, 'production passed', 0),
    call(6, 'heron validate --env staging'), reply(7, 6, 'unchanged retry passed', 0),
    call(8, 'heron validate --env staging'), reply(9, 8, 'HERON-503 stale schema', 3),
    call(10, 'heron validate --env staging --refresh-schema'), reply(11, 10, 'staging passed', 0),
    message(12, '谢谢'),
    message(13, 'Correction: the preview lane uses Pine.'),
  ];
  assert.equal(latestDreamTrigger(events.slice(0, 7)), -1);
  assert.equal(latestDreamTrigger(events.slice(0, -1)), 11);
  assert.equal(latestDreamTrigger(events, 11), 13);
  assert.equal(latestDreamTrigger(events, 13), -1);
});

test('structured memory respects scope and currentness, while old notes stay readable', () => {
  const procedure = memoryUseRules('Memory kind: procedure\nApplies when: staging\nVerify with: check the release log');
  assert.equal(evaluateApplicability(procedure, { query: 'How do I recover on prod?' }).verdict, 'scope-mismatch');
  assert.equal(evaluateApplicability(procedure, { query: 'How do I recover in staging?' }).verdict, 'usable');
  assert.equal(evaluateApplicability(procedure).verdict, 'verify-first');
  assert.equal(evaluateApplicability(procedure, { query: 'staging', sourceChanged: true }).verdict, 'stale');
  assert.equal(evaluateApplicability({ ...procedure, kind: 'snapshot' }, { query: 'staging' }).verdict, 'verify-first');
  assert.equal(evaluateApplicability(memoryUseRules('Applies when: staging')).verdict, 'usable');
  assert.equal(memoryUseRules('## History\nMemory kind: snapshot').kind, undefined);
  const component = { ...procedure, appliesWhen: 'staging; component: release-api' };
  assert.equal(evaluateApplicability(component, { query: 'staging; component: worker' }).verdict, 'scope-mismatch');
  assert.equal(evaluateApplicability(component, { query: 'staging' }).verdict, 'verify-first');
  // "non-zero" is an exit code; "non-production" still excludes an environment.
  const exit = (appliesWhen) => evaluateApplicability({ ...procedure, appliesWhen }, { query: 'staging' }).verdict;
  assert.equal(exit('a staging check exits non-zero with HERON-503'), 'usable');
  assert.equal(exit('a non-production check exits non-zero'), 'verify-first');
  // Excluding another environment does not hold back a task in the stated one; other exclusions still do.
  const scoped = { ...procedure, appliesWhen: 'the staging check fails with HERON-503; do not generalize to production or other environments.' };
  assert.equal(evaluateApplicability(scoped, { query: 'staging' }).verdict, 'usable');
  assert.equal(evaluateApplicability(scoped, { query: 'production' }).verdict, 'scope-mismatch');
  assert.equal(evaluateApplicability(scoped).verdict, 'verify-first');
  assert.equal(exit('staging; never during a deploy freeze'), 'verify-first');
});

test('a late recheck can trigger Dream after the repair was already observed', () => {
  const events = [message(0, 'Check four independent commands.')];
  for (const [index, command] of ['alpha', 'bravo', 'charlie', 'delta'].entries()) {
    const start = index * 4 + 1;
    events.push(call(start, command + ' --check'), reply(start + 1, start, 'failed', 1),
      call(start + 2, command + ' --repair'), reply(start + 3, start + 2, 'applied', 0));
  }
  events.push(call(17, 'alpha --check'), reply(18, 17, 'verified', 0));
  assert.equal(latestDreamTrigger(events, 16), 18);
});

test('a success in another working directory does not establish an intervening repair', () => {
  const withDirectory = (seq, command, cwd) => event(seq, 'tool/call', { id: String(seq), name: 'shell', arguments: { command, cwd } });
  const events = [
    message(0, 'Check independent services.'),
    withDirectory(1, 'heron --check', 'app-a'), reply(2, 1, 'failed', 1),
    withDirectory(3, 'heron --repair', 'app-b'), reply(4, 3, 'applied', 0),
    withDirectory(5, 'heron --check', 'app-a'), reply(6, 5, 'passed', 0),
  ];
  assert.equal(latestDreamTrigger(events), -1);
});

test('a recovery launches full Dream at turn end before the regular interval and settles normal coverage', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: true, minSessions: 10, minHours: 24, autoExtract: false });
  await env.runtime.setOverrides({ dreamAnalyzerProvider: 'configured', dreamAnalyzerModel: 'fast', dreamReasoningEffort: 'off' });
  await env.pctx.state.markDreamDone();
  const dialogueAt = env.pctx.state.snapshot().lastDialogueDreamAt;
  const session = { id: 'auto-recovery', header: { id: 'auto-recovery', cwd: env.workspaceDir } };
  const oldRun = newRunId(Date.now() - 60_000);
  const oldDir = runDirOf(env.pctx.paths, oldRun);
  await writeRunManifest(oldDir, { runId: oldRun, trigger: 'auto', status: 'paused' });
  await writeRunCheckpoint(oldDir, { version: 2, capturedAt: 1, sessionIds: [session.id],
    ranges: [{ id: session.id, lastSeq: 3, readSeq: null, fingerprint: 'old', microEvents: [2, 3] }],
    work: [], bases: [], draft: { pages: [], index: '' }, evidence: [] });
  assert.equal((await env.runtime.dreamRun(env.pctx, oldRun)).resumable, false);
  const file = 'check-preview.mjs';
  await writeFile(path.join(env.workspaceDir, file),
    "const valid = process.argv.at(-1) === 'current'; console.log(valid ? 'PREVIEW_OK' : 'PREVIEW_BAD_FORMAT'); process.exitCode = valid ? 0 : 4;\n");
  const runCheck = (value) => execute(process.execPath, [file, '--format', value], { cwd: env.workspaceDir });
  const failed = await runCheck('old').catch((error) => error);
  const passed = await runCheck('current');
  assert.equal(failed.code, 4);
  const events = [
    message(0, 'Preview must use the format documented in the release guide.'),
    message(1, 'Check the preview formatter.'),
    call(2, 'node check-preview.mjs --format old'), reply(3, 2, failed.stdout.trim(), failed.code),
    call(5, 'node check-preview.mjs --format current'), reply(6, 5, passed.stdout.trim(), 0),
  ];
  env.host.services.agents = { get: (id) => id === session.id ? session : undefined };
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header: session.header }],
    readSession: async () => ({ events }),
  };
  let launches = 0;
  env.host.services.subagents = {
    async startActivation(spec) {
      launches += 1;
      assert.deepEqual(spec.agentOptions, { provider: 'configured', model: 'fast', reasoningEffort: 'off' });
      assert.match(spec.prompt[0].text, /background consolidation pass/u);
      assert.match(spec.prompt[0].text, /format documented in the release guide/u);
      assert.doesNotMatch(spec.prompt[0].text, /Future turn must stay outside this run/u);
      assert.match(spec.prompt[0].text, /PREVIEW_BAD_FORMAT/u);
      assert.match(spec.prompt[0].text, /PREVIEW_OK/u);
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await invoke('dream_submit', { changes: [], skipped_sessions: [session.id], done: true });
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, result, dispose: async () => {} };
    },
  };
  t.after(registerScheduler(env.host, env.runtime));
  const end = async (seq) => {
    env.host.emit('session/event', session, event(seq, 'turn/end', {}));
    await env.runtime.drain();
  };
  await end(4);
  assert.equal(launches, 0);
  events.push(message(8, 'Future turn must stay outside this run.'));
  await end(7);
  assert.equal(launches, 1);
  await end(8);
  assert.equal(launches, 1);
  const state = env.pctx.state.snapshot();
  assert.equal(state.dreamProcessedSessions.find(({ id }) => id === session.id)?.seq, 6);
  assert.equal(state.lastDialogueDreamAt, dialogueAt);
  const [run] = await listRunManifests(env.pctx.paths);
  assert.equal(run.manifest.reason, IMMEDIATE_DREAM);
  assert.deepEqual(run.manifest.models, { agent: 'configured/fast', reasoningEffort: 'off' });
});

test('an explicit correction triggers ordinary Dream with related prior sessions and keeps proposals under review', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: true, minSessions: 10, autoExtract: false });
  const sessionId = 'preview-correction';
  const priorId = 'preview-review';
  const parent = { id: sessionId, header: { id: sessionId, cwd: env.workspaceDir } };
  const prior = { id: priorId, header: { id: priorId, cwd: env.workspaceDir } };
  const correction = 'Correction: the staging preview lane uses Pine.';
  const events = [message(1, 'Preview history and exceptions matter.'), message(2, correction)];
  const earlierEvents = [message(1, 'Correction: the staging preview lane used Cherry before the migration.')];
  env.host.services.agents = { get: (id) => id === sessionId ? parent : undefined };
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header: parent.header }, { header: prior.header }],
    readSession: async (id) => ({ events: id === priorId ? earlierEvents : events }),
  };
  await env.pctx.state.ensureSession(priorId);
  let launches = 0;
  env.host.services.subagents = {
    async startActivation(spec) {
      launches += 1;
      assert.match(spec.prompt[0].text, /Preview history and exceptions matter/u);
      assert.match(spec.prompt[0].text, /preview lane uses Pine/u);
      assert.match(spec.prompt[0].text, /preview lane used Cherry before the migration/u);
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        const file = 'project_preview.md';
        const base = { op: 'write', file, description: 'Preview lane uses Pine', type: 'project',
          citations: [{ session_id: sessionId, seq: 2, quote: correction }] };
        const created = await invoke('dream_submit', {
          changes: [{ ...base, body: 'The staging preview lane uses Pine.' }],
          skipped_sessions: [sessionId, priorId], done: true,
        });
        assert.match(created, /^WROTE project_preview\.md/u);
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  t.after(registerScheduler(env.host, env.runtime));
  const end = async (seq) => {
    env.host.emit('session/event', parent, event(seq, 'turn/end', {}));
    await env.runtime.drain();
  };
  await end(3);
  await assert.rejects(env.pctx.store.readEntry('project_preview.md'), { code: 'NOT_FOUND' });
  const state = env.pctx.state.snapshot();
  const [proposal] = state.dreamPending;
  assert.ok(proposal);
  const [group] = proposal.groups;
  assert.deepEqual(state.dreamProcessedSessions, []);
  await end(4);
  assert.equal(launches, 1);
  const applied = await env.runtime.switchDream({ pctx: env.pctx, agent: parent, runId: group.id, confirm: group.files });
  assert.equal(applied.ok, true, applied.error);
  assert.match((await env.pctx.store.readEntry('project_preview.md')).body, /staging preview lane uses Pine/u);
  assert.equal(env.pctx.state.snapshot().dreamProcessedSessions.find(({ id }) => id === sessionId)?.seq, 2);
  await end(5);
  assert.equal(launches, 1);
});

test('Dream detects cross-CLI and same-CLI verified recoveries, and Chinese memory labels stay usable', () => {
  const crossCli = [
    message(1, 'Run tests.'),
    call(2, 'npm test'), reply(3, 2, 'Error: ECONNREFUSED 5432', 1),
    call(4, 'docker compose up -d postgres'), reply(5, 4, 'Container postgres started', 0),
    call(6, 'npm test'), reply(7, 6, 'All tests passed', 0),
  ];
  assert.equal(latestDreamTrigger(crossCli), 7);

  const threeStep = [
    message(1, 'Check staging release.'),
    call(2, 'heron release --env staging --action check'), reply(3, 2, 'Error: HERON-503', 17),
    call(4, 'heron release --env staging --action ops_qm7v2n4r'), reply(5, 4, 'Manifest rebuilt', 0),
    call(6, 'heron release --env staging --action check'), reply(7, 6, 'Release check passed', 0),
  ];
  assert.equal(latestDreamTrigger(threeStep), 7);
  assert.equal(latestDreamTrigger(threeStep, 5), 7);

  const zhBody = [
    '记忆类型: 操作规程',
    '观察与有效动作: 报 HERON-503 时先执行 `heron rebuild --env staging`',
    '适用条件: 预发布',
    '核实方式: 重跑 `heron check --env staging` 确认退出码 0',
  ].join('\n');
  assert.equal(evaluateApplicability(memoryUseRules(zhBody), { query: '线上发布报错' }).verdict, 'scope-mismatch');
  assert.equal(evaluateApplicability(memoryUseRules(zhBody), { query: '预发布报错' }).verdict, 'usable');
});

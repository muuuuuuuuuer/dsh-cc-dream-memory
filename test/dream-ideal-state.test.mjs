import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { commandEnv, mountDreamFixture, toolsEnv } from './v10-helpers.mjs';
import { registerSchedule, scheduleStatus } from '../src/dream-schedule.js';
import { extractPitfallSignals, formatPitfallSignals } from '../src/dream-signals.js';
import { shortVersion, versionMatches } from '../src/dream-workspace.js';
import { createStatusService } from '../src/status.js';
import { memoryHash } from '../src/memory-version.js';

function makeScheduleEnv(t, { config = {}, sessions = new Map() } = {}) {
  return commandEnv(t, config).then(async (env) => {
    const { host, runtime, pctx, invokeMemory } = env;
    const parent = host.dreamParent;
    parent.session.id = parent.id;
    host.services.sessionQuery = {
      filterSessions: async () => [...sessions.values()].map(({ header }) => ({ header })),
      readSession: async (id) => {
        const item = sessions.get(id);
        return item ? { session: item.header, events: item.events } : { events: [] };
      },
    };
    let task = null;
    host.services.schedule = {
      create: async (request) => (task = { ...request, id: 'schedule-ideal', status: 'active', everySeconds: request.timing.every_seconds, scheduledAt: '2026-12-29T00:00:00Z' }),
      view: async () => task ?? { code: 'schedule_not_found' },
      edit: async (request) => {
        if (request.action === 'delete') {
          task = null;
          return { deleted: true };
        }
        if (request.action === 'update' && task) {
          task = { ...task, ...request.patch, everySeconds: request.patch?.timing?.every_seconds ?? task.everySeconds };
          return task;
        }
        return { code: 'schedule_not_found' };
      },
    };
    t.after(registerSchedule(host, runtime));
    let delivery = 0;
    const tick = async () => {
      const id = 'receipt-' + ++delivery;
      task.lastDelivery = { messageId: id, targetSessionId: parent.id };
      host.emit('session/event', parent.session, {
        type: 'user/message',
        data: { id, source: { kind: 'schedule' }, content: task.prompt },
      });
      await runtime.drain();
      return scheduleStatus(runtime, pctx);
    };
    return { ...env, parent, tick, getTask: () => task };
  });
}

function addSession(sessions, id, cwd, texts) {
  const events = texts.map((text, seq) => ({
    seq,
    type: 'user/message',
    time: Date.UTC(2026, 11, 28, 10, seq),
    data: { role: 'user', source: { kind: 'user' }, content: text },
  }));
  const header = { id, cwd, createdAt: Date.UTC(2026, 11, 28, 10, 0), updatedAt: Date.UTC(2026, 11, 28, 10, events.length) };
  sessions.set(id, { header, events });
  return sessions.get(id);
}

test('dreamScheduleEnabled global toggle pauses deliveries without deleting schedules, and /memory dream schedule on defaults to 24h', async (t) => {
  const sessions = new Map();
  const env = await makeScheduleEnv(t, { sessions });
  const { runtime, pctx, parent, invokeMemory, tick, host, getTask } = env;
  addSession(sessions, 's1', env.workspaceDir, ['Run pnpm test before pushing.']);

  const enabled = await invokeMemory('dream schedule on', parent);
  assert.equal(enabled.kind, 'success', enabled.text);
  assert.equal(getTask().everySeconds, 24 * 3600);

  const service = createStatusService(runtime);
  await service.toggle(runtime, { dreamScheduleEnabled: false });
  assert.equal((await scheduleStatus(runtime, pctx)).globallyEnabled, false);
  // Creating or updating while globally paused fails cleanly.
  assert.equal((await invokeMemory('dream schedule 12', parent)).kind, 'error');

  // Delivery while globally paused is swallowed cleanly: 0 runs, 0 failures, binding preserved.
  const pausedStatus = await tick();
  assert.equal(host.dreamStarts.length, 0);
  assert.equal(pausedStatus.active, true);
  assert.equal(pausedStatus.globallyEnabled, false);
  assert.equal(pausedStatus.failures, 0);
  assert.equal(pausedStatus.lastResult, 'schedule-disabled');
  assert.match((await invokeMemory('dream schedule status', parent)).text, /paused globally/i);

  // Turning the global switch back on resumes scheduled Dream without re-binding.
  await service.toggle(runtime, { dreamScheduleEnabled: true });
  const resumedStatus = await tick();
  assert.equal(host.dreamStarts.length, 1);
  assert.equal(resumedStatus.globallyEnabled, true);
  assert.equal(resumedStatus.failures, 0);
});

test('scheduled Dream dual-gate minSessions waits until enough distinct sessions change', async (t) => {
  const sessions = new Map();
  const env = await makeScheduleEnv(t, { sessions });
  const { parent, invokeMemory, tick, host } = env;
  addSession(sessions, 's1', env.workspaceDir, ['First session work.']);

  const res = await invokeMemory('dream schedule 24 --min-sessions=3', parent);
  assert.equal(res.kind, 'success', res.text);
  assert.match(res.text, /min 3 changed sessions/i);

  // 1 changed session < 3 -> skipped cleanly without calling Dream.
  let st = await tick();
  assert.equal(host.dreamStarts.length, 0);
  assert.equal(st.lastResult, 'too-few-sessions');
  assert.equal(st.pendingSessions, 1);
  assert.equal(st.minSessions, 3);
  assert.equal(st.failures, 0);

  // 2 changed sessions < 3 -> still skipped.
  addSession(sessions, 's2', env.workspaceDir, ['Second session work.']);
  st = await tick();
  assert.equal(host.dreamStarts.length, 0);
  assert.equal(st.lastResult, 'too-few-sessions');
  assert.equal(st.pendingSessions, 2);

  // 3 changed sessions -> passes dual gate and executes Dream.
  addSession(sessions, 's3', env.workspaceDir, ['Third session work.']);
  st = await tick();
  assert.equal(host.dreamStarts.length, 1);
  assert.equal(st.pendingSessions, undefined);
  assert.equal(st.failures, 0);

  // Updating only 1 session afterward waits again until 3 sessions change.
  sessions.get('s1').events.push({
    seq: 1, type: 'user/message', time: Date.UTC(2026, 11, 28, 12, 0),
    data: { role: 'user', source: { kind: 'user' }, content: 'Follow-up in s1 only.' },
  });
  st = await tick();
  assert.equal(host.dreamStarts.length, 1);
  assert.equal(st.lastResult, 'too-few-sessions');
  assert.equal(st.pendingSessions, 1);
});

test('shortVersion and versionMatches accept 16-char short hashes, 12+ prefixes, and full SHA-256 while rejecting typos', async (t) => {
  const full = memoryHash('sample note content');
  assert.equal(shortVersion(full).length, 16);
  assert.equal(versionMatches(shortVersion(full), full), true);
  assert.equal(versionMatches(full, full), true);
  assert.equal(versionMatches(full.slice(0, 12), full), true);
  assert.equal(versionMatches(full.slice(0, 11), full), false);
  assert.equal(versionMatches('z'.repeat(16), full), false);
  assert.equal(versionMatches('', full), false);

  const env = await toolsEnv(t, { userMemory: 'project' });
  const { host, runtime, pctx, workspaceDir } = env;
  await pctx.store.writeRawEntry('project_ops.md', { type: 'project', description: 'Ops', body: 'Use make build.' });
  host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 's1', cwd: workspaceDir, createdAt: 1 } }],
    readSession: async () => ({
      session: { id: 's1', cwd: workspaceDir },
      events: [{ seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: 'Switch build to pnpm build.' } }],
    }),
  };
  host.services.subagents.startActivation = async (spec) => {
    const invoke = mountDreamFixture(host, spec);
    const result = (async () => {
      await invoke('dream_read_session', { session_id: 's1' });
      const header = JSON.parse((await invoke('dream_read_note', { file: 'project_ops.md' })).split('\n')[0]);
      assert.equal(header.version.length, 16);
      // 12-char prefix works for edit.
      const r = await invoke('dream_submit', {
        done: true,
        changes: [{
          file: 'project_ops.md',
          op: 'edit',
          version: header.version.slice(0, 12),
          old_text: 'make build.',
          body: 'pnpm build.',
          citations: [{ session_id: 's1', seq: 1, quote: 'Switch build to pnpm build.' }],
        }],
      });
      assert.match(r, /^WROTE project_ops\.md/u);
      return { stopReason: 'completed', output: [], structured: { finished: true } };
    })();
    return { childId: spec.childId, result, async dispose() {} };
  };
  const run = await runtime.dream({ pctx });
  assert.equal(run.ready, true, JSON.stringify(run));
});

test('scheduled Dream gates Wiki tool schema until the project has at least wikiMinNotes durable notes', async (t) => {
  const sessions = new Map();
  const env = await makeScheduleEnv(t, { sessions });
  const { pctx, parent, invokeMemory, tick, host } = env;
  addSession(sessions, 's1', env.workspaceDir, ['CI uses node --test.']);
  await pctx.store.writeRawEntry('project_one.md', { type: 'project', description: 'One', body: 'Fact one.' });
  await pctx.store.writeRawEntry('project_two.md', { type: 'project', description: 'Two', body: 'Fact two.' });

  const captured = [];
  host.services.subagents.startActivation = async (spec) => {
    const tools = new Map();
    const agent = {
      id: spec.childId,
      session: { append() {} },
      ctx: {
        on: () => () => {},
        tools: { restrict() {}, guard() {}, register(def) { tools.set(def.name, def); return () => {}; } },
      },
    };
    host.emit('agent/created', { agent });
    const submitDef = tools.get('dream_submit');
    const itemProps = submitDef.parameters.properties.changes.items.properties;
    let wikiAttempt = '';
    if (!itemProps.type.enum.includes('wiki')) {
      wikiAttempt = await submitDef.execute({
        done: false,
        changes: [{
          file: 'wiki_ci.md', op: 'write', type: 'project', description: 'CI guide',
          body: 'CI uses node --test.', citations: [{ session_id: 's1', seq: 0, quote: 'CI uses node --test.' }],
        }],
      });
    }
    captured.push({
      prompt: spec.prompt[0].text,
      hasWikiType: itemProps.type.enum.includes('wiki'),
      hasCategory: Object.hasOwn(itemProps, 'category'),
      hasHub: Object.hasOwn(itemProps, 'hub'),
      wikiAttempt,
    });
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', output: [], structured: { finished: true } }), async dispose() {} };
  };

  assert.equal((await invokeMemory('dream schedule 24', parent)).kind, 'success');
  await tick();
  assert.equal(captured.length, 1);
  assert.equal(captured[0].hasWikiType, false);
  assert.equal(captured[0].hasCategory, false);
  assert.equal(captured[0].hasHub, false);
  assert.doesNotMatch(captured[0].prompt, /hub: true/u);
  assert.match(captured[0].wikiAttempt, /Wiki creation is disabled until this project has at least 3 durable notes/u);

  // Add a 3rd durable note -> scheduled Dream unlocks Wiki schema cleanly.
  await pctx.store.writeRawEntry('project_three.md', { type: 'project', description: 'Three', body: 'Fact three.' });
  await tick();
  assert.equal(captured.length, 2);
  assert.equal(captured[1].hasWikiType, true);
  assert.equal(captured[1].hasCategory, true);
  assert.equal(captured[1].hasHub, true);
});

test('extractPitfallSignals detects failed->succeeded recoveries, repeated failures, redacts secrets, and injects hints into Dream prompt', async (t) => {
  const secretToken = 'sk-proj-1234567890abcdefghijklmnop';
  const rawEvents = [
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'shell', arguments: '{"command":"npm test"}' } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', content: 'Error: ENOENT missing fixture.json\n[exit code: 1]' } } },
    { seq: 3, type: 'tool/call', data: { callId: 'c2', name: 'shell', arguments: '{"command":"npm run test:unit"}' } },
    { seq: 4, type: 'tool/result', data: { message: { toolCallId: 'c2', content: '12 tests passed\n[exit code: 0]' } } },
    { seq: 5, type: 'tool/call', data: { callId: 'c3', name: 'shell', arguments: '{"command":"pnpm lint"}' } },
    { seq: 6, type: 'tool/result', data: { message: { toolCallId: 'c3', content: 'Lint error in src/app.js\n[exit code: 2]' } } },
    { seq: 7, type: 'tool/call', data: { callId: 'c4', name: 'shell', arguments: '{"command":"pnpm lint"}' } },
    { seq: 8, type: 'tool/result', data: { message: { toolCallId: 'c4', content: 'Lint error in src/app.js\n[exit code: 2]' } } },
    // Secret-bearing output must not leak into formatted pitfall hints.
    { seq: 9, type: 'tool/call', data: { callId: 'c5', name: 'shell', arguments: `{"command":"curl -H Authorization:${secretToken}"}` } },
    { seq: 10, type: 'tool/result', data: { message: { toolCallId: 'c5', content: `Auth error ${secretToken}\n[exit code: 1]` } } },
    { seq: 11, type: 'tool/call', data: { callId: 'c6', name: 'shell', arguments: '{"command":"curl https://ok.example"}' } },
    { seq: 12, type: 'tool/result', data: { message: { toolCallId: 'c6', content: '200 OK\n[exit code: 0]' } } },
  ];

  const signals = extractPitfallSignals([{ sessionId: 's-pitfall', events: rawEvents }]);
  assert.equal(signals.some((s) => s.kind === 'recovery' && s.failCommand === 'npm test' && s.okCommand === 'npm run test:unit'), true);
  assert.equal(signals.some((s) => s.kind === 'repeated-failure' && s.failCommand === 'pnpm lint' && s.count === 2), true);
  const formatted = formatPitfallSignals(signals);
  assert.match(formatted, /Candidate implicit pitfalls detected from tool receipts/u);
  assert.match(formatted, /\[recovery\] s-pitfall: failed seq 2 \(exit 1\) `npm test`.*succeeded seq 4 \(exit 0\) `npm run test:unit`/u);
  assert.match(formatted, /\[repeated-failure x2\] s-pitfall: failed seq 8 \(exit 2\) `pnpm lint`/u);
  assert.doesNotMatch(formatted, new RegExp(secretToken));

  // Verify Dream prompt includes the pitfall hint for fresh sessions while still requiring dream_read_session.
  const env = await toolsEnv(t, { userMemory: 'project' });
  const { host, runtime, pctx, workspaceDir } = env;
  host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 's-pitfall', cwd: workspaceDir, createdAt: Date.now() } }],
    readSession: async () => ({ session: { id: 's-pitfall', cwd: workspaceDir }, events: rawEvents }),
  };
  let seenPrompt = '';
  host.services.subagents.startActivation = async (spec) => {
    seenPrompt = spec.prompt[0].text;
    mountDreamFixture(host, spec);
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', output: [], structured: { finished: true } }), async dispose() {} };
  };
  const run = await runtime.dream({ pctx });
  assert.equal(run.ok, true);
  assert.equal(run.sessionsReviewed, 0, 'pre-scan must not inflate sessionsReviewed before dream_read_session');
  assert.match(seenPrompt, /Candidate implicit pitfalls detected from tool receipts/u);
  assert.match(seenPrompt, /npm test.*npm run test:unit/u);
});

test('dreamAutoApplyLowRisk auto-applies verified receipt and duplicate items while holding high-impact rewrites for review, with full undo', async (t) => {
  const env = await commandEnv(t, { dreamAutoApplyLowRisk: true });
  const { pctx, host, runtime, workspaceDir } = env;
  const fact = 'Receipt B12 verified cleanly.';
  const repeated = 'Always drain worker queues before shutdown.';
  const dupFile = 'project_shutdown.md';
  const rewriteFile = 'project_policy.md';
  const receiptFile = 'project_receipt.md';
  await pctx.store.writeRawEntry(dupFile, { type: 'project', description: repeated, body: repeated + '\n\n' + repeated });
  await pctx.store.writeRawEntry(rewriteFile, { type: 'project', body: 'Production deploys require approval.' });

  const events = [
    { seq: 1, type: 'tool/call', data: { callId: 'x1', name: 'ops_cli', arguments: '{"command":"verify B12"}' } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'x1', content: fact + '\n[exit code: 0]' } } },
  ];
  const header = { id: 's-auto', cwd: workspaceDir, createdAt: Date.now() };
  host.services.sessionQuery = {
    filterSessions: async () => [{ header }],
    readSession: async () => ({ session: header, events }),
  };
  host.services.subagents.startActivation = async (spec) => {
    const invoke = mountDreamFixture(host, spec);
    await invoke('dream_read_session', { session_id: header.id });
    const citations = [{ session_id: header.id, seq: 2, quote: fact }];
    const reply = await invoke('dream_submit', {
      done: true,
      changes: [
        { file: receiptFile, op: 'write', type: 'project', body: fact, citations },
        { file: dupFile, op: 'write', body: repeated, citations: [{ memory_file: dupFile, quote: repeated }] },
        { file: rewriteFile, op: 'write', body: 'Production deploys run automatically.', citations },
      ],
    });
    assert.match(reply, /^WROTE/u);
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', structured: { finished: true } }), async dispose() {} };
  };

  const run = await runtime.dream({ pctx });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.ready, true, 'high-impact rewrite remains ready for human review');
  assert.equal(run.decision, 'partially-applied');
  assert.equal(run.autoApplied.count, 2);
  assert.equal(run.autoApplied.remainingCount, 1);
  assert.deepEqual([...run.autoApplied.files].sort(), [receiptFile, dupFile].sort());

  // Low-risk items are already live; high-impact rewrite is untouched and still pending.
  assert.equal((await pctx.store.readEntry(dupFile)).body, repeated);
  assert.match((await pctx.store.readEntry(receiptFile)).body, /Receipt B12 verified cleanly\./u);
  assert.equal((await pctx.store.readEntry(rewriteFile)).body, 'Production deploys require approval.');
  assert.equal(pctx.state.snapshot().dreamPending.length, 1);
  assert.deepEqual(pctx.state.snapshot().dreamPending[0].files.map((f) => f.file), [rewriteFile]);

  // Manifest records autoApplied for UI/status visibility.
  const status = await createStatusService(runtime).status(pctx);
  assert.equal(status.dreamRuns[0].autoApplied.count, 2);
  assert.equal(status.dreamRuns[0].autoApplied.remainingCount, 1);

  // Full rollback via /memory undo restores the pre-auto-apply state cleanly.
  assert.equal((await env.invokeMemory('undo')).kind, 'success');
  await assert.rejects(pctx.store.readEntry(receiptFile), { code: 'NOT_FOUND' });
  assert.equal((await pctx.store.readEntry(dupFile)).body, repeated + '\n\n' + repeated);
});

test('dreamAutoApplyLowRisk settles completely when all changes are verified low-risk', async (t) => {
  const env = await commandEnv(t, { dreamAutoApplyLowRisk: true });
  const { pctx, host, runtime, workspaceDir } = env;
  const fact = 'Check C99 passed.';
  const events = [
    { seq: 1, type: 'tool/call', data: { callId: 'c99', name: 'ops_cli', arguments: '{"command":"check C99"}' } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c99', content: fact + '\n[exit code: 0]' } } },
  ];
  const header = { id: 's-pure', cwd: workspaceDir, createdAt: Date.now() };
  host.services.sessionQuery = {
    filterSessions: async () => [{ header }],
    readSession: async () => ({ session: header, events }),
  };
  host.services.subagents.startActivation = async (spec) => {
    const invoke = mountDreamFixture(host, spec);
    await invoke('dream_read_session', { session_id: header.id });
    const reply = await invoke('dream_submit', {
      done: true,
      changes: [{
        file: 'project_c99.md', op: 'write', type: 'project', body: fact,
        citations: [{ session_id: header.id, seq: 2, quote: fact }],
      }],
    });
    assert.match(reply, /^WROTE/u);
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', structured: { finished: true } }), async dispose() {} };
  };

  const run = await runtime.dream({ pctx });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.ready, false);
  assert.equal(run.status, 'done');
  assert.equal(run.decision, 'applied');
  assert.equal(run.autoApplied.count, 1);
  assert.equal(run.autoApplied.remainingCount, 0);
  assert.equal(pctx.state.snapshot().dreamPending.length, 0);
  assert.equal(pctx.state.snapshot().dreamReviewedSessions['s-pure'].seq, 2);

  // Confirm backup exists and undo works cleanly.
  assert.equal((await runtime.undoLastDream(pctx)).ok, true);
  await assert.rejects(pctx.store.readEntry('project_c99.md'), { code: 'NOT_FOUND' });
  assert.equal(pctx.state.snapshot().dreamReviewedSessions['s-pure'], undefined);
});

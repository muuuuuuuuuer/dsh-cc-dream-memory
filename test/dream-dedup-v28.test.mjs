/**
 * Tests for Dream vs. Auto-Extract deduplication optimizations (v0.28).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLowSignalAutoExtracted } from '../src/dream-agent.js';
import { dreamWorkerTools } from '../src/dream-subagent.js';
import { buildFocus, buildSuspects } from '../src/dream-focus.js';
import { buildSessionTranscript, isReadOnlyExplorationTool, renderTranscriptPage, messageOf } from '../src/dream-session-text.js';
import { MEMORY_SELECTION } from '../src/rules.js';
import { attachRecall } from '../src/recall.js';
import { dreamTopicSignals, selectDreamTopic } from '../src/dream-topics.js';
import { registerScheduler } from '../src/scheduler.js';
import { eventData, mountDreamFixture, playDreamTasks, streamOf, toolsEnv, waitFor } from './v10-helpers.mjs';

const msg = (seq, role, text) => ({
  seq,
  type: `${role}/message`,
  time: Date.UTC(2026, 10, 20, 10, seq),
  data: eventData(`${role}/message`, { role, content: [{ type: 'text', text }] }),
});

const toolCall = (seq, id, name, args = {}) => ({
  seq,
  type: 'tool/call',
  time: Date.UTC(2026, 10, 20, 10, seq),
  data: { name, callId: id, arguments: args },
});

const toolResult = (seq, id, text, extra = {}) => ({
  seq,
  type: 'tool/result',
  time: Date.UTC(2026, 10, 20, 10, seq),
  data: { message: { toolCallId: id, content: [{ type: 'text', text }], ...extra } },
});

async function dreamEnv(t, config = {}, sessionMap = null) {
  const env = await toolsEnv(t, { autoDreamEnabled: false, ...config });
  const sessions = sessionMap ?? {
    s1: {
      createdAt: Date.UTC(2026, 10, 1),
      events: [
        msg(0, 'user', 'We use pnpm test for unit checks.'),
        msg(1, 'assistant', 'Got it, I will run pnpm test.'),
      ],
    },
  };
  const query = {
    filterSessions: async () => Object.entries(sessions).map(([id, item]) => ({
      header: { id, cwd: env.workspaceDir, createdAt: item.createdAt ?? 1 },
    })),
    readSession: async (id) => ({ events: structuredClone(sessions[id]?.events ?? []) }),
    readEvent: async ({ sessionId, seq, before = 0, after = 0 }) => {
      const events = sessions[sessionId]?.events ?? [];
      const target = events.find((e) => e.seq === seq);
      if (!target) throw new Error(`no event ${seq}`);
      const inside = events.filter((e) => e.seq >= seq - before && e.seq <= seq + after);
      return { target: structuredClone(target), events: structuredClone(inside), startSeq: inside[0].seq, endSeq: inside.at(-1).seq };
    },
    searchSessions: async (request) => {
      const ids = request.sessionFilters?.find((f) => f.kind === 'id')?.values ?? Object.keys(sessions);
      const items = Object.entries(sessions)
        .filter(([id]) => ids.includes(id))
        .flatMap(([id, item]) => {
          const match = item.events.find((e) => (messageOf(e).content?.[0]?.text ?? '').includes(request.query));
          return match ? [{
            header: { id, cwd: env.workspaceDir, createdAt: item.createdAt ?? 1 },
            bestMatch: { sessionId: id, seq: match.seq, type: match.type, time: match.time, snippet: messageOf(match).content[0].text },
          }] : [];
        });
      return { items };
    },
    searchEvents: async ({ sessionId, query: needle }) => ({
      items: (sessions[sessionId]?.events ?? [])
        .filter((e) => (messageOf(e).content?.[0]?.text ?? '').includes(needle))
        .map((e) => ({ sessionId, seq: e.seq, type: e.type, time: e.time, snippet: messageOf(e).content[0].text })),
    }),
  };
  env.host.services.sessionQuery = query;
  const parent = { id: 'lead-1', session: { header: { id: 'lead-1', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };
  const starts = [];
  const prompts = [];
  let child = async () => ({ stopReason: 'completed', output: [], structured: { done: true, changes: [] } });
  env.host.services.subagents = {
    async startActivation(spec) {
      starts.push(spec);
      prompts.push(spec.prompt[0].text);
      const invoke = mountDreamFixture(env.host, spec);
      const result = playDreamTasks(env.host, spec, (name, args) => invoke(name, args), (task) => child(task, invoke));
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  return {
    ...env,
    parent,
    sessions,
    starts,
    prompts,
    setChild: (fn) => { child = fn; },
    run: (opts = {}) => env.runtime.dream({ pctx: env.pctx, agent: parent, ...opts }),
  };
}

// ------------------------------------------------ 1. Clear role boundary

test('Dream advertises only the current scope without changing the next worker', () => {
  const schema = options => dreamWorkerTools(options).find(tool => tool.name === 'dream_submit')
    .parameters.properties.changes;
  const notes = schema({ scope: 'notes', allowDelete: false, retry: true });
  assert.equal(notes.maxItems, 1);
  assert.equal(notes.items.properties.type.enum.includes('wiki'), false);
  assert.equal(notes.items.properties.op.enum.includes('delete'), false);
  assert.equal(notes.items.properties.hub, undefined);
  const wiki = schema({ scope: 'wiki' });
  assert.deepEqual(wiki.items.properties.type.enum, ['wiki']);
  assert.equal(wiki.items.properties.use, undefined);
  const mixed = schema({});
  assert.ok(mixed.items.properties.use && mixed.items.properties.hub);
  assert.ok(mixed.items.properties.op.enum.includes('delete'));
  assert.equal(mixed.maxItems, undefined);
});

test('role boundary: auto-extract, Dream (autoExtract on vs off), and focus prompts', async (t) => {
  const env = await toolsEnv(t, { autoExtract: true, autoExtractEveryTurns: 1, autoDreamEnabled: false });
  const requests = [];
  env.host.services.llm.stream = (request) => {
    requests.push(request);
    return streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]);
  };
  env.host.services.sessionQuery = {
    filterSessions: async () => [],
    readSession: async (id) => ({ session: { id, cwd: env.workspaceDir }, events: [msg(1, 'user', 'Always run pnpm check before commit.')] }),
  };
  const dispose = registerScheduler(env.host, env.runtime);
  t.after(() => dispose?.());
  env.host.emit('session/event', { id: 's1', header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: Date.now() });
  const req = await waitFor(() => requests[0]);
  assert.ok(req.system.includes(MEMORY_SELECTION));
  assert.match(req.system, /Corrections first:.*memory_update.*smallest unique text.*old_text/u);
  assert.match(req.system, /Omit correction dates and old values/u);
  assert.match(req.system, /Leave unverified troubleshooting lessons and assistant "fixed"\/"done" claims to Dream/u);
  assert.match(req.system, /Preloaded current notes count as read/u);
  assert.doesNotMatch(req.messages[0].content[0].text, /read a note before editing it/u);
  const update = req.tools.find(tool => tool.name === 'memory_update');
  assert.ok(update.parameters.required.includes('citations'));
  assert.doesNotMatch(update.description, /delete/u);
  for (const field of ['why', 'delete', 'expectedHash', 'recheckSources']) {
    assert.equal(update.parameters.properties[field], undefined);
    assert.ok(env.definitions.get('memory_update').parameters.properties[field], 'foreground retains ' + field);
  }

  // Dream prompt with autoExtract: true vs false
  const d1 = await dreamEnv(t, { autoExtract: true });
  await d1.run();
  assert.equal(d1.prompts.length, 1);
  assert.ok(d1.prompts[0].includes(MEMORY_SELECTION));
  assert.match(d1.prompts[0], /Lessons that span sessions/u);
  assert.match(d1.prompts[0], /Give each change a short rationale stating what future mistake it prevents or what repeated investigation it saves/u);
  assert.doesNotMatch(d1.prompts[0], /may include a short rationale/u);
  assert.match(d1.prompts[0], /already auto-extracted.*Repair missed corrections/u);
  assert.match(d1.prompts[0], /Only an explicit restriction justifies a prohibition/u);
  assert.match(d1.prompts[0], /Call structured_output .*only when the host asks/u);

  const d2 = await dreamEnv(t, { autoExtract: false });
  await d2.run({ proposalScope: 'notes' });
  assert.equal(d2.prompts.length, 1);
  assert.match(d2.prompts[0], /Auto-extract is off, so also preserve durable single-session facts that will change future answers or actions\./u);
  assert.match(d2.prompts[0], /may propose ordinary notes only/u);
  assert.doesNotMatch(d2.prompts[0], /already auto-extracted|Create a new Wiki guide|Name pages wiki_/u);

  // dream-focus prompt removes redundant durable-new-facts sentence
  await d1.pctx.store.writeRawEntry('project_port.md', { name: 'Port', type: 'project', body: 'Use port 4000.' });
  await d1.pctx.state.noteCorrected('project_port.md');
  const focus = await buildFocus(d1.pctx, d1.runtime.config);
  assert.match(focus.text, /priority order/u);
  assert.doesNotMatch(focus.text, /preserve its durable new facts/u);
});

// ------------------------------------------------ 2. Triage & local settlement

test('isLowSignalAutoExtracted checks all five preconditions', () => {
  const plain = {
    id: 's1',
    bounds: {
      lastSeq: 3,
      tools: [],
      all: new Map([[0, msg(0, 'user', 'hi')], [3, msg(3, 'assistant', 'ok')]]),
    },
  };
  assert.equal(isLowSignalAutoExtracted(plain, { extractSeq: 3 }), true);
  assert.equal(isLowSignalAutoExtracted(plain, { extractSeq: 4 }), true);

  assert.equal(isLowSignalAutoExtracted({ id: 's1' }, { extractSeq: 3 }), false);
  assert.equal(isLowSignalAutoExtracted({ id: 's1', bounds: { lastSeq: -1, tools: [], all: new Map() } }, { extractSeq: 0 }), false);
  assert.equal(isLowSignalAutoExtracted(plain, { extractSeq: 2 }), false);
  assert.equal(isLowSignalAutoExtracted(plain, {}), false);
  assert.equal(isLowSignalAutoExtracted(plain, { extractSeq: 3, hasExtractOffset: true }), false);
  assert.equal(isLowSignalAutoExtracted({
    id: 's1',
    bounds: { lastSeq: 3, tools: [toolResult(2, 'c1', 'ok')], all: new Map([[2, toolResult(2, 'c1', 'ok')]]) },
  }, { extractSeq: 3 }), false);
  assert.equal(isLowSignalAutoExtracted({
    id: 's1',
    bounds: { lastSeq: 3, tools: [], all: new Map([[1, toolCall(1, 'c1', 'bash')]]) },
  }, { extractSeq: 3 }), false);
  assert.equal(isLowSignalAutoExtracted(plain, { extractSeq: 3, recallDismissals: { s1: ['project/a.md'] } }), false);
  assert.equal(isLowSignalAutoExtracted(plain, { extractSeq: 3, suspects: [{ file: 'a.md', sourceSession: 's1' }] }), false);
});

test('automatic Dream locally settles low-signal auto-extracted sessions and keeps them searchable', async (t) => {
  const env = await dreamEnv(t, { autoExtract: true }, {
    s1: {
      createdAt: Date.UTC(2026, 10, 1),
      events: [
        msg(0, 'user', 'Unique token ALPHA_ZEBRA: we deploy via make ship.'),
        msg(1, 'assistant', 'Noted, make ship.'),
      ],
    },
  });
  await env.pctx.state.noteExtractSeq('s1', 1);

  const autoRun = await env.run({ trigger: 'auto' });
  assert.equal(autoRun.skipped, true);
  assert.equal(autoRun.skipReason, 'nothing-new');
  assert.equal(autoRun.sessionsOffered, 1);
  assert.equal(autoRun.sessionsReviewed, 1);
  assert.equal(autoRun.sessionsRead, 0);
  assert.equal(env.starts.length, 0, 'no child should be spawned for low-signal auto-extracted session');
  assert.deepEqual(
    env.pctx.state.snapshot().dreamProcessedSessions.map(({ id, seq }) => [id, seq]),
    [['s1', 1]],
  );

  // Settled session remains searchable via dream_search_sessions / dream_read_event
  env.sessions.s2 = {
    createdAt: Date.UTC(2026, 10, 2),
    events: [msg(0, 'user', 'Checking deploy workflow'), msg(1, 'assistant', 'Ready.')],
  };
  let searched;
  let readEvt;
  env.setChild(async (_task, invoke) => {
    searched = JSON.parse(await invoke('dream_search_sessions', { query: 'ALPHA_ZEBRA' }));
    readEvt = await invoke('dream_read_event', { session_id: 's1', seq: 0 });
    await invoke('dream_read_session', { session_id: 's2' });
    return { stopReason: 'completed', output: [], structured: { done: true, changes: [] } };
  });
  const next = await env.run({ trigger: 'auto' });
  assert.equal(next.sessionsReviewed, 1);
  assert.deepEqual(searched.items.map((item) => item.session_id), ['s1']);
  assert.match(readEvt, /ALPHA_ZEBRA/u);
});

test('a scheduled recurring-topic Dream only offers its selected source sessions', async (t) => {
  const env = await dreamEnv(t, { autoExtract: false }, Object.fromEntries(['a', 'unrelated', 'b'].map((id, index) => [id, {
    createdAt: Date.UTC(2026, 10, index + 1), events: [msg(0, 'user', 'Source for ' + id + '.')],
  }])));
  env.setChild(async (_task, invoke) => {
    await invoke('dream_read_session', { session_id: 'a' });
    await invoke('dream_read_session', { session_id: 'b' });
    return { stopReason: 'completed', output: [], structured: { done: true, changes: [] } };
  });
  const result = await env.run({ trigger: 'auto', reason: 'recurring-topic', focus: 'Compare sessions a and b.', reviewSessionIds: ['a', 'b'] });
  assert.equal(result.sessionsOffered, 2);
  assert.equal(result.sessionsReviewed, 2);
  assert.doesNotMatch(env.prompts[0], /^- unrelated \|/mu);
  assert.deepEqual(env.pctx.state.snapshot().dreamProcessedSessions.map(({ id }) => id).sort(), ['a', 'b']);
});

test('automatic Dream compares prior failure and new verification, then recalls the adopted procedure', async (t) => {
  const command = 'node scripts/check-release.js --env staging';
  const env = await dreamEnv(t, { recallMode: 'model', autoDreamEnabled: true, autoExtract: false, minSessions: 5, minHours: 0 }, {
    failed: { events: [
      msg(0, 'user', 'Check the staging release. The cached manifest may be stale.'),
      toolCall(1, 'x', 'bash', { command }),
      toolResult(2, 'x', 'Stale manifest detected.\n[exit code: 17]'),
    ] },
    verified: { events: [
      msg(3, 'user', 'For staging, regenerate the manifest before the release check.'),
      toolCall(4, 'y', 'bash', { command }),
      toolResult(5, 'y', 'Staging manifest verified.\n[exit code: 0]'),
    ] },
    unrelated: { events: [msg(0, 'user', 'Investigate server port 2000.')] },
  });
  const live = { id: 'verified', session: { header: { id: 'verified', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => id === live.id ? live : undefined, list: () => [live] };
  await env.pctx.state.completeDreamRun({ runId: 'earlier', status: 'done' }, [{ id: 'failed', seq: 2, complete: true }]);
  const earlierDraft = 'project_port_check.md';
  const earlierQuote = 'Investigate server port 2000.';
  env.setChild(async () => ({ stopReason: 'completed', output: [], structured: { done: true, changes: [{
    file: earlierDraft, op: 'write', type: 'project', name: 'Port check', body: earlierQuote,
    citations: [{ session_id: 'unrelated', seq: 0, quote: earlierQuote }],
  }] } }));
  const awaiting = await env.run({ agent: live, force: true, reviewSessionIds: ['unrelated'] });
  assert.equal(awaiting.ready, true, JSON.stringify(awaiting));
  const promptStart = env.prompts.length;
  const file = 'project_staging_release_check.md';
  let evidence;
  env.setChild(async (_task, invoke) => {
    const prior = await invoke('dream_read_session', { session_id: 'failed', mode: 'work' });
    const current = await invoke('dream_read_session', { session_id: 'verified', mode: 'work' });
    const first = !evidence;
    evidence = [prior, current];
    if (first) {
      const blank = await invoke('dream_submit', { done: false, changes: [{
        file, op: 'write', type: 'project', name: 'Staging release check',
        body: `Staging only. A stale manifest causes the release check to fail.\nFor staging, regenerate the manifest before the release check.\nRun \`${command}\`. Successful verification reports “Staging manifest verified.”`,
        citations: [{ session_id: 'verified', seq: 3, quote: 'For staging, regenerate the manifest before the release check.' }],
      }] });
      // A short single fact is its own index line; a longer new note needs a description.
      assert.match(blank, /a new note needs a description/u);
    }
    const reply = await invoke('dream_submit', { done: false, changes: [{
      file, op: 'write', type: 'project', name: 'Staging release check', description: 'Staging release check fails on a stale manifest',
      body: `Staging only. A stale manifest causes the release check to fail.\nFor staging, regenerate the manifest before the release check.\nRun \`${command}\`. Successful verification reports “Staging manifest verified.”`,
      citations: [
        { session_id: 'failed', seq: 2, quote: 'Stale manifest detected.' },
        { session_id: 'verified', seq: 3, quote: 'For staging, regenerate the manifest before the release check.' },
        { session_id: 'verified', seq: 4, quote: command },
        { session_id: 'verified', seq: 5, quote: 'Staging manifest verified.' },
      ],
    }] });
    assert.match(reply, /^WROTE/u);
    return { stopReason: 'completed', output: [], structured: { done: true, changes: [] } };
  });
  const scheduler = registerScheduler(env.host, env.runtime);
  t.after(scheduler);
  env.host.emit('session/event', { id: 'verified', header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: Date.now() });
  await env.runtime.drain();
  const queued = env.pctx.state.snapshot().dreamPending;
  const pending = queued.find(({ runId }) => runId !== awaiting.runId);
  assert.ok(pending, JSON.stringify({ run: await env.runtime.dreamRun(env.pctx), prompts: env.prompts.map((prompt) => prompt.slice(-1000)),
    error: env.pctx.state.snapshot().lastError, skip: env.pctx.state.snapshot().lastDreamSkipReason }));
  assert.match(env.prompts[promptStart], /later successful check.*staging.*pitfall/u);
  assert.doesNotMatch(env.prompts[promptStart], /^- unrelated \|/mu);
  assert.match(env.prompts[promptStart], /Pending human review[\s\S]*project_port_check\.md/u);
  assert.match(evidence[0], /exit code: 17/u);
  assert.match(evidence[1], /exit code: 0/u);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: pending.runId, confirm: [file] })).ok, true);
  assert.deepEqual(env.pctx.state.snapshot().dreamPending.map(({ runId }) => runId), [awaiting.runId]);

  let onRecall;
  const agentCtx = { on: (_event, callback) => { onRecall = callback; return () => {}; } };
  env.runtime.forAgent = async () => env.pctx;
  env.host.services.llm.stream = () => streamOf([
    { type: 'text-delta', text: JSON.stringify({ selected_memories: [file] }) },
    { type: 'finish', reason: { kind: 'stop' } },
  ]);
  attachRecall({ agent: { id: 'new-chat' }, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  const messages = [{ role: 'user', id: 'next', content: [{ type: 'text', text: 'How do I verify the staging release manifest?' }], source: { kind: 'user' } }];
  const next = await onRecall({ messages }, async () => ({ kind: 'enter', messages }));
  assert.match(next.messages.at(-1).content[0].text, /project\/project_staging_release_check[.]md/u);
  assert.match(next.messages.at(-1).content[0].text, /Staging manifest verified/u);
});

test('verified workflow selection keeps environment and chronology and ignores assistant assertions', () => {
  const signals = (id, events, after) => ({ id, lookback: after !== undefined,
    keys: dreamTopicSignals(events, [], after, { lookback: after !== undefined }) });
  const runCheck = (seq, environment, exit) => [
    toolCall(seq, 'check', 'bash', { command: `node scripts/check-release.js --env ${environment}` }),
    toolResult(seq + 1, 'check', `[exit code: ${exit}]`),
  ];
  const failed = signals('failed', runCheck(5, 'staging', 17), 6);
  const production = signals('wrong-env', runCheck(7, 'production', 0));
  const tooEarly = signals('wrong-order', runCheck(1, 'staging', 0));
  const claimed = signals('claim', [msg(7, 'assistant', 'Fixed. The staging check passed.')]);
  const verified = signals('verified', runCheck(7, 'staging', 0));
  assert.notEqual(selectDreamTopic([failed, production, tooEarly, claimed], 5)?.verified, true);
  assert.deepEqual(selectDreamTopic([failed, production, tooEarly, verified], 5)?.ids, ['failed', 'verified']);
});

test('targeted Dream opens the cited user session for genuinely missed corrections', async (t) => {
  const correction = 'Correction: staging route is snow-v3.';
  const env = await dreamEnv(t, { autoDreamEnabled: true, autoExtract: false }, {
    actual: { events: [msg(1, 'user', correction)] },
    excluded: { events: [msg(1, 'user', 'This session stays private.')] },
  });
  await env.pctx.state.noteExplicitCorrection({ sessionId: 'actual', seq: 1, snippet: correction });
  await env.pctx.state.noteExplicitCorrection({ sessionId: 'excluded', seq: 1, snippet: 'This session stays private.' });
  await env.pctx.state.setSessionFlag('excluded', 'learn', false);
  const starts = [];
  env.runtime.startDream = async (_pctx, options) => { starts.push(options); return { started: false }; };
  t.after(registerScheduler(env.host, env.runtime));
  env.host.emit('session/event', { id: 'trigger', header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: Date.now() });
  await env.runtime.drain();
  assert.equal(starts[0].reason, 'targeted-maintenance');
  assert.equal(starts[0].noSessions, false);
  assert.deepEqual(starts[0].reviewSessionIds, ['actual']);
  assert.doesNotMatch(starts[0].focus, /session stays private/u);
});

test('automatic Dream offers a capped extraction window to the worker', async (t) => {
  const env = await dreamEnv(t, { autoExtract: true }, {
    capped: { createdAt: Date.UTC(2026, 10, 1), events: [msg(1, 'user', 'Staging uses dataset Birch.')] },
  });
  await env.pctx.state.noteExtractSeq('capped', 1, undefined, { incompleteAt: 1 });
  env.setChild(async (_task, invoke) => {
    await invoke('dream_read_session', { session_id: 'capped' });
    return { stopReason: 'completed', output: [], structured: { done: true, changes: [] } };
  });
  await env.run({ trigger: 'auto' });
  assert.equal(env.starts.length, 1);
  assert.match(env.prompts[0], /capped.*auto-extract hit its write limit/u);
  assert.ok(env.pctx.state.snapshot().dreamProcessedSessions.some(({ id, seq }) => id === 'capped' && seq >= 1));
});

test('automatic Dream does NOT locally settle when tools, dismissals, suspects, incomplete cursor, manual trigger, autoExtract:false, or focus exist', async (t) => {
  // (a) tool calls exist
  const eTool = await dreamEnv(t, { autoExtract: true }, {
    s1: { events: [msg(0, 'user', 'Run tests'), toolCall(1, 'c1', 'bash', { command: 'npm test' }), toolResult(2, 'c1', 'ok')] },
  });
  await eTool.pctx.state.noteExtractSeq('s1', 2);
  await eTool.run({ trigger: 'auto' });
  assert.equal(eTool.starts.length, 1);

  // (b) recall dismissals exist
  const eDismiss = await dreamEnv(t, { autoExtract: true });
  await eDismiss.pctx.state.noteExtractSeq('s1', 1);
  await eDismiss.pctx.state.dismissRecall('s1', 'project/a.md');
  await eDismiss.run({ trigger: 'auto' });
  assert.equal(eDismiss.starts.length, 1);

  // (c) the source session of a note whose selected recall needs checking
  const eSuspect = await dreamEnv(t, { autoExtract: true });
  const bad = await eSuspect.pctx.store.writeRawEntry('project_bad.md', {
    name: 'Bad', type: 'project', body: 'Broken anchor.', sources: ['missing-file.js'], source: { sessionId: 's1' },
  });
  const { revision } = await eSuspect.pctx.store.readEntry(bad.file);
  await eSuspect.pctx.state.noteRecallSourceCheck(bad.file, revision, true);
  await eSuspect.pctx.state.noteExtractSeq('s1', 1);
  await eSuspect.run({ trigger: 'auto' });
  assert.equal(eSuspect.starts.length, 1);

  // (d) extractSeq < lastSeq or extractOffsets pending
  const eBehind = await dreamEnv(t, { autoExtract: true });
  await eBehind.pctx.state.noteExtractSeq('s1', 0);
  await eBehind.run({ trigger: 'auto' });
  assert.equal(eBehind.starts.length, 1);

  const eOffset = await dreamEnv(t, { autoExtract: true });
  await eOffset.pctx.state.noteExtractSeq('s1', 1, { seq: 2, offset: 10 });
  await eOffset.run({ trigger: 'auto' });
  assert.equal(eOffset.starts.length, 1);

  // (e) manual Dream
  const eManual = await dreamEnv(t, { autoExtract: true });
  await eManual.pctx.state.noteExtractSeq('s1', 1);
  await eManual.run({ trigger: 'manual' });
  assert.equal(eManual.starts.length, 1);
  assert.match(eManual.prompts[0], /^- s1 \| .* \| already auto-extracted$/mu);

  // (f) autoExtract: false
  const eOff = await dreamEnv(t, { autoExtract: false });
  await eOff.pctx.state.noteExtractSeq('s1', 1);
  await eOff.run({ trigger: 'auto' });
  assert.equal(eOff.starts.length, 1);

  // (g) non-empty focus
  const eFocus = await dreamEnv(t, { autoExtract: true });
  await eFocus.pctx.state.noteExtractSeq('s1', 1);
  await eFocus.run({ trigger: 'auto', focus: 'Check project_bad.md.' });
  assert.equal(eFocus.starts.length, 1);
});

test('candidatesOf and Offered sessions prioritize dismissals and failures ahead of auto-extracted sessions', async (t) => {
  const offeredIn = (text) => [...text.matchAll(/^- (\S+) \| /gmu)].map((m) => m[1]);

  // 1. dreamMaxSessions: 1 picks recallDismissal -> unextracted -> auto-extracted
  const eCap = await dreamEnv(t, { autoExtract: true, dreamMaxSessions: 1 }, {
    s_extracted: { createdAt: Date.UTC(2026, 10, 1), events: [msg(0, 'user', 'A'), msg(1, 'assistant', 'B')] },
    s_unextracted: { createdAt: Date.UTC(2026, 10, 2), events: [msg(0, 'user', 'C'), msg(1, 'assistant', 'D')] },
    s_dismissed: { createdAt: Date.UTC(2026, 10, 3), events: [msg(0, 'user', 'E'), msg(1, 'assistant', 'F')] },
  });
  await eCap.pctx.state.noteExtractSeq('s_extracted', 1);
  await eCap.pctx.state.dismissRecall('s_dismissed', 'project/x.md');
  await eCap.run({ trigger: 'manual' });
  assert.deepEqual(offeredIn(eCap.prompts[0]), ['s_dismissed']);

  // Next run after s_dismissed is skipped/reviewed picks s_unextracted before s_extracted
  eCap.setChild(async () => ({ stopReason: 'completed', output: [], structured: { done: true, skipped_sessions: ['s_dismissed'], changes: [] } }));
  const eCap2 = await dreamEnv(t, { autoExtract: true, dreamMaxSessions: 1 }, {
    s_extracted: { createdAt: Date.UTC(2026, 10, 1), events: [msg(0, 'user', 'A'), msg(1, 'assistant', 'B')] },
    s_unextracted: { createdAt: Date.UTC(2026, 10, 2), events: [msg(0, 'user', 'C'), msg(1, 'assistant', 'D')] },
  });
  await eCap2.pctx.state.noteExtractSeq('s_extracted', 1);
  await eCap2.run({ trigger: 'manual' });
  assert.deepEqual(offeredIn(eCap2.prompts[0]), ['s_unextracted']);

  // Single-event session extracted at seq: 0 is also treated as already extracted (tier 2)
  const eCapZero = await dreamEnv(t, { autoExtract: true, dreamMaxSessions: 1 }, {
    s_extracted_zero: { createdAt: Date.UTC(2026, 10, 1), events: [msg(0, 'user', 'Single message')] },
    s_unextracted: { createdAt: Date.UTC(2026, 10, 2), events: [msg(0, 'user', 'Unextracted message')] },
  });
  await eCapZero.pctx.state.noteExtractSeq('s_extracted_zero', 0);
  await eCapZero.run({ trigger: 'manual' });
  assert.deepEqual(offeredIn(eCapZero.prompts[0]), ['s_unextracted']);

  // 2. Within one batch, failed tools / dismissals appear first in Offered sessions, and #sessionLine only tags zero-failure auto-extracted sessions
  const eBatch = await dreamEnv(t, { autoExtract: true, dreamMaxSessions: 5 }, {
    s_ok_ext: { createdAt: Date.UTC(2026, 10, 1), events: [msg(0, 'user', 'A'), msg(1, 'assistant', 'B')] },
    s_fail_ext: { createdAt: Date.UTC(2026, 10, 2), events: [msg(0, 'user', 'Run'), toolCall(1, 'c1', 'bash'), toolResult(2, 'c1', 'err\n[exit code: 1]')] },
    s_plain: { createdAt: Date.UTC(2026, 10, 3), events: [msg(0, 'user', 'Plain'), msg(1, 'assistant', 'Reply')] },
  });
  await eBatch.pctx.state.noteExtractSeq('s_ok_ext', 1);
  await eBatch.pctx.state.noteExtractSeq('s_fail_ext', 2);
  await eBatch.run({ trigger: 'manual' });
  assert.deepEqual(offeredIn(eBatch.prompts[0]), ['s_fail_ext', 's_plain', 's_ok_ext']);
  assert.match(eBatch.prompts[0], /^- s_ok_ext \| .* \| already auto-extracted$/mu);
  assert.doesNotMatch(eBatch.prompts[0], /^- s_fail_ext \| .*already auto-extracted/mu);
  assert.doesNotMatch(eBatch.prompts[0], /^- s_plain \| .*already auto-extracted/mu);
});

// ------------------------------------------------ 3. Split correctedFiles

test('buildFocus and buildSuspects reserve follow-up for active superseded values or affected Wiki pages', async (t) => {
  // Case A: unconfirmed correction enters focus and suspects
  const envA = await toolsEnv(t);
  const noteA = await envA.pctx.store.saveEntry({
    name: 'deploy command', type: 'project', description: 'Deploy command', content: 'Use pnpm deploy.', source: { sessionId: 's1' },
  });
  await envA.pctx.state.noteCorrected(noteA.file);
  const focusA = await buildFocus(envA.pctx, envA.runtime.config);
  assert.deepEqual(focusA.files, [{ file: noteA.file, reason: 'corrected' }]);
  assert.match(focusA.text, new RegExp(`- ${noteA.file}: user correction`, 'u'));
  const suspectsA = await buildSuspects(envA.pctx, envA.runtime.config);
  assert.deepEqual(suspectsA.map((s) => [s.file, s.sourceSession]), [[noteA.file, 's1']]);

  // Case B: isolated confirmed correction is skipped from both focus and suspects
  const envB = await toolsEnv(t);
  const noteB = await envB.pctx.store.saveEntry({
    name: 'deploy command', type: 'project', description: 'Deploy command', content: 'Use pnpm deploy.', source: { sessionId: 's1' },
  });
  await envB.pctx.store.saveEntry({
    name: 'unrelated kitchen guide', type: 'project', description: 'Coffee bean roast', content: 'Grind beans medium-fine.',
  });
  await envB.pctx.state.noteCorrected(noteB.file, { confirmed: true });
  const focusB = await buildFocus(envB.pctx, envB.runtime.config);
  assert.deepEqual(focusB.files, []);
  assert.equal(focusB.text, '');
  const suspectsB = await buildSuspects(envB.pctx, envB.runtime.config);
  assert.deepEqual(suspectsB, []);

  // Case C: only the active sibling with the old value in the same environment qualifies.
  const envC = await toolsEnv(t);
  const noteC1 = await envC.pctx.store.saveEntry({
    name: 'atlas release deploy', type: 'project', description: 'Atlas production release deploy command',
    content: 'Production: use snow-v3.\n\n## History\n- Superseded: Production: use snow-v1.',
  });
  const noteC2 = await envC.pctx.store.saveEntry({
    name: 'atlas release command', type: 'project', description: 'Atlas production release deploy script',
    content: 'Production: use snow-v1.',
  });
  await envC.pctx.state.noteCorrected(noteC1.file, { confirmed: true });
  const stage = await envC.pctx.store.saveEntry({ name: 'atlas staging', type: 'project', content: 'Staging: use snow-v1.' });
  const historical = await envC.pctx.store.saveEntry({ name: 'atlas old', type: 'project', content: 'Production: use snow-v1.', lifecycle: { status: 'historical' } });
  const warning = await envC.pctx.store.saveEntry({ name: 'atlas warning', type: 'project', content: 'Production: never use snow-v1.' });
  const similar = await envC.pctx.store.saveEntry({ name: 'atlas release guide', type: 'project',
    description: 'Atlas production release deploy command', content: 'Production: use snow-v4.' });
  const focusC = await buildFocus(envC.pctx, envC.runtime.config);
  assert.deepEqual(focusC.files, [{ file: noteC1.file, reason: 'corrected' }]);
  assert.ok(focusC.text.includes(`current notes still using a superseded value: ${noteC2.file}`), focusC.text);
  for (const { file } of [stage, historical, warning, similar]) assert.ok(!focusC.text.includes(file), focusC.text);
  const suspectsC = await buildSuspects(envC.pctx, envC.runtime.config);
  assert.deepEqual(suspectsC.map((s) => s.file), [noteC1.file]);

  // Case D: confirmed correction WITH a citing Wiki page triggers wiki-correction without adding the note itself
  const envD = await toolsEnv(t);
  const noteD = await envD.pctx.store.saveEntry({
    name: 'release flow', type: 'project', description: 'Release flow', content: 'Use pnpm ship.',
  });
  await envD.pctx.store.writeRawEntry('wiki_release.md', {
    name: 'Release Wiki', type: 'wiki', description: 'Release guide',
    body: `Run pnpm ship via [[${noteD.file}]].`,
    wiki: { category: 'Ops', verified: '2026-11-20', cited: [noteD.file] },
  });
  await envD.pctx.state.noteCorrected(noteD.file, { confirmed: true });
  const focusD = await buildFocus(envD.pctx, envD.runtime.config);
  assert.deepEqual(focusD.files, [{ file: 'wiki_release.md', reason: 'wiki-correction' }]);
  assert.deepEqual(await buildSuspects(envD.pctx, envD.runtime.config), []);

  // Case E: stale wikiCorrections from an earlier confirmed edit must NOT misclassify a later unconfirmed correction as confirmed
  const envE = await toolsEnv(t);
  const noteE = await envE.pctx.store.saveEntry({
    name: 'port config', type: 'project', description: 'Port config', content: 'Use port 3000.',
  });
  await envE.pctx.state.noteCorrected(noteE.file, { confirmed: true });
  // Simulate a Dream switch clearing correctedFiles/correctionVersions while wikiCorrections keeps the old UUID
  await envE.pctx.state._mutate((draft) => {
    draft.correctedFiles = [];
    draft.correctionVersions = {};
  });
  // Later unconfirmed edit generates a new correctionVersions[file] UUID != wikiCorrections[file]
  await envE.pctx.state.noteCorrected(noteE.file, { confirmed: false });
  const focusE = await buildFocus(envE.pctx, envE.runtime.config);
  assert.deepEqual(focusE.files, [{ file: noteE.file, reason: 'corrected' }]);
  assert.match(focusE.text, new RegExp(`- ${noteE.file}: user correction`, 'u'));
  assert.deepEqual((await buildSuspects(envE.pctx, envE.runtime.config)).map((s) => s.file), [noteE.file]);

  // Case F: isolated confirmed correction that ALSO has a broken source anchor still enters focus as broken
  const envF = await toolsEnv(t);
  const noteF = await envF.pctx.store.saveEntry({
    name: 'broken confirmed', type: 'project', description: 'Broken confirmed',
    content: 'Use new script.', sources: ['missing-file.js'],
  });
  await envF.pctx.state.noteCorrected(noteF.file, { confirmed: true });
  const focusF = await buildFocus(envF.pctx, envF.runtime.config);
  assert.deepEqual(focusF.files, [{ file: noteF.file, reason: 'broken' }]);
  assert.match(focusF.text, /missing-file\.js.*missing/u);
  assert.deepEqual((await buildSuspects(envF.pctx, envF.runtime.config)).map((s) => s.file), [noteF.file]);
});

// ------------------------------------------------ 4. Fold large read-only exploration outputs

test('isReadOnlyExplorationTool and work-view folding behavior', () => {
  for (const name of ['read', 'grep', 'glob']) {
    assert.equal(isReadOnlyExplorationTool(name), true, name);
  }
  for (const name of ['bash', 'pwsh', 'edit', 'write', 'memory_read', 'Read', 'read_file', '']) {
    assert.equal(isReadOnlyExplorationTool(name), false, name);
  }

  const bigRead = 'line\n'.repeat(80); // > 200 chars
  const shortRead = 'const x = 1;'; // <= 200 chars
  const bigBash = 'output\n'.repeat(60);
  const secretRead = `config:\n${'a'.repeat(220)}\ntoken: sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD`;
  const events = [
    msg(0, 'user', 'Inspect the repo'),
    toolCall(1, 'c1', 'read', { path: 'a.js' }),
    toolResult(2, 'c1', bigRead),
    toolCall(3, 'c2', 'grep', { pattern: 'foo' }),
    toolResult(4, 'c2', shortRead),
    toolCall(5, 'c3', 'read', { path: 'missing.js' }),
    toolResult(6, 'c3', `${'ENOENT '.repeat(40)}not found`, { isError: true }),
    toolCall(7, 'c4', 'glob', { pattern: '*' }),
    toolResult(8, 'c4', `${'x'.repeat(220)}\n[exit code: 1]`),
    toolCall(9, 'c5', 'bash', { command: 'pnpm test' }),
    toolResult(10, 'c5', bigBash),
    toolCall(11, 'c6', 'bash', { command: 'pnpm fail' }),
    toolResult(12, 'c6', 'failed\n[exit code: 2]'),
    toolCall(13, 'c7', 'read', { path: '.env' }),
    toolResult(14, 'c7', secretRead),
  ];

  const workPage = renderTranscriptPage(buildSessionTranscript(events, { work: true }), { limit: 100 }).text;
  assert.match(workPage, new RegExp(`\\[seq 2\\] \\[tool-result\\] read: \\[ok, ${bigRead.trim().length} chars read-only output folded\\]`, 'u'));
  assert.match(workPage, /\[seq 4\] \[tool-result\] grep: const x = 1;/u);
  assert.match(workPage, /\[seq 6\] \[tool-error\] read: ENOENT/u);
  assert.doesNotMatch(workPage, /read: \[ok\] ENOENT/u);
  assert.match(workPage, /\[seq 8\] \[tool-error\] glob:/u);
  assert.doesNotMatch(workPage, /glob: \[ok/u);
  assert.match(workPage, /\[seq 10\] \[tool-result\] bash: output/u);
  assert.doesNotMatch(workPage, /bash: \[ok/u);
  assert.match(workPage, /\[seq 12\] \[tool-error\] bash: failed/u);
  assert.match(workPage, /\[seq 14\] \[sensitive passage omitted\]/u);
  assert.doesNotMatch(workPage, /sk-abcdef/u);

  // work: false remains unchanged (excludes non-isError exit code 1)
  const extractPage = renderTranscriptPage(buildSessionTranscript(events, { work: false }), { limit: 100 }).text;
  assert.doesNotMatch(extractPage, /\[seq 12\]/u);
  assert.match(extractPage, /\[seq 6\] \[tool-error\] read: ENOENT/u);
});

// ------------------------------------------------ 5. Optional rationale on dream_submit

test('dream_submit captures sanitized rationale on the pending batch and omits it when absent or unchanged', async (t) => {
  // With rationale, secret rationale, and reverted file
  const env = await dreamEnv(t, {}, {
    s1: {
      events: [
        msg(0, 'user', 'Use pnpm release instead of npm release.'),
        msg(1, 'user', 'Also keep staging on npm release.'),
      ],
    },
  });
  await env.pctx.store.writeRawEntry('project_reverted.md', { name: 'Reverted', type: 'project', body: 'Original.' });
  env.setChild(async (_task, invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const { version } = JSON.parse((await invoke('dream_read_note', { file: 'project_reverted.md' })).split('\n')[0]);
    await invoke('dream_submit', {
      done: false,
      changes: [
        {
          file: 'project_release.md',
          op: 'write',
          name: 'Release',
          type: 'project',
          body: 'Use pnpm release.',
          rationale: '  Prevents running npm release\n  in production by mistake.  ',
          citations: [{ session_id: 's1', seq: 0, quote: 'Use pnpm release instead of npm release.' }],
        },
        {
          file: 'project_secret.md',
          op: 'write',
          name: 'Staging',
          type: 'project',
          body: 'Keep staging on npm release.',
          rationale: 'Avoids leaking sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD here.',
          citations: [{ session_id: 's1', seq: 1, quote: 'Also keep staging on npm release.' }],
        },
        {
          file: 'project_reverted.md',
          op: 'edit',
          old_text: 'Original.',
          body: 'Original.',
          version,
          rationale: 'Should not appear because edit is UNCHANGED.',
          citations: [{ session_id: 's1', seq: 1, quote: 'Also keep staging on npm release.' }],
        },
        {
          file: 'project_temp.md',
          op: 'write',
          name: 'Temp',
          type: 'project',
          body: 'Temporary note.',
          rationale: 'Should not appear after temp file is deleted from shadow.',
          citations: [{ session_id: 's1', seq: 1, quote: 'Also keep staging on npm release.' }],
        },
      ],
    });
    await invoke('dream_submit', {
      done: true,
      changes: [{
        file: 'project_temp.md',
        op: 'delete',
        citations: [{ session_id: 's1', seq: 1, quote: 'Also keep staging on npm release.' }],
      }],
    });
    return { stopReason: 'completed', output: [], structured: { finished: true } };
  });
  const run = await env.run();
  assert.equal(run.ready, true, run.error);
  const pending = env.pctx.state.snapshot().dreamPending[0];
  assert.deepEqual(pending.rationales, {
    'project_release.md': 'Prevents running npm release in production by mistake.',
  });

  // Without rationale: the pending batch has no rationales key
  const envNoRat = await dreamEnv(t);
  envNoRat.setChild(async (_task, invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_submit', {
      done: true,
      changes: [{
        file: 'project_test.md',
        op: 'write',
        name: 'Test',
        type: 'project',
        body: 'Use pnpm test.',
        citations: [{ session_id: 's1', seq: 0, quote: 'We use pnpm test for unit checks.' }],
      }],
    });
    return { stopReason: 'completed', output: [], structured: { finished: true } };
  });
  const run2 = await envNoRat.run();
  assert.equal(run2.ready, true, run2.error);
  const pending2 = envNoRat.pctx.state.snapshot().dreamPending[0];
  assert.equal(Object.hasOwn(pending2, 'rationales'), false);
});

test('Dream roleBoundary allows single-session durable facts for unextracted sessions, supports dialogue mode, settles read-only exploration, and caps auto batch event volume', async (t) => {
  // 1. Read-only exploration with 0 failures settles as low-signal when already auto-extracted
  const readOnlyCandidate = {
    id: 's-ro',
    bounds: {
      lastSeq: 3,
      tools: [toolResult(2, 'c1', 'file content')],
      all: new Map([
        [0, msg(0, 'user', 'Inspect config')],
        [1, toolCall(1, 'c1', 'read', { path: 'a.js' })],
        [2, toolResult(2, 'c1', 'file content')],
        [3, msg(3, 'assistant', 'Done.')],
      ]),
    },
  };
  assert.equal(isLowSignalAutoExtracted(readOnlyCandidate, { extractSeq: 3 }), true);

  // 2. mode: "dialogue" omits successful tool calls and intermediate assistant monologue
  const env = await dreamEnv(t, { autoExtract: true }, {
    s1: {
      createdAt: Date.UTC(2026, 10, 1),
      events: [
        msg(0, 'user', 'Check the build'),
        msg(1, 'assistant', 'INTERMEDIATE_MONOLOGUE'),
        toolCall(2, 'c1', 'bash', { command: 'pnpm build' }),
        toolResult(3, 'c1', 'ok'),
        msg(4, 'assistant', 'Build is green.'),
      ],
    },
  });
  let dialoguePage = '';
  let workPage = '';
  env.setChild(async (_task, invoke) => {
    dialoguePage = await invoke('dream_read_session', { session_id: 's1', mode: 'dialogue' });
    workPage = await invoke('dream_read_session', { session_id: 's1', mode: 'work' });
    return { stopReason: 'completed', output: [], structured: { done: true, changes: [] } };
  });
  await env.run();
  assert.match(env.prompts[0], /For sessions not marked "already auto-extracted"/u);
  assert.match(env.prompts[0], /non-code workspaces/u);
  assert.equal(JSON.parse(dialoguePage.split('\n')[0]).mode, 'dialogue');
  assert.doesNotMatch(dialoguePage, /INTERMEDIATE_MONOLOGUE|pnpm build/u);
  assert.match(workPage, /INTERMEDIATE_MONOLOGUE/u);
  assert.match(workPage, /pnpm build/u);

  // 3. Automatic Dream caps per-run batch size by event volume while keeping at least one session
  const makeEvents = (n, tag) => Array.from({ length: n }, (_, i) => (
    i % 2 === 0 ? msg(i, 'user', `${tag} turn ${i}`) : msg(i, 'assistant', `${tag} reply ${i}`)
  ));
  const eBig = await dreamEnv(t, { autoExtract: true, dreamMaxSessions: 10 }, {
    big1: { createdAt: Date.UTC(2026, 10, 1), events: makeEvents(500, 'BIG1') },
    big2: { createdAt: Date.UTC(2026, 10, 2), events: makeEvents(500, 'BIG2') },
    small3: { createdAt: Date.UTC(2026, 10, 3), events: makeEvents(20, 'SMALL3') },
  });
  await eBig.run({ trigger: 'auto' });
  assert.match(eBig.prompts[0], /^- big1 \|/mu);
  assert.doesNotMatch(eBig.prompts[0], /^- big2 \|/mu, 'second 500-event session exceeds 800-event auto budget and waits for next run');
  assert.match(eBig.prompts[0], /^- small3 \|/mu, 'small session still fits within the 800-event auto budget');
});

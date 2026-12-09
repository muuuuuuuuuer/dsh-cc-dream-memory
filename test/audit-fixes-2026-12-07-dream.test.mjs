/**
 * Regression suite for Dream, shadow publication, undo, citation, and Wiki fixes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { readLedger } from '../src/verification-ledger.js';
import { captureShadowDraft, restoreShadowDraft, shadowPathsOf } from '../src/dream-shadow.js';
import { MemoryStore } from '../src/store.js';
import { registerCommands } from '../src/commands.js';
import { mountDreamFixture, toolsEnv } from './v10-helpers.mjs';
import { withCordis } from './helpers.mjs';
import { buildFocus } from '../src/dream-focus.js';
import { pendingCounterexamples } from '../src/recall-outcomes.js';

const event = (seq, type, text) => ({
  seq,
  type,
  time: Date.UTC(2026, 10, 20, 9, seq),
  data: { message: { role: type.split('/')[0], content: [{ type: 'text', text }] } },
});

async function setupDream(t, config = {}) {
  const env = await toolsEnv(t, { autoDreamEnabled: false, ...config });
  const sessions = {
    s1: [event(0, 'user/message', 'Use pnpm release on production and keep staging on npm release.')],
  };
  env.host.services.sessionQuery = {
    filterSessions: async () => Object.keys(sessions).map((id) => ({ header: { id, cwd: env.workspaceDir, createdAt: Date.UTC(2026, 10, 1) } })),
    readSession: async (id) => ({ events: structuredClone(sessions[id] ?? []) }),
  };
  const parent = { id: 'lead-1', session: { header: { id: 'lead-1', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };
  let play = async () => {};
  env.host.services.subagents = {
    async startActivation(spec) {
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await play(invoke, spec);
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  return {
    ...env,
    parent,
    sessions,
    run: (options = {}) => env.runtime.dream({ pctx: env.pctx, agent: parent, ...options }),
    child: (fn) => { play = fn; },
  };
}

test('dream undo restores userPriorVerification for shared user-layer edits', async (t) => {
  const env = await setupDream(t);
  const user = await env.runtime.userContext(env.pctx);
  const saved = await user.store.saveEntry({
    name: 'role', type: 'user', description: 'Role', content: 'STATUS: current\nUser writes Rust.',
  });
  const service = (await import('../src/status.js')).createStatusService(env.runtime);
  const { recordVerifiedEntry } = await import('../src/verification-ledger.js');
  const beforeLedger = await recordVerifiedEntry({
    store: user.store, scope: 'project', file: saved.file, name: 'role', description: 'Role',
    bodyHash: saved.bodyHash, source: 'user',
  });
  assert.ok(beforeLedger);

  const quote = 'I moved from Rust to Go for work.';
  env.sessions.s1 = [event(0, 'user/message', quote)];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_submit', {
      changes: [{
        file: `user-layer--${saved.file}`, op: 'write', name: 'role', type: 'user',
        description: 'Role', body: 'STATUS: current\nUser writes Go.',
        citations: [{ session_id: 's1', seq: 0, quote }],
      }],
      done: true,
    });
  });
  const res = await env.run();
  assert.equal(res.ready, true, res.error);
  const sw = await env.runtime.switchDream({ pctx: env.pctx, runId: res.runId, confirm: [`user-layer--${saved.file}`] });
  assert.equal(sw.ok, true);

  const midLedger = await readLedger(user.store, 'project');
  assert.notEqual(midLedger.entries[saved.file].bodyHash, beforeLedger.bodyHash);

  const undone = await service.dream(env.pctx, { agent: env.parent, action: 'undo' });
  assert.equal(undone.ok, true);
  const afterLedger = await readLedger(user.store, 'project');
  assert.equal(afterLedger.entries[saved.file].bodyHash, beforeLedger.bodyHash);
});

test('dream_list_notes hides revoked-session notes from both list and include_body search', async (t) => {
  const env = await setupDream(t);
  await env.pctx.store.saveEntry({ name: 'normal note', type: 'project', description: 'Safe topic', content: 'Safe topic body' });
  await env.pctx.store.writeRawEntry('project_secret_revoked.md', {
    scope: 'project', type: 'project', name: 'Revoked secret', description: 'RevokedMarker', body: 'RevokedMarker body text',
    source: { sessionId: 'sess-revoked', via: 'tool:memory_save' },
  });
  await env.pctx.state.setSessionFlag('sess-revoked', 'revoke', true);

  let listPayload;
  let searchPayload;
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    listPayload = JSON.parse(await invoke('dream_list_notes', {}));
    searchPayload = JSON.parse(await invoke('dream_list_notes', { query: 'RevokedMarker', include_body: true }));
    await invoke('dream_submit', { changes: [], done: true });
  });
  await env.run();
  assert.equal(listPayload.items.some((item) => item.file === 'project_secret_revoked.md'), false);
  assert.equal(searchPayload.items.length, 0);
});

test('agent-memory citations record evidence_sessions and block publish if subagent session is revoked', async (t) => {
  const env = await setupDream(t, { subagentMemory: 'own' });
  const subCtx = await env.runtime._agentContextFor(env.pctx, undefined, 'explore');
  const subNote = await subCtx.store.saveEntry({
    name: 'sub finding', type: 'project', description: 'Sub finding', content: 'Staging port is 9090.',
    source: { sessionId: 'sub-agent-1', via: 'tool:memory_save' },
  });

  let submitReply = '';
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_read_note', { file: `agent:explore/${subNote.file}` });
    submitReply = await invoke('dream_submit', {
      changes: [{
        file: 'project_port.md', op: 'write', name: 'port', type: 'project',
        description: 'Port', body: 'Staging port is 9090.',
        citations: [{ memory_file: `agent:explore/${subNote.file}`, quote: 'Staging port is 9090.' }],
      }],
      done: true,
    });
  });
  const res = await env.run();
  assert.equal(res.ready, true, res.error);
  assert.match(submitReply, /^WROTE project_port\.md/u);

  await env.pctx.state.setSessionFlag('sub-agent-1', 'revoke', true);
  const sw = await env.runtime.switchDream({ pctx: env.pctx, runId: res.runId, confirm: ['project_port.md'] });
  assert.equal(sw.ok, false, JSON.stringify(sw));
  assert.equal(sw.error, 'evidence-required', JSON.stringify(sw));
  assert.match(sw.message, /withdrawn|changed/iu);
});

test('a Wiki guide cannot cite a note whose recalled step failed until Dream reviews that failure', async (t) => {
  const env = await setupDream(t);
  const file = 'project_heron.md';
  const quote = 'HERON-503: Run `heron rebuild --env staging`.';
  await env.pctx.store.writeRawEntry(file, { type: 'project', name: 'Heron', description: 'HERON-503 recovery', body: quote });
  const { revision } = await env.pctx.store.readEntry(file);
  await env.pctx.state.recordRecallOutcomeSignal([file], 'failed', 1000, { revision, receipt: 'staging-run', environment: 'staging',
    evidence: { sessionId: 'staging-run', seq: 6 } });
  let reply = '';
  let offered = 's1';
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: offered });
    reply = await invoke('dream_submit', { done: true, changes: [{
      file: 'wiki_heron.md', op: 'write', type: 'wiki', description: 'Recovering HERON-503',
      body: 'STATUS: current\nRun `heron rebuild --env staging`.', citations: [{ memory_file: file, quote }],
    }] });
  });
  await env.run();
  assert.match(reply, /project_heron\.md failed when its recalled step was run, and that failure is not reviewed yet/u);

  await env.pctx.state.markRecallOutcomesReviewed([{ file, recall: { revision, observations: [{ kind: 'failed', sessionId: 'staging-run', seq: 6 }] } }]);
  reply = '';
  offered = 's2';
  env.sessions.s2 = [event(0, 'user/message', 'Write the HERON-503 guide.')];
  await env.run();
  assert.match(reply, /^WROTE wiki_heron\.md/u);
});

test('Dream that edits a failed note and reads its draft again still settles the failure', async (t) => {
  const env = await setupDream(t);
  const file = 'project_heron.md';
  await env.pctx.store.writeRawEntry(file, { type: 'project', name: 'Heron', description: 'HERON-503 recovery',
    body: 'On HERON-503 run `heron rebuild --env staging`.' });
  const { revision } = await env.pctx.store.readEntry(file);
  await env.pctx.state.recordRecallOutcomeSignal([file], 'failed', 1000, { revision, receipt: 'staging-run', environment: 'staging',
    evidence: { sessionId: 'staging-run', seq: 6 } });
  const quote = 'If the rebuild ends with HERON-619, stop and collect the report.';
  env.sessions.s1 = [event(0, 'user/message', quote)];
  const focus = await buildFocus(env.pctx, { onUse: true });
  assert.deepEqual(focus.files, [{ file, reason: 'execution-feedback' }]);
  let reply = '';
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const { version } = JSON.parse((await invoke('dream_read_note', { file })).split('\n')[0]);
    reply = await invoke('dream_submit', { changes: [{ file, op: 'edit', version, old_text: 'staging`.',
      body: 'staging`. ' + quote, citations: [{ session_id: 's1', seq: 0, quote }] }] });
    await invoke('dream_read_note', { file });
    await invoke('dream_submit', { done: true });
  });
  await env.run({ trigger: 'auto', reason: 'targeted-maintenance', focus: focus.text, maintenance: focus.maintenance, reviewSessionIds: ['s1'] });
  assert.match(reply, /^WROTE project_heron\.md/u);
  await env.pctx.state.read();
  assert.deepEqual(pendingCounterexamples(env.pctx.state.snapshot().recallOutcomes[file], revision), []);
});

test('wiki rejects user-layer--* links and citations in dream_submit; restoreShadowDraft syncs wiki_index.md', async (t) => {
  const env = await setupDream(t);
  const user = await env.runtime.userContext(env.pctx);
  const userSaved = await user.store.saveEntry({ name: 'pref', type: 'user', description: 'Pref', content: 'STATUS: current\nPrefer terse replies.' });
  const quote = 'Always verify release builds in staging first.';
  env.sessions.s1 = [event(0, 'user/message', quote)];

  let badLinkReply = '';
  let badCiteReply = '';
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    badLinkReply = await invoke('dream_submit', {
      changes: [{
        file: 'wiki_guide.md', op: 'write', type: 'wiki', description: 'Guide',
        body: `STATUS: current\nSee [[user-layer--${userSaved.file}]].`,
        citations: [{ session_id: 's1', seq: 0, quote }],
      }],
    });
    badCiteReply = await invoke('dream_submit', {
      changes: [{
        file: 'wiki_guide.md', op: 'write', type: 'wiki', description: 'Guide',
        body: 'STATUS: current\nVerify release builds in staging first.',
        citations: [{ memory_file: `user-layer--${userSaved.file}`, quote: 'Prefer terse replies.' }],
      }],
      done: true,
    });
  });
  await env.run();
  assert.match(badLinkReply, /user-layer--/u);
  assert.match(badCiteReply, /shared user-layer/iu);

  // restoreShadowDraft syncs wiki_index.md
  const shadowDir = shadowPathsOf(env.pctx.paths, path.join(env.pctx.paths.projectDir, 'sync-test'));
  const shadowStore = new MemoryStore({ paths: shadowDir, getConfig: () => env.runtime.config });
  await shadowStore.ensure();
  await shadowStore.writeRawEntry('wiki_alpha.md', { type: 'wiki', name: 'Alpha', description: 'Alpha guide', body: 'STATUS: current\nAlpha body', wiki: { category: 'Ops' } });
  const draft = await captureShadowDraft(shadowStore, ['wiki_alpha.md']);
  await shadowStore.trashEntry('wiki_alpha.md', { scope: 'project' });
  assert.equal(await shadowStore.readEntry('wiki_index.md').catch(() => null), null);
  await restoreShadowDraft(shadowStore, draft, { exactIndex: true });
  const idx = await shadowStore.readEntry('wiki_index.md');
  assert.match(idx.body, /wiki_alpha\.md/u);
});

test('dream abortAll (plugin disposal) does not trigger 24h auto-Dream cancel cooldown', async (t) => {
  const env = await setupDream(t, { autoDreamEnabled: true, minHours: 24 });
  env.host.services.subagents = {
    async startActivation(spec) {
      const result = new Promise((resolve) => {
        spec.signal.addEventListener('abort', () => resolve({ stopReason: 'aborted', output: [] }), { once: true });
      });
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  const started = await env.runtime.startDream(env.pctx, { trigger: 'auto', reason: 'scheduled' });
  assert.equal(started.started, true);
  await env.runtime.abortAllDreamRuns?.();
  await started.done;
  assert.equal(env.pctx.state.snapshot().lastAutoCancelAt, 0);
});

test('commands: partial group discard succeeds and partial group reject does not claim switch applied', async (t) => {
  const env = await setupDream(t);
  await env.pctx.store.saveEntry({ name: 'note a', type: 'project', description: 'A', content: 'Old A' });
  await env.pctx.store.saveEntry({ name: 'note b', type: 'project', description: 'B', content: 'Old B' });
  env.sessions.s1 = [event(0, 'user/message', 'Update A to New A and update B to New B.')];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_submit', {
      changes: [
        { file: 'project_note_a.md', op: 'write', body: 'STATUS: current\nNew A', citations: [{ session_id: 's1', seq: 0, quote: 'Update A to New A' }] },
        { file: 'project_note_b.md', op: 'write', body: 'STATUS: current\nNew B', citations: [{ session_id: 's1', seq: 0, quote: 'update B to New B' }] },
      ],
      done: true,
    });
  });
  const { pendingProposalViews } = await import('../src/dream-proposals.js');
  const res = await env.run();
  assert.equal(res.ready, true, res.error);
  const views = pendingProposalViews(env.pctx.state.snapshot());
  assert.equal(views.length, 2);

  let registered = null;
  const cmdCtx = withCordis({
    ...env.host.services,
    workingDirectory: { ensure: async () => env.workspaceDir },
    commands: { register(def) { if (def.name === 'memory') registered = def; return () => {}; } },
  });
  const dispose = registerCommands(cmdCtx, env.runtime);
  t.after(() => dispose?.());
  const invokeCmd = (raw) => registered.handler({ agent: env.parent, rawInput: raw, sessionId: env.parent.id });

  const discardGroup1 = await invokeCmd(`dream discard --run ${views[0].runId}`);
  assert.equal(discardGroup1.kind, 'success');
  assert.match(discardGroup1.text, /deferred/iu);

  const rejectGroup2 = await invokeCmd(`dream switch --run ${views[1].runId} --reject ${views[1].files[0].file}`);
  assert.equal(rejectGroup2.kind, 'success');
  assert.match(rejectGroup2.text, /rejected/iu);
  assert.doesNotMatch(rejectGroup2.text, /switched/iu);
});

/**
 * Dream sees the shared user notes read-only (`user-layer--<file>`): it may read
 * and cite them, and any change to one is refused.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventData, mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const MOVE = 'I moved from Rust to Go this year, so I write Go now.';
const event = (seq, type, text) => ({
  seq, type, time: Date.UTC(2026, 10, 20, 9, seq),
  data: eventData(type, { role: type.split('/')[0], content: [{ type: 'text', text }] }),
});
const USER_FILE = 'user_role.md';
const SHADOW_NAME = 'user-layer--user_role.md';
const cite = { session_id: 's1', seq: 0, quote: MOVE };

async function setup(t, config = {}) {
  const env = await toolsEnv(t, { autoDreamEnabled: false, ...config });
  const sessions = { s1: [event(0, 'user/message', MOVE)] };
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 's1', cwd: env.workspaceDir, createdAt: Date.UTC(2026, 10, 1) } }],
    readSession: async (id) => ({ events: structuredClone(sessions[id] ?? []) }),
  };
  const parent = { id: 'lead-1', session: { header: { id: 'lead-1', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };
  const starts = [];
  let play = async () => {};
  env.host.services.subagents = {
    async startActivation(spec) {
      starts.push(spec);
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await play(invoke, spec);
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  const user = await env.runtime.userContext(env.pctx);
  if (user) {
    await user.store.saveEntry({ name: 'role', type: 'user', description: 'who I am', content: 'User is a Rust engineer.' });
  }
  return {
    ...env, parent, starts, user,
    run: (options = {}) => env.runtime.dream({ pctx: env.pctx, agent: parent, ...options }),
    pending: () => env.pctx.state.snapshot().dreamPending[0],
    child: (fn) => { play = fn; },
  };
}

const edit = (over = {}) => ({
  file: SHADOW_NAME, op: 'write', name: 'role', type: 'user', description: 'who I am',
  body: 'User is a Go engineer.', citations: [cite], ...over,
});
const propose = (changes) => (invoke) => invoke('dream_submit', { changes, done: true });

test('without the shared layer Dream sees no user-layer notes', async (t) => {
  const env = await setup(t, { userMemory: 'project' });
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_submit', { changes: [], done: true });
  });
  await env.run();
  assert.ok(!env.starts[0].prompt[0].text.includes('user-layer--'));
});

test('Dream cannot change a shared note: edit, delete, create, merge and move are refused', async (t) => {
  const env = await setup(t);
  const replies = [];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    replies.push(await propose([edit()])(invoke));
    replies.push(await propose([{ file: SHADOW_NAME, op: 'delete', citations: [cite] }])(invoke));
    replies.push(await propose([edit({ file: 'user-layer--user_new.md', name: 'new' })])(invoke));
    replies.push(await invoke('dream_submit', { changes: [{ file: 'project_go.md', op: 'write', name: 'go', type: 'project',
      description: 'Language in use', body: 'Go is used now.', merges: [SHADOW_NAME], citations: [cite] }], done: true }));
    replies.push(await invoke('dream_submit', { changes: [{ file: SHADOW_NAME, op: 'delete', moved_to: 'project_go.md', citations: [cite] }], done: true }));
  });
  await env.run();
  for (const reply of replies) assert.match(reply, /shared user notes are read-only for Dream/u);
  assert.equal(env.pending(), undefined, 'nothing is proposed');
  assert.match((await env.user.store.readEntry(USER_FILE)).body, /Rust engineer/u);
});

test('Dream reads and cites a shared note in a project note', async (t) => {
  const env = await setup(t);
  const replies = [];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    replies.push(await invoke('dream_read_note', { file: SHADOW_NAME }));
    replies.push(await propose([{
      file: 'project_go.md', op: 'write', name: 'go', type: 'project',
      description: 'Language in use', body: 'The user uses Go.',
      citations: [{ memory_file: SHADOW_NAME, quote: 'User is a Rust engineer.' }],
    }])(invoke));
  });
  await env.run();
  assert.match(env.starts[0].prompt[0].text, /user-layer--user_role\.md/u);
  assert.match(replies[0], /Rust engineer/u);
  assert.match(replies[1], /WROTE project_go\.md/u);
  const batch = env.pending();
  assert.ok(batch);
  const decision = await env.runtime.switchDream({ pctx: env.pctx, runId: batch.runId, confirm: batch.files.map(f => f.file) });
  assert.equal(decision.ok, true, JSON.stringify(decision));
  assert.match((await env.pctx.store.readEntry('project_go.md')).body, /Go/u);
  assert.match((await env.user.store.readEntry(USER_FILE)).body, /Rust engineer/u);
});

test('Dream reading a shared note without citing it still applies cleanly and detects real user-layer edits', async (t) => {
  const env = await setup(t);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_read_note', { file: SHADOW_NAME });
    await propose([{
      file: 'project_go.md', op: 'write', name: 'go', type: 'project',
      description: 'Language in use', body: 'The project uses Go now.',
      citations: [cite],
    }])(invoke);
  });
  await env.run();
  const batch = env.pending();
  assert.ok(batch);
  assert.ok(batch.analysisFiles.includes(SHADOW_NAME), 'read shared note is recorded as an analysis dependency');
  const decision = await env.runtime.switchDream({ pctx: env.pctx, runId: batch.runId, confirm: batch.files.map(f => f.file) });
  assert.equal(decision.ok, true, JSON.stringify(decision));
  assert.match((await env.pctx.store.readEntry('project_go.md')).body, /Go/u);

  // If the read shared user note actually changed before apply, conflict detection still catches it.
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_read_note', { file: SHADOW_NAME });
    await propose([{
      file: 'project_go_2.md', op: 'write', name: 'go 2', type: 'project',
      description: 'Second Go note', body: 'Go is also used for CLI tools.',
      citations: [cite],
    }])(invoke);
  });
  await env.run();
  const second = env.pending();
  assert.ok(second);
  await env.user.store.writeRawEntry(USER_FILE, { type: 'user', description: 'who I am', body: 'User is a Go engineer now.' });
  const conflict = await env.runtime.switchDream({ pctx: env.pctx, runId: second.runId, confirm: second.files.map(f => f.file) });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error, 'conflict');
  assert.ok(conflict.conflicts.some((item) => item.file === SHADOW_NAME));
});

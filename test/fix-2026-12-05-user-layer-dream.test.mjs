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

test('Dream is shown the shared user notes under a prefix and may read them', async (t) => {
  const env = await setup(t);
  let read = '';
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    read = await invoke('dream_read_note', { file: SHADOW_NAME });
    await invoke('dream_submit', { changes: [], done: true });
  });
  const result = await env.run();
  assert.equal(result.ok, true, result.error);
  const prompt = env.starts[0].prompt[0].text;
  assert.ok(prompt.includes(SHADOW_NAME), 'the user note is listed with its prefix');
  assert.match(prompt, /Shared user-layer--<file> notes are read-only/u);
  assert.match(prompt, /only ordinary project notes may cite them/u);
  assert.match(read, /Rust engineer/u);
});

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

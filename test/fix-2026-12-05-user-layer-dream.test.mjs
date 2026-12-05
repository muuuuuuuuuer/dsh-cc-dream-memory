/**
 * 2026-12-05: Dream sees the shared user notes read-only (`user-layer--<file>`)
 * and may propose an edit or a deletion. Such a change is always held for the
 * reviewer, checked against the live note's hash, and written to the user store.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { selectSafeAutoApplyGroups } from '../src/dream-agent.js';
import { isUserLayerFile } from '../src/user-layer.js';
import { mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const MOVE = 'I moved from Rust to Go this year, so I write Go now.';
const event = (seq, type, text) => ({
  seq, type, time: Date.UTC(2026, 10, 20, 9, seq),
  data: { message: { role: type.split('/')[0], content: [{ type: 'text', text }] } },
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
    await user.store.saveEntry({ name: 'role', type: 'user', description: 'who I am', content: 'STATUS: current\nUser is a Rust engineer.' });
  }
  return {
    ...env, parent, starts, user,
    run: (options = {}) => env.runtime.dream({ pctx: env.pctx, agent: parent, ...options }),
    pending: () => env.pctx.state.snapshot().shadowPending,
    child: (fn) => { play = fn; },
  };
}

const edit = (over = {}) => ({
  file: SHADOW_NAME, op: 'write', name: 'role', type: 'user', description: 'who I am',
  body: 'STATUS: current\nUser is a Go engineer.', citations: [cite], ...over,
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
  assert.match(prompt, /Notes named user-layer--<file> are the shared user notes/u);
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

test('an edit to a shared note is held: explicit confirmation, hash-checked, written to the user store', async (t) => {
  const env = await setup(t, { dreamAutoApplySafe: true });
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const response = await propose([edit()])(invoke);
    assert.match(response, /WROTE/u);
  });
  const result = await env.run();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.autoApplied, undefined, 'never applied without the reviewer');
  const pending = env.pending();
  assert.deepEqual(pending.files, [{ file: SHADOW_NAME, action: 'changed' }]);
  const [proof] = pending.proofs;
  assert.equal(proof.highImpact, true);
  assert.equal(proof.requiresExplicitReview, true);
  assert.deepEqual(selectSafeAutoApplyGroups({ groups: pending.groups, files: pending.files, proofs: pending.proofs,
    evidence: pending.evidence, pendingSnapshot: env.pctx.state.snapshot(), runId: pending.runId }), []);
  assert.match((await env.user.store.readEntry(USER_FILE)).body, /Rust engineer/u, 'nothing is live yet');

  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: pending.runId })).error, 'evidence-required');
  const switched = await env.runtime.switchDream({ pctx: env.pctx, runId: pending.runId, confirm: [SHADOW_NAME] });
  assert.equal(switched.ok, true, JSON.stringify(switched));
  assert.deepEqual(switched.userLayer, { changed: 1, removed: 0 });
  const live = await env.user.store.readEntry(USER_FILE);
  assert.match(live.body, /Go engineer/u);
  assert.match(await env.user.store.indexText('project'), /user_role\.md/u);
  // The project saw none of it.
  const projectFiles = (await env.pctx.store.listEntries('project')).map(({ file }) => file);
  assert.ok(!projectFiles.some(isUserLayerFile));
  assert.doesNotMatch(await env.pctx.store.indexText('project'), /user-layer--/u);
  // The overwritten note is kept beside the run's backup.
  const kept = await fs.readFile(path.join(path.dirname(switched.backupDir), 'user-layer', USER_FILE), 'utf8');
  assert.match(kept, /Rust engineer/u);
  assert.equal(env.pending(), null);
});

test('a shared note edited after the run makes the switch stop before anything is written', async (t) => {
  const env = await setup(t);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await propose([edit()])(invoke);
  });
  await env.run();
  const { runId } = env.pending();
  await env.user.store.updateEntry(USER_FILE, { content: 'STATUS: current\nUser is a Rust and Zig engineer.' });
  const switched = await env.runtime.switchDream({ pctx: env.pctx, runId, confirm: [SHADOW_NAME] });
  assert.equal(switched.ok, false);
  assert.equal(switched.error, 'conflict');
  assert.deepEqual(switched.conflicts.map(({ file }) => file), [SHADOW_NAME]);
  assert.match((await env.user.store.readEntry(USER_FILE)).body, /Zig engineer/u, 'the newer edit survives');
  assert.ok(env.pending(), 'the proposal stays for the reviewer');
});

test('a deletion of a shared note goes to the user trash after confirmation', async (t) => {
  const env = await setup(t);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const response = await propose([{ file: SHADOW_NAME, op: 'delete', citations: [cite] }])(invoke);
    assert.match(response, /DELETED/u);
  });
  await env.run();
  const { runId } = env.pending();
  const switched = await env.runtime.switchDream({ pctx: env.pctx, runId, confirm: [SHADOW_NAME] });
  assert.equal(switched.ok, true, JSON.stringify(switched));
  assert.deepEqual(switched.userLayer, { changed: 0, removed: 1 });
  await assert.rejects(env.user.store.readEntry(USER_FILE), { code: 'NOT_FOUND' });
});

test('Dream cannot create a shared note or merge one into another note', async (t) => {
  const env = await setup(t);
  const replies = [];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    replies.push(await propose([edit({ file: 'user-layer--user_new.md', name: 'new' })])(invoke));
    replies.push(await invoke('dream_submit', { changes: [{ file: 'project_go.md', op: 'write', name: 'go', type: 'project',
      body: 'Go is used now.', merges: [SHADOW_NAME], citations: [cite] }], done: true }));
    replies.push(await invoke('dream_submit', { changes: [{ file: SHADOW_NAME, op: 'delete', moved_to: 'project_go.md', citations: [cite] }], done: true }));
  });
  await env.run();
  assert.match(replies[0], /can only be edited or deleted/u);
  assert.match(replies[1], /cannot be merged into, or retired into/u);
  assert.match(replies[2], /cannot be merged into, or retired into/u);
});

test('the reviewer\'s diff compares the proposal with the live shared note', async (t) => {
  const env = await setup(t);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await propose([edit()])(invoke);
  });
  await env.run();
  const { createStatusService } = await import('../src/status.js');
  const diff = await createStatusService(env.runtime).dreamDiff(env.pctx, env.pending().groups[0].id, SHADOW_NAME);
  assert.match(diff.before, /Rust engineer/u);
  assert.match(diff.after, /Go engineer/u);
  assert.equal(diff.highImpact, true);
});

/**
 * 2026-12-05: undoing a Dream switch also restores the shared user notes it
 * changed or removed, and refuses (restoring nothing) when one was edited since.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const MOVE = 'I moved from Rust to Go this year, so I write Go now.';
const event = (seq, type, text) => ({
  seq, type, time: Date.UTC(2026, 10, 20, 9, seq),
  data: { message: { role: type.split('/')[0], content: [{ type: 'text', text }] } },
});
const USER_FILE = 'user_role.md';
const SHADOW_NAME = 'user-layer--user_role.md';
const cite = { session_id: 's1', seq: 0, quote: MOVE };

async function setup(t) {
  const env = await toolsEnv(t, { autoDreamEnabled: false });
  const sessions = { s1: [event(0, 'user/message', MOVE)] };
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 's1', cwd: env.workspaceDir, createdAt: Date.UTC(2026, 10, 1) } }],
    readSession: async (id) => ({ events: structuredClone(sessions[id] ?? []) }),
  };
  const parent = { id: 'lead-1', session: { header: { id: 'lead-1', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };
  let changes = [];
  env.host.services.subagents = {
    async startActivation(spec) {
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await invoke('dream_read_session', { session_id: 's1' });
        await invoke('dream_submit', { changes, done: true });
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  const user = await env.runtime.userContext(env.pctx);
  await user.store.saveEntry({ name: 'role', type: 'user', description: 'who I am', content: 'STATUS: current\nUser is a Rust engineer.' });
  const original = (await user.store.readEntry(USER_FILE)).raw;
  return {
    ...env, user, original,
    /** Run Dream with `next`, confirm the shared note, and return the switch result. */
    async switchWith(next) {
      changes = next;
      const ran = await env.runtime.dream({ pctx: env.pctx, agent: parent });
      assert.equal(ran.ok, true, ran.error);
      const { runId } = env.pctx.state.snapshot().shadowPending;
      const switched = await env.runtime.switchDream({ pctx: env.pctx, runId, confirm: [SHADOW_NAME] });
      assert.equal(switched.ok, true, JSON.stringify(switched));
      return switched;
    },
    undo: () => env.runtime.undoLastDream(env.pctx),
  };
}

const edit = () => ({
  file: SHADOW_NAME, op: 'write', name: 'role', type: 'user', description: 'who I am',
  body: 'STATUS: current\nUser is a Go engineer.', citations: [cite],
});
const remove = () => ({ file: SHADOW_NAME, op: 'delete', citations: [cite] });

test('the switch meta records each shared note, its action and the hash it left live', async (t) => {
  const env = await setup(t);
  const switched = await env.switchWith([edit()]);
  const meta = JSON.parse(await fs.readFile(path.join(path.dirname(switched.backupDir), 'meta.json'), 'utf8'));
  const live = (await env.user.store.readEntry(USER_FILE)).raw;
  assert.equal(meta.userLayer.length, 1);
  assert.equal(meta.userLayer[0].name, USER_FILE);
  assert.equal(meta.userLayer[0].action, 'changed');
  assert.match(meta.userLayer[0].hash, /^sha256:[0-9a-f]{64}$/u);
  const { createHash } = await import('node:crypto');
  assert.equal(meta.userLayer[0].hash, `sha256:${createHash('sha256').update(live).digest('hex')}`);
  assert.ok(!meta.files.some((file) => file.startsWith('user-layer--')), 'the project file list stays project-only');
});

test('undo puts an edited shared note back exactly as it was', async (t) => {
  const env = await setup(t);
  await env.switchWith([edit()]);
  assert.match((await env.user.store.readEntry(USER_FILE)).body, /Go engineer/u);
  const undone = await env.undo();
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.deepEqual(undone.userRestored, [USER_FILE]);
  assert.equal((await env.user.store.readEntry(USER_FILE)).raw, env.original);
  assert.match(await env.user.store.indexText('project'), /user_role\.md/u);
});

test('undo brings a deleted shared note back from the kept copy', async (t) => {
  const env = await setup(t);
  await env.switchWith([remove()]);
  await assert.rejects(env.user.store.readEntry(USER_FILE), { code: 'NOT_FOUND' });
  const undone = await env.undo();
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.deepEqual(undone.userRestored, [USER_FILE]);
  assert.equal((await env.user.store.readEntry(USER_FILE)).raw, env.original);
  assert.match(await env.user.store.indexText('project'), /user_role\.md/u);
});

test('undo refuses and restores nothing when the shared note was edited after the switch', async (t) => {
  const env = await setup(t);
  await env.switchWith([edit()]);
  await env.user.store.updateEntry(USER_FILE, { content: 'STATUS: current\nUser is a Go and Zig engineer.' });
  const undone = await env.undo();
  assert.equal(undone.ok, false);
  assert.equal(undone.error, 'conflict');
  assert.deepEqual(undone.conflicts.map(({ file, reason }) => [file, reason]), [[SHADOW_NAME, 'edited since the switch']]);
  assert.match((await env.user.store.readEntry(USER_FILE)).body, /Zig engineer/u, 'the newer edit survives');
  // Still undoable once the conflict is gone: nothing was marked undone.
  assert.ok((await env.runtime.undoLastDream(env.pctx)).error === 'conflict');
});

test('undo refuses when a deleted shared note was recreated after the switch', async (t) => {
  const env = await setup(t);
  await env.switchWith([remove()]);
  await env.user.store.saveEntry({ name: 'role', type: 'user', description: 'again', content: 'A new note.' });
  const undone = await env.undo();
  assert.equal(undone.error, 'conflict');
  assert.equal(undone.conflicts[0].reason, 'recreated since the switch');
  assert.match((await env.user.store.readEntry(USER_FILE)).body, /A new note/u);
});

test('without the shared layer available undo reports a conflict instead of restoring only the project part', async (t) => {
  const env = await setup(t);
  await env.switchWith([edit()]);
  const original = env.runtime.userContext;
  env.runtime.userContext = async () => undefined;
  t.after(() => { env.runtime.userContext = original; });
  const undone = await env.undo();
  assert.equal(undone.ok, false);
  assert.equal(undone.error, 'conflict');
  assert.equal(undone.conflicts[0].file, SHADOW_NAME);
  assert.match((await env.user.store.readEntry(USER_FILE)).body, /Go engineer/u);
});

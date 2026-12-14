/**
 * Regression suite for Dream, shadow publication, undo, citation, and Wiki fixes.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { captureShadowDraft, restoreShadowDraft, shadowPathsOf } from '../src/dream-shadow.js';
import { MemoryStore } from '../src/store.js';
import { eventData, mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const event = (seq, type, text) => ({
  seq,
  type,
  time: Date.UTC(2026, 10, 20, 9, seq),
  data: eventData(type, { role: type.split('/')[0], content: [{ type: 'text', text }] }),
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

test('dream_list_notes hides revoked-session notes from both list and include_body search', async (t) => {
  const env = await setupDream(t);
  await env.pctx.store.saveEntry({ name: 'normal note', type: 'project', description: 'Safe topic', content: 'Safe topic body' });
  await env.pctx.store.writeRawEntry('project_secret_revoked.md', {
    scope: 'project', type: 'project', name: 'Revoked secret', description: 'RevokedMarker', body: 'RevokedMarker body text',
    source: { sessionId: 'sess-revoked', via: 'tool:memory_save' },
  });
  await env.pctx.state.setSessionFlag('sess-revoked', 'learn', false);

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

test('wiki rejects user-layer--* links and citations in dream_submit; restoreShadowDraft syncs wiki_index.md', async (t) => {
  const env = await setupDream(t);
  const user = await env.runtime.userContext(env.pctx);
  const userSaved = await user.store.saveEntry({ name: 'pref', type: 'user', description: 'Pref', content: 'Prefer terse replies.' });
  const quote = 'Always verify release builds in staging first.';
  env.sessions.s1 = [event(0, 'user/message', quote)];

  let badLinkReply = '';
  let badCiteReply = '';
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    badLinkReply = await invoke('dream_submit', {
      changes: [{
        file: 'wiki_guide.md', op: 'write', type: 'wiki', description: 'Guide',
        body: `See [[user-layer--${userSaved.file}]].`,
        citations: [{ session_id: 's1', seq: 0, quote }],
      }],
    });
    badCiteReply = await invoke('dream_submit', {
      changes: [{
        file: 'wiki_guide.md', op: 'write', type: 'wiki', description: 'Guide',
        body: 'Verify release builds in staging first.',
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
  await shadowStore.writeRawEntry('wiki_alpha.md', { type: 'wiki', name: 'Alpha', description: 'Alpha guide', body: 'Alpha body', wiki: { category: 'Ops' } });
  const draft = await captureShadowDraft(shadowStore, ['wiki_alpha.md']);
  await shadowStore.trashEntry('wiki_alpha.md', { scope: 'project' });
  assert.equal(await shadowStore.readEntry('wiki_index.md').catch(() => null), null);
  await restoreShadowDraft(shadowStore, draft, { exactIndex: true });
  const idx = await shadowStore.readEntry('wiki_index.md');
  assert.match(idx.body, /wiki_alpha\.md/u);
});

test('disposing a plugin cancels its manual Dream without publishing', async (t) => {
  const env = await setupDream(t);
  env.host.services.subagents = {
    async startActivation(spec) {
      const result = new Promise((resolve) => {
        spec.signal.addEventListener('abort', () => resolve({ stopReason: 'aborted', output: [] }), { once: true });
      });
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  const started = await env.runtime.startDream(env.pctx, { agent: env.parent });
  assert.equal(started.started, true);
  await env.runtime.abortBackground();
  assert.equal((await started.done).status, 'cancelled');
  assert.equal(env.pctx.state.snapshot().dreamPending.length, 0);
});

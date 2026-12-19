import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { buildHealth } from '../src/meta.js';
import { registerInjection } from '../src/inject.js';
import { memorySourcePolicy } from '../src/memory-source-policy.js';
import { projectSlug } from '../src/paths.js';
import { projectSessions } from '../src/project-sessions.js';
import { isDelegated } from '../src/session-kind.js';
import { commandEnv, toolsEnv } from './v10-helpers.mjs';

const read = { sessionId: 'reader', agent: { id: 'reader' } };

test('a profile-level learn-off flag gates the current session and its writes', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const { runtime, pctx, definitions } = env;
  await runtime.sourceState().setSessionFlag('profile-only', 'learn', false);
  const flags = await runtime.sessionFlags(pctx, 'profile-only');
  assert.equal(flags.learn, false);
  const saved = await definitions.get('memory_save').execute(
    { name: 'blocked', type: 'project', content: 'must not be written' },
    { sessionId: 'profile-only', agent: { id: 'profile-only' } },
  );
  assert.equal(saved.ok, false);
  assert.equal(saved.error, 'learn-off');
  assert.equal((await pctx.store.listEntries()).length, 0);
});

test('source evidence fails closed when sessionQuery is unavailable', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const { runtime, pctx, definitions } = env;
  await pctx.store.writeRawEntry('project_evidence.md', {
    type: 'project', body: 'Evidence', source: { evidenceSessions: ['gone-session'] },
  });
  delete env.host.services.sessionQuery;
  const allow = await memorySourcePolicy(runtime, pctx);
  const entry = await pctx.store.readEntry('project_evidence.md');
  assert.equal(await allow(entry), false);
  const result = await definitions.get('memory_read').execute({ file: 'project_evidence.md' }, read);
  assert.equal(result.ok, false);
});

test('source permissions recurse through Wiki dependencies and the shared user layer', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'global' });
  const { runtime, pctx, state } = env;
  const user = await runtime.userContext(pctx);
  await pctx.store.writeRawEntry('project_secret.md', {
    type: 'project', body: 'Secret', source: { sessionId: 'secret-session' },
  });
  await pctx.store.writeRawEntry('wiki_b.md', {
    type: 'wiki', description: 'B', body: 'B cites the secret',
    wiki: { cited: ['project_secret.md'] },
  });
  await pctx.store.writeRawEntry('wiki_a.md', {
    type: 'wiki', description: 'A', body: 'A cites B',
    wiki: { cited: ['wiki_b.md'] },
  });
  await user.store.writeRawEntry('user_role.md', {
    type: 'user', body: 'Shared note with a secret source',
    source: { sessionId: 'secret-session' },
  });
  await pctx.store.writeRawEntry('wiki_u.md', {
    type: 'wiki', description: 'U', body: 'U cites the shared note',
    wiki: { cited: ['user_role.md'] },
  });
  await state.setSessionFlag('secret-session', 'isolate', true);
  const allow = await memorySourcePolicy(runtime, pctx);
  for (const file of ['project_secret.md', 'user_role.md']) {
    const entry = file === 'user_role.md' ? await user.store.readEntry(file) : await pctx.store.readEntry(file);
    assert.equal(await allow(entry), false, file);
  }
  for (const file of ['wiki_b.md', 'wiki_a.md', 'wiki_u.md']) {
    assert.equal(await allow(await pctx.store.readEntry(file)), false, file);
  }
});

test('a host read-only session blocks model-facing memory writes and fails closed on policy errors', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  await env.pctx.store.writeRawEntry('project_existing.md', { type: 'project', body: 'Existing fact.' });
  env.host.services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) };
  const exec = {
    sessionId: 'readonly-host',
    agent: { id: 'readonly-host', session: { header: { cwd: env.workspaceDir } } },
  };
  const saved = await env.definitions.get('memory_save').execute(
    { name: 'blocked', type: 'project', content: 'must not be written' }, exec,
  );
  assert.equal(saved.ok, false);
  assert.equal(saved.error, 'host-read-only');
  const updated = await env.definitions.get('memory_update').execute(
    { file: 'project_existing.md', content: 'must not overwrite' }, exec,
  );
  assert.equal(updated.ok, false);
  assert.equal(updated.error, 'host-read-only');

  env.host.services.sandboxPolicy = { resolve: () => { throw new Error('sandbox unavailable'); } };
  const failedClosed = await env.definitions.get('memory_save').execute(
    { name: 'blocked-on-throw', type: 'project', content: 'must fail closed' }, exec,
  );
  assert.equal(failedClosed.ok, false);
  assert.equal(failedClosed.error, 'host-read-only');
  assert.equal((await env.pctx.store.listEntries()).length, 1);
});

test('a legacy pre-0.33 project directory produces a migration warning', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const { runtime, pctx } = env;
  const legacy = path.join(pctx.paths.root, 'projects', projectSlug(pctx.paths.projectRoot));
  await fs.mkdir(path.join(legacy, 'memory'), { recursive: true });
  const health = await buildHealth({ runtime, projectContext: pctx });
  assert.ok(health.warnings.some((warning) => /pre-0\.33/u.test(warning)), JSON.stringify(health.warnings));
});

test('/remember stores the origin project for a shared user note', async (t) => {
  const env = await commandEnv(t, { userMemory: 'global' });
  const reply = await env.commandDefinitions.get('remember').handler({
    rawInput: '--type=user Prefer Go for new services.',
    agent: { id: 'origin-session' },
    sessionId: 'origin-session',
  });
  assert.match(reply.text, /saved memory: user\//u);
  const user = await env.runtime.userContext(env.pctx);
  const entries = await user.store.listEntries('project');
  assert.equal(entries.length, 1);
  const page = await user.store.readEntry(entries[0].file);
  assert.equal(page.frontmatter.origin_project, env.pctx.paths.canonicalRoot ?? env.pctx.paths.projectRoot);
});

test('/remember honors a profile-level learn-off flag', async (t) => {
  const env = await commandEnv(t, { userMemory: 'project' });
  await env.runtime.sourceState().setSessionFlag('agent-1', 'learn', false);
  const reply = await env.commandDefinitions.get('remember').handler({
    rawInput: 'Do not store this.',
    agent: { id: 'agent-1' },
    sessionId: 'agent-1',
  });
  assert.equal(reply.kind, 'error');
  assert.match(reply.text, /learning is off/u);
});

test('source policy fails closed when user layer is unavailable for a user-layer-- dependency and respects project shadowing', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'global' });
  const { runtime, pctx, state } = env;
  const user = await runtime.userContext(pctx);
  await user.store.writeRawEntry('shared.md', { type: 'user', body: 'Withdrawn user note', source: { sessionId: 'secret-s' } });
  await pctx.store.writeRawEntry('shared.md', { type: 'project', body: 'Clean project note' });
  await pctx.store.writeRawEntry('wiki_project_shadow.md', {
    type: 'wiki', description: 'Cites project shared.md', body: 'Project body',
    wiki: { cited: ['shared.md'] },
  });
  await pctx.store.writeRawEntry('wiki_explicit_user.md', {
    type: 'wiki', description: 'Cites user-layer--shared.md', body: 'User body',
    wiki: { cited: ['user-layer--shared.md'] },
  });
  await state.setSessionFlag('secret-s', 'learn', false);

  const allowGlobal = await memorySourcePolicy(runtime, pctx);
  assert.equal(await allowGlobal(await pctx.store.readEntry('wiki_project_shadow.md')), true, 'project note shadows unrelated same-named user note');
  assert.equal(await allowGlobal(await pctx.store.readEntry('wiki_explicit_user.md')), false, 'explicit user-layer-- dependency is blocked');

  // Turning off global user memory must not fail-open an explicit user-layer-- dependency.
  await runtime.setOverrides({ userMemory: 'project' });
  const allowProjectOnly = await memorySourcePolicy(runtime, pctx);
  assert.equal(await allowProjectOnly(await pctx.store.readEntry('wiki_explicit_user.md')), false);
});

test('forSessionId follows live workingDirectory.get changes without a cwdHint', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const repoB = path.join(env.tmp, 'repo-b');
  await fs.mkdir(repoB, { recursive: true });
  let liveDir = env.workspaceDir;
  const agent = { id: 'live-switch', session: { id: 'live-switch', header: { id: 'live-switch', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  env.host.services.workingDirectory = {
    get: () => liveDir,
    ensure: async () => liveDir,
  };
  const first = await env.runtime.forAgent(agent);
  assert.equal(first.workspaceDir, env.workspaceDir);

  liveDir = repoB;
  const switched = await env.runtime.forSessionId(agent.id);
  assert.equal(switched.workspaceDir, repoB);
  assert.notEqual(switched.paths.memoryDir, first.paths.memoryDir);
});

test('DSH 0.3 session origin and delegationDepth distinguish rewind/side from subagents', async (t) => {
  assert.equal(isDelegated({ session: { header: { version: 4, parentSession: 's0', origin: 'rewind' } } }), false);
  assert.equal(isDelegated({ session: { header: { version: 4, parentSession: 's0', origin: 'side' } } }), false);
  assert.equal(isDelegated({ session: { header: { version: 4, parentSession: 's0' } } }), false);
  assert.equal(isDelegated({ session: { header: { version: 4, parentSession: 's0', origin: 'subagent', delegationDepth: 1 } } }), true);
  assert.equal(isDelegated({ session: { header: { delegationDepth: 1 } } }), true);
  assert.equal(isDelegated({ session: { header: { parentSession: 's0' } } }), true, 'legacy pre-v4 parentSession remains delegated');

  const env = await toolsEnv(t, { subagentMemory: 'off', userMemory: 'project' });
  const rewindAgent = { id: 'rewind-1', session: { id: 'rewind-1', header: { version: 4, id: 'rewind-1', parentSession: 'orig-1', origin: 'rewind', cwd: env.workspaceDir } } };
  const saved = await env.definitions.get('memory_save').execute(
    { name: 'from rewind', type: 'project', content: 'Rewind sessions can write memory normally.' },
    { sessionId: rewindAgent.id, agent: rewindAgent },
  );
  assert.equal(saved.ok, true, JSON.stringify(saved));

  env.host.services.sessionQuery = {
    filterSessions: async () => [
      { header: { version: 4, id: 'rewind-1', parentSession: 'orig-1', origin: 'rewind', cwd: env.workspaceDir, createdAt: 2 } },
      { header: { version: 4, id: 'sub-1', parentSession: 'orig-1', origin: 'subagent', delegationDepth: 1, cwd: env.workspaceDir, createdAt: 3 } },
    ],
  };
  const { sessions } = await projectSessions({ ctx: env.host, pctx: env.pctx, config: env.runtime.config });
  assert.deepEqual(sessions.map((s) => s.id), ['rewind-1']);
});

test('injection reflects host read-only mode and rebuilds on sandbox/mode and workspace-root/change events', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const repoB = path.join(env.tmp, 'repo-b-inject');
  await fs.mkdir(repoB, { recursive: true });
  await env.pctx.store.writeRawEntry('project_a.md', { type: 'project', description: 'Alpha fact', body: 'Alpha body' });
  const pctxB = await env.runtime.storeFor(repoB);
  await pctxB.store.writeRawEntry('project_b.md', { type: 'project', description: 'Beta fact', body: 'Beta body' });

  let mode = 'read-only';
  let liveDir = env.workspaceDir;
  env.host.services.sandboxPolicy = { resolve: () => ({ mode }) };
  env.host.services.workingDirectory = { get: () => liveDir, ensure: async () => liveDir };

  const agent = {
    id: 'live-events',
    session: { id: 'live-events', header: { id: 'live-events', cwd: env.workspaceDir } },
    ctx: {
      get: (name) => name === 'systemPrompt' ? { context: () => () => {} } : undefined,
      effect: (fn) => fn(),
    },
  };
  env.host.services.agents = { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] };
  t.after(registerInjection(env.host, env.runtime));
  await env.runtime.drain();

  assert.match(env.runtime.getInjectedText(agent.id), /Memory is read-only for this session/u);
  assert.match(env.runtime.getInjectedText(agent.id), /Alpha fact/u);

  mode = 'workspace-write';
  await env.host.emit('session/event', agent.session, { type: 'sandbox/mode', data: { mode } });
  await env.runtime.drain();
  assert.match(env.runtime.getInjectedText(agent.id), /Use memory_save/u);

  liveDir = repoB;
  await env.host.emit('session/event', agent.session, { type: 'workspace-root/change', data: { cwd: repoB } });
  await env.runtime.drain();
  assert.match(env.runtime.getInjectedText(agent.id), /Beta fact/u);
  assert.doesNotMatch(env.runtime.getInjectedText(agent.id), /Alpha fact/u);
});

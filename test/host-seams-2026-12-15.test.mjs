import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { POLICY_SECTION_NAME, registerInjection } from '../src/inject.js';
import { projectSessions, readSnapshot } from '../src/project-sessions.js';
import { toolsEnv, waitFor } from './v10-helpers.mjs';

test('host prompt policy is a system section; the runtime context carries only memory data', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  await env.pctx.store.saveEntry({
    name: 'alpha', type: 'project', description: 'Alpha', content: 'Alpha fact',
  });
  const sections = [];
  const contexts = [];
  const systemPrompt = {
    context(definition) { contexts.push(definition); return () => {}; },
    section(definition) { sections.push(definition); return () => {}; },
  };
  const agent = {
    id: 'section-agent',
    session: { id: 'section-agent', header: { id: 'section-agent', cwd: env.workspaceDir, version: 4 } },
    ctx: {
      get: (name) => (name === 'systemPrompt' ? systemPrompt : undefined),
      effect: (factory) => factory(),
    },
  };
  env.host.services.agents = {
    get: (id) => (id === agent.id ? agent : undefined),
    list: () => [agent],
  };
  const dispose = registerInjection(env.host, env.runtime);
  t.after(dispose);
  await env.runtime.drain();
  await waitFor(() => sections.length === 1 && contexts.length === 1
    && String(contexts[0].text?.() ?? '').includes('project_alpha.md'));

  assert.equal(sections[0].name, POLICY_SECTION_NAME);
  assert.equal(sections[0].interpolate, false);
  const policy = String(sections[0].text());
  assert.match(policy, /Current instructions and corrections win/);
  assert.match(policy, /memory_search/);
  assert.doesNotMatch(policy, /stop searching|Skip external lookup/);

  const contextText = String(contexts[0].text());
  assert.equal(contexts[0].required, false);
  assert.equal(contexts[0].interpolate, false);
  assert.match(contextText, /^<memory-context>\n/);
  assert.match(contextText, /project_alpha\.md/);
  assert.doesNotMatch(contextText, /Current instructions and corrections win/);
  assert.doesNotMatch(contextText, /memory_save for durable verified facts/);

  env.host.services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) };
  let releaseBuild;
  const origFlags = env.runtime.sessionFlags.bind(env.runtime);
  env.runtime.sessionFlags = async (...args) => {
    await new Promise((resolve) => { releaseBuild = resolve; });
    return origFlags(...args);
  };
  const modeChange = env.host.emit('session/event', agent.session, { type: 'sandbox/mode', data: { mode: 'read-only' } });
  // While the replacement build is still in flight, stale writable policy must already be cleared.
  assert.equal(String(sections[0].text()), '');
  await waitFor(() => typeof releaseBuild === 'function');
  releaseBuild();
  env.runtime.sessionFlags = origFlags;
  await modeChange;
  await env.runtime.drain();
  assert.match(String(sections[0].text()), /Memory is read-only for this session/);
  assert.doesNotMatch(String(contexts[0].text()), /memory_save for durable verified facts/);
});

test('workspace-root/change moves history and persisted project resolution to the current directory', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const oldDir = env.workspaceDir;
  const newDir = path.join(env.tmp, 'moved-project');
  await mkdir(newDir, { recursive: true });
  const header = { id: 'moved-session', cwd: oldDir, createdAt: 1, version: 4 };
  const events = [
    { type: 'user/message', seq: 0, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Earlier question' }] } },
    { type: 'workspace-root/change', seq: 1, data: { cwd: newDir } },
    { type: 'assistant/message', seq: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Answer here' }] } } },
  ];
  const query = {
    filterSessions: async () => [{ header }],
    readSession: async () => ({ session: header, events }),
  };
  env.host.services.sessionQuery = query;
  env.host.services.agents = { get: () => undefined, list: () => [] };
  env.host.services.sessionProjections = {
    getProjectionsFromCache: (_header, keys) => {
      const selected = Array.isArray(keys) ? keys : keys ? [...keys] : [];
      return selected.includes('workingDirectory')
        ? { values: { workingDirectory: newDir } }
        : undefined;
    },
  };
  const movedProject = { ...env.pctx, workspaceDir: newDir };

  const moved = await projectSessions({
    ctx: env.host,
    pctx: movedProject,
    config: env.runtime.config,
    signal: AbortSignal.timeout(2000),
  });
  assert.deepEqual(moved.sessions.map(({ id }) => id), ['moved-session']);
  assert.equal(moved.sessions[0].cwd, newDir);

  const newEvents = await readSnapshot(
    query, 'moved-session', AbortSignal.timeout(2000),
    (cwd) => path.resolve(cwd) === path.resolve(newDir),
  );
  assert.ok(Array.isArray(newEvents));
  const oldEvents = await readSnapshot(
    query, 'moved-session', AbortSignal.timeout(2000),
    (cwd) => path.resolve(cwd) === path.resolve(oldDir),
  );
  assert.equal(oldEvents, null);

  const resolved = await env.runtime.forSessionId('moved-session');
  assert.equal(resolved.workspaceDir, newDir);
});

test('Dream uses a compatible configured host subagent provider instead of the hardcoded name', async (t) => {
  const env = await toolsEnv(t, { dreamSubagentProvider: 'custom-provider' });
  env.host.services.subagents.getProvider = (name) => (name === 'custom-provider' ? {
    name: 'custom-provider',
    continuable: true,
    inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
  } : undefined);
  await env.runtime.dream({ pctx: env.pctx, force: true, trigger: 'manual', runId: 'custom-provider-run' });
  assert.equal(env.host.dreamStarts.length, 1);
  assert.equal(env.host.dreamStarts[0].provider, 'custom-provider');
});

test('Dream skips a configured provider that is missing or lacks the required capabilities', async (t) => {
  const env = await toolsEnv(t, { dreamSubagentProvider: 'missing-provider' });
  env.host.services.subagents.getProvider = () => undefined;
  const result = await env.runtime.dream({ pctx: env.pctx, force: true, trigger: 'manual', runId: 'missing-provider-run' });
  assert.equal(result.skipped, true);
  assert.equal(result.skipReason, 'dream-provider-unavailable');
  assert.match(result.errorDetail?.message ?? '', /not registered/);
  assert.equal(env.host.dreamStarts.length, 0);

  const partial = await toolsEnv(t, { dreamSubagentProvider: 'partial-provider' });
  partial.host.services.subagents.getProvider = (name) => (name === 'partial-provider' ? {
    name: 'partial-provider',
    continuable: true,
    inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: true, outputSchema: false, depthLimit: true },
  } : undefined);
  const rejected = await partial.runtime.dream({ pctx: partial.pctx, force: true, trigger: 'manual', runId: 'partial-provider-run' });
  assert.equal(rejected.skipped, true);
  assert.equal(rejected.skipReason, 'dream-provider-unavailable');
  assert.match(rejected.errorDetail?.message ?? '', /outputSchema/);
  assert.equal(partial.host.dreamStarts.length, 0);
});

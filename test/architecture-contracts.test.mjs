import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { createMemoryPlugin } from '../index.js';
import { resolveConfig } from '../src/config.js';
import { collectToolObservations, toolCoverageGaps } from '../src/dream-coverage.js';
import { dreamSwitchJournalPath, prepareShadow } from '../src/dream-shadow.js';
import { listSwitches } from '../src/dream.js';
import { attachRecall } from '../src/recall.js';
import { MemoryRuntime } from '../src/runtime.js';
import { MemoryStore } from '../src/store.js';
import { makeTempDir } from './helpers.mjs';
import { streamOf, toolsEnv } from './v10-helpers.mjs';

for (const interruptedAt of ['first-write', 'after-settlement']) {
  test('Dream switch recovers after a process exit at ' + interruptedAt, async (t) => {
    const { runtime, pctx } = await toolsEnv(t, { userMemory: 'project' });
    const files = ['project_first.md', 'project_second.md'];
    const runId = 'interrupted-switch';
    for (const file of files) await pctx.store.writeRawEntry(file, { type: 'project', body: 'Before ' + file });
    const { base, shadowStore } = await prepareShadow({ ...pctx, config: runtime.config, runId });
    const proofs = [];
    for (const file of files) {
      await shadowStore.writeRawEntry(file, { type: 'project', body: 'After ' + file });
      const { raw } = await shadowStore.readEntry(file);
      proofs.push({ file, action: 'changed', kind: 'preserved', revision: createHash('sha256').update(raw).digest('hex') });
    }
    await pctx.state.setShadowPending({
      dir: shadowStore.paths.memoryDir, createdAt: Date.now(), runId, summary: 'Two related edits',
      files: files.map((file) => ({ file, action: 'changed' })), base,
      groups: [{ id: runId + '~1', files, dependencies: [], fingerprint: 'group' }],
      proofs, counts: { added: 0, changed: 2, removed: 0 },
    });
    const index = await pctx.store.indexText();
    const childProgram = [
      "import path from 'node:path';",
      "import { MemoryRuntime } from './src/runtime.js';",
      "import { resolveConfig } from './src/config.js';",
      "const [cwd, memoryRoot, runId, interruptedAt] = process.argv.slice(1);",
      "const runtime = new MemoryRuntime(null, resolveConfig({ memoryRoot, userMemory: 'project' }));",
      "const pctx = await runtime.storeFor(cwd);",
      "if (interruptedAt === 'first-write') {",
      "  const write = pctx.store._atomicWrite.bind(pctx.store);",
      "  pctx.store._atomicWrite = async (target, ...args) => {",
      "    await write(target, ...args);",
      "    if (target === path.join(pctx.paths.memoryDir, 'project_first.md')) process.exit(73);",
      "  };",
      "} else {",
      "  const settle = pctx.state.settleShadowPending.bind(pctx.state);",
      "  pctx.state.settleShadowPending = async (...args) => { await settle(...args); process.exit(73); };",
      "}",
      "console.log(await runtime.switchDream({ pctx, runId }));",
    ].join('\n');
    const child = spawnSync(process.execPath, [
      '--input-type=module', '-e', childProgram, pctx.workspaceDir, runtime.config.memoryRoot, runId, interruptedAt,
    ], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 15_000 });
    assert.equal(child.status, 73, child.stdout + child.stderr);
    await fs.access(dreamSwitchJournalPath(pctx.paths));

    // An already-open reader recovers before exposing the first live page.
    const committed = interruptedAt === 'after-settlement';
    const prefix = committed ? 'After ' : 'Before ';
    for (const file of files) assert.equal((await pctx.store.readEntry(file)).body, prefix + file);
    const restarted = new MemoryRuntime(null, runtime.config);
    const fresh = await restarted.storeFor(pctx.workspaceDir);
    await assert.rejects(fs.access(dreamSwitchJournalPath(fresh.paths)), { code: 'ENOENT' });
    assert.equal((await listSwitches(fresh.paths)).length, committed ? 1 : 0);
    assert.equal(fresh.state.snapshot().dreamPending.length, committed ? 0 : 1);
    if (!committed) {
      assert.equal(await fresh.store.indexText(), index);
      assert.equal((await restarted.switchDream({ pctx: fresh, runId })).ok, true);
    }
    assert.equal((await restarted.undoLastDream(fresh)).ok, true);
    for (const file of files) assert.equal((await fresh.store.readEntry(file)).body, 'Before ' + file);
    await restarted.drain();
  });
}

for (const interruption of ['after the shared write', 'after settlement']) {
  test('shared Dream recovery preserves the index after a crash ' + interruption, async (t) => {
    const { runtime, pctx } = await toolsEnv(t, { userMemory: 'global' });
    const { store: userStore } = await runtime.userContext(pctx);
    const file = 'user_role.md';
    const shadowFile = 'user-layer--' + file;
    const runId = 'interrupted-shared-switch';
    await userStore.writeRawEntry(file, { name: 'Role', type: 'user', body: 'Original shared memory.' });
    const original = (await userStore.readEntry(file)).raw;
    const { base, shadowStore } = await prepareShadow({ ...pctx, config: runtime.config, runId, userStore });
    await shadowStore.writeRawEntry(shadowFile, { name: 'Role', type: 'user', body: 'Uncommitted edit.' });
    const staged = (await shadowStore.readEntry(shadowFile)).raw;
    await pctx.state.setShadowPending({
      dir: shadowStore.paths.memoryDir, createdAt: Date.now(), runId, summary: 'Shared edit', base,
      files: [{ file: shadowFile, action: 'changed' }],
      proofs: [{ file: shadowFile, action: 'changed', kind: 'preserved', requiresExplicitReview: true,
        revision: createHash('sha256').update(staged).digest('hex') }],
      counts: { added: 0, changed: 1, removed: 0 },
    });
    const childProgram = [
      "import path from 'node:path';",
      "import { MemoryRuntime } from './src/runtime.js';",
      "import { resolveConfig } from './src/config.js';",
      'const [cwd, memoryRoot, runId, file, shadowFile, interruption] = process.argv.slice(1);',
      "const runtime = new MemoryRuntime(null, resolveConfig({ memoryRoot, userMemory: 'global' }));",
      'const pctx = await runtime.storeFor(cwd);',
      'const { store, paths } = await runtime.userContext(pctx);',
      `if (interruption === 'after settlement') {`,
      '  const settle = pctx.state.settleShadowPending.bind(pctx.state);',
      '  pctx.state.settleShadowPending = async (...args) => { await settle(...args); process.exit(73); };',
      '} else {',
      'const write = store._atomicWrite.bind(store);',
      'store._atomicWrite = async (target, ...args) => {',
      '  await write(target, ...args);',
      '  if (target === path.join(paths.memoryDir, file)) process.exit(73);',
      '};',
      '}',
      'console.log(await runtime.switchDream({ pctx, runId, confirm: [shadowFile] }));',
    ].join('\n');
    const child = spawnSync(process.execPath, [
      '--input-type=module', '-e', childProgram, pctx.workspaceDir, runtime.config.memoryRoot, runId, file, shadowFile, interruption,
    ], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 15_000 });
    assert.equal(child.status, 73, child.stdout + child.stderr);
    const published = await fs.readFile(path.join(userStore.paths.memoryDir, file), 'utf8');
    assert.match(published, /Uncommitted edit/u);
    const committed = interruption === 'after settlement';
    const expected = committed ? published : original;
    const independent = new MemoryStore({ paths: userStore.paths, getConfig: () => runtime.config });
    const { file: otherFile } = await independent.saveEntry({ name: 'Second project preference', type: 'user', description: 'New item', content: 'Keep this independent change.' });

    // The user store can recover before the owner project is opened again.
    assert.equal((await userStore.readEntry(file)).raw, expected);
    assert.ok((await userStore.indexText()).includes(otherFile));
    await assert.rejects(fs.access(dreamSwitchJournalPath(userStore.paths)), { code: 'ENOENT' });

    const restarted = new MemoryRuntime(null, runtime.config);
    const fresh = await restarted.storeFor(pctx.workspaceDir);
    const { store: reopened } = await restarted.userContext(fresh);
    assert.equal((await reopened.readEntry(file)).raw, expected);
    assert.match((await reopened.readEntry(otherFile)).body, /independent change/u);
    assert.ok((await reopened.indexText()).includes(otherFile));
    await assert.rejects(fs.access(dreamSwitchJournalPath(fresh.paths)), { code: 'ENOENT' });
    assert.equal(fresh.state.snapshot().dreamPending.length, committed ? 0 : 1);
    await restarted.drain();
  });
}

test('only a new note reproducing an entire verified user statement can be auto-adopted', async (t) => {
  const quote = 'Put screenshots in the shared design folder.';
  const unrelated = 'All release notes need a second reviewer.';
  for (const claimed of [unrelated, quote]) {
    const { host, runtime, pctx, workspaceDir } = await toolsEnv(t, {
      dreamAutoApplySafe: true, autoDreamEnabled: false, userMemory: 'project',
    });
    const id = 'evidence-session';
    const file = 'project_rule.md';
    const event = { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: quote }] } };
    host.services.sessionQuery = {
      filterSessions: async () => [{ header: { id, cwd: workspaceDir } }],
      listEvents: async () => [event],
      readSession: async () => ({ events: [event] }),
      readEvent: async () => ({ events: [event] }),
    };
    host.services.llm.stream = ({ messages }) => {
      if (messages.length > 1) return streamOf([{ type: 'finish', reason: { kind: 'stop' } }]);
      const calls = [
        ['session_read', { session_id: id, seq: 1 }],
        ['memory_write', { file, body: claimed, citations: [{ session_id: id, seq: 1, quote }] }],
        ['work_done', { session_id: id, through_seq: 1, summary: 'Checked the note.' }],
      ];
      return streamOf(calls.map(([name, args], i) => ({
        type: 'block-end', block: { type: 'tool-call', id: 'call-' + i, name, arguments: args },
      })).concat({ type: 'finish', reason: { kind: 'tool-calls' } }));
    };
    const result = await runtime.dream({ pctx, force: true, runId: 'citation-review' });
    assert.equal(result.ready, true);
    if (claimed === quote) {
      assert.deepEqual(result.autoApplied, ['citation-review~1']);
      assert.equal((await pctx.store.readEntry(file)).body, quote);
    } else {
      assert.equal(result.autoApplied, undefined);
      await assert.rejects(pctx.store.readEntry(file), { code: 'NOT_FOUND' });
      assert.equal(pctx.state.snapshot().dreamPending.length, 1);
    }
    await runtime.drain();
  }
});

test('a native volatile edit refreshes open agents and keeps the host value at restart', async (t) => {
  const dir = await makeTempDir(t);
  let liveEnabled = true;
  let text, restricted = false;
  const handlers = new Map();
  const rawConfig = { memoryRoot: path.join(dir, 'store'), enabled: { get: () => liveEnabled }, tools: false };
  const host = {
    fiber: { entry: { id: 'memory' } },
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => {};
    },
    get(name) {
      if (name === 'configEditor') return { async edit() {} };
      if (name === 'workingDirectory') return { ensure: async () => dir };
      return undefined;
    },
  };
  const plugin = createMemoryPlugin(host, rawConfig);
  t.after(() => plugin.dispose());
  await fs.mkdir(path.dirname(plugin.runtime.overrideFile), { recursive: true });
  await fs.writeFile(plugin.runtime.overrideFile, JSON.stringify({ enabled: false }));
  const agent = {
    id: 'open-agent', session: { header: { cwd: dir } },
    ctx: {
      get(name) {
        if (name === 'systemPrompt') return { context(contribution) { text = contribution.text; return () => {}; } };
        if (name === 'tools') return { restrict() { restricted = true; return () => { restricted = false; }; } };
        return undefined;
      },
      effect(fn) { return fn(); },
      on() { return () => {}; },
    },
  };
  for (const handler of handlers.get('agent/created')) await handler({ agent });
  assert.match(text(), /<index>/);
  liveEnabled = false;
  for (const handler of handlers.get('loader/volatile-update')) handler();
  assert.equal(text(), '');
  assert.equal(restricted, true);
  liveEnabled = true;
  for (const handler of handlers.get('loader/volatile-update')) handler();
  await plugin.runtime.drain();
  assert.match(text(), /<index>/);
  assert.equal(restricted, false);
  assert.equal(new MemoryRuntime(host, resolveConfig(rawConfig), { rawConfig }).config.enabled, true);
});

test('explicit Markdown applicability still filters automatic recall with envRegex disabled', async (t) => {
  const { runtime, pctx, workspaceDir, definitions } = await toolsEnv(t, { scaffolds: { envRegex: false }, userMemory: 'project' });
  const { file } = await pctx.store.saveEntry({
    name: 'deployment', type: 'project', description: 'Deploy port',
    content: 'Memory kind: procedure\nApplies when: staging\n\nUse port 4173.',
  });
  const question = 'How should I deploy in production?';
  const agent = { id: 'scope-test', session: { header: { cwd: workspaceDir } } };
  const explicit = await definitions.get('memory_read').execute({ file, context: question }, { agent });
  assert.equal(explicit.applicability.verdict, 'scope-mismatch');
  let preStep;
  const agentCtx = { on(event, fn) { if (event === 'agent/pre-step') preStep = fn; return () => {}; } };
  const stop = attachRecall({ agent, agentCtx, runtime, config: () => runtime.config });
  const decision = { kind: 'enter', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: question }] }] };
  assert.strictEqual(await preStep({ messages: decision.messages }, () => decision), decision);
  stop();
  await runtime.drain();
});

test('Dream evidence gaps distinguish exact tool events and environment-specific invocations', () => {
  const call = (seq, callId, env) => ({ type: 'tool/call', seq, data: { name: 'shell', callId, arguments: { command: 'sync', env } } });
  const result = (seq, toolCallId, code, output) => ({
    type: 'tool/result', seq, data: { message: { toolCallId, content: [{ type: 'text', text: output + '\n[exit code: ' + code + ']' }] } },
  });
  const events = [
    call(1, 'a', 'staging'), result(2, 'a', 7, 'lock held'),
    call(3, 'b', 'staging'), result(4, 'b', 7, 'table too large'),
    result(5, 'missing-a', 1, 'unrelated first failure'), result(6, 'missing-b', 1, 'unrelated second failure'),
    call(7, 'c', 'staging'), result(8, 'c', 0, 'staging build 1'),
    call(9, 'd', 'production'), result(10, 'd', 0, 'production build 7'),
    call(11, 'e', 'staging'), result(12, 'e', 0, 'staging build 2'),
  ];
  const obs = collectToolObservations([{ id: 's', bounds: { all: new Map(events.map((event) => [event.seq, event])) } }]);
  const citations = [2, 5, 8].map((seq) => ({ sessionId: 's', seq, verified: true, role: 'tool-result' }));
  const gaps = toolCoverageGaps(obs, citations);
  assert.deepEqual(gaps.uncitedNonzero.map(({ seq }) => seq), [4, 6]);
  assert.deepEqual(gaps.newerSuccess.map(({ seq }) => seq), [12]);
});

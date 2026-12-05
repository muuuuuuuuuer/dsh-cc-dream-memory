/**
 * Verification tests for the DSH host integration upgrades (P0, P1, P2):
 *   P0: Plugin metadata/DETAIL/preview.svg, per-agent tools.restrict, volatile Config unwrap
 *   P1: configEditor integration, sessionProjections unit, instant chip-bus sync
 *   P2: tool.call.toolview memory rows, settings.plugins.tab global settings + /status?view=global
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

import { resolveConfig } from '../src/config.js';
import { MEMORY_TOOL_NAMES, registerInjection } from '../src/inject.js';
import {
  MEMORY_PROJECTION_DEFINITION,
  MEMORY_PROJECTION_KEY,
  applyMemoryProjectionEvent,
  initialMemoryProjectionState,
  registerMemoryProjection,
} from '../src/projection.js';
import { MemoryRuntime } from '../src/runtime.js';
import { createHttpHandler } from '../src/http.js';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';
import { callHttp } from './v10-helpers.mjs';

// ---------------------------------------------------------------------------
// P0: Plugin Manager & Shop metadata + preview artwork
// ---------------------------------------------------------------------------

test('P0: package.json, locale meta, DETAIL docs, and preview.svg conform to DSH plugin-details spec', async () => {
  const pkg = JSON.parse(await readFile(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports?.['./icon'], './icon.svg');
  for (const required of ['docs/DETAIL.md', 'docs/DETAIL.zh.md', 'docs/preview.svg']) {
    assert.ok(pkg.files.includes(required), `package.json files must include ${required}`);
    const info = await stat(path.join(PLUGIN_ROOT, required));
    assert.ok(info.size > 100, `${required} must be non-empty`);
  }

  for (const [lang, expectedDetail] of [['en', 'docs/DETAIL.md'], ['zh', 'docs/DETAIL.zh.md']]) {
    const dict = JSON.parse(await readFile(path.join(PLUGIN_ROOT, 'locale', `${lang}.json`), 'utf8'));
    assert.equal(typeof dict.meta?.title, 'string');
    assert.ok(dict.meta.title.trim().length > 0);
    assert.equal(typeof dict.meta?.description, 'string');
    assert.ok(dict.meta.description.trim().length > 40);
    assert.equal(dict.meta?.detail, expectedDetail);
  }

  const svg = await readFile(path.join(PLUGIN_ROOT, 'docs', 'preview.svg'), 'utf8');
  assert.match(svg, /viewBox="0 0 640 300"/);
  assert.equal(/<text\b/i.test(svg), false, 'preview.svg must not contain <text> elements');
  assert.equal(/<script\b/i.test(svg), false, 'preview.svg must not contain <script>');
  assert.equal(/https?:\/\//i.test(svg.replace(/http:\/\/www\.w3\.org\/2000\/svg/gi, '')), false, 'preview.svg must be self-contained');
});

// ---------------------------------------------------------------------------
// P0: Schemastery .volatile() wrapper unwrapping in resolveConfig
// ---------------------------------------------------------------------------

test('P0: resolveConfig unwraps Schemastery .volatile() getter wrappers cleanly', () => {
  const volatile = (value) => ({ get: () => value });
  const cfg = resolveConfig({
    enabled: volatile(false),
    autoMemoryEnabled: volatile(false),
    autoDreamEnabled: volatile(true),
    autoExtract: volatile(false),
    recallAfterToolFailure: volatile(false),
    autoRecallWholeStore: volatile(false),
  });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.autoMemoryEnabled, false);
  assert.equal(cfg.autoDreamEnabled, true);
  assert.equal(cfg.autoExtract, false);
  assert.equal(cfg.recallAfterToolFailure, false);
  assert.equal(cfg.autoRecallWholeStore, false);
});

// ---------------------------------------------------------------------------
// P0: Per-agent tools.restrict({ deny: MEMORY_TOOL_NAMES })
// ---------------------------------------------------------------------------

test('P0: inject uses agent.ctx.tools.restrict to hide memory_* tools from blocked/isolated agents and lifts on re-enable', async (t) => {
  const dir = await makeTempDir(t, 'p0-tool-restrict-');
  let createdHandler;
  const hostCtx = {
    on(event, fn) {
      if (event === 'agent/created') createdHandler = fn;
      return () => {};
    },
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => dir };
      return undefined;
    },
  };
  const runtime = new MemoryRuntime(
    hostCtx,
    resolveConfig({ memoryRoot: path.join(dir, 'store'), subagentMemory: 'off' }),
  );

  const restrictedCalls = [];
  let disposedCount = 0;

  const makeAgent = (id, { parentSession } = {}) => {
    const cleanups = [];
    const systemPrompt = { context() { return () => {}; } };
    const tools = {
      restrict(spec) {
        restrictedCalls.push({ id, spec });
        return () => { disposedCount += 1; };
      },
    };
    return {
      id,
      session: {
        id,
        header: { cwd: dir, ...(parentSession ? { parentSession } : {}) },
        on() { return () => {}; },
      },
      ctx: {
        on() { return () => {}; },
        get(name) {
          if (name === 'systemPrompt') return systemPrompt;
          if (name === 'tools') return tools;
          return undefined;
        },
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') cleanups.push(d);
          return () => {
            if (typeof d === 'function') d();
          };
        },
      },
    };
  };

  const dispose = registerInjection(hostCtx, runtime);
  assert.equal(typeof createdHandler, 'function');

  // 1. Subagent with subagentMemory: 'off' -> tools must be restricted immediately.
  const sub = makeAgent('sub-1', { parentSession: 'main-1' });
  await createdHandler({ agent: sub });
  assert.equal(restrictedCalls.length, 1);
  assert.equal(restrictedCalls[0].id, 'sub-1');
  assert.deepEqual(restrictedCalls[0].spec, { deny: MEMORY_TOOL_NAMES });

  // 2. Main agent starts allowed -> not restricted.
  const main = makeAgent('main-1');
  await createdHandler({ agent: main });
  await runtime.drain();
  assert.equal(restrictedCalls.length, 1);

  // 3. Session `use: false` (without `isolate`) must keep memory tools available.
  const pctx = await runtime.forAgent(main);
  await pctx.state.setSessionFlag('main-1', 'use', false);
  runtime.invalidateInjection('main-1', 'manual');
  await runtime.drain();
  assert.equal(restrictedCalls.length, 1, 'session use=false must NOT restrict memory tools');

  // 4. Isolate main session -> rebuild restricts tools.
  await pctx.state.setSessionFlag('main-1', 'isolate', true);
  runtime.invalidateInjection('main-1', 'manual');
  await runtime.drain();
  assert.equal(restrictedCalls.length, 2);
  assert.equal(restrictedCalls[1].id, 'main-1');
  assert.deepEqual(restrictedCalls[1].spec, { deny: MEMORY_TOOL_NAMES });

  // 5. Un-isolate main session -> rebuild disposes the restriction.
  const beforeDispose = disposedCount;
  await pctx.state.setSessionFlag('main-1', 'isolate', false);
  runtime.invalidateInjection('main-1', 'manual');
  await runtime.drain();
  assert.equal(disposedCount, beforeDispose + 1, 'un-isolating must lift tool restriction');

  dispose();
});

// ---------------------------------------------------------------------------
// P1: configEditor integration in MemoryRuntime.setOverrides
// ---------------------------------------------------------------------------

test('P1: settings use the native editor only for volatile fields', async (t) => {
  const dir = await makeTempDir(t, 'p1-config-editor-');
  const edits = [];
  const entry = { id: 'cc-memory-entry' };
  let dream = false;
  let fail = false;
  const ctx = { fiber: { entry }, get: (name) => name === 'configEditor' ? {
    async edit(target, updater) {
      assert.equal(target, entry);
      if (fail) throw new Error('read-only config');
      const next = updater({ enabled: true });
      edits.push(next);
      dream = next.autoDreamEnabled;
    },
  } : undefined };
  const rawConfig = { memoryRoot: dir, autoDreamEnabled: { get: () => dream } };
  const runtime = new MemoryRuntime(ctx, resolveConfig(rawConfig), { rawConfig });

  await runtime.setOverrides({ autoDreamEnabled: true, recallAfterToolFailure: false });
  assert.deepEqual(edits, [{ enabled: true, autoDreamEnabled: true }]);
  assert.equal(runtime.config.autoDreamEnabled, true);
  assert.equal(runtime.config.recallAfterToolFailure, false);

  // A legacy-only setting must not remount the host row through ConfigEditor.
  await runtime.setOverrides({ autoRecallWholeStore: false });
  assert.equal(edits.length, 1);
  assert.equal(runtime.config.autoRecallWholeStore, false);

  fail = true;
  await assert.rejects(runtime.setOverrides({ autoDreamEnabled: false }), /read-only config/);
  assert.equal(runtime.config.autoDreamEnabled, true);
  assert.equal(runtime.overrides().autoDreamEnabled, undefined);
});

// ---------------------------------------------------------------------------
// P1: Optional sessionProjections unit
// ---------------------------------------------------------------------------

test('P1: session projection publishes completed writes and disposes the asynchronous host handle', async () => {
  const s0 = initialMemoryProjectionState();
  const def = MEMORY_PROJECTION_DEFINITION;
  const view = def.wire.view;
  assert.equal(applyMemoryProjectionEvent(s0, { type: 'assistant/text', seq: 1 }), s0);

  const turn = applyMemoryProjectionEvent(s0, { type: 'turn/end', seq: 2 });
  const recalled = applyMemoryProjectionEvent(turn, {
    type: 'user/message', seq: 3, data: { source: { kind: 'plugin:cc-memory-recall' } },
  });
  const failed = applyMemoryProjectionEvent(recalled, {
    type: 'tool/result', seq: 4, data: { name: 'bash', content: [{ type: 'text', text: 'ERROR\n[exit code: 2]' }] },
  });
  const call = (state, seq, callId) => applyMemoryProjectionEvent(state, {
    type: 'tool/call', seq, data: { name: 'memory_save', callId, arguments: '{"name":"requested-name"}' },
  });
  const finish = (state, seq, toolCallId, value, isError = false) => applyMemoryProjectionEvent(state, {
    type: 'tool/result', seq, data: { message: { toolCallId, isError, content: [{ type: 'text', text: JSON.stringify(value) }] } },
  });
  const requested = call(failed, 5, 'no-op');
  assert.equal(view(requested), view(failed));
  const unchanged = finish(requested, 6, 'no-op', { ok: true, written: false, file: 'existing.md' });
  const rejected = finish(call(unchanged, 7, 'rejected'), 8, 'rejected', { ok: false }, true);
  assert.equal(view(rejected), view(failed));
  const saved = finish(call(rejected, 9, 'saved'), 10, 'saved', { ok: true, written: true, file: 'project_actual.md' });
  assert.deepEqual(def.stateSchema.parse(JSON.parse(JSON.stringify(saved))), saved);
  assert.deepEqual(def.wire.viewSchema.parse(view(saved)), {
    turns: 1, recalls: 1, toolFailures: 1, memoryWrites: 1, lastWriteFile: 'project_actual.md', lastRecallSeq: 3, lastSeq: 10,
  });

  let disposed = false;
  const fakeCtx = { get: (name) => name === 'sessionProjections' ? {
    async register(definition) {
      assert.equal(definition.key, MEMORY_PROJECTION_KEY);
      assert.equal(definition.stateVersion, 2);
      return { async dispose() { disposed = true; } };
    },
  } : undefined };
  await registerMemoryProjection(fakeCtx)();
  assert.equal(disposed, true);
});

// ---------------------------------------------------------------------------
// P1 + P2: Global settings HTTP endpoint & client slot registrations
// ---------------------------------------------------------------------------

test('P2: GET /api/cc-memory/status?view=global works with 0 loaded projects and when disabled', async (t) => {
  const dir = await makeTempDir(t, 'p2-global-status-');
  const runtime = new MemoryRuntime(null, resolveConfig({ memoryRoot: dir, enabled: false }));
  const token = 'a'.repeat(32);
  const handler = createHttpHandler({ runtime, token });

  const res = await callHttp({ handle: handler, token }, { method: 'GET', path: '/status?view=global' });
  assert.equal(res.statusCode, 200);
  const json = res.json();
  assert.equal(json.ok, true);
  assert.equal(json.projectCount, 0);
  assert.equal(json.config.enabled, false);
  assert.equal(typeof json.config.recallAfterToolFailure, 'boolean');
  assert.equal(typeof json.config.autoRecallWholeStore, 'boolean');
});

test('P2: client.js registers tool.call.toolview for all 4 memory tools, settings.plugins.tab, chip openView, and chip-bus', async () => {
  const source = await readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8');
  let registeredModule = null;
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    Component: class {},
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => ({ current: init }),
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) { registeredModule = mod; },
      },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(source, sandbox);
  assert.ok(registeredModule);
  const plugin = registeredModule.factory((id) => (id === 'react' ? fakeReact : null));
  const internals = sandbox.window.__CC_MEMORY_INTERNALS__;

  const slots = [];
  const fakeCtx = {
    locale: {
      register() {},
      bind: () => (key) => key,
    },
    slots: {
      inject(_name, fn) { return fn(); },
      register(meta, component) {
        slots.push({ meta, component });
        return () => {};
      },
    },
  };
  await plugin.apply(fakeCtx);

  // Verify tool.call.toolview registrations for all 4 memory tools
  const toolSlots = slots.filter((entry) => entry.meta.name === 'tool.call.toolview');
  assert.deepEqual(
    toolSlots.map((entry) => entry.meta.key).sort(),
    ['memory_read', 'memory_save', 'memory_search', 'memory_update'],
  );

  // Verify settings.plugins.tab registration
  const settingsSlot = slots.find((entry) => entry.meta.name === 'settings.plugins.tab');
  assert.ok(settingsSlot, 'must register settings.plugins.tab');
  assert.equal(settingsSlot.meta.id, 'cc-memory-global');
  assert.equal(settingsSlot.meta.order, 40);

  // Verify composer dock forwards openView
  const chipSlot = slots.find((entry) => entry.meta.name === 'conversation.composer.dock');
  assert.ok(chipSlot);
  const openView = () => {};
  const chipInjected = chipSlot.meta.inject({ sessionId: 'sess-1', openView });
  assert.equal(chipInjected.openView, openView);

  // Verify summarizeMemoryToolCall across phases
  const t = (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key);
  const preparing = internals.summarizeMemoryToolCall(
    { toolName: 'memory_save', phase: 'preparing', block: { argsRaw: '{"file":"deploy.md","type":"project"' } },
    t,
  );
  assert.equal(preparing.title, 'tool.save');
  assert.equal(preparing.target, 'deploy.md');
  assert.equal(preparing.state, 'pending');
  assert.equal(preparing.expandable, false);

  const deleted = internals.summarizeMemoryToolCall(
    {
      toolName: 'memory_update',
      phase: 'result',
      block: { args: { file: 'old.md', delete: true }, result: '{"ok":true,"file":"old.md"}' },
    },
    t,
  );
  assert.equal(deleted.title, 'tool.delete');
  assert.equal(deleted.target, 'old.md');
  assert.equal(deleted.state, 'ok');
  assert.equal(deleted.expandable, true);

  const search = internals.summarizeMemoryToolCall(
    {
      toolName: 'memory_search',
      phase: 'result',
      block: {
        args: { query: 'port', scope: 'user' },
        result: JSON.stringify({ ok: true, items: [{ file: 'pref.md' }, { file: 'ops.md' }] }),
      },
    },
    t,
  );
  assert.equal(search.title, 'tool.search');
  assert.equal(search.target, 'user/port');
  assert.equal(search.meta, 'tool.matches:{"n":2}');

  // Verify chip-bus pub/sub
  const received = [];
  const unsub = internals.subscribeMemoryStatusChanged((sid) => received.push(sid));
  internals.notifyMemoryStatusChanged('sess-42');
  unsub();
  internals.notifyMemoryStatusChanged('sess-99');
  assert.deepEqual(received, ['sess-42']);
});

// ---------------------------------------------------------------------------
// Bug A & Bug B regressions
// ---------------------------------------------------------------------------

test('Bug A regression: session opened while enabled=false rebuilds and lifts tools.restrict when enabled=true', async (t) => {
  const dir = await makeTempDir(t, 'bug-a-enable-after-boot-');
  let createdHandler;
  const hostCtx = {
    on(event, fn) {
      if (event === 'agent/created') createdHandler = fn;
      return () => {};
    },
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => dir };
      return undefined;
    },
  };
  const runtime = new MemoryRuntime(
    hostCtx,
    resolveConfig({ memoryRoot: path.join(dir, 'store'), enabled: false }),
  );

  const restrictedCalls = [];
  let disposedCount = 0;
  const systemPrompt = { context() { return () => {}; } };
  const tools = {
    restrict(spec) {
      restrictedCalls.push(spec);
      return () => { disposedCount += 1; };
    },
  };
  const agent = {
    id: 'sess-disabled-boot',
    session: { id: 'sess-disabled-boot', header: { cwd: dir }, on() { return () => {}; } },
    ctx: {
      on() { return () => {}; },
      get(name) {
        if (name === 'systemPrompt') return systemPrompt;
        if (name === 'tools') return tools;
        return undefined;
      },
      effect(fn) {
        const d = fn();
        return () => { if (typeof d === 'function') d(); };
      },
    },
  };

  const dispose = registerInjection(hostCtx, runtime);
  await createdHandler({ agent });
  await runtime.drain();

  assert.equal(runtime.bySession.has('sess-disabled-boot'), false, 'disabled boot skips runtime.forAgent');
  assert.equal(restrictedCalls.length, 1);
  assert.deepEqual(restrictedCalls[0], { deny: MEMORY_TOOL_NAMES });
  assert.equal(runtime.getInjectedText('sess-disabled-boot'), '');

  // Now turn memory on via runtime override: the already-open session MUST lift
  // tool restrictions and rebuild its injected index snapshot.
  await runtime.setOverrides({ enabled: true });
  await runtime.drain();

  assert.equal(disposedCount, 1, 'enabling memory must lift tools.restrict on sessions opened while disabled');
  assert.match(runtime.getInjectedText('sess-disabled-boot'), /<system-reminder>/);

  dispose();
});

test('Bug B regression: live Schemastery .volatile() updates take effect without reload and supersede stale overrides', async (t) => {
  const dir = await makeTempDir(t, 'bug-b-volatile-live-');
  let dreamFlag = false;
  let enabledFlag = true;
  const rawConfig = {
    memoryRoot: dir,
    enabled: { get: () => enabledFlag },
    autoDreamEnabled: { get: () => dreamFlag },
  };
  const runtime = new MemoryRuntime(null, resolveConfig(rawConfig), { rawConfig });
  assert.equal(runtime.config.autoDreamEnabled, false);
  assert.equal(runtime.config.enabled, true);

  // Persist an older override in .plugin-state.json.
  await runtime.setOverrides({ autoDreamEnabled: false });
  assert.equal(runtime.config.autoDreamEnabled, false);

  // Host mutates .volatile() externally without reloading the plugin.
  dreamFlag = true;
  enabledFlag = false;
  assert.equal(runtime.config.autoDreamEnabled, true, 'live volatile edit must supersede older .plugin-state.json');
  assert.equal(runtime.config.enabled, false, 'live volatile edit must take effect without plugin reload');

  // A subsequent explicit Web UI toggle still overrides cleanly.
  await runtime.setOverrides({ autoDreamEnabled: false, enabled: true });
  assert.equal(runtime.config.autoDreamEnabled, false);
  assert.equal(runtime.config.enabled, true);
});

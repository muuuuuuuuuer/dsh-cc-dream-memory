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

test('P1: setOverrides syncs toggles to ctx.get("configEditor") and degrades cleanly on error', async (t) => {
  const dir = await makeTempDir(t, 'p1-config-editor-');
  const edits = [];
  const fakeEntry = { id: 'cc-memory-entry' };
  const runtime = new MemoryRuntime(
    {
      fiber: { entry: fakeEntry },
      get(name) {
        if (name === 'configEditor') {
          return {
            async edit(entry, updater) {
              assert.equal(entry, fakeEntry);
              const next = updater({ enabled: true });
              edits.push(next);
              return next;
            },
          };
        }
        return undefined;
      },
    },
    resolveConfig({ memoryRoot: dir }),
  );

  await runtime.setOverrides({ autoDreamEnabled: true, recallAfterToolFailure: false });
  assert.equal(edits.length, 1);
  assert.equal(edits[0].autoDreamEnabled, true);
  assert.equal(edits[0].recallAfterToolFailure, false);
  assert.equal(runtime.config.autoDreamEnabled, true);
  assert.equal(runtime.config.recallAfterToolFailure, false);

  // When configEditor throws, runtime overrides must still persist cleanly.
  const failingRuntime = new MemoryRuntime(
    {
      fiber: { entry: fakeEntry },
      get(name) {
        if (name === 'configEditor') {
          return {
            async edit() { throw new Error('read-only config'); },
          };
        }
        return undefined;
      },
    },
    resolveConfig({ memoryRoot: path.join(dir, 'fallback') }),
  );
  await failingRuntime.setOverrides({ autoRecallWholeStore: false });
  assert.equal(failingRuntime.config.autoRecallWholeStore, false);
});

// ---------------------------------------------------------------------------
// P1: Optional sessionProjections unit
// ---------------------------------------------------------------------------

test('P1: memory sessionProjection folds purely, preserves references on ignored events, and mounts optionally', () => {
  const s0 = initialMemoryProjectionState();
  // Ignored event returns exact same reference.
  assert.equal(applyMemoryProjectionEvent(s0, { type: 'assistant/text', seq: 1 }), s0);

  // Turn end
  const s1 = applyMemoryProjectionEvent(s0, { type: 'turn/end', seq: 2 });
  assert.equal(s1.turns, 1);
  assert.equal(s1.recalls, 0);

  // Recall attachment
  const s2 = applyMemoryProjectionEvent(s1, {
    type: 'user/message',
    seq: 3,
    data: {
      source: { kind: 'plugin:cc-memory-recall' },
      content: [{ type: 'text', text: '## project/fix.md\nUse --port 4173' }],
    },
  });
  assert.equal(s2.recalls, 1);

  // Non-memory tool failure (exit code != 0)
  const s3 = applyMemoryProjectionEvent(s2, {
    type: 'tool/result',
    seq: 4,
    data: { name: 'bash', content: [{ type: 'text', text: 'ERROR\n[exit code: 2]' }] },
  });
  assert.equal(s3.toolFailures, 1);
  assert.equal(s3.memoryWrites, 0);

  // Memory write call
  const s4 = applyMemoryProjectionEvent(s3, {
    type: 'tool/call',
    seq: 5,
    data: { name: 'memory_save' },
  });
  assert.equal(s4.memoryWrites, 1);

  const view = MEMORY_PROJECTION_DEFINITION.wire.view(s4);
  assert.deepEqual(view, {
    turns: 1,
    recalls: 1,
    toolFailures: 1,
    memoryWrites: 1,
    lastSeq: 5,
  });

  // Mount test
  const registered = [];
  let disposed = false;
  const fakeCtx = {
    get(name) {
      if (name === 'sessionProjections') {
        return {
          register(def) {
            registered.push(def);
            return () => { disposed = true; };
          },
        };
      }
      return undefined;
    },
  };
  const stop = registerMemoryProjection(fakeCtx);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].key, MEMORY_PROJECTION_KEY);
  stop();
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

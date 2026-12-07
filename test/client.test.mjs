/**
 * Client bundle tests (v7 §6): load the REAL `client.js` through `node:vm` with a
 * fake `window.__ModuleLoader__` and a tiny React shim, then test the parts that
 * are reachable without a DOM:
 *
 *   - the factory contract (`id`, `inject`, `apply`) and locale registration;
 *   - locale/en.json + locale/zh.json key parity with the inline dictionaries;
 *   - the slot backend with and without a reachable HTTP bridge, including
 *     status/file normalization and 401 token-expired classification;
 *   - the pure helpers exposed on `window.__CC_MEMORY_INTERNALS__`
 *     (normalizeStatus/normalizeFile/renderMarkdown/renderInline/
 *     createBackend/apiRequest).
 *
 * The internals hook is a v7 contract item owned by ui-commands; until it lands
 * the dependent assertions are reported as skipped with a "[waiting]" reason so
 * the rest of the suite stays green, and they activate automatically after.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { PLUGIN_ROOT } from './helpers.mjs';
import { initializeReact } from '../web/react.js';
import { MemoriesTab } from '../web/memories-tab.js';

// ---------------------------------------------------------------------------
// VM harness
// ---------------------------------------------------------------------------

/** Minimal React shim: hooks are inert, createElement builds inspectable nodes. */
function createReactShim() {
  const makeNode = (type, props, children) => ({
    type,
    props: { ...(props || {}) },
    children: children.flat(Infinity),
  });
  class Component {
    constructor(props) {
      this.props = props || {};
      this.state = {};
    }
    setState(next) {
      this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state) : next || {}) };
    }
    forceUpdate() {}
    render() {
      return null;
    }
  }
  return {
    Fragment: 'Fragment',
    Component,
    PureComponent: Component,
    createElement(type, props, ...children) {
      return makeNode(type, props, children);
    },
    useState(initial) {
      const value = typeof initial === 'function' ? initial() : initial;
      return [value, () => {}];
    },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(factory) {
      return factory();
    },
    useCallback(fn) {
      return fn;
    },
    useRef(initial) {
      return { current: initial };
    },
    memo(component) {
      return component;
    },
  };
}

/**
 * Create a vm sandbox that emulates the browser surface client.js touches:
 * `window.__ModuleLoader__`, `window.location`, `fetch` with an optional bridge
 * response, timers and a quiet console.
 */
function createSandbox({ apiBridge, fetchImpl } = {}) {
  const loaderCalls = [];
  const fetchCalls = [];
  const windowObject = {
    __ModuleLoader__: {
      load(config) {
        loaderCalls.push(config);
      },
    },
    location: {
      reload() {},
    },
  };
  const sandbox = {
    window: windowObject,
    console: {
      log() {},
      warn() {},
      error() {},
      info() {},
      debug() {},
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async (...args) => {
      fetchCalls.push(args);
      // The page learns {base, token} only from GET /api/cc-memory/bridge.
      if (String(args[0]) === '/api/cc-memory/bridge') {
        if (typeof apiBridge === 'function') return apiBridge();
        if (apiBridge === undefined) return { ok: false, status: 404, json: async () => ({ ok: false }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, ...apiBridge }) };
      }
      if (typeof fetchImpl === 'function') return fetchImpl(...args);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  };
  const context = vm.createContext(sandbox);
  return { context, sandbox, windowObject, loaderCalls, fetchCalls };
}

let clientSourcePromise;

function clientSource() {
  if (!clientSourcePromise) clientSourcePromise = readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8');
  return clientSourcePromise;
}

/** Load client.js in a fresh vm and execute the ModuleLoader factory. */
async function loadClient(options = {}) {
  const source = await clientSource();
  const harness = createSandbox(options);
  new vm.Script(source, { filename: 'client.js' }).runInContext(harness.context);
  assert.equal(harness.loaderCalls.length, 1, 'client.js must call window.__ModuleLoader__.load exactly once');
  const config = harness.loaderCalls[0];
  assert.equal(config.id, 'dsh-cc-dream-memory', 'ModuleLoader id must be dsh-cc-dream-memory');
  assert.equal(typeof config.factory, 'function', 'ModuleLoader entry must expose a factory');

  const react = createReactShim();
  const requireCalls = [];
  const plugin = config.factory((name) => {
    requireCalls.push(name);
    if (name !== 'react') throw new Error(`client.js must only require react, got ${name}`);
    return react;
  });
  assert.deepEqual(requireCalls, ['react'], 'client.js may require react only');
  assert.ok(plugin && typeof plugin === 'object', 'factory must return the plugin object');
  return { ...harness, config, react, plugin };
}

/**
 * Apply the plugin against a fake client ctx and capture everything it
 * registers (locale dictionaries, slot definitions).
 */
async function mountClient(client, { localeActive = 'en', commandExecute } = {}) {
  const dictionaries = [];
  const slotDefinitions = [];
  const effects = [];
  const ctx = {
    effect(factory) {
      const dispose = factory();
      effects.push(dispose);
      return typeof dispose === 'function' ? dispose : () => {};
    },
    locale: {
      register(namespace, dicts) {
        dictionaries.push({ namespace, dicts });
        return () => {};
      },
      bind() {
        return (key) => key;
      },
      getLocale() {
        return { active: localeActive };
      },
    },
    slots: {
      inject(name, factory) {
        factory();
      },
      register(definition, component) {
        slotDefinitions.push({ ...definition, component });
        return () => {};
      },
    },
    remote: commandExecute
      ? {
          commands: {
            execute: commandExecute,
          },
        }
      : {},
  };
  const applied = client.plugin.apply(ctx);
  if (applied && typeof applied.then === 'function') await applied;
  return { ctx, dictionaries, slotDefinitions, effects };
}

function findDefinition(definitions, name) {
  return definitions.find((definition) => definition.name === name);
}

/** Unwrap a rendered node list (renderMarkdown may return one node). */
function toNodeArray(value) {
  if (Array.isArray(value)) return value;
  return value === null || value === undefined ? [] : [value];
}

function collectTypes(nodes, out = []) {
  for (const node of toNodeArray(nodes)) {
    if (!node || typeof node !== 'object') continue;
    out.push(String(node.type));
    collectTypes(node.children, out);
  }
  return out;
}

function collectText(nodes) {
  let text = '';
  for (const node of toNodeArray(nodes)) {
    if (typeof node === 'string' || typeof node === 'number') {
      text += String(node);
      continue;
    }
    if (node && typeof node === 'object') text += collectText(node.children);
  }
  return text;
}

function findAll(nodes, predicate, found = []) {
  for (const node of toNodeArray(nodes)) {
    if (!node || typeof node !== 'object') continue;
    if (predicate(node)) found.push(node);
    findAll(node.children, predicate, found);
  }
  return found;
}

function findNode(nodes, predicate) {
  for (const node of toNodeArray(nodes)) {
    if (!node || typeof node !== 'object') continue;
    if (predicate(node)) return node;
    const nested = findNode(node.children, predicate);
    if (nested) return nested;
  }
  return undefined;
}

/** Keep hook state between explicit renders without adding a DOM dependency. */
function componentRenderer(react, component, props, initialStates = []) {
  const states = [];
  const refs = [];
  return {
    render(nextProps = props) {
      props = nextProps;
      let stateIndex = 0;
      let refIndex = 0;
      const originalState = react.useState;
      const originalRef = react.useRef;
      react.useState = (initial) => {
        const index = stateIndex++;
        if (!(index in states)) {
          states[index] = index in initialStates ? initialStates[index] : typeof initial === 'function' ? initial() : initial;
        }
        return [states[index], (next) => {
          states[index] = typeof next === 'function' ? next(states[index]) : next;
        }];
      };
      react.useRef = (initial) => {
        const index = refIndex++;
        if (!(index in refs)) refs[index] = { current: initial };
        return refs[index];
      };
      try {
        return component(props);
      } finally {
        react.useState = originalState;
        react.useRef = originalRef;
      }
    },
  };
}

test('client: refreshing a stale edit preserves its baseline until the user reviews the newer version', async () => {
  const react = createReactShim();
  initializeReact(react);
  const effects = [];
  react.useEffect = (effect) => effects.push(effect);
  const draft = { mode: 'edit', file: 'project_note.md', name: 'A', type: 'project', description: '', content: 'Draft A', expectedHash: 'base-A' };
  const latest = { file: draft.file, frontmatter: { name: 'B' }, body: 'Saved by B', expectedHash: 'base-B' };
  const submitted = [];
  const props = {
    status: { entries: [] }, t: (key) => key, busy: '',
    backend: {
      file: async () => latest,
      saveFile: async (payload) => {
        submitted.push(payload);
        throw Object.assign(new Error('newer version'), { code: 'STALE_WRITE' });
      },
    },
    run: async (_name, action) => { await action(); return null; },
  };
  const renderer = componentRenderer(react, MemoriesTab, props,
    ['', '', '', new Map(), draft.file, draft, { phase: 'ready', file: latest, error: '' }]);
  const form = (tree) => findNode(tree, (node) => node.type === 'form');
  let tree = renderer.render();
  form(tree).props.onSubmit({ preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  effects.length = 0;
  renderer.render();
  for (const effect of effects.splice(0)) effect();
  await new Promise((resolve) => setImmediate(resolve));
  effects.length = 0;
  renderer.render();
  for (const effect of effects.splice(0)) effect();
  await new Promise((resolve) => setImmediate(resolve));
  tree = renderer.render();
  form(tree).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(submitted.map(({ expectedHash }) => expectedHash), ['base-A']);
  assert.match(collectText(tree), /Saved by B/u);
  const reviewed = findNode(tree, (node) => node.type === 'button' && collectText(node) === 'edit.reviewedLatest');
  reviewed.props.onClick();
  tree = renderer.render();
  form(tree).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(submitted.map(({ expectedHash }) => expectedHash), ['base-A', 'base-B']);
  assert.equal(submitted.at(-1).content, 'Draft A');
});

/** Reach the real Dream tab through its registered view and injected backend. */
async function dreamTabHarness({ estimate, localeActive = 'en', estimateError = false, pending = null, dreamRuns } = {}) {
  const actions = [];
  const bodies = [];
  const payload = makeStatusPayload({
    config: { enabled: true, autoMemoryEnabled: true },
    state: { shadowPending: pending, lastDreamMode: 'shadow' },
    dreamRuns: dreamRuns ?? [],
  });
  const client = await loadClient({
    apiBridge: { base: '/api/cc-memory', token: 'cost-preview-token' },
    fetchImpl: async (url, options) => {
      if (String(url).includes('/status')) return { ok: true, status: 200, json: async () => payload };
      if (String(url).includes('/dream-diff?')) {
        actions.push('diff');
        assert.match(url, /runId=run-9&file=release\.md/);
        return { ok: true, status: 200, json: async () => ({ ok: true, before: '', after: 'New release fact', addedLines: [{ line: 1, text: 'New release fact' }], removedLines: [] }) };
      }
      const body = JSON.parse(options.body);
      actions.push(body.action);
      bodies.push(body);
      if (body.action === 'estimate') {
        if (estimateError) return { ok: false, status: 503, json: async () => ({ ok: false, error: 'estimate-unavailable' }) };
        const result = await estimate;
        return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
      }
      if (body.action === 'start') return { ok: true, status: 200, json: async () => ({ ok: true, result: { started: true, runId: 'run-1', status: 'running' } }) };
      if (body.action === 'switch') return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true, backupDir: '/tmp/backup', counts: { added: 0, changed: 1, removed: 0 } } }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true } }) };
    },
  });
  const { slotDefinitions } = await mountClient(client, { localeActive });
  const view = findDefinition(slotDefinitions, 'conversation.view');
  const props = view.inject({ sessionId: 'cost-preview-session' });
  const ready = view.component(props);
  const memoryView = findNode(ready, (node) => node.type?.name === 'MemoryView');
  const status = client.windowObject.__CC_MEMORY_INTERNALS__.normalizeStatus(payload);
  const viewRenderer = componentRenderer(client.react, memoryView.type, memoryView.props, [
    'tidy', { phase: 'ready', status, error: null }, '', null,
  ]);
  let tabRenderer;
  return {
    actions,
    bodies,
    render() {
      const viewTree = viewRenderer.render();
      const tab = findNode(viewTree, (node) => node.type?.name === 'DreamTab');
      tabRenderer ??= componentRenderer(client.react, tab.type, tab.props);
      return { tree: tabRenderer.render(tab.props), viewTree };
    },
  };
}

/** The v7 internals hook; skip with a clear reason while ui-commands hasn't landed it. */
function internalsOrSkip(t, client) {
  const hook = client.windowObject.__CC_MEMORY_INTERNALS__;
  if (!hook || typeof hook !== 'object') {
    t.skip('[waiting] window.__CC_MEMORY_INTERNALS__ is not exposed by client.js yet (v7 contract §5, ui-commands)');
    return null;
  }
  return hook;
}

const REQUIRED_INTERNALS = ['normalizeStatus', 'normalizeFile', 'createBackend', 'renderMarkdown', 'renderInline'];

test('client: Dream estimates first, then starts the run the user saw', async () => {
  let resolveEstimate;
  const estimate = new Promise((resolve) => { resolveEstimate = resolve; });
  const ui = await dreamTabHarness({ estimate });
  const start = findNode(ui.render().tree, (node) => node.type === 'button' && collectText(node) === 'Estimate the run');
  assert.ok(start, 'the dream tab offers a read-only estimate');
  const pending = start.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ui.actions, ['estimate'], 'the first action must be read-only estimation');
  resolveEstimate({
    estimatedTokens: 12345, inputChars: 48000, limit: 20000, rough: true,
  });
  await pending;
  await new Promise((resolve) => setImmediate(resolve));
  const { tree } = ui.render();
  const text = collectText(tree);
  assert.match(text, /12[,.]?345/);
  assert.doesNotMatch(text, /20[,.]?000|token budget/i);
  assert.match(text, /input/i);
  const confirmation = findNode(tree, (node) => node.type === 'button' && collectText(node) === 'Start the dream run');
  assert.ok(confirmation, 'the estimate unlocks the paid action');
  await confirmation.props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ui.actions, ['estimate', 'start'], 'showing the estimate must not run Dream on its own');
  assert.equal(ui.bodies[1].inputId, undefined, 'the agent path takes no pinned range');
  assert.equal(ui.bodies[1].inputRanges, undefined);
  assert.equal(ui.actions.includes('preview'), false, 'a dream no longer produces a per-operation plan');
});

test('client: a failed or malformed estimate leaves Dream unstarted with a visible retry path', async (t) => {
  for (const options of [{ estimateError: true }, { estimate: {} }]) {
    await t.test(JSON.stringify(options), async () => {
      const ui = await dreamTabHarness(options);
      const start = findNode(ui.render().tree, (node) => node.type === 'button' && collectText(node) === 'Estimate the run');
      await start.props.onClick();
      const { tree, viewTree } = ui.render();
      assert.deepEqual(ui.actions, ['estimate']);
      assert.ok(findNode(viewTree, (node) => node.props?.role === 'status'), 'a failure is shown in the existing toast');
      assert.equal(findNode(tree, (node) => node.type === 'button' && collectText(node) === 'Start the dream run'), undefined);
      assert.ok(findNode(tree, (node) => node.type === 'button' && collectText(node) === 'Estimate the run'));
    });
  }
});


test('client: a running dream shows its progress and can be stopped or run again', async () => {
  const running = await dreamTabHarness({
    dreamRuns: [{ runId: '2026-11-12T09-00-00-abcdef', status: 'running', stage: 'analyzing' }],
  });
  const runningText = collectText(running.render().tree);
  assert.match(runningText, /This run/u);
  assert.match(runningText, /running/u);
  const stop = findNode(running.render().tree, (node) => node.type === 'button' && collectText(node) === 'Stop');
  assert.ok(stop, 'a running dream offers a stop button');
  await stop.props.onClick();
  assert.deepEqual(running.actions, ['cancel']);

  const failed = await dreamTabHarness({
    dreamRuns: [{ runId: '2026-11-12T09-00-00-abcdef', status: 'failed' }],
  });
  const failedText = collectText(failed.render().tree);
  assert.match(failedText, /failed/u);
  const resume = findNode(failed.render().tree, (node) => node.type === 'button' && collectText(node) === 'Run again');
  assert.ok(resume, 'a failed dream offers a run-again button');
  await resume.props.onClick();
  assert.deepEqual(failed.actions, ['start'], 'run again starts a fresh run');
});

test('client: a paused Dream continues the saved run by ID', async () => {
  const runId = '2026-11-17T09-00-00-abcdef';
  const ui = await dreamTabHarness({ dreamRuns: [{ runId: 'newer-run', status: 'done' }, { runId, status: 'paused', resumable: true, checkpointed: 1 }] });
  const tree = ui.render().tree;
  assert.match(collectText(tree), /Sessions with saved analysis: 1/u);
  const resume = findNode(tree, (node) => node.type === 'button' && collectText(node) === 'Continue this run');
  assert.ok(resume);
  await resume.props.onClick();
  assert.deepEqual(ui.bodies, [{ sessionId: 'cost-preview-session', action: 'resume', runId }]);
});

test('client: a checkpoint conflict explains why a new Dream is needed', async () => {
  const ui = await dreamTabHarness({ dreamRuns: [{ runId: 'run-9', status: 'failed', error: 'checkpoint-conflict' }] });
  const { tree } = ui.render();
  assert.match(collectText(tree), /saved analysis.*out of date/i);
  assert.ok(findNode(tree, (node) => node.type === 'button' && collectText(node) === 'Run again'));
  assert.equal(findNode(tree, (node) => node.type === 'button' && collectText(node) === 'Continue this run'), undefined);
});

test('client: a damaged checkpoint explains how to start a fresh Dream', async () => {
  const ui = await dreamTabHarness({ dreamRuns: [{ runId: 'run-10', status: 'failed', error: 'checkpoint-unavailable' }] });
  const { tree } = ui.render();
  assert.match(collectText(tree), /checkpoint is missing or damaged/i);
  assert.ok(findNode(tree, (node) => node.type === 'button' && collectText(node) === 'Run again'));
});

test('client: a settled Dream displays its review decision', async () => {
  const ui = await dreamTabHarness({ dreamRuns: [{ runId: 'run-reviewed', status: 'done', decision: 'applied' }] });
  assert.match(collectText(ui.render().tree), /Applied/u);
});



// ---------------------------------------------------------------------------
// Harness / factory contract
// ---------------------------------------------------------------------------

test('client: real client.js loads through ModuleLoader and returns the plugin contract', async () => {
  const client = await loadClient();
  assert.equal(client.config.id, 'dsh-cc-dream-memory');
  assert.deepEqual([...client.plugin.inject], ['slots', 'locale']);
  assert.equal(typeof client.plugin.apply, 'function');
  assert.equal(typeof client.windowObject.__CC_MEMORY_API__, 'undefined');
});

test('client: client.js has no `\\*` escapes (the Host snapshot drops the backslash in `\\*\\*`)', async () => {
  // 2026-11-07: a cold boot served `/(**[^*]+**|...)/g` and the whole app refused to start.
  const source = await readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8');
  const code = source.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  assert.equal(code.includes('\\*'), false, 'use [*] instead of \\* in client.js regexes');
});

test('client: registers the locale dictionaries and en/zh key sets match locale JSON', async () => {
  const client = await loadClient();
  const { dictionaries } = await mountClient(client);
  assert.equal(dictionaries.length, 1, 'apply must register exactly one locale namespace');
  const [{ namespace, dicts }] = dictionaries;
  assert.equal(namespace, 'dsh-cc-dream-memory', 'locale namespace must match the plugin id');
  assert.ok(dicts && typeof dicts === 'object', 'locale.register must receive the dictionaries');
  assert.ok(dicts.en && typeof dicts.en === 'object', 'English inline dictionary is missing');
  assert.ok(dicts.zh && typeof dicts.zh === 'object', 'Chinese inline dictionary is missing');

  const enJson = JSON.parse(await readFile(path.join(PLUGIN_ROOT, 'locale', 'en.json'), 'utf8'));
  const zhJson = JSON.parse(await readFile(path.join(PLUGIN_ROOT, 'locale', 'zh.json'), 'utf8'));
  const inlineEnKeys = Object.keys(dicts.en).sort();
  const inlineZhKeys = Object.keys(dicts.zh).sort();
  const jsonEnKeys = Object.keys(enJson)
    .filter((key) => key !== 'meta')
    .sort();
  const jsonZhKeys = Object.keys(zhJson)
    .filter((key) => key !== 'meta')
    .sort();

  assert.equal(inlineEnKeys.length >= 90, true, `expected 90+ English keys, got ${inlineEnKeys.length}`);
  assert.deepEqual(inlineEnKeys, inlineZhKeys, 'inline en/zh dictionaries must expose the same keys');
  assert.deepEqual(inlineEnKeys, jsonEnKeys, 'locale/en.json keys must match the inline English dictionary');
  assert.deepEqual(inlineZhKeys, jsonZhKeys, 'locale/zh.json keys must match the inline Chinese dictionary');
  for (const key of inlineEnKeys) {
    assert.equal(typeof dicts.en[key], 'string', `inline en[${key}] must be a string`);
    assert.equal(typeof dicts.zh[key], 'string', `inline zh[${key}] must be a string`);
  }
});

// ---------------------------------------------------------------------------
// Backend branches reachable through the slot injection
// ---------------------------------------------------------------------------

function makeStatusPayload(overrides = {}) {
  return {
    ok: true,
    version: '0.5.0',
    uiApi: 1,
    config: { enabled: true, autoMemoryEnabled: false, autoDreamEnabled: true, dreamMode: 'review', indexMaxLines: 100 },
    overrides: { enabled: false },
    index: { text: '- [a](a.md) — note', lines: 1, bytes: 18, truncated: false, overflow: false },
    entries: [
      { file: 'a.md', name: 'a', description: 'note', type: 'user', bytes: 10, lines: 1 },
      { junk: true },
    ],
    userScope: { enabled: false, entries: [] },
    state: {
      lastDreamAt: 1234,
      lastDreamAttemptAt: 1200,
      lastDreamSummary: 'merged',
      lastDreamSessions: 3,
      lastDreamOps: 2,
      lastDreamMode: 'apply',
      lastPlanPath: '/tmp/plan.json',
      pendingProposal: '',
      lastError: '',
      consecutiveFailures: 0,
      counters: { dreams: 1 },
      sessionsSince: [{ id: 's1' }, { id: 's2' }],
    },
    changelogTail: '## tail',
    trashCount: 2,
    rules: { text: '- RULE', source: 'project', projectPath: '/p/rules.md', globalPath: '/g/rules.md', maxChars: 8000 },
    health: { ok: true, warnings: [], services: {} },
    ...overrides,
  };
}

test('client: an unavailable bridge leaves the Memory slots mounted without executing commands', async () => {
  const client = await loadClient();
  const { slotDefinitions } = await mountClient(client, {
    commandExecute: () => assert.fail('the Memory page must not execute slash commands'),
  });

  const view = findDefinition(slotDefinitions, 'conversation.view');
  assert.ok(view, 'conversation.view must be registered');
  assert.equal(view.id, 'cc-memory');
  assert.equal(view.order, 40);
  const backend = view.inject({ sessionId: 'session-1' }).memBackend;
  assert.equal(backend.mode, 'none');
  await assert.rejects(backend.status(), /memory service is unavailable/);

  const chip = findDefinition(slotDefinitions, 'conversation.composer.dock');
  assert.ok(chip, 'conversation.composer.dock must be registered');
  assert.equal(chip.id, 'cc-memory-status');
  assert.equal(chip.order, 50);
  assert.equal(chip.inject({}).memBackend.mode, 'none');
  assert.ok(client.fetchCalls.every(([url]) => url === '/api/cc-memory/bridge'));
});

test('client: a failed bridge discovery can recover in the mounted panel and composer', async () => {
  let discoveries = 0;
  const client = await loadClient({
    apiBridge: async () => {
      discoveries += 1;
      return discoveries === 1
        ? { ok: false, status: 404 }
        : { ok: true, json: async () => ({ ok: true, base: '/api/cc-memory', token: 'second' }) };
    },
    fetchImpl: async (url, options) => {
      assert.equal(options.headers['x-cc-memory-token'], 'second');
      return { ok: true, json: async () => ({ ...makeStatusPayload(), entryCount: 7, needsReview: true }) };
    },
  });
  const { slotDefinitions } = await mountClient(client);
  const view = findDefinition(slotDefinitions, 'conversation.view').inject({ sessionId: 'project-a' }).memBackend;
  const chip = findDefinition(slotDefinitions, 'conversation.composer.dock').inject('project-b').memBackend;
  assert.equal(chip.sessionId, 'project-b');
  const [, summary] = await Promise.all([view.status(), chip.chipStatus()]);
  assert.equal(discoveries, 2, 'mounted clients share one reconnection');
  assert.equal(view.mode, 'api');
  assert.equal(summary.entryCount, 7);
  assert.equal(summary.needsReview, true);
  const routes = client.fetchCalls.map(([url]) => url);
  assert.ok(routes.includes('/api/cc-memory/status?sessionId=project-a'));
  assert.ok(routes.includes('/api/cc-memory/status?sessionId=project-b&view=chip'));
});

test('client: discovers the API bridge via a credentialed same-origin request', async () => {
  const client = await loadClient({
    apiBridge: { base: '/api/cc-memory', token: 'tok-bridge' },
  });
  const { slotDefinitions } = await mountClient(client);
  assert.equal(client.fetchCalls.length, 1);
  const [[url, options]] = client.fetchCalls;
  assert.equal(url, '/api/cc-memory/bridge');
  assert.equal(options.credentials, 'include');
  const view = findDefinition(slotDefinitions, 'conversation.view');
  assert.equal(view.inject({ sessionId: 'session-bridge' }).memBackend.mode, 'api');
});

test('client: loads model-specific Dream effort options and saves the exact route', async () => {
  const model = { provider: 'gateway', providerName: 'Gateway', model: 'team/model', name: 'Team model' };
  const effort = { id: 'off', name: 'Off' };
  const client = await loadClient({
    apiBridge: { base: '/api/cc-memory', token: 'model-token' },
    fetchImpl: async (url, options) => {
      assert.match(url, /\/dream-models/u);
      assert.equal(options.headers['x-cc-memory-token'], 'model-token');
      if (options.method === 'POST') {
        assert.deepEqual(JSON.parse(options.body), { sessionId: 'dream-settings', provider: 'gateway', model: 'team/model', reasoningEffort: 'off' });
        return { ok: true, json: async () => ({ ok: true }) };
      }
      const query = new URL(url, 'http://localhost').searchParams;
      const response = query.has('provider') ? { efforts: [effort] } : { models: [model] };
      if (query.has('provider')) {
        assert.equal(query.get('provider'), 'gateway');
        assert.equal(query.get('model'), 'team/model');
      }
      return { ok: true, json: async () => ({ ok: true, ...response }) };
    },
  });
  const { slotDefinitions } = await mountClient(client);
  const backend = findDefinition(slotDefinitions, 'conversation.view').inject('dream-settings').memBackend;
  assert.deepEqual(await backend.dreamModels(), [model]);
  assert.deepEqual(await backend.dreamEfforts(model.provider, model.model), [effort]);
  assert.equal((await backend.saveDreamModel({ provider: model.provider, model: model.model, reasoningEffort: effort.id })).ok, true);
});

test('client: renders memories before requesting coverage and loads it on the Dream tab', async () => {
  const coverage = Promise.withResolvers();
  const client = await loadClient({
    apiBridge: { base: '/api/cc-memory', token: 'panel-token' },
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => String(url).includes('view=dream-coverage') ? coverage.promise
        : makeStatusPayload(),
    }),
  });
  const { slotDefinitions } = await mountClient(client);
  const view = findDefinition(slotDefinitions, 'conversation.view');
  const ready = view.component(view.inject('panel-session'));
  const memoryView = findNode(ready, (node) => node.type?.name === 'MemoryView');
  const render = componentRenderer(client.react, memoryView.type, memoryView.props, ['memories']);
  const effects = [];
  client.react.useEffect = (effect) => effects.push(effect);
  const commit = async () => {
    for (const effect of effects.splice(0)) effect();
    await new Promise((resolve) => setImmediate(resolve));
  };

  render.render();
  await commit();
  assert.equal(client.fetchCalls.at(-1)[0], '/api/cc-memory/status?sessionId=panel-session&view=panel');
  const panel = render.render();
  assert.ok(findNode(panel, (node) => node.type?.name === 'MemoriesTab'));
  assert.ok(!client.fetchCalls.some(([url]) => String(url).includes('view=dream-coverage')));
  findNode(panel, (node) => node.props?.role === 'tab' && node.props.key === 'tidy').props.onClick();

  const dreamTab = findNode(render.render(), (node) => node.type?.name === 'DreamTab');
  effects.length = 0; // Only mount the newly selected tab's effects.
  const renderDream = componentRenderer(client.react, dreamTab.type, dreamTab.props);
  const tasksCard = (tree) => findNode(tree, (node) => node.type?.name === 'DreamTasksCard');
  assert.equal(tasksCard(renderDream.render()).props.tasks, null);
  await commit();
  assert.ok(client.fetchCalls.some(([url]) => url === '/api/cc-memory/status?sessionId=panel-session&view=dream-coverage'));
  coverage.resolve({ ok: true, dreamTasks: { sessions: [{ id: 'test-session', title: 'Test conversation', status: 'done' }] } });
  await commit();
  const [item] = tasksCard(renderDream.render()).props.tasks.sessions;
  assert.equal(item.title, 'Test conversation');
  assert.equal(item.status, 'done');
});

test('client: retry discovers a fresh bridge token after the host returns 401', async () => {
  let discoveries = 0;
  const client = await loadClient({
    apiBridge: async () => {
      const token = 'token-' + ++discoveries;
      return { ok: true, json: async () => ({ ok: true, base: '/api/cc-memory', token }) };
    },
    fetchImpl: async (_url, options) => options.headers['x-cc-memory-token'] === 'token-1'
      ? { ok: false, status: 401, json: async () => ({ ok: false, error: 'unauthorized' }) }
      : { ok: true, json: async () => makeStatusPayload() },
  });
  const { slotDefinitions } = await mountClient(client);
  const view = findDefinition(slotDefinitions, 'conversation.view').inject('project-a').memBackend;
  await assert.rejects(view.status(), (error) => error.status === 401);
  assert.equal(view.mode, 'none');
  await view.status();
  assert.equal(view.mode, 'api');
  assert.equal(discoveries, 2);
});

test('client: silent API backend normalizes /status + /file and classifies 401 as token-expired', async () => {
  const statusPayload = makeStatusPayload();
  const filePayload = {
    ok: true,
    file: 'a.md',
    scope: 'project',
    frontmatter: { name: 'a', type: 'user' },
    body: '**markdown** body',
    raw: '---\nname: a\n---\n\n**markdown** body',
  };
  let mode = 'ok';
  const client = await loadClient({
    apiBridge: { base: 'http://127.0.0.1:61145/api/cc-memory/', token: 'tok-123' },
    fetchImpl: async (url, options) => {
      if (mode === '401') {
        return { ok: false, status: 401, json: async () => ({ ok: false, error: 'unauthorized', message: 'bad token' }) };
      }
      if (String(url).includes('/file')) {
        return { ok: true, status: 200, json: async () => filePayload };
      }
      return { ok: true, status: 200, json: async () => statusPayload };
    },
  });
  const { slotDefinitions } = await mountClient(client);
  const view = findDefinition(slotDefinitions, 'conversation.view');
  const props = view.inject({ sessionId: 'session-9' });
  assert.equal(props.memBackend.mode, 'api');

  const status = await props.memBackend.status();
  assert.equal(status.config.autoMemoryEnabled, false, 'API booleans are preserved');
  assert.equal(status.index.lines, 1);
  assert.equal(status.entries.length, 1, 'invalid entries are filtered');
  assert.equal(status.state.lastDreamSummary, 'merged');
  assert.equal(status.rules.maxChars, 8000);

  const [url, options] = client.fetchCalls.at(-1);
  assert.match(String(url), /^http:\/\/127\.0\.0\.1:61145\/api\/cc-memory\/status\?sessionId=session-9$/);
  assert.equal(options.headers['x-cc-memory-token'], 'tok-123', 'requests must carry the bridge token');

  const file = await props.memBackend.file('a.md', 'project');
  assert.equal(file.raw, filePayload.raw);
  assert.equal(file.frontmatter.name, 'a');
  assert.match(file.body, /\*\*markdown\*\* body/);

  // A rotated/expired token surfaces a classified "401 unauthorized" error.
  mode = '401';
  await assert.rejects(props.memBackend.status(), (error) => {
    assert.equal(error.code, 'unauthorized');
    assert.equal(error.status, 401);
    assert.match(String(error.message), /401|unauthorized|token/i, 'UI token-expired classifier must match this error');
    return true;
  });
});

// ---------------------------------------------------------------------------
// Pure helpers exposed through window.__CC_MEMORY_INTERNALS__
// ---------------------------------------------------------------------------

test('client: rules warnings from the server reach the panel', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  const warned = internals.normalizeStatus({
    ok: true,
    rules: { text: '- RULE', source: 'project', maxChars: 8000, warnings: ['rule 2 looks like a token', 7] },
  });
  assert.deepEqual([...warned.rules.warnings], ['rule 2 looks like a token'], 'only string warnings are kept');
  const clean = internals.normalizeStatus({ ok: true, rules: { text: '- RULE', source: 'project', maxChars: 8000 } });
  assert.equal(clean.rules.warnings.length, 0, 'a clean save has nothing to report');
});

test('client: a failure is matched by the code the host actually sends', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  // The host sends SCREAMING_SNAKE codes (src/lock.js: 'LOCK_BUSY'); the panel
  // used to look for `dream-locked` and never showed the locked sentence.
  assert.equal(internals.errorKey('LOCK_BUSY', ''), 'locked');
  assert.equal(internals.errorKey('stale-dream', 'The pending Dream changed.'), 'stale');
  assert.equal(internals.errorKey('', 'dream-locked'), 'locked');
  assert.equal(internals.errorKey('STALE_PLAN', ''), 'stale');
  assert.equal(internals.errorKey('DELETE_DISABLED', ''), 'deleteDisabled');
  assert.equal(internals.errorKey('NOT_FOUND', 'no such file'), '', 'unknown codes keep their message');
});

test('client: exposes window.__CC_MEMORY_INTERNALS__ with the documented pure helpers', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  for (const name of REQUIRED_INTERNALS) {
    assert.equal(typeof internals[name], 'function', `__CC_MEMORY_INTERNALS__.${name} must be a function`);
  }
  assert.equal(typeof internals.apiRequest, 'function', 'apiRequest must be exported');
});

test('client: normalizeStatus fills safe defaults and filters malformed entries', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  const empty = internals.normalizeStatus(null);
  assert.equal(Object.keys(empty.project).length, 0, 'missing project normalizes to an empty object');
  assert.equal(empty.config.enabled, true);
  assert.equal(empty.config.autoMemoryEnabled, true);
  assert.equal(empty.config.autoDreamEnabled, false);
  assert.equal(empty.config.recallMode, 'model');
  assert.equal(empty.config.autoExtractEveryTurns, 3);
  assert.equal(empty.entries.length, 0);
  assert.equal(empty.index.text, '');
  assert.equal(empty.state.lastDreamAt, 0);
  assert.equal(empty.state.sessionsSince, 0);
  assert.equal(empty.rules.source, 'default');

  const filled = internals.normalizeStatus(makeStatusPayload());
  assert.equal(filled.entries.length, 1);
  assert.equal(filled.entries[0].file, 'a.md');
  assert.equal(filled.state.sessionsSince, 2);
  assert.equal(filled.rules.source, 'project');
});

test('client: normalizeFile defaults the body to raw and provenance to empty', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  const empty = internals.normalizeFile(null);
  assert.equal(empty.file, '');
  assert.equal(empty.frontmatter, null);
  assert.equal(empty.body, '');
  assert.equal(empty.raw, '');
  // v7 provenance defaults (old files without the optional frontmatter fields).
  assert.equal(empty.via, '');
  assert.equal(empty.sourceSession, '');
  assert.equal(empty.created, '');

  const fromRaw = internals.normalizeFile({ file: 'a.md', raw: 'raw body' });
  assert.equal(fromRaw.body, 'raw body', 'body falls back to raw when absent');

  const withFrontmatter = internals.normalizeFile({ file: 'u.md', frontmatter: { name: 'u' }, body: 'body' });
  assert.equal(withFrontmatter.frontmatter.name, 'u');
});

test('client: renderInline renders bold/em/code/links as React nodes', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  const nodes = internals.renderInline('**bold** and *em* and `code` and [link](https://example.com)');
  const types = collectTypes(nodes);
  for (const expected of ['strong', 'em', 'code', 'a']) {
    assert.equal(types.includes(expected), true, `renderInline must render <${expected}> (types: ${types.join(',')})`);
  }
  const link = findNode(nodes, (node) => node.type === 'a');
  assert.equal(link.props.href, 'https://example.com');
  assert.equal(link.props.rel, 'noreferrer noopener');
  assert.equal(collectText(nodes), 'bold and em and code and link');
});

test('client: renderMarkdown renders headings, lists, bold, links and fenced code', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  const nodes = internals.renderMarkdown(
    [
      '## Title',
      '',
      '- **bold** first',
      '- second item',
      '',
      'A [link](https://example.com) in a paragraph.',
      '',
      '```js',
      'const answer = 42;',
      '```',
      '',
      '> quoted',
      '',
      '1. ordered one',
      '2. ordered two',
      '',
      '---',
    ].join('\n'),
  );
  const types = collectTypes(nodes);
  const heading = findNode(nodes, (node) => /^h[1-6]$/.test(String(node.type)));
  assert.ok(heading, `renderMarkdown must render a heading (types: ${types.join(',')})`);
  assert.match(String(heading.type), /^h[1-6]$/);
  assert.match(collectText(heading), /Title/);

  const list = findNode(nodes, (node) => node.type === 'ul');
  assert.ok(list, 'renderMarkdown must render unordered lists');
  assert.equal(list.children.filter((child) => child && child.type === 'li').length, 2);
  assert.equal(types.includes('strong'), true, 'bold text inside a list item must render');
  assert.equal(types.includes('a'), true, 'links must render');
  const link = findNode(nodes, (node) => node.type === 'a');
  assert.equal(link.props.href, 'https://example.com');

  assert.equal(types.includes('pre'), true, 'fenced code blocks must render');
  assert.equal(types.includes('blockquote'), true, 'blockquotes must render');
  assert.equal(types.includes('ol'), true, 'ordered lists must render');
  assert.equal(types.includes('hr'), true, 'horizontal rules must render');
});

test('client: a bridge with an empty API base leaves the backend unavailable', async () => {
  const client = await loadClient({ apiBridge: { base: '', token: 'tok' } });
  const { slotDefinitions } = await mountClient(client);
  const view = findDefinition(slotDefinitions, 'conversation.view');
  assert.equal(view.inject({ sessionId: 's1' }).memBackend.mode, 'none');
});

// ---------------------------------------------------------------------------
// v8: normalizeMetrics hook
// ---------------------------------------------------------------------------

/** Accept both status-metrics (`inject`) and raw-metrics (`injections`) shapes. */
function metricNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

test('client: __CC_MEMORY_INTERNALS__ exposes normalizeMetrics with safe defaults', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  if (typeof internals.normalizeMetrics !== 'function') {
    t.skip('[waiting] normalizeMetrics is not exposed by client.js yet (v8 contract §4, ui-commands)');
    return;
  }

  const empty = internals.normalizeMetrics(null);
  assert.equal(typeof empty, 'object');
  const inject = empty.inject ?? empty.injections;
  assert.ok(inject && typeof inject === 'object', 'normalizeMetrics must expose the injection counter block');
  assert.equal(metricNumber(inject.count), 0);
  assert.ok(empty.reads && typeof empty.reads === 'object');
  assert.equal(metricNumber(empty.reads.total), 0);
  // vm-realm arrays: compare by length/spread, not strict deepEqual.
  assert.equal(empty.reads.top.length, 0);
  assert.equal(metricNumber((empty.writes ?? {}).total), 0);
  assert.ok(empty.searches && typeof empty.searches === 'object');
  assert.equal(metricNumber(empty.searches.count), 0);
  assert.equal(metricNumber(empty.searches.hits), 0);
  assert.ok(empty.dreams && typeof empty.dreams === 'object');
  assert.equal(metricNumber(empty.dreams.acceptanceRate), 0);
  assert.equal(metricNumber(empty.dreams.appliedOps), 0);
  assert.equal(metricNumber(empty.updatedAt), 0);

  // Dirty values are sanitized (numbers stay finite, arrays filtered); the
  // contract does not require clamping counters to zero, only safe normalization.
  const dirty = internals.normalizeMetrics({
    injections: { count: 'bad', lastAt: 'nope' },
    inject: { count: 'bad', lastAt: 'nope' },
    reads: {
      total: 'bad',
      top: [null, 'bad', { file: 'a.md', reads: '2' }, { file: 7, reads: 1 }],
    },
    writes: { total: 'lots' },
    searches: { count: 'x', hits: 'y' },
    dreams: { applied: '2', rejected: 1, acceptanceRate: 'x', appliedOps: 'z' },
    updatedAt: 'nope',
  });
  const dirtyInject = dirty.inject ?? dirty.injections;
  assert.equal(Number.isFinite(dirtyInject.count), true, 'a bad counter normalizes to a finite number');
  assert.equal(metricNumber(dirtyInject.lastAt), 0, 'non-numeric timestamps normalize to 0');
  assert.equal(Number.isFinite(dirty.reads.total), true);
  assert.equal(dirty.reads.top.every((item) => item && typeof item.file === 'string'), true, 'top entries are filtered');
  assert.equal(dirty.reads.top.length, 1, 'only the well-formed top entry survives');
  assert.equal(Number.isFinite((dirty.writes ?? {}).total), true);
  assert.equal(Number.isFinite(dirty.searches.count), true);
  assert.equal(Number.isFinite(dirty.searches.hits), true);
  assert.equal(metricNumber(dirty.dreams.acceptanceRate) >= 0, true);
  assert.equal(metricNumber(dirty.dreams.acceptanceRate) <= 1, true);
  assert.equal(Number.isFinite(dirty.dreams.appliedOps), true);
  assert.equal(metricNumber(dirty.updatedAt), 0);
});

// ---------------------------------------------------------------------------
// v9: pending writes surface
// ---------------------------------------------------------------------------

test('client: normalizeStatus carries the pending writes block and drops what the panel never shows', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  const raw = {
    ok: true,
    config: {},
    index: { text: '', lines: 0, bytes: 0 },
    entries: [],
    userScope: { enabled: false, entries: [] },
    state: {},
    metrics: { injections: { count: 0, lastAt: 0 }, reads: { total: 0, top: [] }, dreams: {} },
    pendingWrites: {
      count: 1,
      items: [{ id: 'p1', createdAt: 1, candidate: { name: 'queued note', type: 'user', description: 'd' }, reasons: ['write-mode-confirm'], source: 'tool:memory_save' }],
    },
    readiness: { eligible: false, nextEligibleAt: 123, reasons: [], gates: {} },
    session: { live: true },
    health: { ok: true, warnings: [] },
    dreamHistory: { items: [{ ts: '2026-11-07T00-00-00' }] },
  };
  const normalized = internals.normalizeStatus(raw);
  if (!('pendingWrites' in normalized)) {
    t.skip('[waiting] normalizeStatus does not carry pendingWrites yet (v9 ui-commands)');
    return;
  }
  assert.equal(normalized.pendingWrites.count, 1);
  assert.equal(normalized.pendingWrites.items[0].candidate.name, 'queued note');
  for (const unrendered of ['readiness', 'health', 'session', 'dreamHistory']) {
    assert.equal(unrendered in normalized, false, `${unrendered} is not part of the normalized status`);
  }
});

// ---------------------------------------------------------------------------
// v10 P1: dream history/undo, edit/merge/history, search, trend, import/export
// ---------------------------------------------------------------------------

test('client: normalizeStatus carries the subagent policy and leaves Dream history to its own request', async (t) => {
  const client = await loadClient();
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  const normalized = internals.normalizeStatus({
    ok: true,
    config: {},
    index: { text: '', lines: 0, bytes: 0 },
    entries: [],
    userScope: { enabled: false, entries: [] },
    state: {},
    metrics: {},
    subagentPolicy: { mode: 'shared' },
    search: { query: '', items: [] },
  });
  assert.equal('dreamHistory' in normalized, false);
  assert.equal(normalized.subagentPolicy.mode, 'shared');
});

// ---------------------------------------------------------------------------
// v4 UI (three tabs): pure helpers and locale coverage
// ---------------------------------------------------------------------------

function v4Internals(client) {
  const internals = client.windowObject.__CC_MEMORY_INTERNALS__;
  for (const name of ['filterEntries', 'countByType', 'opKind', 'projectLabel', 'attentionCount', 'viaLabel']) {
    assert.equal(typeof internals[name], 'function', `__CC_MEMORY_INTERNALS__.${name} must be a function`);
  }
  return internals;
}

const v4Entries = [
  { file: 'user_lang.md', name: 'Reply language', description: 'answer in Chinese', type: 'user', modified: '2026-11-01T00:00:00Z' },
  { file: 'feedback_tests.md', name: 'Real database', description: 'no mocks in integration tests', type: 'feedback', modified: '2026-11-05T00:00:00Z' },
  { file: 'project_freeze.md', name: 'Release freeze', description: 'only fixes after Nov 20', type: 'project', modified: '2026-11-03T00:00:00Z' },
];

test('client v4: filterEntries sorts by recency, filters by type and merges server body hits', async () => {
  const internals = v4Internals(await loadClient());
  const all = internals.filterEntries(v4Entries, {});
  // Results come from the vm realm: copy them into this realm before deepEqual.
  const files = (list) => Array.from(list, (entry) => entry.file);
  assert.deepEqual(files(all), ['feedback_tests.md', 'project_freeze.md', 'user_lang.md'], 'newest first');

  const typed = internals.filterEntries(v4Entries, { type: 'project' });
  assert.deepEqual(files(typed), ['project_freeze.md']);

  const local = internals.filterEntries(v4Entries, { query: 'release' });
  assert.deepEqual(files(local), ['project_freeze.md'], 'name/description match locally');

  const hits = new Map([['user_lang.md', { score: 3 }]]);
  const merged = internals.filterEntries(v4Entries, { query: 'zhongwen', hits });
  assert.deepEqual(files(merged), ['user_lang.md'], 'a server body hit is kept even without a local match');

  const ranked = internals.filterEntries(v4Entries, { query: 'real', hits: new Map([['project_freeze.md', { score: 1 }]]) });
  assert.equal(ranked[0].file, 'feedback_tests.md', 'a name match ranks above a body-only hit');
});

test('client v4: counts, op kinds, project label and attention count', async () => {
  const internals = v4Internals(await loadClient());
  assert.deepEqual({ ...internals.countByType(v4Entries) }, { all: 3, user: 1, feedback: 1, project: 1, reference: 0, wiki: 0 });

  // Wiki pages count under their own chip, lead the list and carry their size in the pending Dream.
  const withWiki = [...v4Entries, { file: 'wiki_release.md', name: 'Release', description: 'how releases go', type: 'wiki', modified: '2026-11-01T00:00:00Z' }];
  assert.equal(internals.countByType(withWiki).wiki, 1);
  assert.equal(internals.filterEntries(withWiki, {})[0].file, 'wiki_release.md', 'wiki pages lead the list');
  assert.deepEqual(Array.from(internals.filterEntries(withWiki, { type: 'wiki' }), (entry) => entry.file), ['wiki_release.md']);
  const pending = internals.normalizePendingSwitch({ dir: 'd', wiki: { pages: [1, 2], chars: [100, '250'] },
    files: [{ file: 'guide.md' }], rationales: { 'guide.md': 'Check the queue before retrying.', 'unrelated.md': 'Out of scope.' } });
  assert.equal(pending.rationales['guide.md'], 'Check the queue before retrying.');
  assert.equal(pending.rationales['unrelated.md'], undefined);
  assert.deepEqual([...pending.wiki.pages], [1, 2]);
  assert.deepEqual([...pending.wiki.chars], [100, 250]);
  assert.equal(internals.normalizePendingSwitch({ dir: 'd', files: [] }).wiki, null);

  assert.equal(internals.opKind({ op: 'write', before: '', after: 'x' }), 'create');
  assert.equal(internals.opKind({ op: 'write', before: 'a', after: 'b' }), 'update');
  assert.equal(internals.opKind({ op: 'delete', before: 'a', after: '' }), 'delete');
  assert.equal(internals.opKind({ op: 'index', before: 'a', after: 'b' }), 'index');

  const backslash = String.fromCharCode(92);
  assert.equal(internals.projectLabel({ projectRoot: ['C:', 'Users', 'me', 'repo'].join(backslash) }), 'repo');
  assert.equal(internals.projectLabel({ projectRoot: '/home/me/app/' }), 'app');
  assert.equal(internals.projectLabel({ projectId: 'rent-calculator' }), 'rent-calculator');

  const status = internals.normalizeStatus({
    state: { shadowPending: { dir: '/tmp/shadow/B', createdAt: '2026-11-13T00:00:00.000Z', counts: { added: 1, changed: 0, removed: 0 }, files: [{ file: 'release.md', action: 'added' }] } },
  });
  assert.equal(internals.attentionCount(status), 1, 'one dream result waiting to be switched');
  assert.equal(internals.attentionCount(internals.normalizeStatus({})), 0);
});

test('client v4: provenance codes become friendly sentences', async () => {
  const internals = v4Internals(await loadClient());
  const t = (key, params) => (params ? key + JSON.stringify(params) : key);
  assert.equal(internals.viaLabel('tool:memory_save', t), 'via.agent');
  assert.equal(internals.viaLabel('command:/remember', t), 'via.command');
  assert.equal(internals.viaLabel('dream', t), 'via.tidy');
  assert.equal(internals.viaLabel('api:edit', t), 'via.you');
  assert.equal(internals.viaLabel('', t), '');
});

test('client v4: every literal t() key used by client.js exists in both dictionaries', async () => {
  const client = await loadClient();
  const { dictionaries } = await mountClient(client);
  const [{ dicts }] = dictionaries;
  const source = await clientSource();
  const keys = new Set([...source.matchAll(/\bt\(["']([A-Za-z0-9_.-]+)["']\s*[,)]/g)].map((match) => match[1]));
  assert.ok(keys.size > 60, `expected many literal keys, found ${keys.size}`);
  // Keys built at runtime from a fixed set of values.
  for (const type of ['all', 'user', 'feedback', 'project', 'reference']) keys.add('type.' + type);
  for (const type of ['user', 'feedback', 'project', 'reference']) keys.add('edit.typeHint.' + type);

  for (const source of ['default', 'project', 'global']) keys.add('rules.source.' + source);
  for (const trust of ['all', 'verified', 'changed', 'unverified', 'stale']) keys.add('trust.' + trust);
  for (const status of ['stale', 'superseded', 'disputed', 'review-needed', 'retired']) keys.add('status.' + status);
  for (const note of ['appliesWhen', 'verify', 'exception', 'observed']) keys.add('notes.' + note);

  for (const key of keys) {
    assert.equal(typeof dicts.en[key], 'string', `en dictionary is missing ${key}`);
    assert.equal(typeof dicts.zh[key], 'string', `zh dictionary is missing ${key}`);
  }
});

// ---------------------------------------------------------------------------
// v5 UI: trust, note bodies, header summary, Dream v2 coverage, wiki links
// ---------------------------------------------------------------------------

test('client v5: trust levels come from host facts, never from typed body lines', async () => {
  const internals = (await loadClient()).windowObject.__CC_MEMORY_INTERNALS__;
  assert.equal(internals.trustOf({ current: false, verified: { date: '2026-11-10' } }), 'stale');
  assert.equal(internals.trustOf({ verified: { date: '2026-11-10' } }), 'verified');
  assert.equal(internals.trustOf({ verified: null, verifiedOutdated: true }), 'changed');
  assert.equal(internals.trustOf({}), 'unverified', 'old entries without trust facts are unverified');
  const entries = [
    { file: 'a.md', name: 'a', description: '', verified: { date: 'x' } },
    { file: 'b.md', name: 'b', description: '', verified: { date: 'x' } },
    { file: 'c.md', name: 'c', description: '', verifiedOutdated: true },
    { file: 'd.md', name: 'd', description: '' },
    { file: 'e.md', name: 'e', description: '', current: false },
  ];
  assert.deepEqual({ ...internals.countByTrust(entries) }, { all: 5, hot: 0, verified: 2, unverified: 2, stale: 1 });
  const files = (list) => Array.from(list, (entry) => entry.file).sort();
  assert.deepEqual(files(internals.filterEntries(entries, { trust: 'verified' })), ['a.md', 'b.md']);
  assert.deepEqual(files(internals.filterEntries(entries, { trust: 'unverified' })), ['c.md', 'd.md']);
  const status = internals.normalizeStatus({ entries: [{ file: 'a.md', verified: { date: '2026-11-10', source: 'dream' } }] });
  assert.equal(status.entries[0].verified.date, '2026-11-10');
  assert.equal(status.entries[0].current, true);
});

test('client v5: splitBody separates conditions, conflicts and earlier values and drops typed stamps', async () => {
  const internals = (await loadClient()).windowObject.__CC_MEMORY_INTERNALS__;
  const parts = internals.splitBody([
    'STATUS: current',
    'VERIFIED: 2026-11-10',
    'VERIFIED AGAINST: abc123',
    'Read timeout is 15 seconds.',
    'APPLIES WHEN: calling the billing API',
    'EXCEPTION: batch jobs use 90 seconds',
    'CONFLICT: spec says 15 s; runbook says 20 s',
    '- Superseded: 10 seconds (until 2026-11-01) — session abc',
    '```',
    'STATUS: inside code stays',
    '```',
    '## History',
    '- 5 seconds before October',
  ].join('\n'));
  assert.equal(parts.status, 'current');
  assert.deepEqual(Array.from(parts.notes, (note) => note.key), ['appliesWhen', 'exception']);
  assert.equal(parts.conflicts.length, 1);
  assert.deepEqual(Array.from(parts.superseded), ['10 seconds (until 2026-11-01) — session abc', '5 seconds before October']);
  assert.match(parts.rest, /Read timeout is 15 seconds\./);
  assert.match(parts.rest, /STATUS: inside code stays/);
  assert.doesNotMatch(parts.rest, /VERIFIED/);
});

test('client v5: the header says what a new conversation loads', async () => {
  const internals = (await loadClient()).windowObject.__CC_MEMORY_INTERNALS__;
  const t = (key, params) => (params ? key + JSON.stringify(params) : key);
  const index = internals.normalizeStatus({ config: { indexMaxLines: 200 }, index: { lines: 12, bytes: 900 }, entries: [] });
  assert.equal(internals.loadSummary(index, t).text, 'load.index{"lines":12,"maxLines":200}');
  const off = internals.normalizeStatus({ config: { autoMemoryEnabled: false } });
  assert.equal(internals.loadSummary(off, t).text, 'load.off');
});


test('client v5: citations render as chips and wiki links as buttons that know broken targets', async () => {
  const internals = (await loadClient()).windowObject.__CC_MEMORY_INTERNALS__;
  const opened = [];
  const nodes = internals.renderInline('15 s ^[spec.md#p2, 2026-11-10] see [[retries]] and [[gone|old page]]', {
    onWikiLink: (slug) => opened.push(slug),
    hasPage: (slug) => slug === 'retries',
  });
  const cite = findNode(nodes, (node) => node.props?.className === 'ccm-cite');
  assert.equal(collectText(cite), 'spec.md#p2');
  assert.equal(cite.props.title, 'spec.md#p2, 2026-11-10');
  const live = findNode(nodes, (node) => node.type === 'button' && collectText(node) === 'retries');
  live.props.onClick();
  assert.deepEqual(opened, ['retries']);
  const dead = findNode(nodes, (node) => node.type === 'button' && collectText(node) === 'old page');
  assert.equal(dead.props.disabled, true);
  const plain = internals.renderInline('see [[retries]]');
  assert.equal(findNode(plain, (node) => node.type === 'button'), undefined, 'without a handler links are plain text');
});



test('client v5: long host refusals become a headline and a list; a stale backend is named', async () => {
  const client = await loadClient();
  const internals = client.windowObject.__CC_MEMORY_INTERNALS__;
  const { dictionaries } = await mountClient(client);
  const en = dictionaries[0].dicts.en;
  const t = (key, params) => String(en[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => (params && name in params ? String(params[name]) : match));
  const info = internals.errorInfo(new Error(
    'evidence-rejected: a.md: new line has no source citation: "x; y"; b.md: line attributes a requirement to the user without [user] evidence: "z"',
  ), t);
  assert.equal(info.text, en['err.evidenceRejected']);
  assert.deepEqual(Array.from(info.items), [
    'a.md — A new line has no source citation: “x; y”',
    'b.md — ' + en['reason.userAttribution'],
  ]);
  assert.equal(internals.errorInfo(new Error('unknown-action: action must be "build" or "status"'), t).text, en['err.backendStale']);
  assert.equal(
    internals.errorInfo(new Error("wiki-failed: The requested module './wiki-core.js' does not provide an export named 'X'"), t).text,
    en['err.backendStale'],
  );
  assert.equal(internals.errorInfo(new Error('short failure'), t).items.length, 0);
});

test('client: two windows share the edit baseline and a stale save keeps its draft', async (t) => {
  const sent = [];
  const client = await loadClient({
    fetchImpl: async (url, options) => {
      sent.push({ url, body: JSON.parse(options.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: false, error: 'stale-write', message: 'memory file not found: a.md' }),
      };
    },
  });
  const internals = internalsOrSkip(t, client);
  if (!internals) return;
  const doc = internals.normalizeFile({ file: 'a.md', version: 'v1', expectedHash: 'h1' });
  assert.equal(doc.version, 'v1', 'the content version is kept for the receipt');
  assert.equal(doc.expectedHash, 'h1', 'the edit baseline is kept for the save');
  const backend = internals.createBackend({ api: { base: '/x', token: '' }, commandRunner: null, sessionId: 's1' });
  await assert.rejects(
    () => backend.saveFile({ file: 'a.md', content: 'x', expectedHash: 'h1' }),
    (error) => error.code === 'stale-write',
    'a stale baseline surfaces as a coded error so the editor can keep the draft',
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.expectedHash, 'h1', 'the save must send the baseline it was opened at');
  assert.equal(sent[0].body.content, 'x', 'the draft body is what gets submitted');
});

test('Dream review distinguishes a matched quote with unsupported claims from an absent source', async () => {
  const files = ['release.md', 'style.md'];
  const pending = { dir: '/tmp/shadow/B', runId: 'run-9', files: files.map((file) => ({ file, action: 'added' })),
    proofs: files.map((file) => ({ file, kind: 'missing', unsupportedClaims: ['Needs review.'] })),
    evidence: [{ file: files[0], sessionId: 's1', seq: 4, verified: true }] };
  const ui = await dreamTabHarness({ pending });
  const text = collectText(ui.render().tree);
  assert.match(text, /Source text was found/u);
  assert.match(text, /No checked source/u);
});

test('client: each change of a dream result is passed or rejected', async () => {
  const pending = {
    dir: '/tmp/shadow/B',
    createdAt: '2026-11-13T00:00:00.000Z',
    summary: 'merged the deployment notes',
    runId: 'run-9',
    counts: { added: 1, changed: 1, removed: 0 },
    files: [{ file: 'release.md', action: 'added' }, { file: 'style.md', action: 'changed' }],
  };
  const ui = await dreamTabHarness({ pending });
  const text = collectText(ui.render().tree);
  assert.match(text, /A dream result is waiting for your review/u);
  assert.match(text, /1 added, 1 changed, 0 removed/u);
  assert.match(text, /release\.md/u);
  assert.match(text, /MEMORY\.md/u);
  assert.match(text, /Rejected changes are recorded separately from deferred runs/u);
  assert.deepEqual(ui.actions, []);
  const preview = findNode(ui.render().tree, (node) => node.type === 'button' && collectText(node).includes('release.md'));
  assert.ok(preview, 'each pending file can be opened');
  await preview.props.onClick();
  assert.match(collectText(ui.render().tree), /New release fact/);
  assert.deepEqual(ui.actions, ['diff']);

  // Reject one file: the apply button counts what is still passed and sends the rest as rejected.
  const rejectButtons = () => findAll(ui.render().tree, (node) => node.type === 'button' && collectText(node) === 'Reject');
  assert.equal(rejectButtons().length, 2, 'every page has its own decision; the index does not');
  await rejectButtons()[1].props.onClick();
  const apply = findNode(ui.render().tree, (node) => node.type === 'button' && collectText(node) === 'Apply 1 passed');
  assert.ok(apply, 'the apply button counts the passed changes');
  await apply.props.onClick();
  assert.deepEqual(ui.actions, ['diff', 'switch']);
  assert.deepEqual(ui.bodies.at(-1).reject, ['style.md']);

  const second = await dreamTabHarness({ pending });
  const rejectAll = findNode(second.render().tree, (node) => typeof node.type === 'function' && node.props.label === 'Reject all');
  assert.ok(rejectAll, 'the panel offers rejecting everything');
  await rejectAll.props.onConfirm();
  assert.deepEqual(second.actions, ['switch']);
  assert.deepEqual(second.bodies.at(-1).reject, ['release.md', 'style.md']);
  const third = await dreamTabHarness({ pending });
  // The footer button discards the whole draft (its label says so); per-change
  // deferral is the unconfirmed state of a change, not a separate button.
  const defer = findNode(third.render().tree, (node) => node.type === 'button' && collectText(node) === 'Discard this draft');
  await defer.props.onClick();
  assert.deepEqual(third.actions, ['discard']);
});

// ---------------------------------------------------------------------------
// 0.28 Wiki view: pure helpers
// ---------------------------------------------------------------------------

const wikiPagesFixture = [
  { file: 'wiki_deploy.md', name: 'Deploy', description: 'how we ship', type: 'wiki', category: 'Ops', hub: false, verified: '2026-11-20', cited: ['session:abc', 'project_freeze.md'] },
  { file: 'wiki_ops.md', name: 'Ops hub', description: 'start here', type: 'wiki', category: 'Ops', hub: true, verified: '2026-09-01' },
  { file: 'wiki_style.md', name: 'Style', description: 'writing rules', type: 'wiki', category: '', hub: false, verified: '' },
  { file: 'wiki_misc.md', name: 'Misc', description: 'loose ends', type: 'wiki', verified: '' },
  { file: 'project_freeze.md', name: 'Freeze', description: 'release freeze', type: 'project', bytes: 40 },
];
const NOW = Date.parse('2026-11-26T12:00:00Z');

test('client 0.28 wiki: normalizeWiki tolerates a missing or partial block and falls back to entries', async () => {
  const internals = (await loadClient()).windowObject.__CC_MEMORY_INTERNALS__;
  const status = internals.normalizeStatus({ entries: wikiPagesFixture });
  const entry = status.entries.find((item) => item.file === 'wiki_ops.md');
  assert.equal(entry.hub, true);
  assert.equal(entry.wikiVerified, '2026-09-01');
  assert.equal(entry.verified, null, 'the note-ledger field stays untouched');
  assert.deepEqual(Array.from(status.entries[0].cited), ['session:abc', 'project_freeze.md']);
  assert.deepEqual(Array.from(status.entries.find((item) => item.file === 'wiki_misc.md').cited), []);

  // No `wiki` at all: everything comes from the entries.
  const wiki = status.wiki;
  assert.equal(wiki.pages, 4);
  assert.equal(wiki.totalMaxChars, 0);
  assert.equal(wiki.index.exists, false);
  assert.deepEqual(Array.from(wiki.hubs), ['wiki_ops.md']);
  assert.deepEqual(Array.from(wiki.categories, (item) => item.name), ['Ops', ''], 'Other is last');
  assert.deepEqual(Array.from(wiki.categories.at(-1).files).sort(), ['wiki_misc.md', 'wiki_style.md']);
  assert.equal(wiki.verifyDays, 30);
  assert.deepEqual(Array.from(wiki.links ? Object.keys(wiki.links) : []), []);

  // A garbage or empty payload still yields a usable block.
  for (const raw of [null, 7, 'x', {}, { wiki: 5 }]) {
    const empty = internals.normalizeStatus(raw === null || typeof raw === 'object' ? raw : { wiki: raw }).wiki;
    assert.equal(empty.pages, 0);
    assert.equal(empty.chars, 0);
    assert.deepEqual(Array.from(empty.health), []);
    assert.equal(empty.verifyDays, 30);
  }

  // The backend's block wins, field by field; bad items are dropped.
  const full = internals.normalizeStatus({
    entries: wikiPagesFixture,
    wiki: {
      pages: 4, chars: 18400, notesChars: 9100, pageMaxChars: 8000, totalMaxChars: 40000,
      index: { file: 'wiki_index.md', exists: true },
      hubs: ['wiki_ops.md', 7],
      categories: [{ name: '', files: ['wiki_misc.md'] }, { name: 'Ops', files: ['wiki_ops.md', 'wiki_deploy.md'] }, null],
      links: { 'wiki_deploy.md': { out: ['project_freeze.md'], in: ['wiki_ops.md'] }, bad: 3 },
      health: [{ file: 'wiki_misc.md', kind: 'orphan', detail: 'no inbound' }, { file: 'x.md', kind: 'bogus' }, { kind: 'stale' }],
      verifyDays: 14,
    },
  }).wiki;
  assert.equal(full.chars, 18400);
  assert.equal(full.notesChars, 9100);
  assert.equal(full.totalMaxChars, 40000);
  assert.equal(full.index.exists, true);
  assert.deepEqual(Array.from(full.hubs), ['wiki_ops.md']);
  assert.deepEqual(Array.from(full.categories, (item) => item.name), ['Ops', ''], 'Other moved last');
  assert.deepEqual(Object.keys(full.links), ['wiki_deploy.md']);
  assert.equal(full.health.length, 1);
  assert.equal(full.health[0].kind, 'orphan');
  assert.equal(full.verifyDays, 14);

  // Partial: only `pages`; the rest is derived.
  const partial = internals.normalizeStatus({ entries: wikiPagesFixture, wiki: { pages: 9 } }).wiki;
  assert.equal(partial.pages, 9);
  assert.deepEqual(Array.from(partial.hubs), ['wiki_ops.md']);
});

test('client 0.28 wiki: groups put hubs first and Other last; search and health filters narrow the list', async () => {
  const internals = (await loadClient()).windowObject.__CC_MEMORY_INTERNALS__;
  const wiki = internals.normalizeStatus({
    entries: wikiPagesFixture,
    wiki: {
      hubs: ['wiki_ops.md'],
      categories: [{ name: 'Ops', files: ['wiki_ops.md', 'wiki_deploy.md'] }, { name: '', files: ['wiki_style.md'] }],
      health: [
        { file: 'wiki_style.md', kind: 'orphan', detail: '' },
        { file: 'wiki_style.md', kind: 'unverified', detail: '' },
        { file: 'wiki_deploy.md', kind: 'unused', detail: '' },
        { file: 'project_freeze.md', kind: 'orphan', detail: '' },
      ],
    },
  });
  const pages = status => status.entries.filter((entry) => entry.type === 'wiki');
  const all = pages(wiki);
  const groups = internals.groupWikiPages(all, wiki.wiki);
  assert.deepEqual(Array.from(groups, (group) => group.key), ['hubs', 'c:Ops', 'other']);
  assert.deepEqual(Array.from(groups[0].entries, (entry) => entry.file), ['wiki_ops.md'], 'the hub is not repeated in its category');
  assert.deepEqual(Array.from(groups[1].entries, (entry) => entry.file), ['wiki_deploy.md']);
  assert.deepEqual(Array.from(groups[2].entries, (entry) => entry.file), ['wiki_style.md', 'wiki_misc.md'], 'a page missing from the backend list still shows, under Other');
  const total = groups.reduce((sum, group) => sum + group.entries.length, 0);
  assert.equal(total, all.length, 'every page appears once');

  // `wiki.hubs` is what MEMORY.md lists (every page of a small wiki), not the hub flag:
  // a listed page that is not a hub stays in its category.
  const listedAll = internals.normalizeStatus({ entries: wikiPagesFixture, wiki: { hubs: ['wiki_ops.md', 'wiki_deploy.md', 'wiki_style.md', 'wiki_misc.md'] } });
  const listedGroups = internals.groupWikiPages(pages(listedAll), listedAll.wiki);
  assert.deepEqual(Array.from(listedGroups[0].entries, (entry) => entry.file), ['wiki_ops.md'], 'only hub: true pages are pinned');
  assert.ok(listedGroups.some((group) => group.key === 'c:Ops' && group.entries.some((entry) => entry.file === 'wiki_deploy.md')));
  assert.equal(internals.isListedInIndex(listedAll.wiki, 'wiki_deploy.md'), true);
  assert.equal(internals.isListedInIndex(wiki.wiki, 'wiki_deploy.md'), false);

  const search = (query, kind) => Array.from(internals.filterWikiPages(all, wiki.wiki, { query, kind }), (entry) => entry.file);
  assert.deepEqual(search('SHIP'), ['wiki_deploy.md'], 'description match, case-insensitive');
  assert.deepEqual(search('ops'), ['wiki_deploy.md', 'wiki_ops.md'], 'category match');
  assert.deepEqual(search('', 'orphan'), ['wiki_style.md'], 'notes are never counted as pages');
  assert.deepEqual(search('style', 'unused'), []);
  assert.equal(search('', 'nonsense').length, 4, 'an unknown health kind does not filter');

  const counts = internals.wikiHealthCounts(wiki.wiki, all);
  assert.deepEqual({ ...counts }, { 'needs-review': 0, 'broken-link': 0, orphan: 1, stale: 0, unverified: 1, unused: 1 });
  // Filtering by a search leaves the counts to the caller; a narrowed page set narrows them.
  assert.deepEqual({ ...internals.wikiHealthCounts(wiki.wiki, all.filter((entry) => entry.file === 'wiki_deploy.md')) }, { 'needs-review': 0, 'broken-link': 0, orphan: 0, stale: 0, unverified: 0, unused: 1 });
});

test('client 0.28 wiki: backlinks, link resolution, sources and staleness', async () => {
  const internals = (await loadClient()).windowObject.__CC_MEMORY_INTERNALS__;
  const wiki = { links: { 'wiki_deploy.md': { out: ['project_freeze.md'], in: ['wiki_ops.md', 'wiki_style.md'] } } };
  assert.deepEqual(Array.from(internals.wikiLinksOf(wiki, 'wiki_deploy.md').in), ['wiki_ops.md', 'wiki_style.md']);
  assert.deepEqual(Array.from(internals.wikiLinksOf(wiki, 'wiki_deploy.md').out), ['project_freeze.md']);
  const none = internals.wikiLinksOf(wiki, 'unknown.md');
  assert.deepEqual([Array.from(none.out), Array.from(none.in)], [[], []]);
  assert.deepEqual([Array.from(internals.wikiLinksOf(null, 'x').out), Array.from(internals.wikiLinksOf(undefined, 'x').in)], [[], []]);

  const entries = wikiPagesFixture;
  assert.equal(internals.resolveWikiLink(entries, 'project_freeze').file, 'project_freeze.md');
  assert.equal(internals.resolveWikiLink(entries, 'deploy').file, 'wiki_deploy.md', 'a bare slug finds wiki_<slug>.md');
  assert.equal(internals.resolveWikiLink(entries, 'wiki_deploy.md').file, 'wiki_deploy.md');
  assert.equal(internals.resolveWikiLink(entries, 'nope'), null);
  assert.equal(internals.resolveWikiLink(entries, 'wiki_index'), null, 'the index only resolves when it exists');
  assert.equal(internals.resolveWikiLink(entries, 'wiki_index', true).file, 'wiki_index.md');

  assert.deepEqual({ ...internals.parseCited('session:abc-123') }, { kind: 'session', id: 'abc-123', value: 'session:abc-123' });
  assert.equal(internals.parseCited('agent:coder/lesson.md').kind, 'agent');
  assert.equal(internals.parseCited('agent:coder/lesson.md').name, 'coder/lesson.md');
  assert.equal(internals.parseCited('project_freeze.md').kind, 'note');

  assert.equal(internals.wikiAgeDays('2026-11-16', NOW), 10);
  assert.equal(internals.wikiAgeDays('', NOW), null);
  assert.equal(internals.wikiAgeDays('not a date', NOW), null);
  assert.equal(internals.wikiAgeDays('2027-01-01', NOW), 0, 'a future date is not negative');
  assert.equal(internals.isWikiStale('2026-10-27', 30, NOW), false, 'exactly 30 days is still fresh');
  assert.equal(internals.isWikiStale('2026-10-26', 30, NOW), true);
  assert.equal(internals.isWikiStale('2026-11-16', 7, NOW), true, 'verifyDays decides');
  assert.equal(internals.isWikiStale('', 30, NOW), false, 'unverified is its own state');

  // Without the backend's lint, the stale and unverified signals come from the dates.
  const derived = internals.normalizeWiki(null, internals.normalizeStatus({ entries: wikiPagesFixture }).entries, NOW);
  const kinds = Array.from(derived.health, (item) => item.file + ':' + item.kind).sort();
  assert.deepEqual(kinds, ['wiki_misc.md:unverified', 'wiki_ops.md:stale', 'wiki_style.md:unverified']);
});

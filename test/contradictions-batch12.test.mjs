/**
 * Verification tests for Batch 1 & Batch 2 structural contradiction fixes:
 *   - Contradiction 1: small-store prefix inlining (no Turn 1 duplication),
 *     per-turn readCache, and fast-path already-shown source-drift rechecks.
 *   - Contradiction 2: auto-extract corrections are not held back by a pending Dream batch
 *     and Dream `selectSafeAutoApplyGroups` strictly additive physical-evidence filter.
 *   - Contradiction 4: unified `resolveEffectiveTrust` priority order, UI `trustOf`
 *     consistency, and bounded `mergeObservedEvidence` with `## History` rollover.
 *   - Contradiction 5: single-source configEditor pruning from `.plugin-state.json`,
 *     persisted `recallExposures` across runtime restart, BroadcastChannel chip sync,
 *     and enriched `ccMemoryActivity` projection (`lastWriteFile`, `lastRecallSeq`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

import { resolveConfig } from '../src/config.js';
import { registerInjection } from '../src/inject.js';
import { attachRecall } from '../src/recall.js';
import { MemoryRuntime } from '../src/runtime.js';
import { selectSafeAutoApplyGroups } from '../src/dream-agent.js';
import { runAutoExtract } from '../src/auto-extract.js';
import { currentBody, mergeObservedEvidence } from '../src/memory-body.js';
import { resolveEffectiveTrust } from '../src/trust.js';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';
import { toolsEnv } from './v10-helpers.mjs';

// ---------------------------------------------------------------------------
// Contradiction 1: Small-store prefix inlining + already-shown source fast path
// ---------------------------------------------------------------------------

test('C1: inlineSmallStore loads task-independent notes once in runtime context and prevents Turn 1 recall duplication', async (t) => {
  const dir = await makeTempDir(t, 'c1-inline-small-');
  let createdHandler;
  let preStepHandler;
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
    resolveConfig({ memoryRoot: path.join(dir, 'store'), inlineSmallStore: true, autoRecallWholeStore: true }),
  );
  const pctx = await runtime.storeFor(dir);
  const note = await pctx.store.saveEntry({
    name: 'notes-format',
    type: 'project',
    description: 'Release notes use Markdown',
    content: 'STATUS: current\nRelease notes are always saved as Markdown.',
  });

  const systemPrompt = { context() { return () => {}; } };
  const agent = {
    id: 'sess-inline-1',
    session: { id: 'sess-inline-1', header: { cwd: dir }, on() { return () => {}; } },
    ctx: {
      on(event, fn) {
        if (event === 'agent/pre-step') preStepHandler = fn;
        return () => {};
      },
      get(name) {
        if (name === 'systemPrompt') return systemPrompt;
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

  const promptText = runtime.getInjectedText('sess-inline-1');
  assert.match(promptText, /<memory-store>/);
  assert.match(promptText, /Release notes are always saved as Markdown/);
  assert.doesNotMatch(promptText, /<index>/, 'inline mode must not duplicate index');

  // Turn 1 pre-step should NOT re-attach the already-inlined note.
  const decision = { kind: 'enter', messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'What format should I use for release notes?' }] }] };
  const next = await preStepHandler({ messages: decision.messages }, () => decision);
  assert.equal(next.messages.length, 1, 'Turn 1 must not duplicate inlined notes as a second user message');

  await pctx.state.dismissRecall(agent.id, 'project/' + note.file);
  await runtime.invalidateInjection(agent.id, 'recall-dismissed');
  assert.doesNotMatch(runtime.getInjectedText(agent.id), /<memory-store>|always saved as Markdown/);

  await pctx.store.saveEntry({
    name: 'staging-port',
    type: 'project',
    description: 'Deployment note',
    content: 'Memory kind: procedure\nApplies when: staging\nStaging uses port 4173.',
  });
  await runtime.invalidateInjection(agent.id, 'manual');
  assert.doesNotMatch(runtime.getInjectedText(agent.id), /<memory-store>|Staging uses port 4173/);
  dispose();
});

test('C1: already-shown sourced notes use fast source-recheck path without invoking recall selector', async (t) => {
  const dir = await makeTempDir(t, 'c1-source-fastpath-');
  const srcFile = path.join(dir, 'app.js');
  await fs.writeFile(srcFile, 'export const PORT = 4173;\n', 'utf8');
  let llmCalls = 0;
  const hostCtx = {
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => dir };
      if (name === 'llm') {
        return {
          stream() {
            llmCalls += 1;
            throw new Error('selector must not be called for already-shown sourced notes');
          },
        };
      }
      return undefined;
    },
  };
  const runtime = new MemoryRuntime(
    hostCtx,
    resolveConfig({ memoryRoot: path.join(dir, 'store'), autoRecallWholeStore: true }),
  );
  const pctx = await runtime.storeFor(dir);
  await pctx.store.saveEntry({
    name: 'app-port',
    type: 'project',
    description: 'App port',
    content: 'STATUS: current\nPort is 4173.',
    sources: ['app.js'],
  });

  let preStep;
  const shown = new Set();
  const agent = { id: 'sess-fast', session: { id: 'sess-fast', header: { cwd: dir }, on() { return () => {}; } } };
  const agentCtx = {
    on(event, fn) {
      if (event === 'agent/pre-step') preStep = fn;
      return () => {};
    },
  };
  const stop = attachRecall({ agent, agentCtx, runtime, config: () => runtime.config, shown });

  // Turn 1 attaches the note (small-store).
  const turn1Decision = { kind: 'enter', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'check port' }] }] };
  const turn1 = await preStep({ messages: turn1Decision.messages }, () => turn1Decision);
  assert.equal(turn1.messages.length, 2);

  // Turn 2: note is already shown and only re-queued because it has `sources`.
  // Fast path must verify source without calling selector and without re-attaching.
  const turn2Decision = { kind: 'enter', messages: [{ id: 'u2', role: 'user', content: [{ type: 'text', text: 'next question' }] }] };
  const turn2 = await preStep({ messages: turn2Decision.messages }, () => turn2Decision);
  assert.equal(turn2.messages.length, 1);
  assert.equal(llmCalls, 0);
  assert.equal(runtime.getLastRecall('sess-fast')?.selectorReason, 'already-shown');

  stop();
});

// ---------------------------------------------------------------------------
// Contradiction 2: Auto-extract pending-Dream guard & Dream safe auto-apply
// ---------------------------------------------------------------------------

test('C2: auto-extract applies a user correction to a project file currently queued in dreamPending', async (t) => {
  const env = await toolsEnv(t, { autoExtract: true, userMemory: 'project' });
  const saved = await env.pctx.store.saveEntry({
    name: 'deploy',
    type: 'project',
    description: 'deploy notes',
    content: 'STATUS: current\nUse staging-a.',
  });
  // Place a pending Dream proposal touching the same file.
  await env.pctx.state.setShadowPending({
    dir: path.join(env.tmp, 'fake-pending'),
    createdAt: Date.now(),
    runId: 'dream-run-1',
    summary: 'pending deploy update',
    files: [{ file: saved.file, action: 'changed' }],
    groups: [{ id: 'dream-run-1~1', files: [saved.file], dependencies: [], fingerprint: 'fp1' }],
    counts: { added: 0, changed: 1, removed: 0 },
  });

  env.host.services.sessionQuery = {
    readSession: async () => ({
      events: [
        { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Actually deploy uses staging-b now, remember this.' }] } },
      ],
    }),
  };
  let toolReply = null;
  let calls = 0;
  env.host.services.llm = {
    async *stream({ messages }) {
      calls += 1;
      if (calls === 1) {
        yield {
          type: 'block-end',
          block: {
            type: 'tool-call',
            id: 'tc-1',
            name: 'memory_update',
            arguments: JSON.stringify({
              file: saved.file,
              old_text: 'Use staging-a.',
              content: 'Use staging-b.',
              citations: [{ quote: 'deploy uses staging-b now' }],
            }),
          },
        };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      toolReply = JSON.stringify(messages);
      yield { type: 'text-delta', text: 'DONE' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  env.host.services.agentDefaultModel = { currentSelection: () => ({ provider: 'p', model: 'm' }) };

  const res = await runAutoExtract({
    ctx: env.host,
    runtime: env.runtime,
    pctx: env.pctx,
    sessionId: 'sess-guard',
    agent: { id: 'sess-guard' },
  });
  assert.doesNotMatch(toolReply ?? '', /PENDING_DREAM_TARGET/);
  assert.equal(res.written, 1);
  assert.notEqual(res.reason, 'pending-dream-target');
  assert.match((await env.pctx.store.readEntry(saved.file)).body, /Use staging-b/, 'the correction applies; the pending group goes stale via its base hash');
});

test('C2: selectSafeAutoApplyGroups accepts only strictly additive verbatim user-cited non-high-impact direct notes', () => {
  const safe = selectSafeAutoApplyGroups({
    runId: 'run-new',
    groups: [
      { id: 'run-new~1', files: ['project_safe.md'] },
      { id: 'run-new~2', files: ['project_edited.md'] },
      { id: 'run-new~3', files: ['project_highimpact.md'] },
      { id: 'run-new~4', files: ['wiki_guide.md'] },
      { id: 'run-new~5', files: ['project_overlap.md'] },
      { id: 'run-new~6', files: ['project_assistant_only.md'] },
    ],
    files: [
      { file: 'project_safe.md', action: 'added' },
      { file: 'project_edited.md', action: 'changed' },
      { file: 'project_highimpact.md', action: 'added' },
      { file: 'wiki_guide.md', action: 'added' },
      { file: 'project_overlap.md', action: 'added' },
      { file: 'project_assistant_only.md', action: 'added' },
    ],
    proofs: [
      { file: 'project_safe.md', kind: 'citation', verbatimUserNote: true, highImpact: false, unsupportedClaims: [] },
      { file: 'project_edited.md', kind: 'citation', verbatimUserNote: true, highImpact: false, unsupportedClaims: [] },
      { file: 'project_highimpact.md', kind: 'citation', verbatimUserNote: true, highImpact: true, unsupportedClaims: [] },
      { file: 'wiki_guide.md', kind: 'citation', verbatimUserNote: true, highImpact: false, unsupportedClaims: [] },
      { file: 'project_overlap.md', kind: 'citation', verbatimUserNote: true, highImpact: false, unsupportedClaims: [] },
      { file: 'project_assistant_only.md', kind: 'citation', verbatimUserNote: true, highImpact: false, unsupportedClaims: [] },
    ],
    evidence: [
      { file: 'project_safe.md', verified: true, verbatimUserText: true, role: 'user' },
      { file: 'project_edited.md', verified: true, verbatimUserText: true, role: 'user' },
      { file: 'project_highimpact.md', verified: true, verbatimUserText: true, role: 'user' },
      { file: 'wiki_guide.md', verified: true, verbatimUserText: true, role: 'user' },
      { file: 'project_overlap.md', verified: true, verbatimUserText: true, role: 'user' },
      { file: 'project_assistant_only.md', verified: true, role: 'assistant' },
    ],
    pendingSnapshot: {
      dreamPending: [{ runId: 'run-older', files: [{ file: 'project_overlap.md', action: 'changed' }] }],
    },
  });
  assert.deepEqual(safe, ['run-new~1']);
});

// ---------------------------------------------------------------------------
// Contradiction 4: Unified Trust + Bounded Observed Evidence rollover
// ---------------------------------------------------------------------------

test('C4: resolveEffectiveTrust enforces highest-risk-wins priority over verified badges', () => {
  assert.equal(resolveEffectiveTrust({ current: false, verified: { date: '2026-12-01' } }), 'stale');
  assert.equal(
    resolveEffectiveTrust({ current: true, verified: { date: '2026-12-01' }, outcomes: { failed: 1, helped: 2 } }),
    'disputed',
  );
  assert.equal(
    resolveEffectiveTrust({ current: true, verified: { date: '2026-12-01' }, outcomes: { contradicted: 1 } }),
    'disputed',
  );
  assert.equal(
    resolveEffectiveTrust({ current: true, verified: { date: '2026-12-01' }, sourcesStatus: 'changed' }),
    'source-drifted',
  );
  assert.equal(
    resolveEffectiveTrust({ current: true, verified: null, verifiedOutdated: true }),
    'changed',
  );
  assert.equal(
    resolveEffectiveTrust({ current: true, verified: null, outcomes: { helped: 2, verified: true } }),
    'verified',
  );
  // One recovery is below the recall ranking bar, so it does not earn the badge.
  assert.equal(resolveEffectiveTrust({ current: true, verified: null, outcomes: { helped: 1 } }), 'unverified');
  assert.equal(resolveEffectiveTrust({ current: true }), 'unverified');
});

test('C4: mergeObservedEvidence bounds line and char budgets and rolls evicted lines into ## History', () => {
  const lines = Array.from({ length: 8 }, (_, idx) =>
    `- 2026-12-0${(idx % 9) + 1} [exit ${idx}] \`cmd --step ${idx}\` -> output payload ${'x'.repeat(180)} #${idx}`,
  );
  const merged = mergeObservedEvidence('STATUS: current\nCore note.', lines, { maxLines: 6, maxChars: 650 });
  const current = currentBody(merged);
  const currentObserved = current.split('\n').filter((line) => line.startsWith('- 2026-'));
  assert.ok(currentObserved.length >= 1 && currentObserved.length <= 3, `expected bounded evidence, got ${currentObserved.length}`);
  assert.match(current, /#7/, 'newest evidence must stay in currentBody');
  const oversize = mergeObservedEvidence('Current note.', ['- ' + 'x'.repeat(200)], { maxChars: 120 });
  assert.doesNotMatch(currentBody(oversize), /Observed Evidence/);
  assert.match(oversize, /Archived evidence/);
  assert.match(merged, /## History[\s\S]*- Archived evidence:.*#0/, 'evicted evidence must roll into ## History');
});

// ---------------------------------------------------------------------------
// Contradiction 5: Single-source config pruning, persistent recall feedback, projection, BroadcastChannel
// ---------------------------------------------------------------------------

test('C5: setOverrides prunes keys persisted via live configEditor + volatile out of .plugin-state.json', async (t) => {
  const dir = await makeTempDir(t, 'c5-single-source-');
  let liveDream = false;
  const rawConfig = {
    memoryRoot: dir,
    autoDreamEnabled: { get: () => liveDream },
  };
  const ctx = {
    fiber: { entry: { id: 'e1' } },
    get(name) {
      if (name === 'configEditor') {
        return {
          async edit(_entry, updater) {
            const next = updater({ autoDreamEnabled: liveDream });
            liveDream = next.autoDreamEnabled;
            return next;
          },
        };
      }
      return undefined;
    },
  };
  const runtime = new MemoryRuntime(ctx, resolveConfig(rawConfig), { rawConfig });
  await fs.writeFile(runtime.overrideFile, JSON.stringify({ autoDreamEnabled: true, autoExtract: false }));
  assert.equal(runtime.config.autoDreamEnabled, false, 'a stale local override cannot shadow the host at startup');
  await runtime.setOverrides({ autoDreamEnabled: true });
  assert.equal(runtime.config.autoDreamEnabled, true);
  const disk = JSON.parse(await fs.readFile(runtime.overrideFile, 'utf8'));
  assert.equal('autoDreamEnabled' in disk, false, 'key synced to live volatile configEditor must be pruned from .plugin-state.json');
  assert.equal(disk.autoExtract, false);
});

test('C5: recall exposure feedback persists in state.json across runtime restarts', async (t) => {
  const dir = await makeTempDir(t, 'c5-persist-feedback-');
  const storeRoot = path.join(dir, 'store');
  const r1 = new MemoryRuntime(null, resolveConfig({ memoryRoot: storeRoot }));
  const p1 = await r1.storeFor(dir);
  r1.rememberRecallFeedback('sess-restart', 'turn-1', { opening: [{ file: 'fix.md', revision: 'rev-1' }] }, p1);
  await r1.drain();

  // Brand-new runtime (simulating host restart / plugin reload)
  const r2 = new MemoryRuntime(null, resolveConfig({ memoryRoot: storeRoot }));
  const p2 = await r2.storeFor(dir);
  const recovered = r2.recallFeedback('sess-restart', p2);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].key, 'turn-1');
  assert.equal(recovered[0].opening[0].file, 'fix.md');

  // Write a second half without reading into the new runtime's memory first.
  const r3 = new MemoryRuntime(null, resolveConfig({ memoryRoot: storeRoot }));
  const p3 = await r3.storeFor(dir);
  r3.rememberRecallFeedback('sess-restart', 'turn-1', { execution: [{ file: 'remedy.md', revision: 'rev-2' }] }, p3);
  await r3.drain();
  assert.deepEqual(p3.state.recallExposuresOf('sess-restart'), [{
    key: 'turn-1',
    opening: [{ file: 'fix.md', revision: 'rev-1' }],
    execution: [{ file: 'remedy.md', revision: 'rev-2' }],
  }]);
});

test('C5: client chip-bus broadcasts across windows via BroadcastChannel and trustOf downgrades failed notes', async () => {
  const source = await fs.readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8');
  const posted = [];
  class FakeBroadcastChannel {
    constructor(name) { this.name = name; this.onmessage = null; }
    postMessage(msg) { posted.push({ name: this.name, msg }); }
  }
  let mod = null;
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
    window: { __ModuleLoader__: { load(m) { mod = m; } } },
    BroadcastChannel: FakeBroadcastChannel,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(source, sandbox);
  mod.factory((id) => (id === 'react' ? fakeReact : null));
  const internals = sandbox.window.__CC_MEMORY_INTERNALS__;

  internals.notifyMemoryStatusChanged('sess-bc');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].name, 'dsh-cc-dream-memory-sync');
  assert.equal(posted[0].msg.sessionId, 'sess-bc');

  // UI trustOf must NOT report green verified when outcomes failed/contradicted or sources drifted
  assert.equal(internals.trustOf({ verified: { date: '2026-12-01' }, outcomes: { failed: 1 } }), 'changed');
  assert.equal(internals.trustOf({ verified: { date: '2026-12-01' }, sourcesStatus: 'changed' }), 'changed');
});

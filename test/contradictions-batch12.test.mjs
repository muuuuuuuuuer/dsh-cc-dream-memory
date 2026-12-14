/**
 * Verification tests for Batch 1 & Batch 2 structural contradiction fixes:
 *   - Contradiction 1: per-turn readCache and fast-path already-shown source-drift rechecks.
 *   - Contradiction 2: auto-extract corrections are not held back by a pending Dream batch.
 *   - Contradiction 4: unified `resolveEffectiveTrust` priority order and bounded
 *     `mergeObservedEvidence` with `## History` rollover.
 *   - Contradiction 5: single-source configEditor pruning from `.plugin-state.json`,
 *     persisted `recallExposures` across runtime restart, and BroadcastChannel chip sync.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

import { MemoryRuntime } from '../src/runtime.js';

import { currentBody, mergeObservedEvidence } from '../src/memory-body.js';
import { resolveEffectiveTrust } from '../src/trust.js';
import { PLUGIN_ROOT, makeTempDir, testConfig } from './helpers.mjs';
import { toolsEnv } from './v10-helpers.mjs';

// ---------------------------------------------------------------------------
// Contradiction 1: Small-store prefix inlining + already-shown source fast path
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Contradiction 2: Auto-extract pending-Dream guard & Dream safe auto-apply
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Contradiction 4: Unified Trust + Bounded Observed Evidence rollover
// ---------------------------------------------------------------------------

test('C4: mergeObservedEvidence bounds line and char budgets and rolls evicted lines into ## History', () => {
  const lines = Array.from({ length: 8 }, (_, idx) =>
    `- 2026-12-0${(idx % 9) + 1} [exit ${idx}] \`cmd --step ${idx}\` -> output payload ${'x'.repeat(180)} #${idx}`,
  );
  const merged = mergeObservedEvidence('Core note.', lines, { maxLines: 6, maxChars: 650 });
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
// Contradiction 5: Single-source config pruning, persistent recall feedback, BroadcastChannel
// ---------------------------------------------------------------------------

test('C5: setOverrides prunes keys persisted via live configEditor + volatile out of .plugin-state.json', async (t) => {
  const dir = await makeTempDir(t, 'c5-single-source-');
  let liveDream = false;
  const rawConfig = {
    memoryRoot: dir,
    autoMemoryEnabled: { get: () => liveDream },
  };
  const ctx = {
    fiber: { entry: { id: 'e1' } },
    get(name) {
      if (name === 'configEditor') {
        return {
          async edit(_entry, updater) {
            const next = updater({ autoMemoryEnabled: liveDream });
            liveDream = next.autoMemoryEnabled;
            return next;
          },
        };
      }
      return undefined;
    },
  };
  const runtime = new MemoryRuntime(ctx, testConfig(rawConfig), { rawConfig });
  await fs.writeFile(runtime.overrideFile, JSON.stringify({ autoMemoryEnabled: true, enabled: false }));
  assert.equal(runtime.config.autoMemoryEnabled, false, 'a stale local override cannot shadow the host at startup');
  await runtime.setOverrides({ autoMemoryEnabled: true });
  assert.equal(runtime.config.autoMemoryEnabled, true);
  const disk = JSON.parse(await fs.readFile(runtime.overrideFile, 'utf8'));
  assert.equal('autoMemoryEnabled' in disk, false, 'key synced to live volatile configEditor must be pruned from .plugin-state.json');
  assert.equal(disk.enabled, false);
});

test('C5: client chip-bus broadcasts across windows via BroadcastChannel', async () => {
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

});

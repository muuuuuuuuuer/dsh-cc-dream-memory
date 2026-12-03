import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveDreamPreset } from '../src/dream-subagent.js';
import { buildSessionTranscript, isReadOnlyExplorationTool, renderTranscriptPage } from '../src/dream-session-text.js';
import { resolveConfig } from '../src/config.js';
import { buildPaths } from '../src/paths.js';
import { MemoryStore } from '../src/store.js';
import { ProjectState } from '../src/state.js';
import { buildSuspects } from '../src/dream-focus.js';
import { runAutoExtract } from '../src/auto-extract.js';

function ev(seq, type, data, time = Date.UTC(2026, 11, 2, 10, 0, seq)) {
  return { seq, type, time, data };
}

test('resolveDreamPreset chooses minimal when host mounts it and falls back to standard', async () => {
  const withMinimal = { get: (k) => (k === 'agentPresets' ? { list: async () => [{ id: 'standard' }, { id: 'minimal' }] } : undefined) };
  assert.equal(await resolveDreamPreset(withMinimal), 'minimal');

  const withoutMinimal = { get: (k) => (k === 'agentPresets' ? { list: async () => [{ id: 'standard' }] } : undefined) };
  assert.equal(await resolveDreamPreset(withoutMinimal), 'standard');

  assert.equal(await resolveDreamPreset({ get: () => undefined }), 'standard');
});

test('digest mode collapses DSH read-only and memory_* calls while preserving failures and work observations', () => {
  assert.equal(isReadOnlyExplorationTool('fs_read'), true);
  assert.equal(isReadOnlyExplorationTool('fs_grep'), true);
  assert.equal(isReadOnlyExplorationTool('heron_ops'), false);

  const events = [
    ev(0, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Fix HERON-503 on staging.' }] }),
  ];
  let seq = 1;
  // 12 routine read-only + memory calls with short filler assistant chatter
  for (let i = 0; i < 12; i += 1) {
    const tool = i % 3 === 0 ? 'memory_read' : i % 3 === 1 ? 'fs_read' : 'fs_grep';
    const cid = `c-ro-${i}`;
    events.push(ev(seq++, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: `Checking file ${i}...` }] } }));
    events.push(ev(seq++, 'tool/call', { id: cid, name: tool, arguments: { path: `src/file-${i}.js` } }));
    events.push(ev(seq++, 'tool/result', { toolCallId: cid, name: tool, content: [{ type: 'text', text: `export const line${i} = ${i};\n`.repeat(20) }] }));
  }
  // Failure -> fix -> success turning point
  events.push(ev(seq++, 'tool/call', { id: 'c-fail', name: 'heron_ops', arguments: { command: 'heron deploy --env staging' } }));
  events.push(ev(seq++, 'tool/result', { toolCallId: 'c-fail', name: 'heron_ops', isError: true, content: [{ type: 'text', text: 'ERROR HERON-503: schema cache stale\n[exit code: 3]' }] }));
  events.push(ev(seq++, 'tool/call', { id: 'c-fix', name: 'heron_ops', arguments: { command: 'heron cache purge --scope schema' } }));
  events.push(ev(seq++, 'tool/result', { toolCallId: 'c-fix', name: 'heron_ops', content: [{ type: 'text', text: 'schema cache sc-v7 -> sc-v9\n[exit code: 0]' }] }));
  events.push(ev(seq++, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Purged schema cache and resolved HERON-503.' }] } }));

  const workTx = buildSessionTranscript(events, { work: true });
  const digestTx = buildSessionTranscript(events, { digest: true });
  const workPage = renderTranscriptPage(workTx, { fromSeq: 0, limit: 100 });
  const digestPage = renderTranscriptPage(digestTx, { fromSeq: 0, limit: 100 });

  assert.ok(digestTx.blocks.length < workTx.blocks.length / 3, `digest blocks (${digestTx.blocks.length}) should be <1/3 of work (${workTx.blocks.length})`);
  assert.ok(digestPage.text.length < workPage.text.length * 0.4, `digest chars (${digestPage.text.length}) should be <40% of work (${workPage.text.length})`);
  assert.match(digestPage.text, /\[collapsed\] 12 ok read\/memory tool calls/u);
  assert.match(digestPage.text, /ERROR HERON-503: schema cache stale/u);
  assert.match(digestPage.text, /heron cache purge --scope schema/u);
  assert.match(digestPage.text, /Purged schema cache and resolved HERON-503/u);
});

test('Outcome Ledger records helped/contradicted signals and surfaces contradicted notes in buildSuspects', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-outcome-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const workspaceDir = path.join(tmp, 'ws');
  const memoryRoot = path.join(tmp, 'mem');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(memoryRoot, { recursive: true });
  const config = resolveConfig({ memoryRoot });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });
  const state = new ProjectState(paths);
  await state.load();

  await store.writeRawEntry('project_old_rule.md', {
    scope: 'project',
    type: 'project',
    name: 'Old rule',
    description: 'Old deploy rule',
    body: 'STATUS: current\nUse legacy deploy.',
  });

  await state.recordRecallOutcomeSignal(['project_old_rule.md'], 'contradicted', 500);
  assert.equal((await buildSuspects({ store, state, paths })).length, 0, 'legacy unscoped counts do not drive maintenance');
  const { revision } = await store.readEntry('project_old_rule.md');
  await state.recordRecallOutcomeSignal(['project_old_rule.md'], 'helped', 1000, { revision, receipt: 'help' });
  await state.recordRecallOutcomeSignal(['project_old_rule.md'], 'contradicted', 2000,
    { revision, receipt: 'correction', evidence: { sessionId: 'release', seq: 4 } });
  const row = state.snapshot().recallOutcomes['project_old_rule.md'];
  assert.deepEqual([row.helped, row.contradicted, row.lastAt], [1, 1, 2000]);

  const suspects = await buildSuspects({ store, state, paths });
  const hit = suspects.find((s) => s.file === 'project_old_rule.md');
  assert.ok(hit, 'contradicted note should appear in suspects');
  assert.ok(hit.reasons.some((r) => r.includes('corrected an anchor unique to this recalled note')));
});

test('auto-extract skips trivial continuation/ack windows with zero model calls', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-ack-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const workspaceDir = path.join(tmp, 'ws');
  const memoryRoot = path.join(tmp, 'mem');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(memoryRoot, { recursive: true });
  const config = resolveConfig({ memoryRoot });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });
  const state = new ProjectState(paths);
  await state.load();

  let modelCalls = 0;
  const hostCtx = {
    get: (name) => {
      if (name === 'sessionQuery') {
        return {
          readSession: async () => ({
            events: [
              ev(1, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续吧' }] }),
              ev(2, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '好的，继续。' }] } }),
            ],
          }),
        };
      }
      if (name === 'llm') return { stream: () => { modelCalls += 1; throw new Error('should not call model'); } };
      return undefined;
    },
  };
  const runtime = {
    config,
    ctx: hostCtx,
    extractCursors: new Map(),
    memoryTools: new Map(),
  };
  const res = await runAutoExtract({ ctx: hostCtx, runtime, pctx: { store, state, paths }, sessionId: 's-ack' });
  assert.equal(res.reason, 'no-user-material');
  assert.equal(modelCalls, 0);
  assert.equal(runtime.extractCursors.get('s-ack'), 2);
});

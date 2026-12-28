import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { stat } from 'node:fs/promises';
import { createStatusService } from '../src/status.js';
import { MemoryRuntime } from '../src/runtime.js';
import { mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const original = 'project_route.md';
const derived = 'project_release.md';
const independent = 'project_operations.md';
const body = 'Deploy the staging build via the violet route.';
const fallback = 'Maintain the fallback release route.';

async function review(t, changes, afterSubmit) {
  const { host, pctx, runtime } = await toolsEnv(t);
  await pctx.store.writeRawEntry(original, {
    type: 'project', body, source: { sessionId: 'original-author', evidenceSessions: ['earlier-source'] },
  });
  await pctx.store.writeRawEntry('project_base.md', { type: 'project', body: fallback });
  host.services.sessionQuery = {
    filterSessions: async () => ['original-author', 'earlier-source'].map(id => ({ header: { id, cwd: pctx.workspaceDir } })),
  };
  host.services.subagents.startActivation = async spec => {
    const invoke = mountDreamFixture(host, spec);
    const reply = await invoke('dream_submit', { changes, done: true });
    assert.match(reply, /WROTE|DELETED/);
    await afterSubmit?.(runtime);
    return { result: Promise.resolve({ stopReason: 'completed', structured: { finished: true } }), async dispose() {} };
  };
  const result = await runtime.dream({ pctx, noSessions: true });
  const service = createStatusService(runtime);
  const diff = file => service.dreamDiff(pctx, result.runId, file);
  const accept = options => runtime.switchDream({ pctx, runId: result.runId, ...options });
  return { pctx, runtime, result, service, diff, accept };
}

const source = { memory_file: original, quote: body };
const base = { memory_file: 'project_base.md', quote: fallback };
const write = { op: 'write', file: derived, type: 'project', body, rationale: body, citations: [source] };

for (const op of ['delete', 'write']) {
  test('a ' + op + ' preview cannot expose a replacement live page or its index line', async t => {
    const { pctx, runtime, result, diff } = await review(t, [
      { op, file: original, type: 'project', body: fallback, citations: [base] },
    ]);
    assert.equal(result.ready, true, result.error);
    assert.match((await diff(original)).before, /violet route/u);
    assert.match((await diff('MEMORY.md')).before, /project_route\.md/u);
    await pctx.store.updateEntry(original, { content: 'Replacement text.', description: 'Replacement title.',
      source: { sessionId: 'replacement' } });
    await runtime.sourceState().setSessionFlag('replacement', 'learn', false);
    await assert.rejects(diff(original), { code: 'stale-dream' });
    await assert.rejects(diff('MEMORY.md'), { code: 'stale-dream' });
  });
}

test('index previews only include the selected notes, even for older drafts', async t => {
  const { pctx, runtime, result, diff } = await review(t, [
    { op: 'write', file: independent, type: 'project', body: fallback, citations: [base] },
  ]);
  assert.equal(result.ready, true, result.error);
  await runtime.sourceState().setSessionFlag('original-author', 'learn', false);
  const check = async () => {
    const index = await diff('MEMORY.md');
    assert.match(index.after, /project_operations\.md/u);
    assert.doesNotMatch(JSON.stringify(index), /project_route\.md/u);
  };
  await check();
  const [legacy] = pctx.state.snapshot().dreamPending;
  delete legacy.originsVersion;
  delete legacy.analysisFiles;
  await pctx.state.enqueueDreamPending(legacy);
  await check();
});

test('index preview for a proposed addition rejects a new live page with the same filename', async t => {
  const { pctx, result, diff } = await review(t, [write]);
  assert.equal(result.ready, true, result.error);
  await pctx.store.writeRawEntry(derived, { body: 'A new live page.', description: 'A later title.' });
  await assert.rejects(diff('MEMORY.md'), { code: 'stale-dream' });
});

test('withdrawn note provenance hides pending details and index while independent drafts stay reviewable', async t => {
  const { runtime, result, service, pctx, diff, accept } = await review(t, [
    write, { op: 'write', file: independent, type: 'project', body: fallback, citations: [base] },
  ]);
  assert.equal(result.ready, true, result.error);
  assert.match((await diff(derived)).after, /violet route/);
  await runtime.sourceState().setSessionFlag('earlier-source', 'learn', false);
  await assert.rejects(diff(derived), { code: 'source-withdrawn' });
  await assert.rejects(diff('MEMORY.md'), { code: 'source-withdrawn' });
  assert.doesNotMatch(JSON.stringify((await service.status(pctx)).state.dreamProposals), /violet route/);
  assert.match((await diff(independent)).after, /fallback/);
  assert.equal((await accept({ confirm: [derived, independent] })).error, 'evidence-required');
  assert.equal((await accept({ defer: [derived], confirm: [independent] })).ok, true);
  await runtime.sourceState().setSessionFlag('earlier-source', 'learn', true);
  assert.equal((await accept({ confirm: [derived] })).ok, true);
});

test('explicit confirmation cannot delete a note whose source was withdrawn after review', async t => {
  const { runtime, result, pctx, accept, diff } = await review(t, [
    { op: 'delete', file: original, citations: [base] },
  ]);
  assert.equal(result.ready, true, result.error);
  await runtime.sourceState().setSessionFlag('original-author', 'isolate', true);
  assert.equal((await accept({ confirm: [original] })).error, 'evidence-required');
  await assert.rejects(diff(original), { code: 'source-withdrawn' });
  assert.equal((await pctx.store.readEntry(original)).body, body);
  assert.equal(pctx.state.snapshot().dreamPending.length, 1);
});

test('withdrawing a cited note source during review prevents queuing its contents', async t => {
  const { result, pctx } = await review(t, [write],
    runtime => runtime.sourceState().setSessionFlag('original-author', 'learn', false));
  assert.equal(result.error, 'source-withdrawn');
  assert.equal(pctx.state.snapshot().dreamPending.length, 0);
  await assert.rejects(stat(path.join(pctx.paths.dreamsDir, result.runId, 'pending')), { code: 'ENOENT' });
});

test('restart recovers indirect sources of older drafts from notes without reading conversation logs', async t => {
  const { result, runtime, pctx } = await review(t, [write, { op: 'delete', file: original, citations: [base] }]);
  assert.equal(result.ready, true, result.error);
  const [pending] = pctx.state.snapshot().dreamPending;
  delete pending.originsVersion;
  pending.origins = { [derived]: [], [original]: [] };
  await pctx.state.enqueueDreamPending(pending);
  await runtime.sourceState().setSessionFlag('earlier-source', 'learn', false);
  const restarted = new MemoryRuntime(runtime.ctx, runtime.config);
  const fresh = await restarted.storeFor(pctx.workspaceDir);
  const service = createStatusService(restarted);
  let reads = 0;
  runtime.ctx.services.sessionQuery.readSession = async () => { reads++; };
  assert.doesNotMatch(JSON.stringify((await service.status(fresh)).state.dreamProposals), /violet route/);
  for (const file of [original, derived, 'MEMORY.md']) {
    await assert.rejects(service.dreamDiff(fresh, result.runId, file), { code: 'source-withdrawn' });
  }
  assert.equal(reads, 0);
  const blocked = await restarted.switchDream({ pctx: fresh, runId: result.runId, confirm: [original, derived] });
  assert.deepEqual(blocked.files.sort(), [derived, original].sort());
  await restarted.sourceState().setSessionFlag('earlier-source', 'learn', true);
  assert.match((await service.dreamDiff(fresh, result.runId, derived)).after, /violet route/);
  await fresh.store.writeRawEntry(original, { type: 'project', body: 'This is a different version.' });
  await assert.rejects(service.dreamDiff(fresh, result.runId, derived), { code: 'source-withdrawn' });
  assert.equal((await restarted.switchDream({ pctx: fresh, runId: result.runId, confirm: [original, derived] })).error, 'conflict');
});

/**
 * Regression tests for the Dream/extract fixes of 2026-12-04: auto-extract
 * never inherits the main conversation's reasoning effort, and a failing
 * extraction backs off instead of retrying the same window every turn.
 * (A1 is covered in dream-citations.test.mjs, A2 in contradictions-batch12.test.mjs.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv, waitFor, streamOf } from './v10-helpers.mjs';
import { registerScheduler } from '../src/scheduler.js';
import { runAutoExtract } from '../src/auto-extract.js';
import { resolveBackgroundReasoningEffort } from '../src/llm-call.js';

const now = Date.parse('2026-12-04T10:00:00Z');
const events = () => [
  { type: 'user/message', seq: 1, time: now - 1_000, data: { role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'We deploy with make release. Remember that I prefer pnpm for this repo.' }] } },
  { type: 'assistant/message', seq: 2, time: now, data: { message: { role: 'assistant',
    content: [{ type: 'text', text: 'Understood.' }] } } },
];

async function env(t, selection, overrides = {}) {
  const e = await toolsEnv(t, { autoExtract: true, autoExtractEveryTurns: 1, autoDreamEnabled: false, ...overrides });
  e.host.services.agentDefaultModel = { currentSelection: () => selection };
  e.host.services.sessionQuery = {
    filterSessions: async () => [],
    readSession: async (id) => ({ session: { id, cwd: e.workspaceDir }, events: events() }),
  };
  return e;
}

async function extractEffort(e) {
  const seen = [];
  e.host.services.llm.stream = (options) => {
    seen.push(options);
    return streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]);
  };
  await runAutoExtract({ ctx: e.host, runtime: e.runtime, pctx: e.pctx, sessionId: 's1', agent: { id: 's1' } });
  assert.ok(seen.length > 0, 'the extractor called the model');
  return seen[0];
}

test('auto-extract turns thinking off for DeepSeek even when the chat runs with high effort', async (t) => {
  const e = await env(t, { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' });
  assert.equal((await extractEffort(e)).reasoningEffort, 'off');
});

test('auto-extract sends no reasoningEffort for another provider', async (t) => {
  const e = await env(t, { provider: 'p', model: 'm', reasoningEffort: 'high' });
  assert.equal('reasoningEffort' in (await extractEffort(e)), false);
});

test('the shared helper omits the effort when a DeepSeek model has no off level', async () => {
  const ctx = { get: () => ({ resolveModelInfo: async () => ({ reasoning: { efforts: ['low', 'high'] } }) }) };
  assert.equal(await resolveBackgroundReasoningEffort(ctx, { provider: 'deepseek', model: 'x' }), undefined);
  assert.equal(await resolveBackgroundReasoningEffort(ctx, { provider: 'other', model: 'x' }), undefined);
});

test('a failing extraction backs off exponentially; and an urgent run bypasses it', async (t) => {
  const e = await env(t, { provider: 'p', model: 'm' });
  let calls = 0;
  e.host.services.llm.stream = () => {
    calls += 1;
    throw new Error('boom');
  };
  let clock = now;
  const realNow = Date.now;
  Date.now = () => clock;
  const dispose = registerScheduler(e.host, e.runtime);
  t.after(() => { Date.now = realNow; dispose?.(); });
  const turn = async () => {
    e.host.emit('session/event', { id: 's1', header: { cwd: e.workspaceDir } }, { type: 'turn/end', time: clock });
    await e.runtime.drain();
  };

  await turn();
  assert.equal(calls, 1);
  await turn(); // inside the 60 s window
  assert.equal(calls, 1);
  clock += 61_000;
  await turn();
  assert.equal(calls, 2);
  clock += 61_000; // second failure doubled the wait to 120 s
  await turn();
  assert.equal(calls, 2);
  clock += 60_000;
  await turn();
  assert.equal(calls, 3);

  // An explicit memory request bypasses the backoff.
  e.host.emit('session/event', { id: 's1', header: { cwd: e.workspaceDir } },
    { type: 'user/message', seq: 1, time: clock, data: { role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'Remember that I prefer pnpm.' }] } });
  await turn();
  assert.equal(calls, 4);
  await turn(); // the urgent failure restarted the backoff
  assert.equal(calls, 4);
});

test('benign non-runs do not start a backoff', async (t) => {
  const e = await env(t, { provider: 'p', model: 'm' });
  e.host.services.llm = undefined; // resolveModel finds no model: reason 'no-model'
  const dispose = registerScheduler(e.host, e.runtime);
  t.after(() => dispose?.());
  let reasons = [];
  const orig = e.pctx.state.markExtractResult.bind(e.pctx.state);
  e.pctx.state.markExtractResult = async (r) => { reasons.push(r.reason); return orig(r); };
  for (let i = 0; i < 3; i += 1) {
    e.host.emit('session/event', { id: 's1', header: { cwd: e.workspaceDir } }, { type: 'turn/end', time: now });
    await e.runtime.drain();
  }
  assert.deepEqual(reasons, ['no-model', 'no-model', 'no-model']);
});

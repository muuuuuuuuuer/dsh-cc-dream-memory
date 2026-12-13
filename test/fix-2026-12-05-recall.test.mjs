/**
 * 2026-12-05: a bounded selector wait with late attach in the same host turn,
 * pinned feedback/user notes beyond the budget, and the source-recheck hint.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recallWaitOf } from '../src/recall-selector.js';
import { attachRecall, RECALL_SOURCE_KIND } from '../src/recall.js';
import { runtimeEnv, streamOf } from './v10-helpers.mjs';
import { testConfig } from './helpers.mjs';

const userMessage = (text, id = 'u1') => ({ role: 'user', id, content: [{ type: 'text', text }], source: { kind: 'user' } });
const reply = (text) => streamOf([{ type: 'text-delta', text }, { type: 'finish', reason: { kind: 'stop' } }]);

function fakeAgentCtx() {
  const handlers = [];
  const events = new Set();
  return {
    on(event, handler) {
      if (event === 'session/event') {
        events.add(handler);
        return () => events.delete(handler);
      }
      handlers.push(handler);
      return () => handlers.splice(handlers.indexOf(handler), 1);
    },
    emit(sessionId, event) {
      for (const handler of [...events]) handler({ id: sessionId }, event);
    },
    async preStep(messages, position = {}, signal = new AbortController().signal) {
      const run = (index) => (index < handlers.length
        ? handlers[index]({ messages, signal, ...position }, () => run(index + 1))
        : Promise.resolve({ kind: 'enter', messages: [...messages] }));
      return run(0);
    },
  };
}

async function setup(t, config = {}) {
  const env = await runtimeEnv(t, { recallMode: 'model', autoRecallWholeStore: false, ...config });
  const note = await env.pctx.store.saveEntry({ name: 'deployment', type: 'project',
    description: 'How production deploys run', content: 'Production deploys use make release.' });
  const gate = { release: null };
  const calls = [];
  env.host.services.llm = {
    stream(options) {
      calls.push(options);
      const held = new Promise((resolve) => { gate.release = resolve; });
      return (async function* () {
        await held;
        yield { type: 'text-delta', text: JSON.stringify({ selected_memories: [note.file] }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }());
    },
  };
  const agentCtx = fakeAgentCtx();
  env.runtime.forAgent = async () => env.pctx;
  const dispose = attachRecall({ agent: { id: 'session-1', ctx: agentCtx }, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  t.after(dispose);
  return { env, agentCtx, calls, gate, note };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const recallTexts = (decision) => decision.messages.filter((m) => m.source?.kind === RECALL_SOURCE_KIND).map((m) => m.content[0].text);

test('recallWaitOf clamps to the selector timeout and treats 0 as "wait for all"', () => {
  assert.equal(recallWaitOf({}), 2500);
  assert.equal(recallWaitOf({ recallWaitMs: 1000, recallTimeoutMs: 6000 }), 1000);
  assert.equal(recallWaitOf({ recallWaitMs: 9000, recallTimeoutMs: 6000 }), 0);
  assert.equal(recallWaitOf({ recallWaitMs: 0 }), 0);
  assert.equal(testConfig({}).recallWaitMs, 2500);
  assert.equal(testConfig({ recallWaitMs: 0 }).recallWaitMs, 0);
});

test('a slow selector does not hold the step; its result is attached at the next step of the same turn', async (t) => {
  const { env, agentCtx, calls, gate } = await setup(t, { recallWaitMs: 100, recallTimeoutMs: 5000 });
  const started = Date.now();
  const history = [userMessage('How do we deploy to production?')];
  const first = await agentCtx.preStep(history, { turn: 1, step: 1 });
  assert.ok(Date.now() - started < 1500, 'the first step went on without waiting for the selector');
  assert.deepEqual(recallTexts(first), []);
  assert.equal(env.runtime.getLastRecall('session-1').status, 'pending');
  // Still running at the next step: no second wait and no second selection.
  const second = await agentCtx.preStep(history, { turn: 1, step: 2 });
  assert.deepEqual(recallTexts(second), []);
  assert.equal(calls.length, 1);
  gate.release();
  await sleep(20);
  const third = await agentCtx.preStep(history, { turn: 1, step: 3 });
  const texts = recallTexts(third);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /Production deploys use make release/u);
  const outcome = env.runtime.getLastRecall('session-1');
  assert.equal(outcome.status, 'attached');
  assert.equal(outcome.late, true);
  assert.equal(calls.length, 1);
  // The note counts as shown: a later step does not attach it again.
  assert.deepEqual(recallTexts(await agentCtx.preStep(history, { turn: 1, step: 4 })), []);
});

test('a late result is dropped, and recorded as unused, when the turn ends first', async (t) => {
  const { env, agentCtx, gate } = await setup(t, { recallWaitMs: 100, recallTimeoutMs: 5000 });
  const history = [userMessage('How do we deploy to production?')];
  await agentCtx.preStep(history, { turn: 1, step: 1 });
  gate.release();
  await sleep(20);
  agentCtx.emit('session-1', { type: 'turn/end', data: { turn: 1 } });
  assert.equal(env.runtime.getLastRecall('session-1').status, 'late-unused');
  // The next user message starts clean and does not receive the old result.
  const next = await agentCtx.preStep([userMessage('Something else', 'u2')], { turn: 2, step: 1 });
  assert.deepEqual(recallTexts(next), []);
});

test('a late attach re-checks the session switches and dismissals', async (t) => {
  const { env, agentCtx, gate, note } = await setup(t, { recallWaitMs: 100, recallTimeoutMs: 5000 });
  const history = [userMessage('How do we deploy to production?')];
  await agentCtx.preStep(history, { turn: 1, step: 1 });
  gate.release();
  await sleep(20);
  await env.pctx.state.setSessionFlag('session-1', 'isolate', true);
  assert.deepEqual(recallTexts(await agentCtx.preStep(history, { turn: 1, step: 2 })), []);
  assert.equal(env.runtime.getLastRecall('session-1').status, 'isolated');
  await env.pctx.state.setSessionFlag('session-1', 'isolate', false);

  // A dismissal made while the selector ran also holds.
  const history2 = [userMessage('Where do deploys run?', 'u2')];
  await agentCtx.preStep(history2, { turn: 2, step: 1 });
  await env.pctx.state.dismissRecall?.('session-1', `project/${note.file}`);
  gate.release();
  await sleep(20);
  assert.deepEqual(recallTexts(await agentCtx.preStep(history2, { turn: 2, step: 2 })), []);
});

test('recallWaitMs 0 waits for the whole selection as before', async (t) => {
  const { agentCtx, gate } = await setup(t, { recallWaitMs: 0, recallTimeoutMs: 5000 });
  const pending = agentCtx.preStep([userMessage('How do we deploy to production?')], { turn: 1, step: 1 });
  await sleep(150);
  gate.release();
  const decision = await pending;
  assert.equal(recallTexts(decision).length, 1);
});

// ------------------------------------------------------------- pinned notes --

async function bigStore(t, config = {}) {
  const env = await runtimeEnv(t, { recallMode: 'model', autoRecallWholeStore: true, autoRecallMaxChars: 2000, recallWaitMs: 0, ...config });
  const filler = 'x'.repeat(600);
  for (let i = 0; i < 6; i += 1) {
    await env.pctx.store.saveEntry({ name: `reference ${i}`, type: 'reference', description: `reference ${i}`, content: `Reference ${i}. ${filler}` });
  }
  await env.pctx.store.saveEntry({ name: 'answer tersely', type: 'feedback', description: 'Keep answers terse', content: 'Answer in at most three sentences.' });
  const calls = [];
  env.host.services.llm = {
    stream(options) {
      calls.push(options);
      return reply(JSON.stringify({ selected_memories: [] }));
    },
  };
  const agentCtx = fakeAgentCtx();
  env.runtime.forAgent = async () => env.pctx;
  const dispose = attachRecall({ agent: { id: 'session-1', ctx: agentCtx }, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  t.after(dispose);
  return { env, agentCtx, calls };
}

test('beyond the budget a not-yet-shown feedback note is attached even when the selector picks nothing', async (t) => {
  const { env, agentCtx, calls } = await bigStore(t);
  const decision = await agentCtx.preStep([userMessage('Summarise the release steps')], { turn: 1, step: 1 });
  assert.equal(calls.length, 1, 'the store is over the budget, so the selector ran');
  const [text] = recallTexts(decision);
  assert.match(text, /Answer in at most three sentences/u);
  assert.doesNotMatch(text, /Reference 0/u);
  assert.deepEqual(env.runtime.getLastRecall('session-1').pinned, ['feedback_answer_tersely.md']);
  // Shown once: the next message pins nothing and the selector alone decides.
  const again = await agentCtx.preStep([userMessage('And the rollback steps?', 'u2')], { turn: 2, step: 1 });
  assert.deepEqual(recallTexts(again), []);
});

test('a pinned note leaves the selector a slot and is not offered to it twice', async (t) => {
  const { agentCtx, calls } = await bigStore(t, { autoRecallMaxFiles: 1 });
  const decision = await agentCtx.preStep([userMessage('Summarise the release steps')], { turn: 1, step: 1 });
  assert.deepEqual(recallTexts(decision), [], 'with one slot all of it belongs to the selector');
  const prompt = calls[0].messages.flatMap((message) => message.content).map((block) => block.text).join('\n');
  assert.match(prompt, /feedback_answer_tersely\.md/u);
});

test('with a late selector the pinned notes still go out with the first step, and the late result adds only its picks', async (t) => {
  const { env, agentCtx } = await bigStore(t, { recallWaitMs: 100, recallTimeoutMs: 5000 });
  await env.pctx.store.updateEntry('feedback_answer_tersely.md', { content: 'Answer in at most three sentences. ' + 'guidance '.repeat(100) });
  await env.pctx.store.updateEntry('reference_0.md', { content: 'Reference 0. ' + 'details '.repeat(180) });
  const gate = {};
  env.host.services.llm = {
    stream() {
      const held = new Promise((resolve) => { gate.release = resolve; });
      return (async function* () {
        await held;
        yield { type: 'text-delta', text: JSON.stringify({ selected_memories: ['reference_0.md'] }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }());
    },
  };
  const history = [userMessage('Summarise the release steps')];
  const first = recallTexts(await agentCtx.preStep(history, { turn: 1, step: 1 }));
  assert.equal(first.length, 1, JSON.stringify(env.runtime.getLastRecall('session-1')));
  assert.match(first[0], /Answer in at most three sentences/u);
  assert.doesNotMatch(first[0], /Reference 0/u);
  gate.release();
  await sleep(20);
  const late = recallTexts(await agentCtx.preStep(history, { turn: 1, step: 2 }));
  assert.equal(late.length, 1, JSON.stringify(env.runtime.getLastRecall('session-1')));
  assert.match(late[0], /reference[_ ]0/iu);
  assert.ok(first[0].length + late[0].length <= 2000, 'pinned and late messages share one character budget');
  assert.doesNotMatch(late[0], /Answer in at most three sentences/u);
});

test('a selector cannot attach a deleted note cached during the size estimate', async (t) => {
  const { env, agentCtx } = await bigStore(t, { recallWaitMs: 30, recallTimeoutMs: 5000 });
  const { store } = env.pctx;
  const readEntry = store.readEntry.bind(store);
  let estimatedFile;
  store.readEntry = async (file, ...args) => {
    if (file.startsWith('reference_')) estimatedFile ??= file;
    return readEntry(file, ...args);
  };
  let release;
  env.host.services.llm = {
    stream() {
      const selected = new Promise((resolve) => { release = resolve; });
      return (async function* () {
        yield { type: 'text-delta', text: JSON.stringify({ selected_memories: [await selected] }) };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }());
    },
  };
  const history = [userMessage('Summarise the reference checklists')];
  await agentCtx.preStep(history, { turn: 1, step: 1 });
  assert.ok(estimatedFile, 'the deleted note was read into the estimate cache');
  await store.trashEntry(estimatedFile, { scope: 'project', reason: 'deleted during selection' });
  release(estimatedFile);
  await sleep(25);
  assert.deepEqual(recallTexts(await agentCtx.preStep(history, { turn: 1, step: 2 })), []);
  assert.equal(env.runtime.getLastRecall('session-1').late, true);
  await env.runtime.drain();
});

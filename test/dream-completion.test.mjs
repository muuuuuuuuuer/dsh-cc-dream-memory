import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolsEnv } from './v10-helpers.mjs';

const body = 'Ship the crate with a green seal.';
const change = { op: 'write', file: 'project_crate.md', type: 'project', body,
  citations: [{ memory_file: 'project_source.md', quote: body }] };
const finish = { changes: [change], done: true };
const invalid = { changes: [{ ...change, citations: [] }], done: true };
const empty = { changes: [], done: true };

async function setup(t, capabilities = {}) {
  const { host, runtime, pctx } = await toolsEnv(t);
  await pctx.store.writeRawEntry('project_source.md', { type: 'project', body });
  const starts = [];
  let play;
  host.services.subagents = {
    getProvider: name => ({ name, continuable: true, inheritsParentContext: false,
      capabilities: { agentOptions: true, agentPreset: true, depthLimit: true, ...capabilities } }),
    async startActivation(spec) {
      starts.push(spec);
      const hooks = new Map(), tools = new Map();
      let check;
      const agent = { id: spec.childId, session: { append() {} }, ctx: {
        on(name, fn) { hooks.set(name, fn); return () => hooks.delete(name); },
        tools: {
          restrict(filter) { assert.deepEqual(filter, { allow: [] }); },
          guard(fn) { check = fn; },
          register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); },
        },
      } };
      host.emit('agent/created', { agent });
      const submit = args => tools.get('dream_submit').execute(args);
      const result = play({ submit, spec, tools, check, agent, hooks });
      return { childId: spec.childId, result, async dispose() {} };
    },
  };
  const run = (fn, opts = {}) => {
    play = fn;
    return runtime.dream({ pctx, noSessions: true, ...opts });
  };
  return { runtime, pctx, starts, run };
}

test('output-only Dream accepts a validated final submission and clean stop without a structured tool', async t => {
  const { run, runtime, pctx } = await setup(t);
  const result = await run(async ({ submit, spec, tools, check }) => {
    assert.ok(!('outputSchema' in spec));
    assert.doesNotMatch(JSON.stringify([spec.prompt, [...tools.values()]]), /structured_output/);
    assert.match(spec.prompt[0].text, /done.*true/);
    assert.ok(check({ name: 'structured_output' }));
    assert.ok(check({ name: 'exec' }));
    assert.equal(check({ name: 'dream_submit' }), undefined);
    assert.match(await submit(invalid), /ERROR/);
    assert.match(await submit(finish), /WROTE/);
    return { stopReason: 'completed', output: [{ type: 'text', text: 'Finished.' }] };
  });
  assert.equal(result.ready, true, JSON.stringify(result));
  await assert.rejects(pctx.store.readEntry(change.file), { code: 'NOT_FOUND' });
  assert.equal((await runtime.switchDream({ pctx, runId: result.runId, confirm: [change.file] })).ok, true);
  assert.equal((await pctx.store.readEntry(change.file)).body, body);
});

test('output-only Dream requires the last submission to be valid and final, even after a successful batch', async t => {
  const { run, pctx } = await setup(t);
  for (const steps of [[], [{ ...finish, done: false }], [finish, invalid], [invalid, empty],
    [finish, { changes: [], done: false }], [{ done: true }], [{ changes: [], done: 'true' }]]) {
    const result = await run(async ({ submit }) => {
      for (const step of steps) await submit(step);
      return { stopReason: 'completed', structured: { finished: true }, output: [{ type: 'text', text: 'done' }] };
    });
    assert.equal(result.error, 'subagent-incomplete', JSON.stringify(result));
    assert.deepEqual(pctx.state.snapshot().dreamPending, []);
  }
  const done = await run(async ({ submit }) => {
    await submit({ ...finish, done: false });
    await submit(empty);
    return { stopReason: 'completed', output: [] };
  });
  assert.equal(done.ready, true, JSON.stringify(done));
});

test('output-only scheduled runs count retries, reject abnormal stops and checkpoint only confirmed no-ops', async t => {
  const { run, runtime, pctx } = await setup(t);
  for (const stopReason of ['error', 'max-tokens', 'refusal', 'aborted', 'completed']) {
    const result = await run(async ({ submit, spec, agent, hooks }) => {
      assert.doesNotMatch(spec.prompt[0].text, /structured_output/);
      assert.ok(spec.agentOptions.maxTokens > 0);
      await hooks.get('agent/pre-step')({ agent }, async () => ({ kind: 'enter' }));
      await hooks.get('agent/request-finish')({ agent }, async () => ({ kind: 'retry' }));
      assert.doesNotMatch(await submit(stopReason === 'completed' ? empty : finish), /ERROR|structured_output/);
      return { stopReason, output: [] };
    }, { trigger: 'schedule' });
    assert.equal(result.ok, stopReason === 'completed', JSON.stringify(result));
    assert.equal((await runtime.dreamRun(pctx, result.runId)).budget.used, 2);
    if (result.ok) {
      assert.equal(result.skipReason, 'nothing-new');
      assert.ok(result.checkpoint);
    } else assert.equal(result.checkpoint, undefined);
    assert.deepEqual(pctx.state.snapshot().dreamPending, []);
  }
});

test('output-only Dream bounds retries of a successful attempt and never checkpoints an overrun', async t => {
  const { run, runtime, pctx } = await setup(t);
  const result = await run(async ({ submit, agent, hooks }) => {
    await submit(empty);
    const finishRequest = hooks.get('agent/request-finish');
    const retry = async () => ({ kind: 'retry', beforeResend() {} });
    await finishRequest({ agent: {}, reason: { kind: 'stop' } }, retry);
    await finishRequest({ agent, reason: { kind: 'stop' } }, async () => undefined);
    await hooks.get('agent/pre-step')({ agent }, async () => ({ kind: 'enter' }));
    for (let i = 1; i < 8; i++) await finishRequest({ agent, reason: { kind: 'stop' } }, retry);
    await assert.rejects(finishRequest({ agent, reason: { kind: 'stop' } }, retry), /schedule-request-limit/);
    return { stopReason: 'completed', output: [] };
  }, { trigger: 'schedule' });
  assert.equal(result.error, 'schedule-request-limit');
  assert.equal(result.checkpoint, undefined);
  assert.equal((await runtime.dreamRun(pctx, result.runId)).budget.used, 8);
});

test('schema-capable hosts still require structured completion and explicit capability denial is respected', async t => {
  const { run } = await setup(t, { outputSchema: true });
  const missing = await run(async ({ submit, spec, check }) => {
    assert.ok(spec.outputSchema);
    assert.equal(check({ name: 'structured_output' }), undefined);
    assert.match(await submit(empty), /structured_output/);
    return { stopReason: 'completed', output: [] };
  });
  assert.equal(missing.error, 'subagent-incomplete');
  const complete = await run(async () => ({ stopReason: 'completed', structured: { finished: true } }));
  assert.equal(complete.ok, true);
  const denied = await setup(t, { outputSchema: false });
  assert.equal((await denied.run()).skipReason, 'subagent-provider-unavailable');
  assert.equal(denied.starts.length, 0);
});

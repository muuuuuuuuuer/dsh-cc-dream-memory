import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { commandEnv, mountDreamFixture } from './v10-helpers.mjs';
import { registerSchedule, scheduleStatus } from '../src/dream-schedule.js';
import { listRunManifests } from '../src/dream-run.js';
import { SubagentTracker } from '../src/dream-subagent.js';

async function setup(t) {
  const env = await commandEnv(t);
  const { host, runtime, pctx, invokeMemory } = env;
  const parent = host.dreamParent;
  parent.session.id = parent.id;
  const header = { id: 'work', cwd: env.workspaceDir, createdAt: 1 };
  const events = [];
  const add = (text, kind = 'user') => events.push({ seq: events.length, type: 'user/message', data: { content: text, source: { kind } } });
  add('Deploy the reviewed build to staging.');
  host.services.sessionQuery = {
    filterSessions: async () => [{ header }],
    readSession: async id => id === header.id ? { session: header, events } : { events: [] },
  };
  let task;
  host.services.schedule = {
    create: async request => (task = { ...request, id: 'schedule-test', status: 'active', everySeconds: 3600 }),
    view: async () => task,
    edit: async () => ({ deleted: true }),
  };
  t.after(registerSchedule(host, runtime));
  assert.equal((await invokeMemory('dream schedule 1', parent)).kind, 'success');
  let delivery = 0;
  const tick = async () => {
    const id = 'receipt-' + ++delivery;
    task.lastDelivery = { messageId: id, targetSessionId: parent.id };
    host.emit('session/event', parent.session, { type: 'user/message', data: { id, source: { kind: 'schedule' }, content: task.prompt } });
    await runtime.drain();
    return scheduleStatus(runtime, pctx);
  };
  const file = path.join(pctx.paths.projectDir, '.dream-schedule.json');
  const binding = async () => JSON.parse(await fs.readFile(file, 'utf8'));
  return { ...env, tick, add, file, binding, events, task };
}

test('new reminders use Dream Memory and existing bound reminders still run', async t => {
  const { task, tick, host } = await setup(t);
  assert.match(task.prompt, /^Dream Memory /u);
  task.prompt = task.prompt.replace(/^Dream Memory /u, 'CC Memory ');
  assert.equal((await tick()).active, true);
  assert.equal(host.dreamStarts.length, 1);
  task.prompt += ' altered';
  assert.equal((await tick()).error, 'schedule-conflict');
  assert.equal(host.dreamStarts.length, 1);
});

test('unchanged scheduled inputs skip the child and manifest, ignoring receipt noise and other projects', async t => {
  const { tick, host, add, events, pctx, binding, runtime } = await setup(t);
  await tick();
  assert.equal(host.dreamStarts.length, 1);
  add('Wake up', 'schedule');
  events.push({ seq: events.length, type: 'turn/end', data: {} });
  await tick();
  assert.equal(host.dreamStarts.length, 1);
  assert.equal((await listRunManifests(pctx.paths)).length, 1);
  assert.equal((await binding()).lastResult, 'unchanged');
  assert.doesNotMatch(JSON.stringify(await binding()), /Deploy the reviewed/);
  add('New requirement for the next build');
  await tick();
  assert.equal(host.dreamStarts.length, 2);
  await pctx.store.saveEntry({ type: 'project', name: 'changed', content: 'Use the nightly build.' });
  await tick();
  assert.equal(host.dreamStarts.length, 3);
  await tick();
  assert.equal(host.dreamStarts.length, 3);
  const user = await runtime.userContext(pctx);
  await user.store.saveEntry({ type: 'user', name: 'style', content: 'Use short reports.' });
  await tick();
  assert.equal(host.dreamStarts.length, 4);
  events.push({ seq: events.length, type: 'workspace-root/change', data: { cwd: path.join(pctx.workspaceDir, 'foreign') } });
  add('unrelated private requirement');
  await tick();
  assert.equal(host.dreamStarts.length, 4);
});

test('only a completed scheduled run advances the checkpoint, repeated failures cool down and recover', async t => {
  const { host, tick, runtime, pctx, file, binding, add, invokeMemory } = await setup(t);
  await tick();
  const before = (await binding()).checkpoint;
  assert.match(before, /^[0-9a-f]{64}$/);
  const start = host.services.subagents.startActivation;
  let attempts = 0;
  host.services.subagents.startActivation = async spec => {
    attempts++;
    mountDreamFixture(host, spec);
    return { result: Promise.resolve({ stopReason: 'max-tokens' }), dispose: async () => {} };
  };
  add('A new assignment for Dream.');
  const first = await tick();
  assert.equal(first.failures, 1);
  assert.equal((await binding()).checkpoint, before);
  const second = await tick();
  assert.equal(second.failures, 2);
  assert.ok(second.retryAt > Date.now());
  assert.match((await invokeMemory('dream schedule status', host.dreamParent)).text, /cooldown/i);
  add('Do not lose this work during cooldown.');
  await tick();
  assert.equal(attempts, 2);
  host.services.subagents.startActivation = start;
  const manual = await runtime.dream({ pctx, noSessions: true });
  assert.equal(manual.ok, true);
  assert.equal((await binding()).checkpoint, before);
  await fs.writeFile(file, JSON.stringify({ ...await binding(), retryAt: Date.now() - 1 }));
  const resumed = await tick();
  assert.equal(resumed.failures, 0);
  assert.notEqual((await binding()).checkpoint, before);
  assert.equal(host.dreamStarts.length, 3);
  await tick();
  assert.equal(host.dreamStarts.length, 3);
});

test('scheduled child output cap respects a smaller parent limit and never changes manual runs', async t => {
  const { host, tick, runtime, pctx, add } = await setup(t);
  await tick();
  assert.equal(host.dreamStarts[0].agentOptions.maxTokens, 8192);
  host.dreamParent.options = { maxTokens: 2048 };
  add('Another milestone for the sprint.');
  await tick();
  assert.equal(host.dreamStarts[1].agentOptions.maxTokens, 2048);
  await runtime.dream({ pctx, noSessions: true });
  assert.equal(host.dreamStarts[2].agentOptions?.maxTokens, undefined);
});

test('scheduled admission counts host-approved retries, excludes blocked steps and releases child hooks', async () => {
  const tracker = new SubagentTracker();
  const hooks = new Map();
  const agent = { id: 'scheduled', session: { append() {} }, ctx: {
    on: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); },
    tools: { restrict() {}, register() {} },
  } };
  const worker = { tools: [], disposers: [], budget: { requests: 2, used: 0 } };
  tracker.workers.set(agent.id, worker);
  tracker.confine(agent);
  const step = hooks.get('agent/pre-step');
  const retry = hooks.get('agent/request-error');
  const enter = async () => ({ kind: 'enter' });
  await step({ agent: { id: 'ordinary' } }, enter);
  await step({ agent }, async () => ({ kind: 'reject' }));
  await step({ agent }, enter);
  await retry({ agent }, async () => undefined);
  assert.equal(worker.budget.used, 1);
  await retry({ agent }, async () => ({ kind: 'retry' }));
  await assert.rejects(step({ agent }, enter), /schedule-request-limit/);
  await assert.rejects(retry({ agent }, async () => ({ kind: 'retry' })), /schedule-request-limit/);
  assert.equal(worker.budget.used, 2);
  tracker.release(worker);
  assert.equal(hooks.size, 0);
});

test('ending a schedule while its child is running cannot recreate the binding', async t => {
  const { host, tick, invokeMemory, file } = await setup(t);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const start = host.services.subagents.startActivation;
  host.services.subagents.startActivation = async spec => {
    started.resolve();
    await resume.promise;
    return start(spec);
  };
  const pending = tick();
  await started.promise;
  try { assert.equal((await invokeMemory('dream schedule off', host.dreamParent)).kind, 'success'); }
  finally { resume.resolve(); }
  await pending;
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('scheduled deadline aborts a stalled child, records a failure and leaves progress untouched', async t => {
  const { host, tick, pctx, binding } = await setup(t);
  const clock = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => ms === 300_000 ? clock.signal : timeout(ms));
  let disposed = false;
  host.services.subagents.startActivation = async spec => {
    mountDreamFixture(host, spec);
    setImmediate(() => clock.abort(new DOMException('deadline', 'TimeoutError')));
    return { result: new Promise(() => {}), dispose: async () => { disposed = true; } };
  };
  const status = await tick();
  assert.equal(status.failures, 1);
  assert.equal(disposed, true);
  assert.equal((await binding()).checkpoint, undefined);
  assert.equal((await listRunManifests(pctx.paths))[0].manifest.error, 'schedule-time-limit');
});

test('untouched scheduled drafts are superseded when inputs change, while failed runs, manual drafts and partial reviews stay protected', async t => {
  const { host, tick, runtime, pctx, add, events, binding } = await setup(t);
  const start = host.services.subagents.startActivation;
  let draftBody = 'Deploy the reviewed build to staging.';
  let shouldFail = false;
  let noEdits = false;
  host.services.subagents.startActivation = async spec => {
    const invoke = mountDreamFixture(host, spec);
    const result = (async () => {
      if (shouldFail) return { stopReason: 'max-tokens' };
      await invoke('dream_read_session', { session_id: 'work' });
      if (noEdits) {
        await invoke('dream_submit', { changes: [], done: true });
      } else {
        const lastSeq = events.length - 1;
        await invoke('dream_submit', {
          done: true,
          changes: [{
            file: 'project_deploy.md',
            op: 'write',
            name: 'Deploy policy',
            description: 'Staging deploy policy',
            body: draftBody,
            citations: [{ session_id: 'work', seq: lastSeq, quote: events[lastSeq].data.content }],
          }],
        });
      }
      return { stopReason: 'completed', output: [], structured: { finished: true } };
    })();
    return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
  };

  // 1. First scheduled tick creates an untouched scheduled pending draft.
  await tick();
  const firstPending = pctx.state.snapshot().dreamPending;
  assert.equal(firstPending.length, 1);
  assert.equal(firstPending[0].trigger, 'schedule');
  const firstRunId = firstPending[0].runId;
  const firstDir = firstPending[0].dir;
  const firstCheckpoint = (await binding()).checkpoint;

  // 2. Unchanged inputs skip cleanly without superseding or running the model.
  await tick();
  assert.equal(pctx.state.snapshot().dreamPending[0].runId, firstRunId);
  assert.equal((await binding()).lastResult, 'unchanged');

  // 3. Inputs change, but the new scheduled run fails -> old draft stays intact on disk & in queue.
  add('Verify staging canary metrics before promotion.');
  shouldFail = true;
  await tick();
  assert.equal(pctx.state.snapshot().dreamPending.length, 1);
  assert.equal(pctx.state.snapshot().dreamPending[0].runId, firstRunId);
  assert.equal((await binding()).checkpoint, firstCheckpoint);
  assert.ok((await fs.stat(firstDir)).isDirectory());

  // 4. Retry succeeds with updated draft -> atomically supersedes old scheduled draft & deletes old pending dir.
  shouldFail = false;
  draftBody = 'Verify staging canary metrics before promotion.';
  await tick();
  const secondPending = pctx.state.snapshot().dreamPending;
  assert.equal(secondPending.length, 1);
  assert.notEqual(secondPending[0].runId, firstRunId);
  const secondRunId = secondPending[0].runId;
  const secondDir = secondPending[0].dir;
  await assert.rejects(fs.stat(firstDir), { code: 'ENOENT' });
  const firstOutcome = pctx.state.snapshot().dreamRunOutcomes.find(item => item.runId === firstRunId);
  assert.equal(firstOutcome?.decision, 'superseded');
  assert.notEqual((await binding()).checkpoint, firstCheckpoint);

  // 5. User manually edits the target note so the pending scheduled draft is now conflicted,
  //    and next scheduled run has nothing-new -> conflicted old draft is retired cleanly.
  await pctx.store.writeRawEntry('project_deploy.md', { type: 'project', body: 'Manual resolution.' });
  noEdits = true;
  await tick();
  assert.equal(pctx.state.snapshot().dreamPending.length, 0);
  await assert.rejects(fs.stat(secondDir), { code: 'ENOENT' });
  assert.equal(pctx.state.snapshot().dreamRunOutcomes.find(item => item.runId === secondRunId)?.decision, 'superseded');

  // 6. A partially-reviewed scheduled draft (deferred/partially-applied) STILL blocks scheduled runs.
  noEdits = false;
  add('Draft that will be partially reviewed.');
  draftBody = 'Draft that will be partially reviewed.';
  await tick();
  const partialRunId = pctx.state.snapshot().dreamPending[0].runId;
  await runtime.switchDream({ pctx, runId: partialRunId, defer: ['project_deploy.md'] });
  assert.equal(pctx.state.snapshot().dreamPending[0].leftSome, true);
  add('New work while partial scheduled review waits.');
  await tick();
  assert.equal((await binding()).lastResult, 'dream-pending');
  assert.equal(pctx.state.snapshot().dreamPending[0].runId, partialRunId);
  await runtime.discardDream({ pctx, runId: partialRunId });

  // 7. A manual pending draft STILL blocks scheduled Dream runs.
  add('Manual draft source statement.');
  draftBody = 'Manual draft source statement.';
  const manual = await runtime.dream({ pctx, agent: host.dreamParent });
  assert.equal(manual.ready, true);
  assert.equal(pctx.state.snapshot().dreamPending[0].trigger, 'manual');
  add('New work while manual draft waits.');
  await tick();
  assert.equal((await binding()).lastResult, 'dream-pending');
  assert.equal(pctx.state.snapshot().dreamPending[0].runId, manual.runId);
  host.services.subagents.startActivation = start;
});

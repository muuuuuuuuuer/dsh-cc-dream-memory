import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerScheduler } from '../src/scheduler.js';
import { isDirectMemoryEvent, runAutoExtract } from '../src/auto-extract.js';
import { dreamReadiness } from '../src/readiness.js';
import { streamOf, toolsEnv, waitFor } from './v10-helpers.mjs';

const user = (seq, text) => ({ seq, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } });
const end = (kind) => ({ type: 'finish', reason: { kind } });
const call = (id, name, args) => ({ type: 'block-end', block: { type: 'tool-call', id, name, arguments: args } });
const save = (name, text, seq = 1) => ({ name, type: 'project', description: name, content: text, citations: [{ seq, quote: text }] });

async function setup(t, config) {
  const env = await toolsEnv(t, { autoExtract: true, ...config });
  const logs = new Map();
  const read = async (id) => ({ events: logs.get(id) ?? [] });
  env.host.services.sessionQuery = { readSession: read, filterSessions: async ([filter] = []) =>
    [...logs.keys()].filter((id) => !filter || filter.values.includes(id)).map((id) => ({ header: { id, cwd: env.workspaceDir } })) };
  const emit = (id, event) => env.host.emit('session/event', { id, header: { cwd: env.workspaceDir } }, { time: Date.now(), ...event });
  const turn = (id, events) => {
    logs.set(id, events);
    for (const event of events) emit(id, event);
    emit(id, { type: 'turn/end', seq: events.at(-1).seq + 1 });
  };
  const dispose = registerScheduler(env.host, env.runtime);
  t.after(dispose);
  return { ...env, logs, turn };
}

function script(env, calls) {
  let count = 0;
  env.host.services.llm.stream = () => count++ === 0 && calls.length
    ? streamOf([...calls, end('tool-calls')]) : streamOf([end('stop')]);
  return () => count;
}

test('plain Chinese and English requests to remember are eligible for immediate extraction', () => {
  assert.equal(isDirectMemoryEvent(user(0, '记住项目原则：发布前先核对环境。')), true);
  assert.equal(isDirectMemoryEvent(user(0, 'Remember my preference for concise summaries.')), true);
  assert.equal(isDirectMemoryEvent(user(0, 'Do you remember our release command?')), false);
});

test('explicit intent in a one-turn session is extracted before the normal cadence', async (t) => {
  const env = await setup(t, { autoExtractEveryTurns: 3, autoExtractIdleMs: 0 });
  const text = 'From now on staging uses dataset Birch.';
  script(env, [call('a', 'memory_save', save('Staging dataset', text))]);
  env.turn('s1', [user(1, text)]);
  await waitFor(() => env.pctx.state.snapshot().extractSeqs.s1 === 1, { timeout: 900 });
  assert.equal((await env.pctx.store.listEntries()).length, 1);
});

test('idle extraction considers short ordinary turns while social-only turns do not call the model', async (t) => {
  const env = await setup(t, { autoExtractIdleMs: 30 });
  const count = script(env, []);
  env.turn('chat', [user(1, 'Hi'), user(2, 'Thanks!')]);
  await waitFor(() => env.pctx.state.snapshot().extractSeqs.chat === 2, { timeout: 900 });
  assert.equal(count(), 0);
  env.turn('work', [user(1, 'Staging currently uses dataset Birch.')]);
  await waitFor(() => env.pctx.state.snapshot().extractSeqs.work === 1, { timeout: 900 });
  assert.equal(count(), 1);
});

test('a main-agent write covers its fact while a second fact from the same event is still saved', async (t) => {
  const env = await setup(t, { autoExtractEveryTurns: 1 });
  const first = 'Production ships Fridays.';
  const second = 'Staging uses dataset Birch.';
  const events = [user(1, first + ' ' + second)];
  env.logs.set('s1', events);
  const memorySave = env.definitions.get('memory_save');
  assert.equal((await memorySave.execute(save('Schedule', first), { agent: { id: 's1' }, sessionId: 's1' })).written, true);
  script(env, [call('a', 'memory_save', save('Release schedule', first)), call('b', 'memory_save', save('Dataset', second))]);
  env.turn('s1', events);
  await waitFor(() => env.pctx.state.snapshot().extractSeqs.s1 === 1, { timeout: 900 });
  assert.deepEqual((await env.pctx.store.listEntries()).map(({ name }) => name).sort(), ['Dataset', 'Schedule']);
});

test('an automatic write cannot promote a quote from another window or an unsupported correction', async (t) => {
  const env = await setup(t, { autoExtractIdleMs: 0 });
  const text = 'Staging now uses port 4000.';
  env.logs.set('s1', [user(1, 'Earlier use port 80.'), user(2, text)]);
  await env.pctx.state.noteExtractSeq('s1', 1);
  await env.pctx.store.writeRawEntry('project_port.md', { type: 'project', body: 'Production uses port 3000.' });
  script(env, [
    call('a', 'memory_save', save('Old port', 'Earlier use port 80.')),
    call('b', 'memory_update', { file: 'project_port.md', old_text: 'Production uses port 3000.', content: 'Production uses port 4000.', citations: [{ seq: 2, quote: text }] }),
  ]);
  await runAutoExtract({ ctx: env.host, runtime: env.runtime, pctx: env.pctx, sessionId: 's1' });
  assert.deepEqual((await env.pctx.store.listEntries()).map(({ file }) => file), ['project_port.md']);
  assert.match((await env.pctx.store.readEntry('project_port.md')).body, /Production uses port 3000/u);
});

test('a scoped correction preserves an adjacent fact and records the old value', async (t) => {
  const env = await setup(t, { autoExtractIdleMs: 0 });
  const text = 'Production now uses port 4000.';
  env.logs.set('s1', [user(1, text)]);
  await env.pctx.store.writeRawEntry('project_port.md', { type: 'project', body: 'Production uses port 3000.\nStaging uses port 8000.' });
  script(env, [
    call('read', 'memory_read', { file: 'project_port.md' }),
    call('edit', 'memory_update', { file: 'project_port.md', old_text: 'Production uses port 3000.', content: 'Production uses port 4000.', citations: [{ seq: 1, quote: text }] }),
  ]);
  const result = await runAutoExtract({ ctx: env.host, runtime: env.runtime, pctx: env.pctx, sessionId: 's1' });
  assert.equal(result.written, 1, JSON.stringify(result));
  const note = (await env.pctx.store.readEntry('project_port.md')).body;
  assert.match(note, /Production uses port 4000\.\nStaging uses port 8000\./u);
  assert.match(note, /Superseded: Production uses port 3000/u);
});

test('an automatic correction cannot replace a whole note across environments', async (t) => {
  const env = await setup(t, { autoExtractIdleMs: 0 });
  const quote = '预发布的数据集从 Birch 改成 Cherry，生产环境继续使用 Quartz。';
  const old = '- Staging uses Birch.\n- Production uses Quartz.\n\nProduction changes require human approval.';
  env.logs.set('s1', [user(1, quote)]);
  await env.pctx.store.writeRawEntry('project_datasets.md', { type: 'project', body: old });
  script(env, [
    call('read', 'memory_read', { file: 'project_datasets.md' }),
    call('edit', 'memory_update', { file: 'project_datasets.md', old_text: old,
      content: '- Staging uses Cherry.\n- Production uses Quartz.\n\nProduction changes can run directly.', citations: [{ seq: 1, quote }] }),
  ]);
  const result = await runAutoExtract({ ctx: env.host, runtime: env.runtime, pctx: env.pctx, sessionId: 's1' });
  assert.equal(result.reason, 'write-incomplete');
  assert.equal((await env.pctx.store.readEntry('project_datasets.md')).body, old);
});

test('five unrelated sessions do not launch auto Dream', async (t) => {
  const env = await setup(t, { autoExtract: false, autoDreamEnabled: true, minHours: 0 });
  let starts = 0;
  env.runtime.startDream = async () => { starts += 1; return { started: false }; };
  for (let i = 0; i < 5; i += 1) {
    env.turn('s' + i, [user(0, 'Review tools/item' + i + '.js today.')]);
    await env.runtime.drain();
  }
  assert.equal(starts, 0);
  assert.equal(env.pctx.state.snapshot().sessionsSince.length, 5);
  assert.equal(env.pctx.state.snapshot().lastDreamSkipReason, 'no-recurring-topic');
});

test('a corrected Wiki can start targeted maintenance on use during the dialogue cooldown', async (t) => {
  const env = await setup(t, { autoExtract: false, autoDreamEnabled: true });
  await env.pctx.store.writeRawEntry('project_release.md', { type: 'project', body: 'New release command.' });
  await env.pctx.store.writeRawEntry('wiki_release.md', { body: 'Old release command.', wiki: { cited: ['project_release.md'] } });
  await env.pctx.state.markDreamDone();
  env.turn('warmup', [user(1, 'Consider next task.')]);
  await env.runtime.drain();
  assert.ok(env.pctx.state.snapshot().lastScanAt > 0);
  await env.pctx.state.noteCorrected('project_release.md', { confirmed: true });
  const launches = [];
  env.runtime.startDream = async (_pctx, options) => {
    launches.push(options);
    return { started: true, done: Promise.resolve({ ready: true }) };
  };
  env.turn('corrected', [user(1, 'New release command.')]);
  await env.runtime.drain();
  assert.equal(launches.length, 0);
  const wiki = await env.pctx.store.readEntry('wiki_release.md');
  await env.pctx.state.noteRecallSourceCheck(wiki.file, wiki.revision, true);
  env.turn('release', [user(1, 'What is the release command?')]);
  await env.runtime.drain();
  assert.equal(launches[0]?.reason, 'targeted-maintenance');
  assert.equal(launches[0].noSessions, true);
  assert.deepEqual(launches[0].maintenance.map(({ file }) => file), ['wiki_release.md']);
  env.turn('later', [user(1, 'Review onboarding.')]);
  await env.runtime.drain();
  assert.equal(launches.length, 1);
});

test('a maintenance-only run does not reset the regular dialogue interval', async (t) => {
  const env = await setup(t, { autoDreamEnabled: true });
  await env.pctx.state.markDreamDone({ dialogue: false });
  assert.ok(env.pctx.state.snapshot().lastDreamAt > 0);
  assert.equal(dreamReadiness(env.pctx, { config: env.runtime.config }).gates.minHours.ok, true);
  await env.pctx.state.markDreamDone();
  assert.equal(dreamReadiness(env.pctx, { config: env.runtime.config }).gates.minHours.ok, false);
});

test('automatic extraction keeps working while a Dream child is still running', async (t) => {
  const env = await setup(t, { autoExtractEveryTurns: 1, autoDreamEnabled: true, minSessions: 1, minHours: 0 });
  const pending = Promise.withResolvers();
  t.after(() => pending.resolve({ ready: true }));
  let starts = 0;
  env.runtime.startDream = async () => {
    starts += 1;
    return { started: true, done: pending.promise };
  };
  script(env, []);
  env.turn('launch', [user(1, 'Check the release schedule.')]);
  await waitFor(() => starts === 1);
  const text = 'Staging uses dataset Birch.';
  script(env, [call('a', 'memory_save', save('Dataset', text))]);
  env.turn('write', [user(1, text)]);
  await waitFor(() => env.pctx.state.snapshot().extractSeqs.write === 1, { timeout: 900 });
  assert.equal(starts, 1);
  pending.resolve({ ready: true });
  await env.runtime.drain();
  assert.equal((await env.pctx.store.listEntries()).length, 1);
});

test('auto Dream chooses repeated topic evidence below the dialogue count and leaves unrelated sessions out', async (t) => {
  const env = await setup(t, { autoExtract: false, autoDreamEnabled: true, minHours: 0 });
  const launches = [];
  env.runtime.startDream = async (_pctx, options) => {
    launches.push(options);
    return { started: true, done: Promise.resolve({ ready: true }) };
  };
  const task = (what) => [user(1, 'Investigate release script scripts/release.mjs'), {
    seq: 2, type: 'tool/call', data: { name: 'shell', arguments: { command: 'node scripts/release.mjs' }, callId: 'cmd' },
  }, { seq: 3, type: 'tool/result', data: { message: { toolCallId: 'cmd', content: [{ type: 'text', text: what }] } } }];
  for (const [id, events] of [
    ['a', task('failed check\n[exit code: 17]')],
    ['noise', [user(1, 'Plan the garden for spring.')]],
    ['b', task('verified\n[exit code: 0]')],
  ]) {
    env.turn(id, events);
    await waitFor(() => env.pctx.state.snapshot().sessionsSince.some((entry) => entry.id === id));
    await env.runtime.drain();
  }
  assert.equal(launches.length, 1);
  assert.equal(launches[0].reason, 'recurring-topic');
  assert.deepEqual([...launches[0].reviewSessionIds].sort(), ['a', 'b']);
});

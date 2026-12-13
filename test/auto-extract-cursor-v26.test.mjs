/**
 * Auto-extract cursor (v26): a finished loop always moves the cursor, a loop
 * cut off by the turn cap does not, and a backlog longer than the budget is
 * read oldest-first instead of losing its head.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv, streamOf } from './v10-helpers.mjs';
import { runAutoExtract } from '../src/auto-extract.js';
import { registerScheduler } from '../src/scheduler.js';
import { withFileLock } from '../src/lock.js';
import { correctionCovered } from '../src/correction-coverage.js';

const now = Date.parse('2026-11-15T10:00:00Z');

function userEvent(seq, text) {
  return { type: 'user/message', seq, time: now + seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } };
}

function assistantEvent(seq, text) {
  return { type: 'assistant/message', seq, time: now + seq, data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } };
}

async function extractEnv(t, log, overrides = {}) {
  const env = await toolsEnv(t, { autoExtract: true, autoDreamEnabled: false, ...overrides });
  env.log = log;
  env.host.services.sessionQuery = {
    filterSessions: async () => [],
    readSession: async (id) => ({ session: { id, cwd: env.workspaceDir }, events: env.log }),
  };
  env.prompts = [];
  return env;
}

/** Every model call answers with `reply(call)`: a list of tool calls, or [] for DONE. */
function scriptModel(env, reply) {
  let call = 0;
  env.host.services.llm.stream = (options) => {
    call += 1;
    env.prompts.push(options.messages?.[0]?.content?.[0]?.text ?? '');
    const tools = reply(call);
    if (tools.length === 0) return streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]);
    return streamOf([
      ...tools.map((item, index) => ({ type: 'block-end', block: { type: 'tool-call', id: `c${call}-${index}`, name: item.name, arguments: item.arguments } })),
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]);
  };
  return () => call;
}

const run = (env) => runAutoExtract({ ctx: env.host, runtime: env.runtime, pctx: env.pctx, sessionId: 's1', agent: { id: 's1' } });
const cursor = (env) => env.pctx.state.snapshot().extractSeqs?.s1;

test('a stalled write gets one idle retry and stays available to the next turn', async t => {
  const env = await extractEnv(t, [userEvent(1, 'The staging server uses port 4211.')], { autoExtractEveryTurns: 1 });
  const calls = scriptModel(env, n => n < 5 && n % 2 ? [{ name: 'memory_save', arguments: { name: 'port' } }] : []);
  const timers = [];
  const original = globalThis.setTimeout;
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const timer = original(fn, ms, ...args);
    if (ms > 60_000) timers.push({ fn, ms });
    return timer;
  };
  const dispose = registerScheduler(env.host, env.runtime);
  t.after(() => { globalThis.setTimeout = original; Date.now = realNow; dispose(); });
  const turn = async () => {
    env.host.emit('session/event', { id: 's1', header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: clock });
    await env.runtime.drain();
  };
  await turn();
  assert.equal(calls(), 2);
  const retry = timers.shift();
  clock += retry.ms;
  retry.fn();
  await env.runtime.drain();
  assert.equal(calls(), 4);
  assert.equal(cursor(env), undefined);
  assert.equal(timers.length, 0);
  clock += 121_000;
  await turn();
  assert.equal(calls(), 5);
  assert.equal(cursor(env), 1);
});

test('a single-use override advances the cursor without becoming a standing rule', async (t) => {
  const env = await extractEnv(t, [userEvent(1, '端口 B6X、墨表 P12，只对本单生效，不改变常设线路。'),
    userEvent(2, 'Use cobalt for this order only.')]);
  const calls = scriptModel(env, () => []);
  assert.equal((await run(env)).reason, 'no-user-material');
  assert.equal(calls(), 0);
  assert.equal(cursor(env), 2);
  env.log.push(userEvent(3, 'Only for this task use blue. From now on our default is green.'));
  await run(env);
  assert.ok(calls() > 0, 'a standing change in the same message still reaches the extractor');
});

test('a temporary instruction cannot hide an unrelated fact in the same user turn', async t => {
  const fact = '纸张供应商已经换成北海。';
  const env = await extractEnv(t, [userEvent(1, '仅这一次用 B31。' + fact)]);
  scriptModel(env, n => n === 1 ? [{ name: 'memory_save', arguments: { name: 'paper', type: 'project',
    description: '纸张供应商', content: fact, citations: [{ seq: 1, quote: fact }] } }] : []);
  const result = await run(env);
  assert.equal(result.written, 1, JSON.stringify(result));
  const [entry] = await env.pctx.store.listEntries();
  const note = await env.pctx.store.readEntry(entry.file);
  assert.equal(note.body.trim(), fact);
  assert.doesNotMatch(note.raw, /B31/);
});

test('one-order exceptions in multi-sentence requests never seed current snapshots', async t => {
  for (const quote of ['仅本单借用端口 B31，墨表和印章不变，不改今后规则', '仅本单特批印章 T96，明天起恢复原规则', '仅本单，借用端口 B31']) {
    const env = await extractEnv(t, [userEvent(1, '请交付。' + quote + '。请简报。')]);
    scriptModel(env, n => n === 1 ? [{ name: 'memory_save', arguments: { name: 'exception', type: 'project',
      description: quote, content: quote, use: { kind: 'snapshot' }, citations: [{ seq: 1, quote: quote.includes('，借用') ? '借用端口 B31' : quote }] } }] : []);
    const result = await run(env);
    assert.equal(cursor(env), 1, JSON.stringify(result));
    assert.equal(result.reason, 'no-writes');
    assert.deepEqual(await env.pctx.store.listEntries(), []);
    assert.equal((await env.pctx.store.listEntries('project', { currentOnly: true })).length, 0, quote);
    assert.doesNotMatch((await env.pctx.store.injectedIndex('project', {})).text, /B31|T96/);
  }
});

test('negated single-use qualifiers keep permanent instructions eligible', async t => {
  const env = await extractEnv(t, [userEvent(1, '不只本单生效，以后都用 B31。')]);
  const calls = scriptModel(env, () => []);
  await run(env);
  assert.ok(calls() > 0);
});

test('a competing host lock leaves extraction retryable without writing through Dream', async (t) => {
  const text = 'Our release queue is evergreen-28.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const answer = i => i === 1 ? [{ name: 'memory_save', arguments: {
    name: 'Release queue', type: 'project', description: text, content: text, citations: [{ seq: 1, quote: text }],
  } }] : [];
  scriptModel(env, answer);
  const blocked = await withFileLock(env.pctx.paths.lockFile, () => run(env), { strict: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'lock-busy');
  assert.equal(cursor(env), undefined);
  assert.equal((await env.pctx.store.listEntries('project')).length, 0);
  scriptModel(env, answer);
  assert.equal((await run(env)).written, 1);
  assert.equal(cursor(env), 1);
});

test('committed coverage matches full identifiers and tolerates project context and turn controls', () => {
  const quote = '记住项目约定。Juniper CI 的 staging 数据集是 sakura-17，production 数据集是 obsidian-42。只回复收到，不要调用工具。';
  const content = 'Staging dataset: sakura-17.\nProduction dataset: obsidian-42.';
  assert.equal(correctionCovered(quote, [{ quote, content }]), true);
  assert.equal(correctionCovered(quote, [{ quote, content: content.replace('sakura-17', '17') }]), false);
  assert.equal(correctionCovered(quote, [{ quote, content: content.replace('Staging dataset', 'Production dataset') }]), false);
  assert.equal(correctionCovered(quote, [{ quote, content: 'Datasets:\n- staging: sakura-17.\n- production: obsidian-42.' }]), true);

  const historic = '记住旧的 Juniper CI 发布约定：冻结周三 21:10，回滚保留 9 份，staging 路由 snow-v1。只回复收到，不要调用工具。';
  assert.equal(correctionCovered(historic, [{ quote: historic,
    content: 'Release freeze: Wednesday 21:10.\nRollback: retain 9 copies.\nStaging route: snow-v1.' }]), true);
});

test('DONE without any tool call still moves the cursor', async (t) => {
  const env = await extractEnv(t, [userEvent(1, 'Please rename the variable in this function for me.'), assistantEvent(2, 'Renamed.')]);
  const calls = scriptModel(env, () => []);
  const first = await run(env);
  assert.equal(first.reason, 'no-writes');
  assert.equal(cursor(env), 2);

  const second = await run(env);
  assert.equal(second.reason, 'no-new-events');
  assert.equal(calls(), 1, 'the same turn must not be sent to the model again');
});

test('a loop cut off by the turn cap keeps the cursor', async (t) => {
  const env = await extractEnv(t, [userEvent(1, 'Remember that releases are cut on Fridays only.'), assistantEvent(2, 'Noted.')]);
  scriptModel(env, () => [{ name: 'memory_search', arguments: { query: 'release' } }]);
  const result = await run(env);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'max-turns');
  assert.equal(cursor(env), undefined);
  await env.pctx.state.read();
  assert.equal(env.pctx.state.snapshot().extractIncomplete.s1, 1, 'unfinished first pass survives a reload');
  await env.pctx.state.noteExtractSeq('s1', 0);
  await env.pctx.state.read();
  assert.equal(env.pctx.state.snapshot().extractIncomplete.s1, 1, 'an older cursor cannot erase it');

  scriptModel(env, () => []);
  await run(env);
  await env.pctx.state.read();
  assert.equal(cursor(env), 2);
  assert.equal(env.pctx.state.snapshot().extractIncomplete.s1, undefined, 'a successful rescan clears the marker');
});

test('a partially saved correction remains queued when extraction hits its turn cap', async (t) => {
  const text = 'Correction for release: staging deploys to Pine. The weekly freeze moved from Friday 18:00 UTC to Thursday 20:00 UTC.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  scriptModel(env, (call) => call === 1 ? [{ name: 'memory_save', arguments: {
    name: 'staging release target', type: 'project', description: 'Staging deploys to Pine',
    content: 'Staging deploys to Pine.', citations: [{ seq: 1, quote: 'staging deploys to Pine' }],
  } }] : [{ name: 'memory_search', arguments: { query: 'freeze' } }]);
  const result = await run(env);
  assert.equal(result.reason, 'max-turns');
  assert.equal(result.written, 1);
  assert.equal(cursor(env), undefined);
  assert.equal(env.pctx.state.snapshot().extractWrittenSessions.s1.count, 1);
  assert.equal(env.pctx.state.snapshot().extractIncomplete.s1, 1);
  const [correction] = env.pctx.state.snapshot().correctionQueue;
  assert.equal(correction.seq, 1);
  assert.match(correction.snippet, /Thursday 20:00 UTC/u);
});

test('preloaded version permits four cited edits in the first model call without rereading', async (t) => {
  const text = '纠正一下 Juniper CI 发布约定：冻结时间改为周四 18:40，构建产物前缀改为 birch-next，回滚保留改为 6 份，staging 路由改为 snow-v3。以上四项完全替代旧值，其他项目约定不变。只回复收到，不要调用工具。';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'release conventions', type: 'project',
    description: 'Artifact prefix pine-old; staging route snow-v1.',
    content: '- Release freeze: Wednesday 21:10.\n- Artifact prefix: pine-old.\n- Rollback retention: 9.\n- Staging route: snow-v1.\n- Production stays untouched.' });
  const calls = scriptModel(env, (call) => call === 1 ? [{ name: 'memory_update', arguments: {
    file, expectedHash: 'wrong-model-generated-hash', citations: [{ seq: 1, quote: text }],
    edits: [
      { old_text: 'Release freeze: Wednesday 21:10.', content: 'Release freeze: Thursday 18:40.' },
      { old_text: 'Artifact prefix: pine-old.', content: 'Artifact prefix: birch-next.' },
      { old_text: 'Rollback retention: 9.', content: 'Rollback retention: 6.' },
      { old_text: 'Staging route: snow-v1.', content: 'Staging route: snow-v3.' },
      { old_text: 'Production stays untouched.', content: 'Production uses emerald-99.' },
    ],
  } }] : []);
  const result = await run(env);
  assert.match(env.prompts[0], /<preloaded-notes>[^<]*pine-old[^<]*snow-v1/u);
  assert.equal(calls(), 2, 'one update round and one finish round');
  assert.equal(result.written, 1, JSON.stringify(result));
  assert.equal(result.ok, true);
  assert.equal(result.incomplete, undefined);
  assert.equal(result.results[0].heldEdits.length, 1);
  assert.equal(cursor(env), 1);
  assert.equal(env.pctx.state.snapshot().extractIncomplete.s1, undefined);
  assert.equal(env.pctx.state.snapshot().correctionQueue.length, 0);
  assert.equal(env.pctx.state.snapshot().settledCorrections.length, 1);
  const note = (await env.pctx.store.readEntry(file)).body;
  assert.match(note, /Thursday 18:40/);
  assert.match(note, /birch-next/);
  assert.match(note, /Rollback retention: 6/);
  assert.match(note, /snow-v3/);
  assert.match(note, /Production stays untouched/);
  assert.doesNotMatch(note, /emerald-99/);
  assert.match(note, /Superseded: Staging route: snow-v1/);
  const index = await env.pctx.store.injectedIndex('project');
  assert.match(index.text, /birch-next/);
  assert.doesNotMatch(index.text, /pine-old|snow-v1|emerald-99/);
});

test('a note changed after preloading is still version guarded', async (t) => {
  const text = 'Correction: staging route is snow-v3.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'staging route', type: 'project', content: 'Staging route: snow-v1.' });
  const calls = scriptModel(env, (call) => call === 1 ? [{
    name: 'memory_update', arguments: { file, citations: [{ seq: 1, quote: text }],
      edits: [{ old_text: 'Staging route: snow-v1.', content: 'Staging route: snow-v3.' }] },
  }] : []);
  const stream = env.host.services.llm.stream;
  env.host.services.llm.stream = async function* (options) {
    if (calls() === 0) await env.pctx.store.updateEntry(file, { content: 'Staging route: snow-v1.\nOperator added a condition.' });
    yield* stream(options);
  };
  const result = await run(env);
  assert.match(env.prompts[0], /<preloaded-notes>[^<]*snow-v1/u);
  assert.equal(result.reason, 'write-incomplete');
  assert.equal(result.written, 0);
  assert.match((await env.pctx.store.readEntry(file)).body, /Operator added a condition/);
  assert.equal(cursor(env), undefined);
});

test('a late extraction waits for review of the same session and file, then retries', async t => {
  const text = 'From now on the staging route is snow-v3.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'staging route', type: 'project', content: 'Staging route: snow-v1.' });
  const pending = { dir: 'draft', runId: 'review', files: [{ file }], reviewRecords: [{ id: 's1' }] };
  const extract = () => {
    scriptModel(env, call => call === 1 ? [{ name: 'memory_update', arguments: {
      file, citations: [{ seq: 1, quote: text }],
      edits: [{ old_text: 'Staging route: snow-v1.', content: 'Staging route: snow-v3.' }],
    } }] : []);
    return run(env);
  };
  await env.pctx.state.enqueueDreamPending(pending);
  assert.equal((await extract()).reason, 'dream-pending');
  assert.equal(cursor(env), undefined);
  assert.match((await env.pctx.store.readEntry(file)).body, /snow-v1/);
  // Day 25: a pending batch may have no settled reads yet.
  await env.pctx.state.enqueueDreamPending({ ...pending, sessions: ['s1'], reviewRecords: [] });
  assert.equal((await extract()).reason, 'dream-pending');
  assert.equal(cursor(env), undefined);
  assert.match((await env.pctx.store.readEntry(file)).body, /snow-v1/);
  await env.pctx.state.enqueueDreamPending({ ...pending, reviewRecords: [{ id: 'other' }] });
  assert.equal((await extract()).written, 1);
  assert.equal(cursor(env), 1);
});

test('only unresolved explicit extraction gets two additional tool rounds', async (t) => {
  for (const [text, count] of [['The release path has several settings.', 5], ['Correction: staging route is snow-v3.', 7]]) {
    const env = await extractEnv(t, [userEvent(1, text)]);
    const calls = scriptModel(env, () => [{ name: 'memory_search', arguments: { query: 'release' } }]);
    const result = await run(env);
    assert.equal(result.reason, 'max-turns');
    assert.equal(calls(), count);
    assert.equal(cursor(env), undefined);
  }
});

test('a fully committed correction settles before Dream even when the extractor keeps searching', async (t) => {
  const text = 'Correction: staging route is snow-v3.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'route', type: 'project', content: 'Staging route: snow-v1.' });
  await env.pctx.state.noteExplicitCorrection({ sessionId: 's1', seq: 1, topic: 'deploy-env', snippet: text });
  scriptModel(env, (call) => call === 1 ? [{ name: 'memory_read', arguments: { file } }]
    : call === 2 ? [{ name: 'memory_update', arguments: { file, citations: [{ seq: 1, quote: text }],
      edits: [{ old_text: 'Staging route: snow-v1.', content: 'Staging route: snow-v3.' }] } }]
      : [{ name: 'memory_search', arguments: { query: 'route' } }]);
  const result = await run(env);
  assert.equal(result.ok, true);
  assert.equal(result.stopReason, 'max-turns');
  assert.equal(cursor(env), 1);
  assert.deepEqual(env.pctx.state.snapshot().correctionQueue, []);
  assert.match((await env.pctx.store.readEntry(file)).body, /Superseded: Staging route: snow-v1/u);
});

test('an existing cited foreground write settles the correction before querying the extractor', async (t) => {
  const text = 'Correction: staging route is snow-v3.';
  const env = await extractEnv(t, [userEvent(1, text), assistantEvent(2, 'Updated.')]);
  const { file } = await env.pctx.store.saveEntry({ name: 'route', type: 'project',
    content: 'Staging route: snow-v3.\n\n## History\n- Superseded: Staging route: snow-v1.' });
  env.runtime.noteMemoryWrite('s1', now, { file, scope: 'project', seqs: [1] });
  const calls = scriptModel(env, () => []);
  const result = await run(env);
  assert.equal(result.reason, 'already-committed');
  assert.equal(calls(), 0);
  assert.equal(cursor(env), 2);
  assert.equal(env.pctx.state.snapshot().settledCorrections.length, 1);
});

test('an explicitly historical extraction stays out of current retrieval', async (t) => {
  const text = 'Remember the old release convention: stage used snow-v1.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  scriptModel(env, (call) => call === 1 ? [{ name: 'memory_save', arguments: { name: 'old release', type: 'project',
    content: 'Stage used snow-v1.', historical: true, citations: [{ seq: 1, quote: text }] } }] : []);
  assert.equal((await run(env)).written, 1);
  const [note] = await env.pctx.store.listEntries('project');
  assert.ok(note);
  assert.equal((await env.pctx.store.listEntries('project', { currentOnly: true })).length, 0);
  assert.doesNotMatch((await env.pctx.store.injectedIndex('project')).text, /snow-v1/u);
});

test('extractor edits cannot overwrite a note changed after its read', async (t) => {
  const text = 'Correction: staging route is snow-v3.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'route', type: 'project', content: 'Staging route: snow-v1.' });
  const calls = scriptModel(env, (call) => call === 1 ? [{ name: 'memory_read', arguments: { file } }] : call === 2
    ? [{ name: 'memory_update', arguments: { file, citations: [{ seq: 1, quote: text }],
      edits: [{ old_text: 'Staging route: snow-v1.', content: 'Staging route: snow-v3.' }] } }] : []);
  const stream = env.host.services.llm.stream;
  env.host.services.llm.stream = async function* (options) {
    if (calls() === 1) await env.pctx.store.updateEntry(file, { content: 'Staging route: snow-v1.\nOperator edited this note.' });
    yield* stream(options);
  };
  const result = await run(env);
  assert.equal(result.written, 0);
  assert.equal(result.reason, 'write-incomplete');
  assert.match((await env.pctx.store.readEntry(file)).body, /Operator edited this note/);
  assert.equal(cursor(env), undefined);
});

test('normal completion queues a multi-part correction until all statements were saved', async (t) => {
  const target = 'Staging deploys to Pine.';
  const freeze = 'The weekly freeze starts Thursday 20:00 UTC.';
  const text = `Correction for release: ${target} ${freeze}`;
  for (const complete of [false, true]) {
    const env = await extractEnv(t, [userEvent(1, text)]);
    const save = (name, content, quote) => ({ name: 'memory_save', arguments: {
      name, type: 'project', description: name, content, citations: [{ seq: 1, quote }],
    } });
    scriptModel(env, (call) => call === 1 ? [
      save('staging release target', target, text),
      ...(complete ? [save('weekly release freeze', freeze, freeze)] : []),
    ] : []);
    const result = await run(env);
    assert.equal(result.written, complete ? 2 : 1);
    assert.equal(cursor(env), 1);
    const queue = env.pctx.state.snapshot().correctionQueue;
    assert.equal(queue.length, complete ? 0 : 1);
    if (!complete) assert.match(queue[0].snippet, /Thursday 20:00 UTC/u);
  }
});

test('a backlog longer than the budget is read oldest-first, without losing its head', async (t) => {
  const first = `FIRST ${'a'.repeat(1_400)}`;
  const second = `SECOND ${'b'.repeat(1_400)}`;
  const third = `THIRD ${'c'.repeat(1_400)}`;
  const env = await extractEnv(t, [userEvent(1, first), userEvent(2, second), userEvent(3, third)], { autoExtractMaxChars: 2_000 });
  scriptModel(env, () => []);

  const seen = [];
  for (let attempt = 0; attempt < 5 && (cursor(env) ?? 0) < 3; attempt += 1) {
    await run(env);
    seen.push(env.prompts.at(-1));
  }
  assert.ok(seen[0].includes('FIRST'), 'the oldest unread message goes first');
  assert.ok(!seen[0].includes('THIRD'));
  for (const marker of ['FIRST', 'SECOND', 'THIRD']) {
    assert.ok(seen.some((prompt) => prompt.includes(marker)), `${marker} was never shown to the extractor`);
  }
  assert.equal(cursor(env), 3);
});

test('moving old evidence to History never promotes it to the current index', async t => {
  const text = 'The current import tag is green, replacing blue.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'import steps', type: 'project',
    description: 'Import steps', content: 'Check access.\n\n## Observed Evidence\nUsed blue.' });
  scriptModel(env, call => call === 1 ? [{ name: 'memory_read', arguments: { file } }] : call === 2 ? [{
    name: 'memory_update', arguments: { file, citations: [{ seq: 1, quote: text }],
      edits: [{ old_text: '## Observed Evidence\nUsed blue.', content: '## History\nUsed blue before green.' }] },
  }] : []);
  const result = await run(env);
  assert.equal(result.written, 1, JSON.stringify(result));
  const note = await env.pctx.store.readEntry(file);
  assert.match(note.body, /Used blue before green/);
  assert.equal(note.frontmatter.description, 'Import steps');
});

test('an extractor edit that only adds text keeps the index summary', async (t) => {
  const text = 'Remember a separate project, Halcyon Lite (it is not Halcyon): its production cluster is osprey-lite-2.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'halcyon deployment', type: 'project',
    description: 'Halcyon: staging kestrel-a, production osprey-12.',
    content: '- staging cluster: kestrel-a\n- production cluster: osprey-12' });
  scriptModel(env, (call) => call === 1 ? [{ name: 'memory_read', arguments: { file } }] : call === 2 ? [{ name: 'memory_update', arguments: {
    file, citations: [{ seq: 1, quote: 'Halcyon Lite (it is not Halcyon)' }],
    edits: [{ old_text: '- production cluster: osprey-12',
      content: '- production cluster: osprey-12\n\nThese values apply to Halcyon only, not to Halcyon Lite.' }],
  } }] : []);
  const result = await run(env);
  assert.equal(result.written, 1, JSON.stringify(result));
  const note = await env.pctx.store.readEntry(file);
  assert.match(note.body, /not to Halcyon Lite/);
  assert.equal(note.frontmatter.description, 'Halcyon: staging kestrel-a, production osprey-12.');
});

test('extraction saves use fields only when the user said each value', async (t) => {
  const text = 'Remember: in staging, deploy with `make deploy-stage`; never in production.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const save = (run, avoid) => ({ name: 'memory_save', arguments: { name: 'stage deploy', type: 'project', description: 'Staging deploy command',
    content: 'Deploy staging with `make deploy-stage`.', citations: [{ seq: 1, quote: text }],
    use: { kind: 'procedure', env: ['staging'], not_env: ['production'], run, avoid: avoid ?? ['make deploy-stage --force'] } } });
  // The first try puts a command in `run` the user never wrote; the second names `avoid` words that are not theirs.
  scriptModel(env, (call) => call === 1 ? [save(['make deploy-stage --force'], ['make wipe'])] : call === 2 ? [save(['make deploy-stage'], ['make wipe'])]
    : call === 3 ? [save(['make deploy-stage'], [])] : []);
  const result = await run(env);
  assert.equal(result.written, 1, JSON.stringify(result));
  const [entry] = await env.pctx.store.listEntries();
  const saved = await env.pctx.store.readEntry(entry.file);
  assert.deepEqual([saved.frontmatter.env, saved.frontmatter.not_env, saved.frontmatter.run], [['staging'], ['production'], ['make deploy-stage']]);
  assert.equal(saved.frontmatter.avoid, undefined);
});

test('pending Wiki dependencies defer extraction before any model call, across filename casing', async t => {
  const env = await extractEnv(t, [userEvent(1, 'Remember the staging port is 1888.')]);
  const calls = scriptModel(env, () => []);
  await env.pctx.state.enqueueDreamPending({ dir: 'draft', runId: 'hold', files: [{ file: 'wiki_ports.md' }],
    sessions: ['s1'], base: { 'project_port.md': 'v1' }, groups: [{ files: ['wiki_ports.md'], dependencies: ['project_other.md'] }] });
  assert.equal(await env.pctx.state.hasPendingDreamEdit('s1', 'PROJECT_PORT.md'), true);
  assert.equal(await env.pctx.state.hasPendingDreamEdit('s1', 'project_other.md'), true);
  assert.equal(await env.pctx.state.hasPendingDreamEdit('other', 'project_port.md'), false);
  assert.equal((await run(env)).reason, 'dream-pending');
  assert.equal(calls(), 0);
  assert.equal(cursor(env), undefined);
  await env.pctx.state.enqueueDreamPending(null);
  await run(env);
  assert.equal(calls(), 1);
});

test('extraction never promotes archived sections to default descriptions', async t => {
  const text = 'Remember the new team name is Juniper.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  scriptModel(env, n => n === 1 ? [{ name: 'memory_save', arguments: { name: 'team', type: 'project',
    content: text + '\n\n## 历史记录\nFormer name.', citations: [{ seq: 1, quote: text }] } }] : []);
  assert.equal((await run(env)).written, 1);
  assert.equal((await env.pctx.store.listEntries())[0].description, text);
});

test('a new extraction window gets its own first backoff after an earlier transport failure', async t => {
  const env = await extractEnv(t, [userEvent(1, 'Local builds use the east mirror.')], { autoExtractEveryTurns: 1 });
  const timers = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms > 60000) timers.push(ms);
    return real(fn, ms, ...args);
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const dispose = registerScheduler(env.host, env.runtime);
  t.after(dispose);
  const turn = async seq => {
    env.host.emit('session/event', { id: 's1', header: { cwd: env.workspaceDir } }, { type: 'turn/end', seq, time: now });
    await env.runtime.drain();
  };
  env.host.services.llm.stream = () => { throw Error('offline'); };
  await turn(2);
  now += 61000;
  env.log.push(userEvent(3, 'Releases use the west mirror.'));
  scriptModel(env, n => n === 1 ? [{ name: 'memory_save', arguments: { name: 'bad' } }] : []);
  await turn(4);
  assert.deepEqual(timers, [60050, 60050]);
});

test('a pending review wakes one deferred extraction after settlement and makes no model calls while waiting', async t => {
  const env = await extractEnv(t, [userEvent(1, 'Our release steps changed today.')], { autoExtractEveryTurns: 1 });
  await env.pctx.state.enqueueDreamPending({ dir: env.workspaceDir, runId: 'A', sessions: ['s1'], files: [{ file: 'project_new.md' }] });
  const calls = scriptModel(env, () => []);
  const timers = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 5000) timers.push(fn);
    return real(fn, ms, ...args);
  });
  t.after(registerScheduler(env.host, env.runtime));
  env.host.emit('session/event', { id: 's1', header: { cwd: env.workspaceDir } }, { type: 'turn/end', seq: 2, time: Date.now() });
  await env.runtime.drain();
  assert.equal(calls(), 0);
  timers.shift()();
  await env.runtime.drain();
  assert.equal(calls(), 0);
  await env.pctx.state.enqueueDreamPending(null);
  timers.shift()();
  await env.runtime.drain();
  assert.equal(calls(), 1);
  assert.equal(cursor(env), 1);
});

test('batch extraction cannot attach an unquoted step to a supported correction', async t => {
  const text = 'Remember the release port is now 4211.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'Release port', type: 'project',
    description: 'Release port', content: 'Release port 4210.' });
  scriptModel(env, n => n === 1 ? [{ name: 'memory_read', arguments: { file } }] : n === 2 ? [{
    name: 'memory_update', arguments: { file, citations: [{ seq: 1, quote: text }],
      edits: [{ old_text: 'Release port 4210.', content: 'Release port 4211.' }],
      use: { kind: 'procedure', run: ['make publish'] } },
  }] : []);
  assert.equal((await run(env)).written, 0);
  const note = await env.pctx.store.readEntry(file);
  assert.equal(note.frontmatter.run, undefined);
  assert.equal(note.body.trim(), 'Release port 4210.');
});

test('individual words spread across quotes do not authorize a composed step', async t => {
  const text = 'Remember to run make check. Please publish the report.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  scriptModel(env, n => n === 1 ? [{ name: 'memory_save', arguments: { name: 'Checks', type: 'project',
    description: 'Checks', content: 'Run make check.', use: { kind: 'procedure', run: ['make check', 'make publish'] },
    citations: [{ seq: 1, quote: 'run make check' }, { seq: 1, quote: 'publish the report' }] } }] : []);
  assert.equal((await run(env)).written, 0);
  assert.equal((await env.pctx.store.listEntries()).length, 0);
});

test('annotating an old example cannot promote it to the current index summary', async t => {
  const text = 'The release target is now pool-5. Retire pool-4.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const summary = 'Release targets and checks';
  const example = 'The previous release used `pool-4`.';
  const { file } = await env.pctx.store.saveEntry({ name: 'Release targets', type: 'project',
    description: summary, content: 'Current target: pool-5.\n\n' + example });
  scriptModel(env, n => n === 1 ? [{ name: 'memory_read', arguments: { file } }] : n === 2 ? [{
    name: 'memory_update', arguments: { file, citations: [{ seq: 1, quote: text }],
      edits: [{ old_text: example, content: 'The previous release used the retired `pool-4`.' }] },
  }] : []);
  const result = await run(env);
  assert.equal(result.written, 1, JSON.stringify(result));
  const saved = await env.pctx.store.readEntry(file);
  assert.equal(saved.frontmatter.description, summary);
  assert.match(saved.body, /used the retired/);
  assert.doesNotMatch((await env.pctx.store.injectedIndex()).text, /pool-4/);
});

test('an automatic summary refresh uses the changed index fact and omits unrelated examples', async t => {
  const text = 'Change the build target from rack-2 to rack-5. The former test ran on rack-2.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'Build target', type: 'project',
    description: 'Build on rack-2', content: 'Target is rack-2.\n\nTest ran on rack-2.' });
  scriptModel(env, n => n === 1 ? [{ name: 'memory_read', arguments: { file } }] : n === 2 ? [{
    name: 'memory_update', arguments: { file, citations: [{ seq: 1, quote: text }], edits: [
      { old_text: 'Target is rack-2.', content: 'Target is rack-5.' },
      { old_text: 'Test ran on rack-2.', content: 'Test formerly ran on rack-2.' },
    ] },
  }] : []);
  assert.equal((await run(env)).written, 1);
  const summary = (await env.pctx.store.readEntry(file)).frontmatter.description;
  assert.match(summary, /rack-5/);
  assert.doesNotMatch(summary, /rack-2/);
});

test('a longer replacement sharing the old prefix still refreshes its index value', async t => {
  const text = 'Move the build target from rack-2 to rack-20.';
  const env = await extractEnv(t, [userEvent(1, text)]);
  const { file } = await env.pctx.store.saveEntry({ name: 'Rack', type: 'project',
    description: 'Build on rack-2', content: 'Target is rack-2.' });
  scriptModel(env, n => n === 1 ? [{ name: 'memory_read', arguments: { file } }] : n === 2 ? [{
    name: 'memory_update', arguments: { file, citations: [{ seq: 1, quote: text }],
      edits: [{ old_text: 'rack-2', content: 'rack-20' }] },
  }] : []);
  assert.equal((await run(env)).written, 1);
  assert.match((await env.pctx.store.readEntry(file)).frontmatter.description, /rack-20/);
});

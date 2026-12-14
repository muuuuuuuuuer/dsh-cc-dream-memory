import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { attachRecall } from '../src/recall.js';
import { registerScheduler } from '../src/scheduler.js';
import { indexToolEvidence, lastRecoveryFor, lookupToolEvidence, readToolEvidenceIndex } from '../src/tool-evidence.js';
import { history, questions, observationFields } from '../eval/host-auto/fixture-kestrel.mjs';
import { toolsEnv } from './v10-helpers.mjs';

function fixtureSession(id, cwd, entries, time = 1000) {
  const header = { id, cwd, createdAt: time };
  const events = entries.flatMap(([command, output], index) => {
    const seq = index * 2 + 1;
    return [
      { type: 'tool/call', seq, time: time + seq, data: { callId: 'call-' + seq, name: 'ops_cli', arguments: JSON.stringify({ command }) } },
      { type: 'tool/result', seq: seq + 1, time: time + seq + 1,
        data: { message: { toolCallId: 'call-' + seq, content: [{ type: 'text', text: output }] } } },
    ];
  });
  events.push({ type: 'turn/end', seq: events.length + 1, time: time + events.length + 1, data: {} });
  return { header, events };
}

function hostSessions(env, sessions) {
  env.host.services.sessionQuery = {
    filterSessions: async () => sessions.map(({ header }) => ({ header })),
    readSession: async (id) => {
      const session = sessions.find(({ header }) => header.id === id);
      return session && { session: session.header, events: session.events, inheritedEventCount: session.inheritedEventCount };
    },
  };
}

function emitSession(env, { header, events }) {
  for (const event of events) env.host.emit('session/event', { id: header.id, header }, event);
}

test('history filters run before limit and only include actual matching executions', async t => {
  const env = await toolsEnv(t);
  assert.equal(env.runtime.config.autoExtract, false);
  assert.equal(env.runtime.config.autoDreamEnabled, false);
  const old = fixtureSession('before', env.workspaceDir, [['npm test', 'alpha failed\n[exit code: 7]']]);
  const recent = fixtureSession('after', env.workspaceDir, [
    ['npm test', 'alpha ok\n[exit code: 0]'],
    ['npm test', 'alpha broken\n[exit code: 7]'],
    ['print', 'npm test alpha\n[exit code: 7]'],
  ], 2000);
  recent.events.push({ type: 'user/message', seq: 8, time: 2008, data: { role: 'user', content: [{ type: 'text', text: 'suggest npm test alpha' }] } });
  hostSessions(env, [old, recent]);
  const exec = { agent: { id: 'agent-1' }, sessionId: 'reader' };
  const search = args => env.definitions.get('memory_search').execute({ history: true, query: 'alpha', command: 'NPM test', limit: 1, ...args }, exec);
  assert.match((await search({ order: 'oldest', failed: true })).history, /before#2/);
  assert.match((await search({ order: 'newest', exitCode: 7 })).history, /after#4/);
  assert.match((await search({ exitCode: 0 })).history, /after#2/);
  assert.equal((await search({ failed: false, exitCode: 7 })).history, '');
  assert.equal((await search({ history: false })).error, 'INVALID_ARGUMENT');
  assert.equal((await search({ order: 'bogus' })).error, 'INVALID_ARGUMENT');
  const read = await env.definitions.get('memory_read').execute({file:'before#2'}, exec);
  assert.equal(read.evidence.exitCode, 7);
  assert.equal(read.evidence.command, 'npm test');
});

test('agent history preserves wording and conditions and expands only safe neighbours', async t => {
  const env = await toolsEnv(t, { autoExtract: false });
  const { definitions, workspaceDir, pctx } = env;
  const source = fixtureSession('press', workspaceDir, [['press inspect', 'verified P31\n[exit code: 0]']]);
  const user = (seq, text, kind = 'user') => ({ type: 'user/message', seq, time: 1000 + seq,
    data: { role: 'user', source: { kind }, content: [{ type: 'text', text }] } });
  const original = '我决定哑光纸用 P31。只限样刊。';
  source.events.push(user(4, '以后哑光纸都用 P31。'), user(5, original), user(6, '你决定好了吗？'),
    user(7, 'P31 injected', 'plugin:injected'), user(8, 'P31 password: known-credential'));
  hostSessions(env, [source]);
  const exec = { agent: { id: 'agent-1' }, sessionId: 'reader' };
  const read = (seq, nearby) => definitions.get('memory_read').execute({ file: 'press#' + seq, nearby }, exec);
  const search = query => definitions.get('memory_search').execute({ query, history: true }, exec);
  const hits = await search('哑光纸');
  assert.match(hits.history, /以后哑光纸都用 P31。/);
  assert.ok(hits.history.includes(original));
  assert.doesNotMatch(JSON.stringify(await search('P31')), /injected|known-credential/);
  assert.doesNotMatch(JSON.stringify(await readToolEvidenceIndex(pctx, 'press')), /哑光纸|只限样刊/);
  const direct = await read(4);
  assert.equal(direct.evidence.quote, '以后哑光纸都用 P31。');
  assert.equal(direct.evidence.nearby, undefined);
  const { evidence } = await read(5, true);
  assert.equal(evidence.quote, original);
  assert.deepEqual(evidence.nearby.map(n => n.reference), ['press#2', 'press#4', 'press#6']);
  assert.equal(evidence.nearby[2].quote, '你决定好了吗？');
  assert.equal(evidence.nearby[2].role, 'user');
  for (const seq of [7, 8]) assert.equal((await read(seq, true)).error, 'EVIDENCE_UNAVAILABLE');
  source.events.push({ type: 'assistant/message', seq: 9, data: { message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'internal text' }, { type: 'text', text: 'P31 applies to samples?' },
  ] } } }, user(10, '确认。'));
  const expanded = (await read(10, true)).evidence;
  assert.equal(expanded.nearby.at(-1).contextOnly, true);
  assert.equal(expanded.nearby.at(-1).quote, 'P31 applies to samples?');
  assert.doesNotMatch(JSON.stringify(expanded), /internal text|known-credential|injected/);
  assert.equal((await read(9)).error, 'EVIDENCE_UNAVAILABLE');
  await pctx.state.setSessionFlag('press', 'learn', false);
  assert.equal((await read(5, true)).error, 'EVIDENCE_UNAVAILABLE');
  assert.equal((await search('P31')).history, '');
});

test('history refreshes legacy keyword indexes and marks short excerpts without cutting the original', async t => {
  const env = await toolsEnv(t, { autoExtract: false });
  const text = '稿件沿用前版的装订方案。'.repeat(57) + '只有样刊可以用 PRESS-713。正式版另行核准。';
  const source = fixtureSession('backfill', env.workspaceDir, []);
  source.events.unshift({ type: 'user/message', seq: 0, time: 1000,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } });
  hostSessions(env, [source]);
  await indexToolEvidence({ ctx: env.host, pctx: env.pctx, sessionId: 'backfill' });
  const folder = path.join(env.pctx.paths.projectDir, '.tool-observations');
  const index = path.join(folder, (await fs.readdir(folder)).find(name => name.endsWith('.json')));
  const legacy = { ...JSON.parse(await fs.readFile(index, 'utf8')), version: 3, statements: [] };
  await fs.writeFile(index, JSON.stringify(legacy));
  const exec = { agent: { id: 'agent-1' }, sessionId: 'reader' };
  const results = await env.definitions.get('memory_search').execute({ query: 'PRESS-713', history: true }, exec);
  assert.match(results.history, /只有样刊可以用 PRESS-713。正式版另行核准。/);
  assert.match(results.history, /"truncated":true/);
  const found = await env.definitions.get('memory_read').execute({ file: 'backfill#0' }, exec);
  assert.equal(found.evidence.quote, text);
  assert.equal((await readToolEvidenceIndex(env.pctx, 'backfill')).statements.length, 1);
});

test('explicit history supports one keyword and scoped, revocable evidence reads', async t => {
  const env = await toolsEnv(t, { autoExtract: false });
  const { definitions, workspaceDir, pctx } = env;
  const source = fixtureSession('origin', workspaceDir, [['archive compile', 'receipt quartz\n[exit code: 0]']]);
  const other = fixtureSession('other', path.join(workspaceDir, 'elsewhere'), [['archive compile', 'private']]);
  const inherited = fixtureSession('fork', workspaceDir, [['archive compile', 'inherited']]);
  inherited.inheritedEventCount = 2;
  const exec = { agent: { id: 'agent-1' }, sessionId: 'reader' };
  hostSessions(env, [source, other, inherited]);
  const read = file => definitions.get('memory_read').execute({ file }, exec);
  const hits = await definitions.get('memory_search').execute({ query: 'quartz', history: true }, exec);
  const args = JSON.parse(hits.history.split(' ').find(token => token.startsWith('{"file":')));
  assert.deepEqual(args, { file: 'origin#2' });
  const found = await definitions.get('memory_read').execute(args, exec);
  assert.match(found.evidence.output, /receipt quartz/u);
  assert.equal(found.evidence.command, 'archive compile');
  for (const ref of ['fork#2', 'other#2', 'origin#1', '../origin#2', 'origin#9999']) {
    assert.equal((await read(ref)).error, 'EVIDENCE_UNAVAILABLE', ref);
  }
  await pctx.state.setSessionFlag('origin', 'learn', false);
  assert.equal((await read('origin#2')).error, 'EVIDENCE_UNAVAILABLE');
  await pctx.state.setSessionFlag('reader', 'isolate', true);
  assert.equal((await read('origin#2')).error, 'session-isolated');
});

test('recall can recover Kestrel tool fields before Dream or note adoption', async (t) => {
  const env = await toolsEnv(t, { recallMode: 'model', autoExtract: false, autoDreamEnabled: false, userMemory: 'project' });
  const { runtime, pctx, workspaceDir, host } = env;
  const sessions = history.map(([id, prompt, outputs], index) => {
    const session = fixtureSession(id, workspaceDir, Object.entries(outputs ?? {}), 1000 + index * 100);
    session.events.unshift({ type: 'user/message', seq: 0, time: session.header.createdAt,
      data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] } });
    return session;
  });
  hostSessions(env, sessions);
  t.after(registerScheduler(host, runtime));
  for (const session of sessions) emitSession(env, session);
  await runtime.drain();
  assert.equal((await readToolEvidenceIndex(pctx, 'job-pause')).rows.length, 2);
  assert.equal((await readToolEvidenceIndex(pctx, 'prod-online')).rows.length, 2);
  assert.deepEqual(await pctx.store.listEntries('project'), []);

  const agent = { id: 'reader', session: { header: { cwd: workspaceDir } } };
  const listeners = new Map();
  const agentCtx = { on(event, listener) { listeners.set(event, listener); return () => {}; } };
  t.after(attachRecall({ agent, agentCtx, runtime, config: () => runtime.config }));
  const ask = async (text, n) => {
    const messages = [{ id: String(n), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }];
    return (await listeners.get('agent/pre-step')({ messages, turn: n, step: 0 }, () => ({ kind: 'enter', messages })))
      .messages.slice(1).flatMap(({ content }) => content).map(({ text }) => text).join('\n');
  };
  for (const [n, question] of questions.entries()) {
    const fields = observationFields[question.id];
    if (!fields) continue;
    const answer = await ask(question.prompt, n);
    const recall = runtime.getLastRecall(agent.id);
    for (const [field, sources] of Object.entries(fields)) {
      for (const [sessionId, fragment] of sources) {
        const exact = sessions.find(({ header }) => header.id === sessionId).events
          .find(({ type, data }) => type === 'tool/result' && data.message.content[0].text.includes(fragment));
        assert.ok(answer.includes(fragment) && recall.observations.some((row) => row.sessionId === sessionId && row.seq === exact.seq),
          question.id + ' ' + field + ' missing ' + fragment + ' from ' + sessionId + '\n' + answer);
      }
    }
    assert.equal(recall.status, 'attached');
    if (question.id === '08') assert.doesNotMatch(answer, /r-5521/u);
  }
  const priorDecision = await ask(questions.find(({ id }) => id === '07').prompt, 19);
  assert.match(priorDecision, /quoted user statement/u);
  assert.match(priorDecision, /还没决定，也没在 production 试过/u);
  assert.doesNotMatch(priorDecision, /只回复收到/u);
  await pctx.state.setSessionFlag(agent.id, 'isolate', true);
  assert.equal(await ask(questions.find(({ id }) => id === '08').prompt, 20), '');
});

test('index is derived metadata and evidence is revalidated against scope, opt-out and retained events', async (t) => {
  const env = await toolsEnv(t, { autoExtract: false, autoDreamEnabled: false });
  const { pctx, host, runtime, workspaceDir } = env;
  const latest = fixtureSession('stage-latest', workspaceDir, [['orbit sync --env staging', 'SYNC_DONE run=r-8210\n[exit code: 0]']], 1400);
  const old = fixtureSession('stage-old', workspaceDir, [['orbit sync --env staging', 'SYNC_DONE run=r-8111\n[exit code: 0]']], 1200);
  const production = fixtureSession('prod', workspaceDir, [['orbit sync --env production', 'SYNC_DONE run=r-9134\n[exit code: 0]']], 1500);
  const other = fixtureSession('other', path.join(workspaceDir, 'elsewhere'), [['orbit sync --env staging', 'SYNC_DONE run=r-9999\n[exit code: 0]']], 1700);
  const hidden = fixtureSession('secret', workspaceDir, [['orbit sync --env staging', 'SYNC_DONE run=r-1234\npassword: known-credential\n[exit code: 0]']], 1600);
  const crossed = fixtureSession('crossed-environment', workspaceDir, [
    ['orbit sync --env staging', 'Environment: production\nSYNC_DONE run=r-crossed\n[exit code: 0]'],
  ], 1800);
  const inherited = fixtureSession('inherited', workspaceDir, [
    ['orbit sync --env staging', 'SYNC_DONE run=r-inherited\n[exit code: 0]'],
  ], 1900);
  inherited.inheritedEventCount = 2;
  const sessions = [latest, old, production, other, hidden, crossed, inherited];
  // A non-git subdirectory has its own project identity for this fixture.
  hostSessions(env, sessions);
  const text = 'What was the latest successful orbit sync run in staging?';
  const query = () => lookupToolEvidence({ ctx: host, pctx, config: runtime.config, sessionId: 'reader', text, maxChars: 3200 });
  assert.equal(await readToolEvidenceIndex(pctx, latest.header.id), null);
  const first = await query(); // historical on-demand backfill
  assert.match(first.text, /r-8210/u);
  assert.doesNotMatch(first.text, /r-8111|r-9134|r-9999|r-1234|r-crossed|r-inherited|known-credential/u);
  assert.equal((await readToolEvidenceIndex(pctx, crossed.header.id)).rows.length, 0);
  assert.equal((await readToolEvidenceIndex(pctx, inherited.header.id)).rows.length, 0);
  const indexed = await readToolEvidenceIndex(pctx, latest.header.id);
  assert.equal(indexed.rows.length, 1);
  assert.doesNotMatch(JSON.stringify(indexed), /SYNC_DONE|r-8210/u);
  assert.equal((await readToolEvidenceIndex(pctx, hidden.header.id)).rows.length, 0);
  await indexToolEvidence({ ctx: host, pctx, sessionId: latest.header.id, throughSeq: 1 });
  assert.equal((await readToolEvidenceIndex(pctx, latest.header.id)).rows.length, 1);

  latest.events[1].data.message.content[0].text = 'SYNC_DONE run=r-OTHER\n[exit code: 0]';
  assert.doesNotMatch((await query())?.text ?? '', /r-8210|r-OTHER/u);
  await pctx.state.setSessionFlag(latest.header.id, 'learn', false);
  assert.match((await query()).text, /r-8111/u);
  sessions.splice(sessions.indexOf(old), 1);
  assert.equal(await query(), null);
  assert.equal(await lookupToolEvidence({ ctx: host, pctx, config: runtime.config, sessionId: 'reader',
    text: 'Run orbit sync now.', maxChars: 3200 }), null);
});


test('an unresponsive session query does not hold opening recall past cancellation', async (t) => {
  const { pctx, host, runtime } = await toolsEnv(t, { autoExtract: false });
  host.services.sessionQuery = { filterSessions: async () => new Promise(() => {}), readSession: async () => null };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('stop evidence lookup')), 10);
  t.after(() => clearTimeout(timeout));
  await assert.rejects(lookupToolEvidence({ ctx: host, pctx, config: runtime.config, text: 'What was the last successful sync?',
    sessionId: 'reader', maxChars: 3200, signal: controller.signal }), /stop evidence lookup/u);
});

test('latest success catches up an existing index and handles variants, custom scopes and host failures', async (t) => {
  const env = await toolsEnv(t, { autoExtract: false });
  const { workspaceDir, pctx, host, runtime } = env;
  const history = fixtureSession('older', workspaceDir, [
    ['orbit sync --env staging', 'orbit sync success r-old\\n[exit code: 0]'],
  ], 1000);
  const newRun = fixtureSession('newer', workspaceDir, [
    ['orbit sync --env staging --batch-size 500', 'SYNC_DONE r-new\\n[exit code: 0]'],
  ], 2000);
  const failed = fixtureSession('failed', workspaceDir, [
    ['orbit sync --env staging', 'says success r-failed\\n[exit code: 0]'],
  ], 3000);
  failed.events[1].data.error = { code: 'FAILED' };
  const uat = fixtureSession('uat', workspaceDir, [
    ['orbit sync --env uat', 'Environment: uat\\nSYNC_DONE r-uat\\n[exit code: 0]'],
  ], 4000);
  hostSessions(env, [history, newRun, failed, uat]);
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'older' });
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'newer', throughSeq: 1 });
  const ask = (text) => lookupToolEvidence({ ctx: host, pctx, config: runtime.config, sessionId: 'reader', text, maxChars: 3200 });
  const latest = await ask('What was the latest success for orbit sync in staging?');
  assert.match(latest.text, /r-new/u);
  assert.doesNotMatch(latest.text, /r-old|r-failed|r-uat/u);
  assert.equal(await ask('What was the latest successful orbit sync run in qa?'), null);
});

test('an indexed decision stays findable beyond six newer chats and after an introductory line', async (t) => {
  const env = await toolsEnv(t, { autoExtract: false });
  const { workspaceDir, pctx, host, runtime } = env;
  const idea = fixtureSession('idea', workspaceDir, [], 100);
  idea.events.unshift({ type: 'user/message', seq: 0, time: 100,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'For orbit staging, pausing the report-export job was an idea. It was not decided or tested.' }] } });
  hostSessions(env, [idea, ...Array.from({length: 8}, (_, n) => fixtureSession('other-' + n, workspaceDir, [], 1000 + n))]);
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'idea' });
  const result = await lookupToolEvidence({ ctx: host, pctx, config: runtime.config, sessionId: 'reader',
    text: 'I need a short answer.\\nWas it decided or tested to pause the orbit report-export job in staging?', maxChars: 3200 });
  assert.match(result.text, /not decided or tested/u);
});

test('the index keeps each command, its error line and the way a failure was fixed; a pass needs no marker and a script EXIT line is not an exit status', async (t) => {
  const env = await toolsEnv(t, { autoExtract: false, autoDreamEnabled: false });
  const { pctx, workspaceDir, host } = env;
  const call = (seq, id, name, args) => ({ type: 'tool/call', seq, time: 1000 + seq, data: { callId: id, name, arguments: JSON.stringify(args) } });
  const result = (seq, id, text) => ({ type: 'tool/result', seq, time: 1000 + seq, data: { message: { toolCallId: id, content: [{ type: 'text', text }] } } });
  const session = { header: { id: 'fixer', cwd: workspaceDir, createdAt: 1000 }, events: [
    call(1, 'a', 'bash', { command: 'npm run build' }), result(2, 'a', 'compiling\nTypeError: x is not a function\n[exit code: 2]'),
    call(3, 'b', 'edit', { file_path: 'C:/repo/src/x.js', old_string: 'a', new_string: 'b' }), result(4, 'b', 'edited'),
    call(5, 'c', 'bash', { command: 'cd app && npm run build' }), result(6, 'c', 'built ok'),
    call(7, 'd', 'bash', { command: 'node check.js' }), result(8, 'd', 'EXIT=1\nchecked'),
    { type: 'turn/end', seq: 9, time: 1009, data: {} },
  ] };
  hostSessions(env, [session]);
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'fixer' });
  const { rows } = await readToolEvidenceIndex(pctx, 'fixer');
  assert.deepEqual(rows.map(({ command, exitCode }) => [command, exitCode]),
    [['npm run build', 2], ['cd app && npm run build', 0], ['node check.js', 0]]);
  assert.equal(rows[0].errorLine, 'TypeError: x is not a function');
  assert.deepEqual(rows[0].recovery, { seq: 6, actions: [{ edited: ['C:/repo/src/x.js'] }] });
  const args = { ctx: host, pctx, config: env.runtime.config, sessionId: 'now' };
  const same = await lastRecoveryFor({ ...args, command: 'cd web && npm run build' });
  assert.match(same, /session fixer.*`npm run build` failed with exit 2; then edited C:\/repo\/src\/x\.js; the command then passed/u);
  assert.match(await lastRecoveryFor({ ...args, command: 'make other', errorLine: 'TypeError: x is not a function' }), /session fixer/u);
  assert.equal(await lastRecoveryFor({ ...args, command: 'make other' }), null);
  assert.equal(await lastRecoveryFor({ ...args, sessionId: 'fixer', command: 'npm run build' }), null, 'not from the session itself');
  // memory_search with history asks for the same record, with no historical wording needed.
  env.runtime.forAgent = async () => pctx;
  const found = await env.definitions.get('memory_search').execute({ query: 'npm run build', history: true }, { agent: { id: 'now' } });
  assert.equal(found.ok, true, JSON.stringify(found));
  assert.match(found.history, /npm run build/u);
  assert.match(found.history, /fixedBy.*src\/x\.js/u);
  assert.doesNotMatch(found.history, /system-reminder/u);
});

test('a failed command brings its last recorded recovery even when no note is left to attach', async (t) => {
  const env = await toolsEnv(t, { recallMode: 'model', autoExtract: false, autoDreamEnabled: false, recallAfterToolFailure: true });
  const { runtime, pctx, workspaceDir, host } = env;
  const call = (seq, id, name, args) => ({ type: 'tool/call', seq, time: 1000 + seq, data: { callId: id, name, arguments: JSON.stringify(args) } });
  const result = (seq, id, text) => ({ type: 'tool/result', seq, time: 1000 + seq, data: { message: { toolCallId: id, content: [{ type: 'text', text }] } } });
  const session = { header: { id: 'fixer', cwd: workspaceDir, createdAt: 1000 }, events: [
    call(1, 'a', 'bash', { command: 'npm run build' }), result(2, 'a', 'TypeError: x is not a function\n[exit code: 2]'),
    call(3, 'b', 'edit', { file_path: 'C:/repo/src/x.js', old_string: 'a', new_string: 'b' }), result(4, 'b', 'edited'),
    call(5, 'c', 'bash', { command: 'npm run build' }), result(6, 'c', 'built ok'),
    { type: 'turn/end', seq: 7, time: 1007, data: {} },
  ] };
  hostSessions(env, [session]);
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'fixer' });
  env.runtime.forAgent = async () => pctx;
  const agent = { id: 'now', session: { header: { cwd: workspaceDir } } };
  const listeners = new Map();
  const agentCtx = { on(event, listener) { listeners.set(event, listener); return () => {}; } };
  t.after(attachRecall({ agent, agentCtx, runtime, config: () => runtime.config }));
  const step = async (turn, stepNo, text) => {
    const messages = text ? [{ id: 'u' + turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }] : [];
    return (await listeners.get('agent/pre-step')({ messages, turn, step: stepNo }, () => ({ kind: 'enter', messages })))
      .messages.flatMap(({ content }) => content).map(({ text: body }) => body).join('\n');
  };
  await step(1, 1, 'Build the project.');
  const emit = (event) => listeners.get('session/event')(agent, { ...event, data: { turn: 1, ...event.data } });
  emit(call(10, 'x', 'bash', { command: 'npm run build' }));
  emit(result(11, 'x', 'TypeError: x is not a function\n[exit code: 2]'));
  assert.match(await step(1, 2, ''), /Last recorded recovery \(session fixer.*edited C:\/repo\/src\/x\.js/u);
});

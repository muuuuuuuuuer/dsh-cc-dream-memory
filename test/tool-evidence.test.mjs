import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { attachRecall } from '../src/recall.js';
import { registerScheduler } from '../src/scheduler.js';
import { indexToolEvidence, lookupToolEvidence, readToolEvidenceIndex } from '../src/tool-evidence.js';
import { history, questions, observationFields } from '../eval/host-auto/fixture-kestrel.mjs';
import { toolsEnv } from './v10-helpers.mjs';

function fixtureSession(id, cwd, entries, time = 1000) {
  const header = { id, cwd, createdAt: time };
  const events = entries.flatMap(([command, output], index) => {
    const seq = index * 2 + 1;
    return [
      { type: 'tool/call', seq, time: time + seq, data: { callId: 'call-' + seq, name: 'ops_cli', arguments: JSON.stringify({ command }) } },
      { type: 'tool/result', seq: seq + 1, time: time + seq + 1,
        data: { message: { source: { callId: 'call-' + seq }, content: [{ type: 'text', text: output }] } } },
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

test('recall can recover Kestrel tool fields before Dream or note adoption', async (t) => {
  const env = await toolsEnv(t, { autoExtract: false, autoDreamEnabled: false, userMemory: 'project' });
  const { runtime, pctx, workspaceDir, host } = env;
  const sessions = history.map(([id, prompt, outputs], index) => {
    const session = fixtureSession(id, workspaceDir, Object.entries(outputs ?? {}), 1000 + index * 100);
    session.events.unshift({ type: 'user/message', seq: 0, time: session.header.createdAt,
      data: { message: { content: [{ type: 'text', text: prompt }] } } });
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
    const messages = [{ id: String(n), role: 'user', content: [{ type: 'text', text }] }];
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
  assert.doesNotMatch(JSON.stringify(indexed), /SYNC_DONE|orbit|r-8210/u);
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
    ['orbit sync --env staging', 'says success r-failed\\nEXIT=0'],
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
    data: { message: { content: [{ type: 'text', text: 'For orbit staging, pausing the report-export job was an idea. It was not decided or tested.' }] } } });
  hostSessions(env, [idea, ...Array.from({length: 8}, (_, n) => fixtureSession('other-' + n, workspaceDir, [], 1000 + n))]);
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'idea' });
  const result = await lookupToolEvidence({ ctx: host, pctx, config: runtime.config, sessionId: 'reader',
    text: 'I need a short answer.\\nWas it decided or tested to pause the orbit report-export job in staging?', maxChars: 3200 });
  assert.match(result.text, /not decided or tested/u);
});

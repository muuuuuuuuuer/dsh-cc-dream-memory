/**
 * Dream's cross-session input: the work view (tool calls and results), the
 * search tools over the project's other sessions, citations of events read
 * there, the session catalog, and the one shared recording standard.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { eventData, mountDreamFixture, streamOf, toolsEnv, waitFor } from './v10-helpers.mjs';
import { testConfig } from './helpers.mjs';

const text = (seq, role, body, source) => ({
  seq, type: `${role}/message`, time: Date.UTC(2026, 10, 20, 9, seq),
  data: eventData(`${role}/message`, { role, content: [{ type: 'text', text: body }], ...(source ? { source: { kind: source } } : {}) }),
});
const call = (seq, id, name, args) => ({ seq, type: 'tool/call', time: Date.UTC(2026, 10, 20, 9, seq), data: { name, callId: id, arguments: args } });
const result = (seq, id, body, extra = {}) => ({
  seq, type: 'tool/result', time: Date.UTC(2026, 10, 20, 9, seq), data: { message: { toolCallId: id, content: [{ type: 'text', text: body }], ...extra } },
});

const FAILED = 'build exploded\n[stderr]\nENOSPC: no space left\n[exit code: 1]';
const WORK = [
  text(0, 'user', 'Please run the release build for the docs site.'),
  text(1, 'assistant', 'Running the build now.'),
  call(2, 'c1', 'bash', { command: 'pnpm release' }),
  result(3, 'c1', FAILED),
  call(4, 'c2', 'bash', { command: 'pnpm release --clean' }),
  result(5, 'c2', 'released 1.2.3\n[exit code: 0]'),
  text(6, 'assistant', 'Fixed: the release works now.'),
];

test('dreamMaxSessions offers ten sessions by default', () => {
  assert.equal(testConfig({}).dreamMaxSessions, 10);
  assert.equal(testConfig({ dreamMaxSessions: 3 }).dreamMaxSessions, 3);
});

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz0123456789ABCD';
const NEEDLE = 'The flaky deploy needs --retry 3 every time';

/**
 * One offered session (s1) and a set of other sessions the search could reach.
 * The fake search matches any event whose text holds the query; the best match
 * of a session is its first such event, injected ones included.
 */

const readAll = async (invoke) => {
  for (let from; ;) {
    const page = await invoke('dream_read_session', { session_id: 's1', ...(from === undefined ? {} : { from_seq: from }) });
    from = JSON.parse(page.split('\n')[0]).next_from_seq;
    if (from === null) return;
  }
};

async function readShadowNote(env, file) {
  const { readFile } = await import('node:fs/promises');
  return readFile(path.join(env.pctx.state.snapshot().dreamPending[0].dir, file), 'utf8');
}

test('the main-session citation check refuses a memory tool call and result too', async () => {
  const { checkSessionCitations } = await import('../src/citation.js');
  const events = [
    text(0, 'user', 'We deploy with make release every time.'),
    call(1, 'm1', 'memory_save', { content: 'Deploy with make release, every time, no exceptions.' }),
    result(2, 'm1', 'saved: Deploy with make release, every time, no exceptions.'),
    call(3, 'b1', 'bash', { command: 'make release' }),
    result(4, 'b1', 'released ok\n[exit code: 0]'),
  ];
  const ctx = { get: (name) => (name === 'sessionQuery' ? { readSession: async () => ({ events }) } : undefined) };
  const check = (quote, seq) => checkSessionCitations({ ctx, sessionId: 's1', citations: [{ quote, seq }] });
  for (const [quote, seq] of [['no exceptions', 1], ['no exceptions', 2]]) {
    const { evidence, problems } = await check(quote, seq);
    assert.equal(evidence.length, 0);
    assert.match(problems[0], /memory tool call or result/u);
  }
  assert.deepEqual((await check('released ok', 4)).evidence.map(({ role }) => role), ['tool-result']);
  assert.deepEqual((await check('make release', 3)).evidence.map(({ role }) => role), ['tool-call']);
  // Without a seq, the best-held event is never a memory operation.
  assert.deepEqual((await check('no exceptions')).problems.length, 1);
});

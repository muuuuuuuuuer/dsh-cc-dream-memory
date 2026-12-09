/**
 * `/memory dream` routing: flags reach the background start, and a run id
 * after `status` shows that run instead of the newest one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { commandEnv } from './v10-helpers.mjs';

function messageOf(result) {
  return result.message ?? result.text ?? JSON.stringify(result);
}

test('dream status <runId> shows that run, not the newest', async (t) => {
  const e = await commandEnv(t, { dreamPipeline: 'v2' });
  const asked = [];
  e.runtime.dreamRun = async (pctx, runId) => {
    asked.push(runId);
    return { ok: true, running: false, runId, status: 'failed', stage: 'analyze', counts: { done: 1, failed: 1, pending: 0 }, input: { expectedUnits: 2 } };
  };
  const result = await e.invokeMemory('dream status 2026-11-11T08-00-00-aaaaaa');
  assert.deepEqual(asked, ['2026-11-11T08-00-00-aaaaaa']);
  assert.match(messageOf(result), /dream run 2026-11-11T08-00-00-aaaaaa: failed/);
  assert.match(messageOf(result), /run again: \/memory dream run/);
  assert.doesNotMatch(messageOf(result), /resume/);

  const overview = await e.invokeMemory('dream status');
  assert.match(messageOf(overview), /^dream status/m, 'without a run id the overview stays');
});

test('dream run --memory-only reaches the runtime', async (t) => {
  const e = await commandEnv(t);
  const starts = [];
  e.runtime.startDream = async (pctx, options) => {
    starts.push(options.noSessions);
    return { ok: true, started: true, runId: 'run-1', status: 'running' };
  };
  await e.invokeMemory('dream run --memory-only');
  await e.invokeMemory('dream run');
  assert.deepEqual(starts, [true, false]);
});

test('dream resume --wait continues the named run and reports its result', async (t) => {
  const env = await commandEnv(t);
  const runId = '2026-11-17T08-00-00-aaaaaa';
  env.runtime.dreamRun = async () => ({ ok: true, status: 'paused', resumable: true, runId, checkpointed: 1 });
  assert.match(messageOf(await env.invokeMemory(`dream status ${runId}`)), new RegExp(`dream resume ${runId}`));
  env.runtime.startDream = async (_pctx, options) => {
    assert.equal(options.runId, runId);
    assert.equal(options.resume, true);
    return { started: true, runId, done: Promise.resolve({ ran: true, runId, counts: { added: 2, changed: 1, removed: 0 }, usage: { totalTokens: 1234 } }) };
  };
  const finished = messageOf(await env.invokeMemory(`dream resume ${runId} --wait`));
  assert.match(finished, new RegExp(`dream run ${runId}: finished`, 'u'));
  assert.match(finished, /\+2 added, ~1 changed, -0 removed/u);
  assert.match(finished, /tokens: 1234/u);
});
test('memory registers two commands and retires the old command surfaces', async (t) => {
  const env = await commandEnv(t);
  assert.deepEqual([...env.commandDefinitions.keys()].sort(), ['memory', 'remember']);
  for (const verb of ['inbox', 'json', 'metrics', 'edit', 'plugin', 'recall', 'search zebra']) {
    assert.match((await env.invokeMemory(verb)).text, /unknown \/memory subcommand/);
  }
  assert.match((await env.invokeMemory('undo')).text, /undo/i);
});

test('review and apply are not commands: estimate, diff, switch and discard are unknown', async (t) => {
  const e = await commandEnv(t);
  for (const sub of ['estimate', 'diff a.md', 'switch', 'discard']) {
    const out = await e.invokeMemory(`dream ${sub}`);
    assert.equal(out.kind, 'error', sub);
    assert.match(out.text, /unknown dream subcommand "[a-z]+"[\s\S]*run\|status\|resume\|cancel/u, sub);
  }
});

/**
 * Auto-extraction (v24): a turn-end agent uses memory tools directly.
 *
 * The loop is bounded and runs in-process; writes go through memory_save. This
 * test scripts one tool-call turn followed by a final DONE.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv, waitFor } from './v10-helpers.mjs';
import { registerScheduler } from '../src/scheduler.js';
import { streamOf } from './v10-helpers.mjs';

const now = Date.parse('2026-11-13T10:00:00Z');

function events() {
  return [
    {
      type: 'user/message',
      seq: 1,
      time: now - 1_000,
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'We deploy with make release. Remember that I prefer pnpm for this repo.' }],
      },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: now,
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Understood: releases use make release, and pnpm is the package manager.' }],
        },
      },
    },
  ];
}

function memorySaveCall(id = 'call-1') {
  return {
    type: 'block-end',
    block: {
      type: 'tool-call',
      id,
      name: 'memory_save',
      arguments: {
        name: 'deploy command',
        type: 'project',
        description: 'Releases use make release',
        content: 'Run `make release` to deploy.',
        citations: [{ seq: 1, quote: 'We deploy with make release.' }],
      },
    },
  };
}

/**
 * Fake a two-call loop: first a memory_save tool call, then DONE.
 * Any additional call returns DONE so the test can also assert the turn cap.
 */
function scriptToolLoop(env) {
  let calls = 0;
  env.host.services.llm.stream = (options) => {
    calls += 1;
    env.toolCalls = calls;
    if (calls === 1) {
      return streamOf([
        memorySaveCall(),
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]);
    }
    return streamOf([
      { type: 'text-delta', text: 'DONE' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]);
  };
  return () => calls;
}

async function extractEnv(t, overrides = {}) {
  const env = await toolsEnv(t, {
    autoExtract: true,
    autoExtractEveryTurns: 1,
    autoDreamEnabled: false,
    ...overrides,
  });
  scriptToolLoop(env);
  env.host.services.sessionQuery = {
    filterSessions: async () => [],
    readSession: async (id) => ({ session: { id, cwd: env.workspaceDir }, events: events() }),
  };
  const dispose = registerScheduler(env.host, env.runtime);
  t.after(() => {
    if (typeof dispose === 'function') dispose();
  });
  return env;
}

function turn(env, id = 's1') {
  env.host.emit('session/event', { id, header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: now });
}

test('a turn-end agent calls memory_save and writes the note directly', async (t) => {
  const env = await extractEnv(t);
  turn(env);
  const entries = await waitFor(async () => {
    const list = await env.pctx.store.listEntries();
    return list.length > 0 ? list : null;
  });
  assert.equal(entries[0].name, 'deploy command');
  assert.equal(entries[0].type, 'project');
  assert.equal(entries[0].description, 'Releases use make release');

  const state = await waitFor(async () => {
    const snapshot = env.pctx.state.snapshot();
    return snapshot.lastExtractAt > 0 ? snapshot : null;
  });
  assert.equal(env.toolCalls, 2, 'one tool turn plus a final answer');
  assert.ok(state.lastExtractAt > 0);
  assert.equal(state.lastExtractReason, 'direct');
});

test('an unscoped main-agent write does not skip an eligible extraction', async (t) => {
  const env = await extractEnv(t);
  env.runtime.noteMemoryWrite('s1');
  turn(env);
  await env.runtime.drain();
  assert.equal((await env.pctx.store.listEntries()).length, 1);
});

test('autoExtractEveryTurns waits for the Nth turn', async (t) => {
  const env = await extractEnv(t, { autoExtractEveryTurns: 2 });
  turn(env);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal((await env.pctx.store.listEntries()).length, 0, 'turn 1 is not a multiple');

  turn(env);
  const entries = await waitFor(async () => {
    const list = await env.pctx.store.listEntries();
    return list.length > 0 ? list : null;
  });
  assert.equal(entries.length, 1);
});

test('a main-agent write on the Nth turn leaves that window eligible for extraction', async (t) => {
  const env = await extractEnv(t, { autoExtractEveryTurns: 3 });
  turn(env); // turn 1 (quiet)
  await env.runtime.drain();
  turn(env); // turn 2 (quiet)
  await env.runtime.drain();
  env.runtime.noteMemoryWrite('s1');
  turn(env);
  await env.runtime.drain();
  assert.equal((await env.pctx.store.listEntries()).length, 1);
});

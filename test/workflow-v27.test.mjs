/**
 * 0.24 workflow: corrections land in the live note and feed a focused
 * automatic Dream; per-session switches; recall "not relevant"; usage-ordered
 * index and archive hints.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { MEMORY_INSTRUCTIONS } from '../src/inject.js';
import { readMetrics, recordRead } from '../src/metrics.js';

import { registerInjection } from '../src/inject.js';
import { callHttp, commandEnv, httpEnv, streamOf, toolsEnv, waitFor } from './v10-helpers.mjs';
import { PLUGIN_ROOT, testConfig } from './helpers.mjs';

const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };
const DAY = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- corrections

test('a body change through memory_update is recorded as a correction; a subagent edit and a no-op are not', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project', subagentMemory: 'shared' });
  const saved = await env.pctx.store.saveEntry({ name: 'port', type: 'project', description: 'dev port', content: 'The dev server uses port 3000.' });
  const read = (agent) => env.definitions.get('memory_read').execute({ file: saved.file }, agent);
  const update = (content, agent) => env.definitions.get('memory_update').execute({ file: saved.file, content }, agent);

  const sub = { agent: { id: 'child', session: { header: { parentSession: 'agent-1' } } }, sessionId: 'child' };
  await read(sub);
  assert.equal((await update('The dev server uses port 4000.', sub)).ok, true);
  assert.deepEqual(env.pctx.state.snapshot().correctedFiles, [], 'a delegated session is not a user correction');

  await read(exec);
  assert.equal((await update('The dev server uses port 5000.', exec)).ok, true);
  assert.deepEqual(env.pctx.state.snapshot().correctedFiles, [saved.file]);

  await env.pctx.state._mutate((draft) => {
    draft.correctedFiles = [];
    draft.correctionVersions = {};
  });
  await read(exec);
  await env.definitions.get('memory_update').execute({ file: saved.file, description: 'dev server port' }, exec);
  assert.deepEqual(env.pctx.state.snapshot().correctedFiles, [], 'a description-only edit is not a body correction');
});

const turnEnd = (env) => env.host.emit('session/event', { id: 's1', header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: Date.now() });

// ------------------------------------------------------------- session flags

const NOW = Date.parse('2026-11-13T10:00:00Z');
const transcript = (tool) => [
  { type: 'user/message', seq: 1, time: NOW - 1000, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'We deploy with make release. Remember that.' }] } },
  ...(tool ? [{ type: 'tool/call', seq: 2, time: NOW - 500, data: { callId: 'c1', name: tool, arguments: '{}' } }] : []),
  { type: 'assistant/message', seq: 3, time: NOW, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Understood: releases use make release.' }] } } },
];

/** Run the slash commands over an already built tools env. */
async function commandEnvOn(t, env) {
  const definitions = new Map();
  const commandCtx = { commands: { register: (definition) => { definitions.set(definition.name, definition); return () => {}; } }, get: (name) => (name === 'commands' ? commandCtx.commands : undefined), on: () => () => {}, effect: (factory) => factory() };
  const { registerCommands } = await import('../src/commands.js');
  t.after(registerCommands(commandCtx, env.runtime));
  return { invokeMemory: (rawInput, agent = { id: 's1' }) => definitions.get('memory').handler({ rawInput, agent, sessionId: agent.id }) };
}

test('the status payload carries the session switches of the active conversation', async (t) => {
  const env = await commandEnv(t, {});
  await env.pctx.state.setSessionFlag('agent-1', 'learn', false);
  const { createStatusService } = await import('../src/status.js');
  const payload = await createStatusService(env.runtime).status(env.pctx, { sessionId: 'agent-1' });
  assert.deepEqual(payload.session, { id: 'agent-1', learn: false });
  assert.equal((await createStatusService(env.runtime).status(env.pctx)).session, undefined);
});

async function loadClient() {
  const registered = {};
  const window = { __ModuleLoader__: { load: (module) => { registered.module = module; } }, location: { origin: 'http://127.0.0.1' } };
  const React = { createElement: (type, props, ...children) => ({ type, props, children }), Fragment: 'Fragment', Component: class {}, useState: (value) => [value, () => {}], useEffect() {}, useMemo: (factory) => factory(), useRef: (current) => ({ current }), useCallback: (fn) => fn, memo: (component) => component };
  vm.runInNewContext(await readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8'), { window, console: { warn() {}, error() {}, info() {}, log() {} }, fetch: async () => { throw new Error('offline'); }, setTimeout, clearTimeout, setInterval, clearInterval });
  const plugin = registered.module.factory((name) => { assert.equal(name, 'react'); return React; });
  return { plugin, internals: window.__CC_MEMORY_INTERNALS__ };
}

// ------------------------------------------------ usage-ordered index, archive

test('an over-budget index keeps the most used entries first; the file on disk is unchanged', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project', indexMaxLines: 4 });
  const files = [];
  for (const name of ['alpha', 'bravo', 'charlie', 'delta', 'echo']) files.push((await env.pctx.store.saveEntry({ name, type: 'project', description: `${name} note`, content: `${name} body` })).file);
  const before = await env.pctx.store.indexText();
  await recordRead(env.pctx.paths, files[4], 's');
  await recordRead(env.pctx.paths, files[4], 's');
  await recordRead(env.pctx.paths, files[3]);
  const { entries } = await readMetrics(env.pctx.paths);
  const usage = Object.fromEntries(Object.entries(entries).map(([file, row]) => [file, row.reads]));
  const head = await env.pctx.store.injectedIndex('project', { usage });
  assert.equal(head.overflow, true, 'the budget notice still applies');
  const shown = head.text.split('\n').filter((line) => line.startsWith('- ')).map((line) => /\((.*?)\)/.exec(line)[1]);
  assert.deepEqual(shown, [files[4], files[3], files[0]], 'read count descending, then file order');
  assert.equal(await env.pctx.store.indexText(), before);
  const plain = await env.pctx.store.injectedIndex('project');
  assert.deepEqual(plain.text.split('\n').filter((line) => line.startsWith('- ')).map((line) => /\((.*?)\)/.exec(line)[1]), files.slice(0, 3));
});

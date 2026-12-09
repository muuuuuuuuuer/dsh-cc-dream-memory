/**
 * 2026-12-05: state file recovery, separate session-flags file, and the
 * callers that must survive a failing state write.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildHealth } from '../src/meta.js';
import { registerScheduler } from '../src/scheduler.js';
import { ProjectState } from '../src/state.js';
import { createStatusService } from '../src/status.js';
import { commandEnv, toolsEnv } from './v10-helpers.mjs';

async function tmpState(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-fix1205-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const stateFile = path.join(dir, 'project', '.state.json');
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  return { dir, stateFile, flagsFile: path.join(path.dirname(stateFile), '.session-flags.json') };
}

test('a zero-length state file is replaced, backed up by content, and reported in health', async (t) => {
  const { stateFile } = await tmpState(t);
  await fs.writeFile(stateFile, '', 'utf8');
  const state = new ProjectState({ stateFile });
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => { console.warn = warn; });
  await state.ensureSession('s1');
  await state.ensureSession('s2');
  console.warn = warn;
  assert.equal(warnings.length, 1, 'one console warning per unreadable file');
  const saved = state.snapshot();
  assert.deepEqual(saved.sessionsSince.map(({ id }) => id), ['s1', 's2']);
  assert.ok(saved.stateRecovery.backup.includes('.state.json.corrupt-'));
  assert.equal(await fs.readFile(saved.stateRecovery.backup, 'utf8'), '');
  const health = await buildHealth({ projectContext: { state } });
  assert.ok(health.warnings.some((line) => /state file was unreadable/u.test(line)), health.warnings.join('|'));
});

test('a transient read error still throws and writes nothing', async (t) => {
  const { stateFile } = await tmpState(t);
  await fs.writeFile(stateFile, JSON.stringify({ lastDreamSummary: 'keep' }), 'utf8');
  const state = new ProjectState({ stateFile });
  const readFile = fs.readFile;
  fs.readFile = async (file, ...rest) => {
    if (file === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return readFile(file, ...rest);
  };
  t.after(() => { fs.readFile = readFile; });
  await assert.rejects(state.ensureSession('s1'), { code: 'EBUSY' });
  fs.readFile = readFile;
  assert.equal(JSON.parse(await fs.readFile(stateFile, 'utf8')).lastDreamSummary, 'keep');
});

test('the state file is synced before it replaces the old one', async (t) => {
  const { stateFile } = await tmpState(t);
  const state = new ProjectState({ stateFile });
  const events = [];
  const open = fs.open;
  fs.open = async (file, ...rest) => {
    const handle = await open(file, ...rest);
    if (!String(file).includes('.tmp-')) return handle;
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { events.push('sync'); return sync(); };
    return handle;
  };
  t.after(() => { fs.open = open; });
  await state.ensureSession('s1');
  fs.open = open;
  assert.deepEqual(events, ['sync']);
  assert.equal(JSON.parse(await fs.readFile(stateFile, 'utf8')).sessionsSince[0].id, 's1');
});

test('a state refresh keeps isolation active while reading the separate flags file', async (t) => {
  const { stateFile } = await tmpState(t);
  const state = new ProjectState({ stateFile });
  await state.ensureSession('isolated');
  await state.setSessionFlag('isolated', 'isolate', true);

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readFlags = state._readFlags.bind(state);
  t.mock.method(state, '_readFlags', async () => {
    started.resolve();
    await release.promise;
    return readFlags();
  });

  const refresh = state.read();
  await started.promise;
  try {
    assert.equal(state.flagsOf('isolated').isolate, true);
  } finally {
    release.resolve();
    await refresh;
  }
  assert.equal(state.flagsOf('isolated').isolate, true);
});

test('a bookkeeping write cannot replace privacy flags saved during that write', async (t) => {
  const { stateFile } = await tmpState(t);
  const state = new ProjectState({ stateFile });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const writeState = state._writeState.bind(state);
  t.mock.method(state, '_writeState', async (...args) => {
    started.resolve();
    await release.promise;
    return writeState(...args);
  });

  const bookkeeping = state.ensureSession('isolated');
  await started.promise;
  try {
    await state.setSessionFlag('isolated', 'isolate', true);
  } finally {
    release.resolve();
    await bookkeeping;
  }
  assert.equal(state.flagsOf('isolated').isolate, true);
});

test('session flags survive a reset of the state file', async (t) => {
  const { stateFile, flagsFile } = await tmpState(t);
  const state = new ProjectState({ stateFile });
  await state.setSessionFlag('s1', 'learn', false);
  await state.setSessionFlag('s2', 'isolate', true);
  await fs.writeFile(stateFile, '{ torn', 'utf8');
  const fresh = new ProjectState({ stateFile });
  await fresh.read();
  assert.equal(fresh.flagsOf('s1').learn, false);
  assert.equal(fresh.flagsOf('s2').isolate, true);
  assert.equal(fresh.snapshot().sessionFlags.s2.isolate, true, 'the snapshot shape is unchanged');
  assert.deepEqual(Object.keys(await fresh.readSessionFlags()).sort(), ['s1', 's2']);
  await fresh.ensureSession('s3');
  assert.equal(JSON.parse(await fs.readFile(flagsFile, 'utf8')).sessionFlags.s1.learn, false);
  assert.equal('sessionFlags' in JSON.parse(await fs.readFile(stateFile, 'utf8')), false);
});

test('flags an older state file carried are moved to the flags file once', async (t) => {
  const { stateFile, flagsFile } = await tmpState(t);
  await fs.writeFile(stateFile, JSON.stringify({ sessionFlags: { old: { learn: false } } }), 'utf8');
  const state = new ProjectState({ stateFile });
  await state.ensureSession('s1'); // a plain state write must not drop them first
  assert.equal(state.flagsOf('old').learn, false);
  assert.equal(JSON.parse(await fs.readFile(flagsFile, 'utf8')).sessionFlags.old.learn, false);
  assert.equal('sessionFlags' in JSON.parse(await fs.readFile(stateFile, 'utf8')), false);
  // The flags file is authoritative from now on.
  await state.setSessionFlag('old', 'learn', true);
  assert.equal((await new ProjectState({ stateFile }).readSessionFlags()).old, undefined);
});

test('old stored revoke and use are read as learn off and isolate on, and dropped on the next write', async (t) => {
  const { stateFile, flagsFile } = await tmpState(t);
  await fs.writeFile(flagsFile, JSON.stringify({ sessionFlags: {
    withdrawn: { revoke: true }, quiet: { use: false }, plain: { use: true, revoke: false }, both: { learn: false, use: false },
  } }));
  const state = new ProjectState({ stateFile });
  await state.read();
  assert.deepEqual(state.flagsOf('withdrawn'), { learn: false });
  assert.deepEqual(state.flagsOf('quiet'), { learn: false, isolate: true });
  assert.deepEqual(state.flagsOf('plain'), { learn: true });
  assert.deepEqual(await state.readSessionFlags(), { withdrawn: { learn: false }, quiet: { isolate: true }, both: { learn: false, isolate: true } });
  await state.setSessionFlag('later', 'learn', false);
  assert.deepEqual(JSON.parse(await fs.readFile(flagsFile, 'utf8')).sessionFlags,
    { withdrawn: { learn: false }, quiet: { isolate: true }, both: { learn: false, isolate: true }, later: { learn: false } });
  await state.setSessionFlag('plain', 'use', false);
  await state.setSessionFlag('plain', 'revoke', true);
  assert.equal(state.flagsOf('plain').learn, true);
  assert.equal(state.flagsOf('plain').isolate, undefined);
});

test('a corrupt privacy file falls back to the latest restrictions and preserves them on the next edit', async (t) => {
  const { stateFile, flagsFile } = await tmpState(t);
  const state = new ProjectState({ stateFile });
  await state.setSessionFlag('withdrawn', 'learn', false);
  await state.setSessionFlag('isolated', 'isolate', true);
  await state.setSessionFlag('private', 'learn', false);
  await fs.writeFile(flagsFile, '{"version":');

  const restarted = new ProjectState({ stateFile });
  await restarted.read();
  assert.equal(restarted.flagsOf('withdrawn').learn, false);
  assert.equal(restarted.flagsOf('isolated').isolate, true);
  assert.equal(restarted.flagsOf('private').learn, false);
  await restarted.setSessionFlag('unrelated', 'learn', false);
  assert.deepEqual(JSON.parse(await fs.readFile(flagsFile, 'utf8')).sessionFlags, {
    withdrawn: { learn: false }, isolated: { isolate: true }, private: { learn: false }, unrelated: { learn: false },
  });
});

test('missing recovery data makes corrupt privacy settings fail closed', async (t) => {
  const { stateFile, flagsFile } = await tmpState(t);
  await fs.writeFile(flagsFile, '{"sessionFlags":[]}');
  const restarted = new ProjectState({ stateFile });
  await restarted.read();
  assert.deepEqual(restarted.flagsOf('unknown'), { learn: false, isolate: true });
  await assert.rejects(restarted.readSessionFlags(), { code: 'SESSION_FLAGS_CORRUPT' });
  await assert.rejects(restarted.setSessionFlag('unrelated', 'learn', false), { code: 'SESSION_FLAGS_CORRUPT' });
  assert.equal(await fs.readFile(flagsFile, 'utf8'), '{"sessionFlags":[]}');
  const health = await buildHealth({ projectContext: { state: restarted } });
  assert.ok(health.warnings.some((line) => /privacy settings could not be read/u.test(line)));
});

test('an interrupted removal of a restriction leaves the recovery copy conservative', async (t) => {
  const { stateFile, flagsFile } = await tmpState(t);
  const state = new ProjectState({ stateFile });
  await state.setSessionFlag('s1', 'learn', false);
  const write = state._writeJson.bind(state);
  state._writeJson = async (file, value) => {
    if (file === flagsFile) throw new Error('interrupted before primary replacement');
    await write(file, value);
  };
  await assert.rejects(state.setSessionFlag('s1', 'learn', true), /interrupted/u);
  await fs.writeFile(flagsFile, '{damaged');
  assert.equal((await new ProjectState({ stateFile }).readSessionFlags()).s1.learn, false);
});

test('a failing flag write returns a clear message from /memory session', async (t) => {
  const env = await commandEnv(t, {});
  env.pctx.state.setSessionFlag = async () => { throw new Error('flags busy'); };
  const out = await env.invokeMemory('session learn off');
  assert.match(out.text, /could not save "learn off" \(flags busy\)/u);
});

test('a failing noteCorrected does not fail a saved note edit', async (t) => {
  const env = await toolsEnv(t, {});
  const service = createStatusService(env.runtime);
  const saved = await env.definitions.get('memory_save').execute({
    name: 'Release', type: 'project', description: 'release command', content: 'Use make release.',
  }, { agent: { id: 'lead-1' }, sessionId: 'lead-1' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  env.pctx.state.noteCorrected = async () => { throw new Error('state busy'); };
  const warned = [];
  const warn = console.warn;
  console.warn = (...args) => warned.push(args.join(' '));
  t.after(() => { console.warn = warn; });
  const { hash } = await env.definitions.get('memory_read').execute({ file: saved.file }, { agent: { id: 'lead-1' }, sessionId: 'lead-1' });
  const result = await service.writeFile(env.pctx, { file: saved.file, content: 'Use pnpm release.', expectedHash: hash });
  console.warn = warn;
  assert.equal(result.ok, true);
  assert.match((await env.pctx.store.readEntry(saved.file)).body, /pnpm release/u);
  assert.ok(warned.some((line) => /noteCorrected after save/u.test(line)));
});

test('a failed extraction is retried once when its backoff ends, without another turn', async (t) => {
  const env = await toolsEnv(t, { autoExtract: true, autoExtractEveryTurns: 1, autoDreamEnabled: false });
  let calls = 0;
  env.host.services.llm.stream = () => { calls += 1; throw new Error('boom'); };
  env.host.services.agentDefaultModel = { currentSelection: () => ({ provider: 'p', model: 'm' }) };
  const now = Date.parse('2026-12-04T10:00:00Z');
  const events = [
    { type: 'user/message', seq: 1, time: now - 1_000, data: { role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'We deploy with make release. Remember that I prefer pnpm for this repo.' }] } },
    { type: 'assistant/message', seq: 2, time: now, data: { message: { role: 'assistant',
      content: [{ type: 'text', text: 'Understood.' }] } } },
  ];
  env.host.services.sessionQuery = {
    filterSessions: async () => [],
    readSession: async (id) => ({ session: { id, cwd: env.workspaceDir }, events }),
  };
  const timers = [];
  const setTimeoutReal = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const timer = setTimeoutReal(fn, ms, ...rest);
    if (ms >= 59_000) timers.push({ fn, ms, timer });
    return timer;
  };
  const dispose = registerScheduler(env.host, env.runtime);
  t.after(() => { globalThis.setTimeout = setTimeoutReal; dispose?.(); });
  env.host.emit('session/event', { id: 's1', header: { cwd: env.workspaceDir } }, { type: 'turn/end', time: Date.now() });
  await env.runtime.drain();
  assert.equal(calls, 1);
  // Backoff is 60 s; the retry fires 50 ms after it ends (another 60 s timer is an unrelated abort).
  const retry = timers.find(({ ms }) => ms > 60_000 && ms <= 60_100);
  assert.ok(retry, 'one timer is armed at the end of the backoff');
  // Fire it at (past) the backoff end: the real clock has not moved, so move the entry's end back.
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  t.after(() => { Date.now = realNow; });
  retry.fn();
  await env.runtime.drain();
  assert.equal(calls, 2, 'the same window ran again without a new turn');
  // Disposing clears timers: nothing further runs.
  dispose();
  Date.now = realNow;
});

test('a well-formed JSON document with a mistyped consent flag recovers or fails closed', async (t) => {
  const { stateFile, flagsFile } = await tmpState(t);
  const state = new ProjectState({ stateFile });
  await state.setSessionFlag('withdrawn', 'learn', false);
  const malformed = JSON.stringify({ sessionFlags: { withdrawn: { revoke: 'true' } } });
  await fs.writeFile(flagsFile, malformed);
  assert.equal((await new ProjectState({ stateFile }).readSessionFlags()).withdrawn.learn, false);
  await fs.writeFile(flagsFile + '.backup', malformed);
  await assert.rejects(new ProjectState({ stateFile }).readSessionFlags(), { code: 'SESSION_FLAGS_CORRUPT' });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pendingCounterexamples, visibleFeedback } from '../src/recall-outcomes.js';
import { exitStatusOf, registerActionChecks } from '../src/action-checks.js';
import { recordVerification, ruleHashOf } from '../src/verification-ledger.js';
import { runtimeEnv } from './v10-helpers.mjs';

const text = (value) => [{ type: 'text', text: value }];

async function checksEnv(t) {
  const env = await runtimeEnv(t);
  const handlers = new Map();
  const ctx = { on: (event, handler) => { handlers.set(event, handler); return () => handlers.delete(event); } };
  t.after(registerActionChecks(ctx, env.runtime));
  env.runtime.forAgent = async () => env.pctx;
  const agent = { id: 'session-1' };
  let nextCall = 0;
  /** One tool call through pre-execute, a fake execution and post-execute. */
  const run = async (name, args, { code = 0, content } = {}) => {
    const exec = { callId: `call-${++nextCall}`, name, arguments: args, agent };
    const decision = await handlers.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }));
    const result = { isError: false, value: { kind: 'foreground', exitCode: code }, content: content ?? text(`out${code ? `\n[exit code: ${code}]` : ''}`) };
    const post = await handlers.get('tools/post-execute')(exec, result, async () => ({ kind: 'accept' }));
    return { decision, notes: (post.additionalContexts ?? []).map((item) => item.content[0].text) };
  };
  const note = async (name, use, { user = true, content = 'Rule.', source = 'user-explicit', sessionId } = {}) => {
    const saved = await env.pctx.store.saveEntry({ name, type: 'feedback', description: name, content, use, source: { sessionId } });
    if (user) {
      const read = await env.pctx.store.readEntry(saved.file);
      await recordVerification({ store: env.pctx.store, file: saved.file, name: read.frontmatter.name,
        description: read.frontmatter.description, body: read.body, date: '2026-12-01', source,
        ...(user === 'text' ? {} : { rulesHash: ruleHashOf(read.frontmatter) }) });
    }
    return saved.file;
  };
  const counters = async () => { await env.pctx.state.read(); return env.pctx.state.snapshot().counters; };
  return { env, handlers, run, note, counters };
}

test('exit status is read as the host reports it', () => {
  assert.deepEqual(exitStatusOf({ isError: false, value: { kind: 'foreground', exitCode: 3 }, content: text('[exit code: 9]') }), { code: 3, ok: false });
  assert.deepEqual(exitStatusOf({ isError: false, content: text('done\n[exit code: 2]') }), { code: 2, ok: false });
  assert.deepEqual(exitStatusOf({ isError: false, content: text('done') }), { code: 0, ok: true });
  assert.equal(exitStatusOf({ isError: true, error: {}, content: text('denied') }), null);
  assert.equal(exitStatusOf({ isError: false, value: { kind: 'background', jobId: 'j' }, content: text('started') }), null);
  assert.equal(exitStatusOf({ isError: false, value: { kind: 'foreground', exitCode: null, signal: 'SIGKILL' }, content: text('x') }).ok, false);
});

test('a user-written avoid rule blocks once; the same command sent again runs, and the outcome is recorded', async (t) => {
  const { env, run, note, counters } = await checksEnv(t);
  const file = await note('No force push', { avoid: ['git push --force'] });
  const first = await run('bash', { command: 'git push --force origin main' });
  assert.equal(first.decision.kind, 'deny');
  assert.match(first.decision.reason, new RegExp(`${file}.*avoid \`git push --force\`.*2026-12-01.*again unchanged`, 'u'));
  assert.equal((await run('bash', { command: 'git status' })).decision.kind, 'allow');
  // The successful retry is an execution result. Only a user can retract the rule.
  const again = await run('bash', { command: 'cd repo && git push --force origin main' });
  assert.equal(again.decision.kind, 'allow');
  const stats = await counters();
  assert.deepEqual([stats.blockDenied, stats.blockRerouted, stats.blockWrong], [1, 1, 1]);
  const row = env.pctx.state.snapshot().recallOutcomes[file];
  assert.equal(row?.contradicted ?? 0, 0);
  const legacy = { revision: 'r', contradicted: 1, observations: [
    { revision: 'r', kind: 'contradicted', block: 'make archive', sessionId: 'past', seq: 7 },
  ] };
  assert.deepEqual(pendingCounterexamples(legacy, 'r'), []);
  assert.equal(visibleFeedback({ recallOutcomes: { [file]: legacy } }).recallOutcomes[file].contradicted, 0);
});

test('a citation only advises, revoked notes stay hidden and host decisions take priority', async t => {
  const { env, handlers, note, run } = await checksEnv(t);
  const file = await note('Archive', { avoid: ['make archive'] }, { source: 'user-citation' });
  const cited = await run('bash', { command: 'make archive' });
  assert.equal(cited.decision.kind, 'allow');
  assert.ok(cited.notes[0].includes(file));
  await note('Save', { avoid: ['make save'] }, { sessionId: 'private' });
  const exec = { name: 'bash', arguments: { command: 'make save' }, agent: { id: 'session-1' }, callId: 'pending' };
  const ask = { kind: 'ask' };
  assert.equal(await handlers.get('tools/pre-execute')(exec, async () => ask), ask);
  await env.pctx.state.setSessionFlag('private', 'learn', false);
  assert.deepEqual(await run('bash', exec.arguments), { decision: { kind: 'allow' }, notes: [] });
});

test('a failed retry, reroute and recovery are counted separately', async (t) => {
  const { run, note, counters } = await checksEnv(t);
  await note('No force push', { avoid: ['git push --force'] });
  await run('bash', { command: 'npm test' }, { code: 1 });
  assert.equal((await run('bash', { command: 'git push --force' })).decision.kind, 'deny');
  assert.equal((await run('bash', { command: 'git push' })).decision.kind, 'allow');
  await run('bash', { command: 'npm test' });
  assert.equal((await run('bash', { command: 'git push --force' }, { code: 1 })).decision.kind, 'allow');
  const stats = await counters();
  assert.deepEqual([stats.blockRerouted, stats.blockRecovered, stats.blockHeld, stats.blockWrong ?? 0], [1, 1, 1, 0]);
});

test('not_env blocks only the note\'s own command in the excluded environment; unknown environments and notes the user did not write are annotations', async (t) => {
  const { run, note } = await checksEnv(t);
  await note('Restart procedure', { run: ['make restart'], not_env: ['production'] });
  assert.equal((await run('bash', { command: 'make restart --env production' })).decision.kind, 'deny');
  assert.equal((await run('bash', { command: 'make restart --env staging' })).decision.kind, 'allow');
  assert.equal((await run('bash', { command: 'make restart' })).decision.kind, 'allow');
  assert.equal((await run('bash', { command: 'kubectl get pods -n production' })).decision.kind, 'allow');
  await note('Scoped avoid', { avoid: ['make wipe'], env: ['staging'] });
  const unknown = await run('bash', { command: 'make wipe' });
  assert.equal(unknown.decision.kind, 'allow');
  assert.match(unknown.notes[0], /Memory rule:.*avoid `make wipe`.*not known/u);
  assert.equal((await run('bash', { command: 'make wipe --env staging' })).decision.kind, 'deny');
  assert.equal((await run('bash', { command: 'make wipe --env production' })).decision.kind, 'allow');
  await note('Guess', { avoid: ['rm -rf build'] }, { user: false });
  const guess = await run('bash', { command: 'rm -rf build' });
  assert.equal(guess.decision.kind, 'allow');
  assert.match(guess.notes[0], /avoid `rm -rf build`/u);
});

test('at most three blocks a session; later hits are annotated', async (t) => {
  const { run, note } = await checksEnv(t);
  await note('No tools', { avoid: ['danger a', 'danger b', 'danger c', 'danger d'] });
  for (const word of ['a', 'b', 'c']) assert.equal((await run('bash', { command: `danger ${word}` })).decision.kind, 'deny');
  const fourth = await run('bash', { command: 'danger d' });
  assert.equal(fourth.decision.kind, 'allow');
  assert.match(fourth.notes[0], /not blocked: 3 blocks/u);
});

test('a file reminder names the failing check even when the action passed', async (t) => {
  const { env, run, note } = await checksEnv(t);
  const file = await note('Config fix', { edit: ['src/config.js'] }, { user: false });
  const { revision } = await env.pctx.store.readEntry(file);
  await env.pctx.state.recordRecallOutcomeSignal([file], 'failed', 1000, { revision, environment: 'staging',
    evidence: { sessionId: 'failed-run', seq: 4 }, record: {
      action: { command: 'npm run build', exitCode: 0 }, verification: { command: 'npm test', exitCode: 5 },
    } });
  const { notes } = await run('read', { file_path: 'src/config.js' });
  assert.match(notes[0], /npm test exited 5/);
  assert.doesNotMatch(notes[0], /exited 0/);
});

test('reading or editing a file a note names adds one line per note per turn; searching does not', async (t) => {
  const { handlers, run, note } = await checksEnv(t);
  const file = await note('Config trap', { edit: ['src/config.js'], env: ['staging'] }, { user: false });
  assert.equal((await run('grep', { pattern: 'config', path: 'src/config.js' })).notes.length, 0);
  const read = await run('read', { file_path: 'C:/repo/src/config.js' });
  assert.match(read.notes[0], new RegExp(`${file} covers C:/repo/src/config.js \\(Use in: staging\\)`, 'u'));
  assert.equal((await run('edit', { file_path: 'C:/repo/src/config.js', old_string: 'a', new_string: 'b' })).notes.length, 0);
  handlers.get('session/event')({ id: 'session-1' }, { type: 'user/message', seq: 9, data: { role: 'user', source: { kind: 'user' }, content: text('next') } });
  assert.equal((await run('write', { file_path: 'C:/repo/src/config.js', content: 'x' })).notes.length, 1);
});

test('the user\'s proof covers the rule fields: a rule added later, or a record that never hashed them, only annotates', async (t) => {
  const { env, run, note } = await checksEnv(t);
  const file = await note('No force push', { avoid: ['git push --force'] });
  assert.equal((await run('bash', { command: 'git push --force' })).decision.kind, 'deny');
  // The agent adds a rule through an update with no user words: the text is the same, the rules are not.
  await env.pctx.store.updateEntry(file, { use: { avoid: ['git push --force', 'git reset --hard'] } });
  const added = await run('bash', { command: 'git reset --hard' });
  assert.equal(added.decision.kind, 'allow');
  assert.match(added.notes[0], /avoid `git reset --hard`/u);
  await note('Old record', { avoid: ['make nuke'] }, { user: 'text' });
  const old = await run('bash', { command: 'make nuke' });
  assert.equal(old.decision.kind, 'allow');
  assert.match(old.notes[0], /avoid `make nuke`/u);
});

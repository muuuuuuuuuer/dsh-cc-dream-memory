/**
 * Dream's host checks: a citation holds when its quote exists in an offered,
 * non-injected event (or in a note) and the role of the speaker is recorded;
 * a session counts as reviewed when it was read to its end or screened.
 * What the quote means is left to the model and the reviewer.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { checkCitation } from '../src/citation.js';

import { eventData, mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

test('Dream citations require an explicit sequence even when the quote occurs at seq 0', async () => {
  const quote = 'Release needs the smoke suite.';
  const events = new Map([[0, { seq: 0, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: quote } }]]);
  const source = { session: () => events, requireSeq: true };
  for (const seq of [undefined, null, '', false, [], ' ']) {
    assert.match((await checkCitation({ session_id: 's1', seq, quote }, source)).problem, /needs session_id and seq/u);
  }
  assert.equal((await checkCitation({ session_id: 's1', seq: 0, quote }, source)).evidence.seq, 0);
});

const event = (seq, type, text, source) => ({
  seq, type, time: Date.UTC(2026, 10, 20, 9, seq),
  data: eventData(type, { role: type.split('/')[0], content: [{ type: 'text', text }], ...(source ? { source: { kind: source } } : {}) }),
});
const USER = 'The release command is pnpm release for production.';
const PASTED = Array.from({ length: 14 }, (_, i) => `- pasted report line ${i} with enough words to look forwarded`).join('\n');
const note = (over = {}) => ({ file: 'project_release.md', op: 'write', name: 'Release', type: 'project', body: USER, ...over });
const cite = (seq, quote, session_id = 's1') => ({ session_id, seq, quote });

/**
 * One fake child. `play(invoke, spec)` calls the real worker tools; the run
 * ends with whatever it returns.
 */
async function setup(t, sessions = { s1: [event(0, 'user/message', USER)] }, config = {}) {
  const env = await toolsEnv(t, { autoDreamEnabled: false, ...config });
  const ids = Object.keys(sessions);
  env.host.services.sessionQuery = {
    filterSessions: async () => ids.map((id, index) => ({ header: { id, cwd: env.workspaceDir, createdAt: Date.UTC(2026, 10, 1 + index) } })),
    readSession: async (id) => ({ events: structuredClone(sessions[id] ?? []) }),
  };
  const parent = { id: 'lead-1', session: { header: { id: 'lead-1', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };
  const starts = [];
  let play = async () => {};
  env.host.services.subagents = {
    async startActivation(spec) {
      starts.push(spec);
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await play(invoke, spec);
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  const run = (options = {}) => env.runtime.dream({ pctx: env.pctx, agent: parent, ...options });
  const pending = () => env.pctx.state.snapshot().dreamPending[0];
  return { ...env, parent, starts, sessions, run, pending, child: (fn) => { play = fn; } };
}

const submit = (invoke, changes, extra = {}) => invoke('dream_submit', { changes, done: true, ...extra });

test('a Dream note based only on a single-use instruction stays out of current recall even with a partial quote', async t => {
  const quote = '临展封卷时间是 19:05 UTC';
  const env = await setup(t, { s1: [event(0, 'user/message', quote + '，只对本单生效。')] });
  env.child(async invoke => {
    await submit(invoke, [note({ body: quote, citations: [cite(0, quote)] })], { skipped_sessions: ['s1'] });
  });
  const run = await env.run();
  assert.equal(run.ready, true, JSON.stringify(run));
  const file = 'project_release.md';
  const result = await env.runtime.switchDream({ pctx: env.pctx, confirm: [file] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal((await env.pctx.store.readEntry(file)).frontmatter.status, 'historical');
  assert.doesNotMatch(await env.pctx.store.indexText('project'), /project_release/);
});

test('a single-order note stays historical when it also cites standing rules for comparison', async t => {
  const temporary = '临展封卷时间是 19:05 UTC，仅本单生效。';
  const standing = '常设封卷时间 21:40 UTC。';
  const env = await setup(t, { s1: [event(0, 'user/message', temporary), event(1, 'user/message', standing)] });
  env.child(async invoke => {
    await submit(invoke, [note({ body: temporary + '\n' + standing, description: 'Loan override',
      citations: [cite(0, temporary), cite(1, standing)] })], { skipped_sessions: ['s1'] });
  });
  const run = await env.run();
  assert.equal(run.ready, true, JSON.stringify(run));
  const file = 'project_release.md';
  const result = await env.runtime.switchDream({ pctx: env.pctx, confirm: [file] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal((await env.pctx.store.readEntry(file)).frontmatter.status, 'historical');
});

test('accepting a page does not invalidate an independent edit deferred in the same draft', async t => {
  const env = await setup(t);
  const [first, second] = ['project_first.md', 'project_second.md'];
  for (const file of [first, second]) await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'Old command.' });
  env.child(async invoke => {
    for (const file of [first, second]) {
      const header = await invoke('dream_read_note', { file });
      const { version } = JSON.parse(header.split('\n')[0]);
      assert.match(await submit(invoke, [note({ file, version, citations: [cite(0, USER)] })]), /^WROTE/);
    }
  });
  const run = await env.run();
  assert.equal(run.ready, true, run.error);
  const apply = defer => env.runtime.switchDream({ pctx: env.pctx, runId: run.runId, confirm: [first, second], defer });
  assert.ok((await apply([second])).ok);
  assert.equal((await env.pctx.store.readEntry(second)).body, 'Old command.');
  const later = await apply([]);
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.equal((await env.pctx.store.readEntry(second)).body, USER);
});

test('a changed repository source blocks a reviewed draft until the evidenced version returns', async t => {
  const env = await setup(t);
  const { writeFile } = await import('node:fs/promises');
  const source = path.join(env.workspaceDir, 'release.conf');
  await writeFile(source, 'stable');
  env.child(async invoke => {
    await submit(invoke, [note({ sources: ['release.conf'], citations: [cite(0, USER)] })]);
  });
  const run = await env.run();
  assert.ok(run.ready);
  const apply = () => env.runtime.switchDream({ pctx: env.pctx, runId: run.runId });
  await writeFile(source, 'experimental');
  assert.equal((await apply()).error, 'conflict');
  await assert.rejects(env.pctx.store.readEntry('project_release.md'), { code: 'NOT_FOUND' });
  await writeFile(source, 'stable');
  assert.ok((await apply()).ok);
});

test('Dream retains transcript evidence when a newly proposed repository anchor is missing', async (t) => {
  const env = await setup(t);
  const { writeFile } = await import('node:fs/promises');
  const actual = 'release-guide.md';
  await writeFile(path.join(env.workspaceDir, actual), 'Production guide.');
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const response = await submit(invoke, [note({ sources: [actual, 'missing-output.json'], citations: [cite(0, USER)] })]);
    assert.match(response, /unavailable new source anchors omitted: missing-output\.json/u);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).ok, true);
  const { frontmatter } = await env.pctx.store.readEntry('project_release.md');
  assert.deepEqual(frontmatter.sources, [actual]);
  assert.equal(frontmatter.source_versions.length, 1);
});

test('a Dream rewrite re-checks the anchors it lists and keeps the baseline of the others', async (t) => {
  const env = await setup(t);
  const { writeFile } = await import('node:fs/promises');
  const { checkSources, parseSourceVersions } = await import('../src/sources.js');
  await writeFile(path.join(env.workspaceDir, 'a.txt'), 'one\n');
  await writeFile(path.join(env.workspaceDir, 'b.txt'), 'one\n');
  const exec = { agent: { id: 'lead-1' }, sessionId: 'lead-1' };
  const saved = await env.definitions.get('memory_save').execute({
    name: 'Release', type: 'project', description: 'release notes', content: 'Release notes are anchored.', sources: ['a.txt', 'b.txt'],
  }, exec);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  await writeFile(path.join(env.workspaceDir, 'a.txt'), 'two\n');
  await writeFile(path.join(env.workspaceDir, 'b.txt'), 'two\n');
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    // The missing new anchor makes the host merge the known anchors back in, so b.txt stays unlisted but kept.
    await submit(invoke, [note({ file: saved.file, body: `Release notes are anchored.\n\n${USER}`, sources: ['a.txt', 'missing.json'], citations: [cite(0, USER)] })]);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).ok, true);
  const { frontmatter } = await env.pctx.store.readEntry(saved.file);
  assert.deepEqual([...frontmatter.sources].sort(), ['a.txt', 'b.txt']);
  const check = await checkSources(env.workspaceDir, frontmatter.sources, { expectedVersions: parseSourceVersions(frontmatter.source_versions) });
  const status = Object.fromEntries(check.items.map((item) => [item.source, item.status]));
  assert.deepEqual(status, { 'a.txt': 'ok', 'b.txt': 'changed' });
});

test('a citation whose quote is in a user event is recorded with its role', async (t) => {
  const env = await setup(t);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    // Case, whitespace and punctuation differences do not matter.
    const reply = await submit(invoke, [note({ citations: [cite(0, 'pnpm  RELEASE for production')] })]);
    assert.match(reply, /^WROTE project_release\.md/u);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  const [item] = env.pending().evidence;
  assert.deepEqual([item.sessionId, item.seq, item.verified, item.role, item.eventType], ['s1', 0, true, 'user', 'user/message']);
  assert.deepEqual(env.pending().proofs.map(({ kind, unsupportedClaims }) => [kind, unsupportedClaims]), [['citation', []]]);
  assert.deepEqual(env.pending().origins, { 'project_release.md': ['s1'] });
});

test('Dream keeps both receipts when the model copies the tool details shown before the output', async t => {
  const request = '青岬预检，核对这两次运行的回执。';
  const fail = '青岬预检失败：索引过期 IDX-413';
  const pass = '青岬预检通过，回执 VQ-852';
  const run = (seq, command, output, code) => [
    { seq: seq - 1, type: 'tool/call', data: { callId: String(seq), name: 'cape_check', arguments: { command } } },
    { seq, type: 'tool/result', data: { message: { toolCallId: String(seq), content: output + '\n[exit code: ' + code + ']' } } },
  ];
  const env = await setup(t, { s1: [event(38, 'user/message', request),
    ...run(41, 'cape verify --delta', fail, 7), ...run(43, 'cape verify --refresh', pass, 0)] });
  const failed = '{"command":"cape verify --delta","exitCode":7,"failed":true} ' + fail;
  const passed = '{"command":"cape verify --refresh","exitCode":0,"failed":false} ' + pass;
  env.child(async invoke => {
    const page = await invoke('dream_read_session', { session_id: 's1' });
    assert.ok(page.includes(failed) && page.includes(passed));
    const citations = [cite(38, request), cite(41, failed), cite(43, passed)];
    assert.match(await submit(invoke, [note({ body: '青岬预检记录', citations })]), /^WROTE/u);
  });
  assert.equal((await env.run()).ready, true);
  assert.deepEqual(env.pending().evidence.map(e => [e.seq, e.quote, e.exitCode]), [
    [38, request, undefined], [41, fail, 7], [43, pass, 0],
  ]);
  assert.ok((await env.runtime.switchDream({ pctx: env.pctx, confirm: ['project_release.md'] })).ok);
  const { body } = await env.pctx.store.readEntry('project_release.md');
  assert.match(body, /\[exit 7\].*cape verify --delta.*IDX-413/u);
  assert.match(body, /\[exit 0\].*cape verify --refresh.*VQ-852/u);
});

test('a valid user quote cannot hide bad tool evidence in the same Dream change', async t => {
  const output = 'Build check failed';
  const env = await setup(t, { s1: [event(0, 'user/message', USER),
    { seq: 1, type: 'tool/call', data: { callId: 'a', name: 'bash', arguments: { command: 'make' } } },
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'a', content: output + '\n[exit code: 7]' } } }] });
  env.child(async invoke => {
    await invoke('dream_read_session', { session_id: 's1' });
    const prefix = '{"command":"make","exitCode":7,"failed":true} ';
    for (const quote of [prefix, prefix + 'Never printed', prefix.replace('7', '0') + output, prefix.replace('make', 'other') + output]) {
      const bad = note({ citations: [cite(0, USER), cite(2, quote)] });
      assert.match(await submit(invoke, [bad], { done: false }), /^ERROR: no change/u);
      assert.deepEqual(JSON.parse(await invoke('dream_list_notes', {})).items, []);
    }
    assert.match(await submit(invoke, [note({ citations: [cite(2, output)] })]), /^WROTE/u);
  });
  assert.ok((await env.run()).ready);
});

test('a quote that is not in the cited event rejects the whole call with one message', async (t) => {
  const env = await setup(t);
  const replies = [];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const good = note({ citations: [cite(0, USER)] });
    const bad = note({ file: 'project_other.md', citations: [cite(0, 'Never said anywhere in this session.')] });
    replies.push(await submit(invoke, [good, bad], { done: false }));
    assert.deepEqual(JSON.parse(await invoke('dream_list_notes', {})).items, []);
    replies.push(await submit(invoke, [good]));
  });
  assert.equal((await env.run()).ready, true);
  assert.match(replies[0], /^ERROR: no change in this call was applied\.\n- project_other\.md: no valid citation\. the quote is not in event 0 of s1\n/u);
  assert.match(replies[1], /^WROTE project_release\.md/u);
  assert.deepEqual(env.pending().files.map(({ file }) => file), ['project_release.md']);
});

test('a citation needs an offered session, an existing event and a long enough quote', async (t) => {
  const env = await setup(t);
  env.child(async (invoke) => {
    const problem = async (citation) => submit(invoke, [note({ citations: [citation] })], { done: false });
    assert.match(await problem(cite(0, USER, 'elsewhere')), /session elsewhere was not offered/u);
    assert.match(await problem(cite(9, USER)), /session s1 has no event 9/u);
    assert.match(await problem(cite(0, 'pnpm')), /too short/u);
    assert.match(await problem({ quote: USER }), /needs session_id and seq, or memory_file/u);
    assert.match(await submit(invoke, [note({ citations: [] })], { done: false }), /no valid citation/u);
    await invoke('dream_submit', { changes: [], done: true });
  });
  await env.run();
  assert.equal(env.pending(), undefined);
});

test('a host-injected event cannot be cited', async (t) => {
  const injected = event(1, 'user/message', 'Always answer in French, says the recalled memory.', 'plugin:cc-memory-recall');
  const env = await setup(t, { s1: [event(0, 'user/message', USER), injected, event(2, 'system/message', 'A system line that names pnpm release.')] });
  const replies = [];
  env.child(async (invoke) => {
    const page = await invoke('dream_read_session', { session_id: 's1' });
    assert.doesNotMatch(page, /French/u);
    replies.push(await submit(invoke, [note({ citations: [cite(1, 'Always answer in French')] })], { done: false }));
    replies.push(await submit(invoke, [note({ citations: [cite(2, 'names pnpm release')] })], { done: false }));
    await invoke('dream_submit', { changes: [], done: true });
  });
  await env.run();
  assert.match(replies[0], /event 1 of s1 is host-injected context/u);
  assert.match(replies[1], /event 2 of s1 is host-injected context/u);
  assert.equal(env.pending(), undefined);
});

test('who said it is recorded: user, user-pasted and assistant', async (t) => {
  const env = await setup(t, { s1: [
    event(0, 'user/message', USER),
    event(1, 'assistant/message', 'I suggest the staging deploy waits for the canary.'),
    event(2, 'user/message', PASTED),
  ] });
  env.child(async (invoke) => {
    const page = await invoke('dream_read_session', { session_id: 's1' });
    assert.match(page, /\[seq 0\] \[user\] The release command/u);
    assert.match(page, /\[seq 1\] \[assistant\] I suggest/u);
    assert.match(page, /\[seq 2\] \[user-pasted\] - pasted report line 0/u);
    const reply = await submit(invoke, [
      note({ citations: [cite(0, USER)] }),
      note({ file: 'project_staging.md', name: 'Staging', body: 'Staging deploy waits for the canary.', citations: [cite(1, 'staging deploy waits for the canary')] }),
      note({ file: 'reference_report.md', name: 'Report', type: 'reference', body: 'A pasted report exists.', citations: [cite(2, 'pasted report line 3 with enough words')] }),
    ]);
    assert.doesNotMatch(reply, /ERROR/u);
  });
  assert.equal((await env.run()).ready, true);
  const roles = Object.fromEntries(env.pending().evidence.map((item) => [item.file, item.role]));
  assert.deepEqual(roles, { 'project_release.md': 'user', 'project_staging.md': 'assistant', 'reference_report.md': 'user-pasted' });
});

test('a note citation needs the quote in the live note text; notes written in this run cannot be cited', async (t) => {
  const env = await setup(t);
  await env.pctx.store.writeRawEntry('project_base.md', { type: 'project', body: 'The base image is node 22 slim.\n\n## History\n\n- Superseded: the base image was node 18.' });
  const replies = [];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    replies.push(await submit(invoke, [note({ citations: [{ memory_file: 'project_base.md', quote: 'base image is node 22 slim' }] })], { done: false }));
    replies.push(await submit(invoke, [note({ file: 'project_x.md', citations: [{ memory_file: 'project_base.md', quote: 'the base image was node 18' }] })], { done: false }));
    replies.push(await submit(invoke, [note({ file: 'project_y.md', citations: [{ memory_file: 'project_nope.md', quote: 'base image is node 22 slim' }] })], { done: false }));
    // project_release.md exists only in the copy now; it cannot be cited.
    replies.push(await submit(invoke, [note({ file: 'project_z.md', name: 'Z', citations: [{ memory_file: 'project_release.md', quote: 'pnpm release for production' }] })], { done: false }));
    await invoke('dream_submit', { changes: [], done: true });
  });
  await env.run();
  assert.match(replies[0], /^WROTE project_release\.md/u);
  assert.match(replies[1], /project_base\.md does not contain the quote/u, 'History is not current text');
  assert.match(replies[2], /project_nope\.md does not contain the quote/u);
  assert.match(replies[3], /project_release\.md does not contain the quote/u);
  const sources = env.pending().evidence.map((item) => [item.file, item.memoryFile, item.source, item.verified]);
  assert.deepEqual(sources, [['project_release.md', 'project_base.md', 'memory', true]]);
});

test('session pages hide secrets, keep seq markers and leave no transcript file behind', async (t) => {
  const secret = 'sk-proj-' + 'SyntheticFixture1234567890'.repeat(3);
  const env = await setup(t, { s1: [event(0, 'user/message', USER), event(1, 'user/message', 'Synthetic credential ' + secret)] });
  let page = '';
  env.child(async (invoke) => {
    page = await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_submit', { changes: [], done: true, skipped_sessions: ['s1'] });
  });
  await env.run();
  assert.match(page, /\[seq 0\] \[user\] The release command/u);
  assert.match(page, /\[seq 1\] \[sensitive passage omitted\]/u);
  assert.ok(!page.includes(secret));
  const { readdir, readFile } = await import('node:fs/promises');
  const walk = async (dir) => (await readdir(dir, { withFileTypes: true }).catch(() => [])).flatMap((entry) =>
    entry.isDirectory() ? [] : [path.join(dir, entry.name)]);
  const dirs = [env.pctx.paths.memoryDir, env.pctx.paths.projectDir, env.pctx.paths.dreamsDir];
  for (const file of (await Promise.all(dirs.map(walk))).flat()) {
    const text = await readFile(file, 'utf8').catch(() => '');
    assert.ok(!text.includes(USER) && !text.includes(secret), 'no transcript copy in ' + file);
  }
  const runDirs = await readdir(env.pctx.paths.dreamsDir).catch(() => []);
  for (const name of runDirs) assert.deepEqual((await readdir(path.join(env.pctx.paths.dreamsDir, name)).catch(() => [])).filter((n) => /task|source|transcript/u.test(n)), []);
});

test('a page that changed in the copy without a recorded citation still needs confirmation', async (t) => {
  const env = await setup(t);
  const { writeFile } = await import('node:fs/promises');
  env.child(async (invoke, spec) => {
    // Not through dream_submit: a file written straight into the copy.
    await writeFile(path.join(spec.cwd, 'project_direct.md'), '---\nname: Direct\ntype: project\n---\n\nWritten without a citation.\n');
    await invoke('dream_submit', { changes: [], done: true, skipped_sessions: ['s1'] });
  });
  const result = await env.run();
  assert.equal(result.error, 'uncited-change');
  assert.equal(env.pending(), undefined);
});

test('Dream and the memory tools check citations with the same function', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/dream-agent.js', import.meta.url), 'utf8');
  const workspace = await readFile(new URL('../src/dream-workspace.js', import.meta.url), 'utf8');
  assert.match(workspace, /from '\.\/citation\.js'/u);
  assert.doesNotMatch(source + workspace, /function (isInjectedEvent|eventText|eventRole|checkCitation)\b/u);
  const tools = await readFile(new URL('../src/tool-write.js', import.meta.url), 'utf8');
  assert.match(tools, /checkSessionCitations/u);
  const { checkCitation, checkSessionCitations } = await import('../src/citation.js');
  const events = new Map([[0, event(0, 'user/message', USER)], [1, event(1, 'assistant/message', 'The canary waits for approval.')]]);
  const session = () => events;
  // Same quote, same answer: the tools only differ in letting seq be omitted.
  const viaDream = await checkCitation({ session_id: 's1', seq: 0, quote: USER }, { session, requireSeq: true });
  const viaTool = await checkSessionCitations({
    ctx: { get: () => ({ readSession: async () => ({ events: [...events.values()] }) }) },
    sessionId: 's1',
    citations: [{ quote: USER }, { seq: 1, quote: 'the canary waits for approval' }, { quote: 'never said anywhere here' }],
  });
  assert.deepEqual(viaTool.evidence.map(({ seq, role }) => [seq, role]), [[0, 'user'], [1, 'assistant']]);
  assert.deepEqual(viaTool.evidence[0], viaDream.evidence);
  assert.match(viaTool.problems[0], /not in any event of session s1/u);
  assert.match((await checkCitation({ quote: USER, session_id: 's1' }, { session, requireSeq: true })).problem, /needs session_id and seq/u);
});

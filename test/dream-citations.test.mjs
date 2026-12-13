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
import { analyzeClaimSupport, extractValueTokens } from '../src/dream-evidence.js';
import { eventData, mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

test('section pointers are presentation, while nearby counts and values still need evidence', () => {
  const unsupported = after => analyzeClaimSupport({ after, quotes: [{ quote: '用 compose 生成样张。' }] }).unsupportedClaims;
  assert.deepEqual(unsupported('1. 用 `compose` 生成样张，参数按第 1 节选择。'), []);
  assert.deepEqual(extractValueTokens('见第2.3节，重复第 4 步，参数为 999。'), ['999']);
  assert.match(unsupported('按第 1 节选择参数 999。')[0], /999/);
  assert.deepEqual(extractValueTokens('第 3 天使用第 4 节电池。'), ['3', '4']);
});

test('the cited event timestamp supports an observation date and leaves deadlines to the source text', async () => {
  const quote = 'Staging release check returned POLLEN_GATE_READY.';
  const today = '2026-12-02';
  const event = { seq: 1, type: 'tool/result', time: new Date(2026, 11, 2, 12).getTime(),
    data: { message: { role: 'tool', content: [{ type: 'text', text: quote }] } } };
  const { evidence } = await checkCitation({ session_id: 'test', seq: 1, quote }, { session: () => new Map([[1, event]]) });
  assert.deepEqual(extractValueTokens(today), [today]);
  const verify = (after, citation = evidence) => analyzeClaimSupport({ after, quotes: [citation] }).unsupportedClaims;
  const observed = `Staging release check returned POLLEN_GATE_READY, observed: on ${today}.`;
  assert.deepEqual(verify(observed), []);
  assert.deepEqual(verify(`Staging observed result on ${today}: POLLEN_GATE_READY.`), []);
  assert.deepEqual(verify(`- ${today}: the staging release check returned POLLEN_GATE_READY.`), []);
  assert.deepEqual(verify(`On ${today}, after regenerating the staging manifest, the check printed POLLEN_GATE_READY.`), []);
  assert.deepEqual(verify(`Evidence covers staging on ${today}: POLLEN_GATE_READY.`), []);
  assert.match(verify(observed.replace(today, '2026-12-03'))[0], /unsupported|quote does not support/u);
  assert.match(verify(`Staging release deadline is ${today}; release check returned POLLEN_GATE_READY.`)[0], /quote does not support/u);
  assert.match(verify(`- ${today}: staging release deadline. The check returned POLLEN_GATE_READY.`)[0], /quote does not support/u);
  assert.match(verify(observed, { ...evidence, verified: false })[0], /quote does not support/u);
  assert.deepEqual(verify(['```text', quote, '```'].join('\n')), []);
});

test('a cited result carries only its linked command and uses exit codes as exit codes', async () => {
  const quote = 'Staging Pollen manifest is stale: POLLEN_GATE_STALE.';
  const command = 'node ops/check-pollen-manifest.mjs --env staging';
  const events = new Map([
    [0, { seq: 0, type: 'tool/call', data: { name: 'bash', callId: 'other', arguments: { command: 'node ops/unrelated.mjs' } } }],
    [1, { seq: 1, type: 'tool/call', data: { name: 'bash', callId: 'check', arguments: { command } } }],
    [2, { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'check',
      content: [{ type: 'text', text: quote + '\n[exit code: 17]' }] } } }],
  ]);
  const { evidence } = await checkCitation({ session_id: 'test', seq: 2, quote }, { session: () => events });
  assert.equal(evidence.toolCommand, command);
  const unsupported = (after) => analyzeClaimSupport({ after, quotes: [evidence] }).unsupportedClaims;
  assert.deepEqual(unsupported(`Run \`${command}\`. POLLEN_GATE_STALE with non-zero exit (17 observed) means the staging manifest is stale. Repeat step 1.`), []);
  assert.deepEqual(unsupported('Staging returned POLLEN_GATE_STALE and `[exit code: 17]`.'), []);
  assert.deepEqual(unsupported('3. Re-run the exact staging command when POLLEN_GATE_STALE appears.'), []);
  assert.deepEqual(unsupported('When the staging Pollen manifest is stale (POLLEN_GATE_STALE), continue to step 3.'), []);
  // A table row: its index and an exit code beside its own command need no quote; another number does.
  assert.deepEqual(unsupported(`| 1 | \`${command}\` | POLLEN_GATE_STALE | 17 |`), []);
  assert.match(unsupported(`| 1 | \`${command}\` | POLLEN_GATE_STALE | 42 |`)[0], /quote does not support: 42/u);
  // An adverb after "command is" is not the value; the quoted command is.
  assert.deepEqual(unsupported(`On staging POLLEN_GATE_STALE, check that the command is exactly \`${command}\`.`), []);
  assert.deepEqual(unsupported('Staging POLLEN_GATE_STALE came from the fixture, not from the production CLI or API.'), []);
  assert.equal(extractValueTokens('Only on staging/HERON-503.').includes('503'), false);
  assert.ok(extractValueTokens('Ports 3000-3005 are open.').includes('3005'));
  for (const code of ['**17**', '_17_', '`17`']) {
    assert.deepEqual(unsupported(`Staging returned POLLEN_GATE_STALE with exit code ${code}.`), []);
  }
  assert.match(unsupported('Staging POLLEN_GATE_STALE is verified by `node ops/unrelated.mjs`.')[0], /unrelated[.]mjs/u);
  assert.match(unsupported('Staging POLLEN_GATE_STALE means the retention count is 17.')[0], /quote does not support: 17/u);
});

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

test('after done a screening receipt can settle only offered IDs without reopening edits', async t => {
  const env = await setup(t, { s1: [event(0, 'user/message', USER)], s2: [event(0, 'user/message', 'Routine follow-up')] });
  env.child(async invoke => {
    await submit(invoke, [note({ citations: [cite(0, USER)] })]);
    assert.match(await submit(invoke, [note()], { skipped_sessions: ['s1'] }), /already finished/);
    const receipt = await submit(invoke, [], { skipped_sessions: ['s2', 'unknown'] });
    assert.match(receipt, /Reviewed: s2/);
    assert.match(receipt, /ignored: unknown/);
    assert.doesNotMatch(await submit(invoke, [], { skipped_sessions: ['s2'] }), /Reviewed:/);
  });
  const result = await env.run();
  assert.equal(result.sessionsReviewed, 1);
  assert.deepEqual(env.pending().reviewRecords.map(x => x.id), ['s2']);
});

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

test('use fields of a new note are checked like added lines; edited files and event dates back their values', async () => {
  const quote = 'Manifest rebuilt.';
  const events = new Map([
    [1, { seq: 1, type: 'tool/call', data: { name: 'apply_patch', callId: 'p',
      arguments: { input: '*** Begin Patch\n*** Update File: src/foo.js\n@@\n-a\n+b\n*** End Patch' } } }],
    [2, { seq: 2, type: 'tool/result', time: new Date(2026, 11, 2, 12).getTime(),
      data: { message: { toolCallId: 'p', content: [{ type: 'text', text: 'Done. ' + quote }] } } }],
  ]);
  const { evidence } = await checkCitation({ session_id: 'test', seq: 2, quote }, { session: () => events });
  assert.deepEqual(evidence.editedFiles, ['src/foo.js']);
  const review = (input) => analyzeClaimSupport({ quotes: [evidence], ...input });
  const fresh = review({ after: 'Rebuild the manifest.', afterUse: { kind: 'procedure', env: ['staging'], edit: ['./src/foo.js'] } });
  assert.deepEqual(fresh.unsupportedClaims, []);
  assert.equal(fresh.impactKinds.includes('scope-change'), false);
  assert.match(review({ after: 'Rebuild the manifest.', afterUse: { kind: 'procedure', run: ['heron rebuild --force'] } })
    .unsupportedClaims.join(), /heron rebuild --force/u);
  assert.ok(review({ before: 'Rebuild the manifest.', after: 'Rebuild the manifest.', beforeUse: { env: ['staging'] },
    afterUse: { env: ['production'] } }).impactKinds.includes('scope-change'));
  // Literal identifiers in free text use the same Markdown convention as the body.
  const lookup = ['If the build ID is missing, read `reports/latest.json`.'];
  const hint = review({ beforeUse: { env: ['staging'] }, afterUse: { env: ['staging'], lookup } });
  assert.deepEqual(hint.impactKinds, []);
  assert.match(hint.unsupportedClaims.join(), /reports\/latest\.json/u);
  assert.deepEqual(review({ afterUse: { lookup }, quotes: [{ quote: 'The build ID is in reports/latest.json.' }] }).unsupportedClaims, []);
  assert.deepEqual(review({ after: 'The 2026-12-02 run rebuilt the manifest.' }).unsupportedClaims, []);
});

test('dream_read_note shows the use fields and the outcome record a change may cite', async (t) => {
  const env = await setup(t);
  const file = 'project_heron.md';
  await env.pctx.store.writeRawEntry(file, { type: 'project', description: 'Heron staging recovery', body: 'Run the rebuild.',
    use: { kind: 'procedure', env: ['staging'], run: ['heron rebuild --env staging'] } });
  const { revision } = await env.pctx.store.readEntry(file);
  await env.pctx.state.recordRecallOutcomeSignal([file], 'failed', 1000, { revision, receipt: 'r1', environment: 'staging',
    evidence: { sessionId: 's1', seq: 4 }, record: { action: { command: 'heron rebuild --env staging', exitCode: 19 } } });
  let page = '';
  env.child(async (invoke) => {
    page = await invoke('dream_read_note', { file });
  });
  await env.run({ noSessions: true });
  const [header, ...rest] = page.split('\n');
  assert.deepEqual(JSON.parse(header).use, { kind: 'procedure', env: ['staging'], run: ['heron rebuild --env staging'] });
  assert.match(rest.join('\n'), /^Outcome record \(cite a line as \{outcome: "project_heron\.md", quote\}\):\nfailed recalled action or verification in staging \(session s1, seq 4\): ran "heron rebuild --env staging" \(exit 19\)/u);
  assert.match(rest.join('\n'), /---\nRun the rebuild\.$/u);
});

test('claim support ignores formatting and accepts values split across quotes', () => {
  const quotes = [{ quote: 'Staging uses Pine. Production uses Aurora-Prod.' }];
  const format = analyzeClaimSupport({ before: '## Notes\nUse pnpm release.', after: '## Targets\nUse pnpm release.', quotes });
  assert.equal(format.highImpact, false);
  assert.deepEqual(format.unsupportedClaims, []);
  const brace = { quote: 'Wait for tcp:1937 before running webhook tests.' };
  const success = { quote: 'pnpm test:ci-webhook then passed.' };
  const after = 'Wait for `tcp:1937` before running webhook tests. `pnpm test:ci-webhook` then passed.';
  assert.deepEqual(analyzeClaimSupport({ after, quotes: [brace, success] }).unsupportedClaims, []);
});

test('claim checks ignore Markdown and use the bound tool exit status', async () => {
  const quote = 'Aurora staging deploys to Pine. The old publish action was rejected.';
  const item = event(1, 'tool/result', quote + '\n[exit code: 12]');
  const { evidence } = await checkCitation({ session_id: 's1', seq: 1, quote }, {
    session: () => new Map([[1, item]]),
  });
  assert.equal(evidence.exitCode, 12);
  const before = 'Staging deploys to Cherry.';
  const after = '1. Targets: Aurora staging deploys to Pine. The old publish action was rejected (exit 12).';
  assert.deepEqual(analyzeClaimSupport({ before, after, quotes: [evidence] }).unsupportedClaims, []);
  assert.match(analyzeClaimSupport({ before, after: after.replace('exit 12', 'exit 27'), quotes: [evidence] }).unsupportedClaims.join(' '), /exit 27/u);
  assert.match(analyzeClaimSupport({ before, after: after.replace('to Pine', 'to Elm'), quotes: [evidence] }).unsupportedClaims.join(' '), /Elm/u);
  const original = 'Cedar tests wait for tcp:1937 before starting.';
  const reworded = '2. The single-worker fixture is listening. Waiting for tcp:1937 is part of the fix.';
  const quotes = [{ quote: original }];
  assert.deepEqual(analyzeClaimSupport({ after: reworded, quotes }).unsupportedClaims, []);
  assert.match(analyzeClaimSupport({ before: reworded, after: reworded.replace('1937', '1940'), quotes }).unsupportedClaims.join(' '), /1940/u);
});

test('a Dream keeps an independent verified paragraph and holds the unsupported paragraph', async (t) => {
  const staging = 'Staging target is Pine.';
  const production = 'Production uses `npm run prod`.';
  const env = await setup(t, { s1: [event(0, 'user/message', staging), event(1, 'user/message', production)] });
  const file = 'project_release.md';
  await env.pctx.store.writeRawEntry(file, { type: 'project', description: 'Staging target is Cherry.',
    body: 'Staging target is Cherry.\n\n' + production });
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await submit(invoke, [note({ body: staging + '\n\nProduction uses `pnpm run ship-prod`.',
      description: 'New production command ship-prod.', citations: [cite(0, staging), cite(1, production)] })]);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  const [proof] = env.pending().proofs;
  assert.deepEqual(proof.unsupportedClaims, []);
  assert.match(proof.heldClaims.join(' '), /ship-prod/u);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).error, 'evidence-required');
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId, confirm: [file] })).ok, true);
  const entry = await env.pctx.store.readEntry(file);
  assert.ok(entry.body.startsWith(staging + '\n\n' + production));
  assert.doesNotMatch(entry.body, /ship-prod/u);
  assert.doesNotMatch(entry.frontmatter.description, /Cherry|ship-prod/u);
  // The description is derived from the kept text, not left empty.
  assert.equal(entry.frontmatter.description, staging);
  assert.deepEqual(entry.frontmatter.evidence_sessions, ['s1'], 'the held-paragraph rewrite keeps the evidence sessions');
  assert.deepEqual(env.pctx.state.snapshot().dreamProcessedSessions, []);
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

test('a session counts as reviewed when read to its end or screened; the rest stay pending', async (t) => {
  const long = Array.from({ length: 5 }, (_, i) => event(i, 'user/message', `Message number ${i} about the release process.`));
  const env = await setup(t, {
    s1: [event(0, 'user/message', USER)],
    s2: [event(0, 'user/message', 'A one-off request to rewrite a paragraph.')],
    s3: [event(0, 'user/message', 'Another request nobody opened.')],
    s4: long,
    s5: long,
  }, { dreamMaxSessions: 5 });
  let partial;
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    // s4: one message per page; stopped before the end.
    partial = JSON.parse((await invoke('dream_read_session', { session_id: 's4', limit: 1 })).split('\n')[0]);
    // s5: a later start leaves a gap, so reading its tail is not a read of the session.
    assert.equal(JSON.parse((await invoke('dream_read_session', { session_id: 's5', from_seq: 3 })).split('\n')[0]).next_from_seq, null);
    const reply = await submit(invoke, [note({ citations: [cite(0, USER)] })], { skipped_sessions: ['s2', 'not-offered'] });
    assert.match(reply, /Reviewed: s1, s2/u);
    assert.match(reply, /Left for the next run: s3, s4, s5/u);
    assert.match(reply, /Not in the offered sessions, ignored: not-offered/u);
  });
  const result = await env.run();
  assert.equal(partial.next_from_seq, 1);
  assert.equal(result.ready, true, result.error);
  assert.deepEqual([result.sessionsOffered, result.sessionsRead, result.sessionsReviewed, result.sessionsPartial], [5, 3, 2, 2]); // s4 and s5 were opened but not finished
  assert.deepEqual(env.pending().reviewRecords.map(({ id, complete }) => [id, complete]), [['s1', true], ['s2', true]]);
  assert.equal(env.pctx.state.snapshot().dreamRunOutcomes.at(-1).skipReason, 'incomplete-review');
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).ok, true);
  const { counts } = await env.runtime.dreamCoverage(env.pctx);
  assert.deepEqual([counts.done, counts.todo], [2, 3]);
  assert.deepEqual(env.pctx.state.snapshot().dreamProcessedSessions.map(({ id }) => id), ['s1', 's2']);
});

test('a session whose change failed to apply is not settled even when it was read to the end', async (t) => {
  const env = await setup(t, { s1: [event(0, 'user/message', USER)], s2: [event(0, 'user/message', 'The deploy window is Friday.')] });
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await invoke('dream_read_session', { session_id: 's2' });
    await submit(invoke, [
      note({ citations: [cite(0, USER)] }),
      // An edit of a note that does not exist fails after its citation held.
      { file: 'project_missing.md', op: 'edit', old_text: 'x', body: 'y', citations: [cite(0, 'The deploy window is Friday.', 's2')] },
    ]);
  });
  const result = await env.run();
  assert.equal(result.ready, true);
  assert.deepEqual(env.pending().reviewRecords.map(({ id }) => id), ['s1']);
  assert.deepEqual(result.warnings, ['unfinished-writes']);
});

test('done: true does not end the run while a change in it failed, so the child can fix it', async (t) => {
  const env = await setup(t);
  const replies = [];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    replies.push(await submit(invoke, [{ file: 'project_release.md', op: 'edit', old_text: 'x', body: USER, citations: [cite(0, USER)] }]));
    replies.push(await submit(invoke, [note({ citations: [cite(0, USER)] })]));
  });
  const result = await env.run();
  assert.match(String(replies[0]), /Not finished: fix the failed change\(s\) to project_release\.md/);
  assert.doesNotMatch(String(replies[1]), /already finished/);
  assert.equal(result.ready, true);
  assert.ok(!(result.warnings ?? []).includes('unfinished-writes'));
  assert.deepEqual(env.pending().reviewRecords.map(({ id }) => id), ['s1']);
});

test('a note under suspicion brings its source session along, readable from its first event', async (t) => {
  const env = await setup(t, { s0: [event(0, 'user/message', USER), event(1, 'user/message', 'Staging keeps using npm release.')], s1: [event(0, 'user/message', 'Please rename the helper.')] });
  // s0 was reviewed by an earlier run.
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's0' });
    await invoke('dream_submit', { changes: [], done: true, skipped_sessions: ['s0', 's1'] });
  });
  assert.equal((await env.run({ noSessions: false })).skipReason, 'nothing-new');
  assert.deepEqual(env.pctx.state.snapshot().dreamProcessedSessions.map(({ id }) => id), ['s0', 's1']);
  await env.pctx.store.saveEntry({ name: 'Release', type: 'project', description: 'How releases run', content: 'Production uses make release.', source: { via: 'test', sessionId: 's0' } });
  await env.pctx.state.noteCorrected('project_release.md');
  const prompts = [];
  env.child(async (invoke, spec) => {
    prompts.push(spec.prompt[0].text);
    const page = await invoke('dream_read_session', { session_id: 's0' });
    assert.match(page, /\[seq 0\] \[user\] The release command/u, 'a lookback session starts at its first event');
    const reply = await submit(invoke, [{ file: 'project_release.md', op: 'write', body: USER, citations: [cite(0, USER, 's0')] }]);
    assert.match(reply, /^WROTE project_release\.md/u);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  const [prompt] = prompts;
  assert.match(prompt, /Suspect notes[^\n]*\n- project_release\.md: the user corrected it since the last Dream; came from session s0/u);
  assert.match(prompt, /^- s0 \| 2026-11-01 \| 2 events, \d+ chars, 0 failed tool results \| first user message: "The release command[^\n]*already reviewed; offered because project_release\.md came from it$/mu);
  assert.equal(result.sessionsOffered, 0, 'a lookback session is not part of the review');
});

test('deterministic end to end: purpose, index and suspects in the prompt, paged reads, cited write, switch, undo', async (t) => {
  const env = await setup(t, {
    s1: [
      event(0, 'user/message', 'Please deploy the staging build of the docs site.'),
      event(1, 'assistant/message', 'Deploying staging now.'),
      event(2, 'user/message', USER),
    ],
  });
  await env.pctx.store.saveEntry({ name: 'Old release', type: 'project', description: 'Release command', content: 'Production uses make release.' });
  await env.pctx.state.noteCorrected('project_old_release.md');
  const seen = {};
  env.child(async (invoke, spec) => {
    const prompt = spec.prompt[0].text;
    seen.prompt = prompt;
    // Two messages per page: the reader follows next_from_seq to the end.
    const first = await invoke('dream_read_session', { session_id: 's1', limit: 2 });
    const header = JSON.parse(first.split('\n')[0]);
    assert.equal(header.messages, 2);
    const rest = await invoke('dream_read_session', { session_id: 's1', from_seq: header.next_from_seq });
    assert.equal(JSON.parse(rest.split('\n')[0]).next_from_seq, null);
    assert.match(rest, /\[seq 2\] \[user\] The release command/u);
    const listed = JSON.parse(await invoke('dream_list_notes', { query: 'release' }));
    assert.deepEqual(listed.items.map(({ file }) => file), ['project_old_release.md']);
    const { version } = JSON.parse((await invoke('dream_read_note', { file: 'project_old_release.md' })).split('\n')[0]);
    const reply = await submit(invoke, [{
      file: 'project_old_release.md', op: 'edit', version, old_text: 'Production uses make release.', body: 'Production uses pnpm release.',
      citations: [cite(2, 'pnpm release for production')],
    }]);
    assert.match(reply, /^WROTE project_old_release\.md\nReviewed: s1\nCall structured_output with \{"finished":true\}\.$/u);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  const { prompt } = seen;
  assert.match(prompt, /Memory exists so that future sessions act correctly/u);
  assert.match(prompt, /Current index \(MEMORY\.md\):\n[^\n]*project_old_release\.md/u);
  assert.match(prompt, /- project_old_release\.md \(project\): Release command/u);
  assert.match(prompt, /- project_old_release\.md: the user corrected it since the last Dream/u);
  assert.match(prompt, /^- s1 \| 2026-11-01 \| 3 events, \d+ chars, 0 failed tool results \| first user message: "Please deploy the staging build/mu);
  assert.doesNotMatch(prompt, /skip_pages|overview|Task 1 of/u);
  assert.equal(env.starts[0].agentPreset, 'standard');
  const run = await env.runtime.dreamRun(env.pctx, result.runId);
  assert.equal(run.status, 'ready');
  assert.deepEqual(env.pending().reviewRecords.map(({ id, seq, complete }) => [id, seq, complete]), [['s1', 2, true]]);
  // Nothing is live until the human switches; then undo restores the page.
  assert.match((await env.pctx.store.readEntry('project_old_release.md')).body, /make release/u);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId, confirm: ['project_old_release.md'] })).ok, true);
  assert.match((await env.pctx.store.readEntry('project_old_release.md')).body, /^Production uses pnpm release\./u);
  assert.equal((await env.runtime.undoLastDream(env.pctx)).ok, true);
  assert.match((await env.pctx.store.readEntry('project_old_release.md')).body, /make release/u);
  assert.deepEqual(env.pctx.state.snapshot().dreamProcessedSessions, []);
});

test('an invented sentence added to a note cannot be cited to back further changes', async (t) => {
  const env = await setup(t);
  await env.pctx.store.writeRawEntry('project_base.md', { type: 'project', body: 'The base image is node 22 slim.' });
  const invented = 'The deploy key rotates every Monday at noon.';
  const replies = [];
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const { version } = JSON.parse((await invoke('dream_read_note', { file: 'project_base.md' })).split('\n')[0]);
    replies.push(await submit(invoke, [{ file: 'project_base.md', op: 'add', version, body: invented,
      citations: [{ memory_file: 'project_base.md', quote: 'base image is node 22 slim' }] }], { done: false }));
    replies.push(await submit(invoke, [note({ file: 'project_keys.md', name: 'Keys', body: invented,
      citations: [{ memory_file: 'project_base.md', quote: invented }] })], { done: false }));
    await invoke('dream_submit', { changes: [], done: true });
  });
  await env.run();
  assert.match(replies[0], /^WROTE project_base\.md/u);
  assert.match(replies[1], /project_base\.md does not contain the quote/u);
  assert.deepEqual(env.pending().files.map(({ file }) => file), ['project_base.md']);
});

test('a change keeps applying when only some of its citations hold', async (t) => {
  const env = await setup(t);
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    const reply = await submit(invoke, [note({ citations: [cite(0, USER), cite(0, 'Never said anywhere in this session.')] })]);
    assert.match(reply, /^WROTE project_release\.md \(citation not accepted: the quote is not in event 0 of s1\)/u);
  });
  await env.run();
  assert.equal(env.pending().evidence.length, 1);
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
  assert.equal(result.ready, true, result.error);
  assert.deepEqual(env.pending().proofs.map(({ file, kind }) => [file, kind]), [['project_direct.md', 'missing']]);
  const refused = await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId });
  assert.equal(refused.error, 'evidence-required');
  const applied = await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId, confirm: ['project_direct.md'] });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.deepEqual(applied.confirmedWithoutSource, ['project_direct.md']);
});

test('with a cap of one, a suspect note\'s source session gets the slot only when no recent session waits', async (t) => {
  const env = await setup(t, { s0: [event(0, 'user/message', USER)] }, { dreamMaxSessions: 1 });
  env.child(async (invoke) => { await invoke('dream_submit', { changes: [], done: true, skipped_sessions: ['s0'] }); });
  await env.run();
  await env.pctx.store.saveEntry({ name: 'Release', type: 'project', description: 'How releases run', content: 'Production uses make release.', source: { via: 'test', sessionId: 's0' } });
  await env.pctx.state.noteCorrected('project_release.md');
  // No unreviewed session left: s0 is offered for lookup.
  const prompts = [];
  env.child(async (invoke, spec) => { prompts.push(spec.prompt[0].text); await invoke('dream_submit', { changes: [], done: true }); });
  await env.run({ trigger: 'manual' });
  assert.match(prompts[0], /^- s0 \| .*already reviewed; offered because project_release\.md came from it$/mu);
  // A new unreviewed session takes the only slot.
  env.sessions.s1 = [event(0, 'user/message', 'A brand new request about linting.')];
  const query = env.host.services.sessionQuery;
  const filter = query.filterSessions;
  query.filterSessions = async (...a) => [...await filter(...a), { header: { id: 's1', cwd: env.workspaceDir, createdAt: Date.UTC(2026, 11, 1) } }];
  await env.run({ trigger: 'manual' });
  assert.match(prompts[1], /^- s1 \|/mu);
  assert.doesNotMatch(prompts[1], /^- s0 \|/mu);
});

test('a switched page that cites words the user wrote is recorded in the ledger; other roles are not', async (t) => {
  const env = await setup(t, { s1: [
    event(0, 'user/message', USER),
    event(1, 'assistant/message', 'I suggest the staging deploy waits for the canary.'),
  ] });
  env.child(async (invoke) => {
    await invoke('dream_read_session', { session_id: 's1' });
    await submit(invoke, [
      note({ citations: [cite(0, USER)] }),
      note({ file: 'project_staging.md', name: 'Staging', body: 'Staging deploy waits for the canary.', citations: [cite(1, 'staging deploy waits for the canary')] }),
    ]);
  });
  const result = await env.run();
  assert.equal(result.ready, true, result.error);
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId })).ok, true);
  const { readLedger, verifiedPage } = await import('../src/verification-ledger.js');
  const ledger = await readLedger(env.pctx.store);
  assert.deepEqual(Object.keys(ledger.entries), ['project_release.md']);
  assert.equal(ledger.entries['project_release.md'].source, 'user-citation');
  const [entry] = (await env.pctx.store.listEntries()).filter((item) => item.file === 'project_release.md');
  const page = await env.pctx.store.readEntry('project_release.md');
  assert.equal(await verifiedPage({ store: env.pctx.store, entry, body: page.body }), true);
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

test('screening requires delivery of a complete digest or actual session data, including after done', async t => {
  const long = Array.from({ length: 130 }, (_, i) => event(i, 'user/message', 'Release issue ' + i + ' ' + 'details '.repeat(14)));
  const env = await setup(t, { s1: [event(0, 'user/message', USER)], s2: long });
  env.child(async (invoke, spec) => {
    assert.match(spec.prompt[0].text, /s1 \(complete digest/);
    assert.doesNotMatch(spec.prompt[0].text, /s2 \(complete digest/);
    await submit(invoke, [], { skipped_sessions: ['s1', 's2'] });
    await submit(invoke, [], { skipped_sessions: ['s2'] });
  });
  const result = await env.run();
  assert.equal(result.sessionsReviewed, 1);
  assert.equal(result.sessionsRead, 0);
  assert.equal(result.sessionsScreened, 1);
  assert.equal(result.skipReason, 'incomplete-review');
  assert.ok(!env.pctx.state.snapshot().dreamProcessedSessions.some(item => item.id === 's2'));
  const status = await env.runtime.dreamRun(env.pctx, result.runId);
  assert.equal(status.sessionsScreened, 1);
  assert.equal(status.sessionsRead, 0);
});

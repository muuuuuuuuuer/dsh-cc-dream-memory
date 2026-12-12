import assert from 'node:assert/strict';
import { test } from 'node:test';
import { correctionFeedback, executionFeedback, procedureOutcomes, readExposure, recalledEvidence } from '../src/recall-events.js';
import { recallOutcomeWeight, verifyFailedBefore } from '../src/recall-outcomes.js';
import { buildFocus } from '../src/dream-focus.js';
import { attachRecall, rankForQuery } from '../src/recall.js';
import { registerScheduler } from '../src/scheduler.js';
import { toolsEnv } from './v10-helpers.mjs';

const ev = (seq, type, data) => ({ seq, type, data, time: 1796240000000 + seq });
const user = (seq, id, text) => ev(seq, 'user/message', { source: { kind: 'user' }, id, role: 'user', content: [{ type: 'text', text }] });
const call = (seq, id, command) => ev(seq, 'tool/call', { callId: id, name: 'shell', arguments: { command } });
const result = (seq, id, code) => ev(seq, 'tool/result', { message: { toolCallId: id, content: [{ type: 'text', text: '[exit code: ' + code + ']' }] } });
const original = 'heron check --env staging';
const repair = 'heron rebuild --env staging';
const attempted = [user(0, 'first', 'Check the staging release.'), call(1, 'initial', original), result(2, 'initial', 17)];
const note = (file, revision = 'v1', text = 'HERON-503: Run `' + repair + '`.\nVerify with: `' + original + '`', run = [repair]) =>
  recalledEvidence({ item: { file, scope: 'project', revision, frontmatter: { run, verify: [original] } }, text, mode: 'passages' });
const exposure = (selected) => ({ key: 'id:first', opening: [],
  execution: [selected], failure: { seq: 2, afterSeq: 2, callId: 'initial', scope: 1 } });
const file = 'project_heron_release.md';

test('attributes the exact recalled action and verifies recovery with the original check', () => {
  const observed = exposure(note(file));
  const unconnected = [...attempted, call(3, 'retry', original), result(4, 'retry', 17),
    call(5, 'report', 'heron export-report'), result(6, 'report', 0)];
  assert.equal(executionFeedback(unconnected, observed), null);
  const performed = [...attempted, call(3, 'fix', repair), result(4, 'fix', 0)];
  assert.equal(executionFeedback(performed, observed)?.kind, 'executed');
  assert.equal(executionFeedback([...performed, call(5, 'check', original), result(6, 'check', 0)], observed)?.kind, 'helped');
  assert.equal(executionFeedback([...performed, call(5, 'other', 'heron apply-alternative'), result(6, 'other', 0),
    call(7, 'check', original), result(8, 'check', 0)], observed)?.kind, 'executed');
  assert.equal(executionFeedback([...performed, call(5, 'check', original), result(6, 'check', 17),
    call(7, 'report', 'heron export-report'), result(8, 'report', 0)], observed)?.kind, 'failed');
  assert.equal(executionFeedback([...attempted, call(3, 'fix', repair), result(4, 'fix', 9)], observed)?.kind, 'failed');
  assert.equal(executionFeedback([...attempted, call(3, 'fix', repair),
    ev(4, 'tool/result', { message: { toolCallId: 'fix', content: [] } })], observed)?.kind, 'executed');
  assert.equal(executionFeedback([...attempted, call(3, 'fix', repair),
    ev(4, 'tool/result', { toolCallId: 'fix', content: 'Looks good.' })], observed), null);
  assert.equal(executionFeedback([...performed, user(5, 'next', 'New request.')], observed), null);
  assert.equal(executionFeedback(performed, { ...observed, failure: { ...observed.failure, afterSeq: 3 } }), null);
  assert.equal(executionFeedback(performed, exposure(note(file, 'v1', 'Do not run `' + repair + '`.', []))), null);
  const wrongScope = 'heron rebuild --env production';
  assert.equal(executionFeedback([...attempted, call(3, 'other', wrongScope), result(4, 'other', 0)],
    exposure(note(file, 'v1', 'Run `' + wrongScope + '`.', [wrongScope]))), null);
});

test('a remedy of several named edits and commands is one action, checked by the original or the note verify command', () => {
  const editCall = (seq, id, file, name = 'edit') => ev(seq, 'tool/call', { callId: id, name, arguments: { file_path: file, old_string: 'a', new_string: 'b' } });
  const edited = (seq, id, success = true) => ev(seq, 'tool/result', { message: { toolCallId: id, content: [], ...(success ? {} : { isError: true }) } });
  const fix = (frontmatter) => exposure(recalledEvidence({ item: { file, scope: 'project', revision: 'v1', frontmatter },
    text: 'HERON-503: fix the manifest.', mode: 'passages' }));
  const files = fix({ edit: ['src/a.js', './src/b.js'] });
  const check = (seq, code) => [call(seq, 'check', original), result(seq + 1, 'check', code)];
  // Two files edited one after the other, then the original check passes.
  assert.equal(executionFeedback([...attempted, editCall(3, 'e1', 'src/a.js'), edited(4, 'e1'),
    editCall(5, 'e2', 'src\\b.js'), edited(6, 'e2'), ...check(7, 0)], files)?.kind, 'helped');
  // Two edits in parallel: the second one failing is recorded.
  assert.equal(executionFeedback([...attempted, editCall(3, 'e1', 'src/a.js'), editCall(4, 'e2', 'src/b.js'),
    edited(5, 'e1'), edited(6, 'e2', false)], files)?.kind, 'failed');
  // An edit, then the note's command, then its verify check: one remedy.
  const both = fix({ edit: ['src/a.js'], run: [repair], verify: ['heron health --env staging'] });
  assert.equal(executionFeedback([...attempted, editCall(3, 'e1', 'src/a.js'), edited(4, 'e1'),
    call(5, 'fix', repair), result(6, 'fix', 0), call(7, 'health', 'heron health --env staging'), result(8, 'health', 0)], both)?.kind, 'helped');
  assert.equal(executionFeedback([...attempted, editCall(3, 'e1', 'src/a.js'), edited(4, 'e1'),
    call(5, 'health', 'heron health --env staging'), result(6, 'health', 4)], both)?.kind, 'failed');
  // A file the note does not name is other work: no outcome for the note.
  assert.equal(executionFeedback([...attempted, editCall(3, 'e1', 'src/a.js'), edited(4, 'e1'),
    editCall(5, 'e2', 'src/other.js'), edited(6, 'e2'), ...check(7, 0)], files)?.kind, 'executed');
  // A note that writes its command after the tool's name still matches the call.
  assert.equal(executionFeedback([...attempted, call(3, 'fix', repair), result(4, 'fix', 0), ...check(5, 0)],
    fix({ run: ['shell ' + repair] }))?.kind, 'helped');
});

test('attributes a next-turn explicit correction to one note only', () => {
  const notes = [note(file), note('project_cedar.md', 'v1', 'CEDAR-102'), note('project_oak.md', 'v1', 'OAK_CFG_MISSING')];
  const opening = { key: 'id:first', opening: notes };
  const correct = (text, turn = []) => {
    const correction = user(8, 'correction', text);
    return correctionFeedback([...attempted, ...turn, correction], opening, correction);
  };
  assert.equal(correct('Correction: HERON-503 requires a new manifest.')?.file, file);
  assert.equal(correct('Correction: I needed the output in Markdown.'), null);
  assert.equal(correct('Correction: HERON-503 and CEDAR-102 both changed.'), null);
  assert.equal(correct('Correction: HERON-503 requires a new manifest.', [user(7, 'new', 'Check a different fixture.')]), null);
});

test('scheduler persists one receipt and targets only the failed revision for review', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: false, autoExtract: false });
  const session = { id: 'heron-run', header: { id: 'heron-run', cwd: env.workspaceDir } };
  t.after(registerScheduler(env.host, env.runtime));
  await env.pctx.store.writeRawEntry('project_decoy.md', { body: 'Other staging notes', type: 'project' });
  await env.pctx.store.writeRawEntry(file, { body: 'HERON-503 requires `' + repair + '`.', type: 'project' });
  const current = await env.pctx.store.readEntry(file);
  const noteExposure = exposure(note(file, current.revision));
  env.runtime.rememberRecallFeedback(session.id, noteExposure.key, noteExposure);
  const events = [...attempted, call(3, 'fix', repair), result(4, 'fix', 9),
    call(5, 'report', 'heron export-report'), result(6, 'report', 0)];
  env.host.services.sessionQuery = { readSession: async () => ({ events }) };
  const finish = async () => {
    env.host.emit('session/event', session, ev(7, 'turn/end', {}));
    await env.runtime.drain();
  };
  assert.deepEqual((await buildFocus(env.pctx, { onUse: true })).files, []);
  await finish();
  await finish();
  const row = env.pctx.state.snapshot().recallOutcomes[file];
  assert.deepEqual([row.failed, row.helped, row.evidence.seq], [1, 0, 4]);
  assert.equal(env.pctx.state.snapshot().recallOutcomes['project_decoy.md'], undefined);
  const focus = await buildFocus(env.pctx, { onUse: true });
  assert.deepEqual(focus.files, [{ file, reason: 'execution-feedback' }]);
  assert.deepEqual(focus.correctionSessions, [session.id]);
  await env.pctx.store.writeRawEntry(file, { body: 'The documented remediation changed.', type: 'project' });
  const after = await env.pctx.store.readEntry(file);
  assert.notEqual(after.revision, current.revision);
  // An edit outside Dream does not answer the failure: it waits for a finished Dream review.
  const carried = await buildFocus(env.pctx, { onUse: true });
  assert.deepEqual(carried.files, [{ file, reason: 'execution-feedback' }]);
  assert.match(carried.text, /on an earlier version of this note\): after "heron check --env staging" \(exit 17\) failed, ran "heron rebuild --env staging" \(exit 9\)/u);
  await env.pctx.state.markRecallOutcomesReviewed(carried.maintenance);
  assert.deepEqual((await buildFocus(env.pctx, { onUse: true })).files, []);
});

test('one unreviewed failure in an environment turns the note to verify-first there', async (t) => {
  const { runtime, pctx, workspaceDir } = await toolsEnv(t, { recallMode: 'model',
    autoRecallWholeStore: true, autoExtract: false, autoDreamEnabled: false, userMemory: 'project',
  });
  await pctx.store.writeRawEntry(file, { type: 'project', body: 'HERON-503: rebuild the manifest with the repair action.',
    use: { kind: 'procedure', run: [repair], verify: [original] } });
  const recall = async (id, text) => {
    const session = { id, header: { cwd: workspaceDir } };
    let preStep;
    const agentCtx = { on(event, listener) { if (event === 'agent/pre-step') preStep = listener; return () => {}; } };
    t.after(attachRecall({ agent: { id, session }, agentCtx, runtime, config: () => runtime.config }));
    const messages = [{ id: 'u-' + id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }];
    const decision = await preStep({ turn: 1, step: 0, messages }, () => ({ kind: 'enter', messages }));
    return decision.messages[1]?.content[0].text ?? '';
  };
  assert.match(await recall('before', 'Check the staging release.'), /rebuild the manifest/u);
  const { revision } = await pctx.store.readEntry(file);
  await pctx.state.recordRecallOutcomeSignal([file], 'failed', 1000, { revision, receipt: 'r1', environment: 'staging',
    evidence: { sessionId: 's0', seq: 4 }, record: { action: { command: repair, exitCode: 19 } } });
  const staging = await recall('staging', 'Check the staging release.');
  assert.match(staging, /failed in staging: "heron rebuild --env staging" exited 19\. Check that it applies/u);
  assert.doesNotMatch(staging, /rebuild the manifest with/u);
  assert.match(await recall('production', 'Check the production release.'), /rebuild the manifest/u);
  await pctx.state.setSessionFlag('s0', 'learn', false);
  assert.doesNotMatch(await recall('withdrawn', 'Check the staging release.'), /exited 19/);
  await runtime.drain();
});

test('a failed opening verification reaches Dream and changes the next recall, including a guide citing the note', async (t) => {
  const { host, runtime, pctx, workspaceDir } = await toolsEnv(t, { recallMode: 'model',
    autoRecallWholeStore: true, autoExtract: false, autoDreamEnabled: false, userMemory: 'project',
  });
  t.after(registerScheduler(host, runtime));
  const guide = 'wiki_heron.md';
  const fix = 'heron rebuild';
  const check = 'heron check';
  const save = (command) => pctx.store.writeRawEntry(file, { type: 'project', body: 'HERON-503: rebuild the manifest with ' + command,
    use: { kind: 'procedure', run: [command], verify: [check] } });
  await save(fix);
  await pctx.store.writeRawEntry(guide, { type: 'wiki', name: 'Heron', description: 'Heron releases',
    body: 'HERON-503: rebuild the manifest with ' + fix + ' and retry. See [[project_heron_release]].',
    wiki: { category: 'ops', cited: [file] } });
  const recall = async (id, environment = 'staging') => {
    const session = { id, header: { cwd: workspaceDir } };
    let preStep;
    const agentCtx = { on(event, listener) { if (event === 'agent/pre-step') preStep = listener; return () => {}; } };
    t.after(attachRecall({ agent: { id, session }, agentCtx, runtime, config: () => runtime.config }));
    const messages = [user(0, 'first', 'Check the ' + environment + ' release.').data];
    const decision = await preStep({ turn: 1, step: 0, messages }, () => ({ kind: 'enter', messages }));
    return decision.messages.slice(1).map((msg) => msg.content[0].text).join('\n');
  };
  const session = { id: 'first-run', header: { cwd: workspaceDir } };
  assert.match(await recall(session.id), /rebuild the manifest/);
  const events = [attempted[0], call(1, 'fix', fix), result(2, 'fix', 0), call(3, 'check', check), result(4, 'check', 23)];
  host.services.sessionQuery = { readSession: async () => ({ events }) };
  for (let i = 0; i < 2; i++) {
    host.emit('session/event', session, ev(5, 'turn/end', {}));
    await runtime.drain();
  }
  await pctx.state.read();
  const rows = pctx.state.snapshot().recallOutcomes;
  assert.equal(rows[file]?.failed, 1);
  assert.equal(rows[guide], undefined);
  const [observation] = rows[file].observations;
  assert.deepEqual([observation.action.exitCode, observation.verification.exitCode, observation.environment], [0, 23, 'staging']);
  const focus = await buildFocus(pctx, { onUse: true });
  assert.match(focus.text, /then ran the check "heron check" \(exit 23\)/);
  assert.ok(focus.files.some((entry) => entry.file === guide));
  const warning = await recall('after');
  assert.match(warning, /heron check" exited 23/);
  assert.match(warning, /wiki_heron\.md/);
  assert.doesNotMatch(warning, /rebuild the manifest|Run:|exited 0/);
  assert.match(await recall('other-env', 'production'), /rebuild the manifest/);
  await pctx.state.enqueueDreamPending({ dir: workspaceDir, runId: 'repair', maintenance: focus.maintenance });
  await pctx.state.markRecallOutcomesReviewed(focus.maintenance);
  const waiting = await recall('pending');
  assert.match(waiting, /heron check" exited 23/);
  assert.doesNotMatch(waiting, /rebuild the manifest|Run:/);
  // A correction in the other environment also reaches the guide, independently.
  const correction = user(1, 'correction', '更正，production 不再使用 ' + file + ' 里的步骤。');
  host.services.sessionQuery = { readSession: async () => ({ events: [
    user(0, 'first', 'Check the production release.'), correction,
  ] }) };
  host.emit('session/event', { id: 'other-env', header: { cwd: workspaceDir } }, correction);
  await runtime.drain();
  const corrected = await recall('user-correction', 'production');
  assert.match(corrected, /was corrected by the user in production/);
  assert.doesNotMatch(corrected, /rebuild the manifest|Run:|exited 23/);
  await save('heron refresh --env staging');
  const fixed = await recall('corrected');
  assert.match(fixed, /heron refresh/);
  assert.doesNotMatch(fixed, /exited 23|heron rebuild/);
  await runtime.drain();
});

test('a recalled Wiki page passes on the steps of the notes it cites; the outcome goes to the note whose step ran', async (t) => {
  const { runtime, pctx, workspaceDir } = await toolsEnv(t, { recallMode: 'model',
    autoRecallWholeStore: true, autoExtract: false, autoDreamEnabled: false, userMemory: 'project',
  });
  await pctx.store.writeRawEntry(file, { type: 'project', body: 'HERON-503: rebuild the manifest.', use: { kind: 'procedure', run: [repair] } });
  await pctx.store.writeRawEntry('wiki_heron.md', { type: 'wiki', name: 'Heron', description: 'Recovering Heron staging releases',
    body: 'For HERON-503 rebuild the manifest; see [[project_heron_release]].', wiki: { category: 'ops', cited: [file] } });
  const session = { id: 'wiki-session', header: { cwd: workspaceDir } };
  let preStep;
  const agentCtx = { on(event, listener) { if (event === 'agent/pre-step') preStep = listener; return () => {}; } };
  t.after(attachRecall({ agent: { id: session.id, session }, agentCtx, runtime, config: () => runtime.config }));
  const messages = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the staging release.' }] }];
  await preStep({ turn: 1, step: 0, messages }, () => ({ kind: 'enter', messages }));
  // The page is delivered in place of the note it cites, and the note's step is still watched.
  assert.deepEqual(runtime.getLastRecall(session.id).attached, ['wiki_heron.md']);
  const [exposed] = runtime.recallFeedback(session.id, pctx);
  assert.deepEqual(exposed.opening.find((item) => item.file === file)?.commands, [repair]);

  const wiki = recalledEvidence({ item: { file: 'wiki_heron.md', scope: 'project', revision: 'w1' }, text: 'See the note.', mode: 'passages' });
  const fixed = [...attempted, call(3, 'fix', repair), result(4, 'fix', 0), call(5, 'check', original), result(6, 'check', 0)];
  const twoNotes = (...notes) => ({ ...exposure(notes[0]), execution: notes });
  assert.equal(executionFeedback(fixed, twoNotes(wiki, note(file)))?.file, file);
  assert.equal(executionFeedback(fixed, twoNotes(note(file), note('project_other.md'))), null);
  await runtime.drain();
});

test('a unique remedy in opening recall still earns a receipt after the observed failure and recheck', async (t) => {
  const { runtime, host, pctx, workspaceDir } = await toolsEnv(t, { recallMode: 'model',
    autoRecallWholeStore: true, autoExtract: false, autoDreamEnabled: false, userMemory: 'project',
  });
  await pctx.store.writeRawEntry(file, { type: 'project', body: 'HERON-503: Run ' + '`' + repair + '`' + '.',
    use: { kind: 'procedure', env: ['staging'], run: [repair], verify: [original] },
  });
  const session = { id: 'whole-store-session', header: { cwd: workspaceDir } };
  const agent = { id: session.id, session };
  const listeners = new Map();
  const agentCtx = { on(event, listener) { listeners.set(event, listener); return () => {}; } };
  t.after(attachRecall({ agent, agentCtx, runtime, config: () => runtime.config }));
  t.after(registerScheduler(host, runtime));

  const payload = { turn: 1, step: 0, messages: [attempted[0].data] };
  const preStep = (step) => listeners.get('agent/pre-step')({ ...payload, step }, () => ({ kind: 'enter', messages: payload.messages }));
  assert.equal((await preStep(0)).messages.length, 2);
  assert.equal(runtime.recallFeedback(session.id, pctx)[0].opening[0].step, 0);
  const failure = ev(2, 'tool/result', { message: { toolCallId: 'initial', content: [
    { type: 'text', text: 'HERON-503 stale manifest\n[exit code: 17]' },
  ] } });
  for (const event of [attempted[1], failure]) listeners.get('session/event')(session, event);
  assert.equal((await preStep(1)).messages.length, 1);
  assert.equal(runtime.recallFeedback(session.id, pctx)[0].failure.seq, 2);

  const events = [attempted[0], attempted[1], failure, call(3, 'fix', repair), result(4, 'fix', 0),
    call(5, 'verify', original), result(6, 'verify', 0)];
  host.services.sessionQuery = { readSession: async () => ({ events }) };
  host.emit('session/event', session, ev(7, 'turn/end', {}));
  await runtime.drain();
  assert.equal(pctx.state.snapshot().recallOutcomes[file]?.helped, 1);
});

test('feedback excludes earlier failures, stale reads and out-of-scope checks', () => {
  const item = { ok: true, file, scope: 'project', revision: 'v1', body: 'Instructions.',
    frontmatter: { run: [repair], verify: [original], env: ['staging'] } };
  const events = value => [attempted[0], call(1, 'before', repair), result(2, 'before', 7),
    ev(3, 'tool/call', { name: 'memory_read', callId: 'read', arguments: { file } }),
    ev(4, 'tool/result', { message: { toolCallId: 'read', content: [{ type: 'text', text: JSON.stringify(value) }] } }),
    call(5, 'fix', repair), result(6, 'fix', 0), call(7, 'check', original), result(8, 'check', 3)];
  const run = events(item);
  const opened = readExposure(run);
  assert.equal(executionFeedback(run, opened), null);
  assert.equal(procedureOutcomes(run, opened)[0].kind, 'failed');
  for (const verdict of ['stale', 'scope-mismatch', 'reference-only']) {
    assert.equal(readExposure(events({ ...item, applicability: { verdict } })), null);
  }
  const other = events({ ...item, frontmatter: { ...item.frontmatter, env: ['production'] } });
  assert.deepEqual(procedureOutcomes(other, readExposure(other)), []);
});

test('a foreground read earns feedback only for later actions and checks', async t => {
  const { runtime, pctx, workspaceDir, host, definitions } = await toolsEnv(t, { autoExtract: false });
  t.after(registerScheduler(host, runtime));
  await pctx.store.writeRawEntry(file, { type: 'project', body: 'Repair and check.',
    use: { kind: 'procedure', run: [repair], verify: [original] } });
  const session = { id: 'read-task', header: { cwd: workspaceDir } };
  const item = await definitions.get('memory_read').execute({ file }, { sessionId: session.id, agent: { id: 'agent-1' } });
  assert.deepEqual(item.frontmatter.run, [repair]);
  const events = [attempted[0], call(1, 'before', repair), result(2, 'before', 0),
    ev(3, 'tool/call', { name: 'memory_read', callId: 'read', arguments: { file } }),
    ev(4, 'tool/result', { message: { toolCallId: 'read', content: [{ type: 'text', text: JSON.stringify(item) }] } }),
    call(5, 'earlier', original), result(6, 'earlier', 17),
    call(7, 'fix', repair), result(8, 'fix', 0), call(9, 'verify', original), result(10, 'verify', 0), ev(11, 'turn/end', {})];
  host.services.sessionQuery = { readSession: async () => ({ events }) };
  for (const event of events) host.emit('session/event', session, event);
  await runtime.drain();
  const row = pctx.state.snapshot().recallOutcomes[file];
  assert.equal(row?.followed, 1);
  assert.equal(row.helped, 0, 'a passing check alone cannot prove a recovery');
  assert.equal(row.failed, 0);
});

test('independent failure recalls survive the same turn and overlapping opening checks count only once', async (t) => {
  const { host, runtime, pctx, workspaceDir } = await toolsEnv(t, { autoExtract: false, autoDreamEnabled: false });
  t.after(registerScheduler(host, runtime));
  const session = { id: 'two-failures', header: { cwd: workspaceDir } };
  const other = 'project_cedar.md';
  for (const name of [file, other]) await pctx.store.writeRawEntry(name, { type: 'project', body: 'Procedure for ' + name });
  const first = note(file, (await pctx.store.readEntry(file)).revision);
  const second = { ...note(other, (await pctx.store.readEntry(other)).revision, 'CEDAR-102', ['cedar fix']), verify: ['cedar check'] };
  runtime.rememberRecallFeedback(session.id, 'id:first', { ...exposure(first), opening: [first, second] });
  runtime.rememberRecallFeedback(session.id, 'id:first', {
    failure: { seq: 8, afterSeq: 8, callId: 'cedar', scope: 1 }, execution: [second],
  });
  const events = [...attempted, call(3, 'fix', repair), result(4, 'fix', 0), call(5, 'verify', original), result(6, 'verify', 17),
    call(7, 'cedar', 'cedar check'), result(8, 'cedar', 10), call(9, 'fix2', 'cedar fix'), result(10, 'fix2', 0),
    call(11, 'verify2', 'cedar check'), result(12, 'verify2', 12)];
  host.services.sessionQuery = { readSession: async () => ({ events }) };
  host.emit('session/event', session, ev(13, 'turn/end', {}));
  await runtime.drain();
  const rows = pctx.state.snapshot().recallOutcomes;
  for (const name of [file, other]) {
    assert.equal(rows[name]?.failed, 1);
    assert.equal(rows[name].observations.length, 1);
    assert.ok(rows[name].observations[0].baseline);
  }
});

test('verification rejects ambiguous or interrupted work, cross-environment checks and unexecuted commands', () => {
  const opening = { key: 'id:first', opening: [note(file)] };
  const run = [attempted[0], call(1, 'fix', repair), result(2, 'fix', 0)];
  const check = [call(5, 'verify', original), result(6, 'verify', 23)];
  assert.deepEqual(procedureOutcomes([...run, ...check], { ...opening, opening: [note(file), note('project_other.md')] }), []);
  assert.deepEqual(procedureOutcomes([...run, call(3, 'other', 'heron reset'), result(4, 'other', 0), ...check], opening), []);
  assert.deepEqual(procedureOutcomes([...run, user(3, 'next', 'A different task'), ...check], opening), []);
  const elsewhere = call(5, 'verify', original);
  elsewhere.data.arguments.workdir = 'elsewhere';
  assert.deepEqual(procedureOutcomes([...run, elsewhere, check[1]], opening), []);
  const production = 'heron check --env production';
  assert.deepEqual(procedureOutcomes([...run, call(5, 'verify', production), check[1]], {
    ...opening, opening: [{ ...note(file), verify: [production] }],
  }), []);
  const timeout = ev(6, 'tool/result', { message: { toolCallId: 'verify', content: [{ type: 'text', text: '[timed out]' }] } });
  assert.deepEqual(procedureOutcomes([...run, check[0], timeout], opening), []);
  const edited = ev(1, 'tool/call', { callId: 'edit', name: 'edit', arguments: { file_path: 'test/handler.test.js' } });
  assert.deepEqual(procedureOutcomes([run[0], edited, result(2, 'edit', 0), call(3, 'fix', repair), result(4, 'fix', 0), ...check], opening), []);
  const other = 'heron lint';
  const [stillFailed] = procedureOutcomes([...run, ...check, call(7, 'lint', other), result(8, 'lint', 0)], {
    ...opening, opening: [{ ...note(file), verify: [original, other] }],
  });
  assert.equal(stillFailed.record.verification.exitCode, 23);
});

test('verified repeat recoveries break a relevant tie; weak success and stale versions do not', () => {
  const base = { name: 'staging', description: 'HERON-503', modified: '2026-11-30' };
  const newer = { ...base, file: 'project_newer.md', modified: '2026-12-01' };
  const replay = (row, query = 'staging HERON-503') => rankForQuery([
    { ...base, file: 'project_tried.md', outcomeWeight: recallOutcomeWeight(row, 'v1') }, newer,
  ], query)[0].file;
  assert.equal(replay({ revision: 'v1', executed: 3 }), newer.file);
  assert.equal(replay({ revision: 'v0', helped: 3 }), newer.file);
  assert.equal(replay({ revision: 'v1', helped: 2 }), 'project_tried.md');
  assert.equal(replay({ revision: 'v1', helped: 2, failed: 1 }), newer.file);
  assert.equal(replay({ revision: 'v1', helped: 2 }, 'quill'), newer.file);
});

test('Dream receives successes and counterexamples for the same revision and recall keeps the working scope', async (t) => {
  const env = await toolsEnv(t);
  await env.pctx.store.writeRawEntry(file, { type: 'project', body: 'Use the documented workflow.' });
  const { revision } = await env.pctx.store.readEntry(file);
  for (const [kind, environment, sessionId] of [
    ['helped', 'staging', 'staging-first'], ['helped', 'staging', 'staging-second'], ['failed', 'production', 'production-failed'],
  ]) {
    await env.pctx.state.recordRecallOutcomeSignal([file], kind, 100, { revision, environment, evidence: { sessionId, seq: 8 } });
  }
  await env.pctx.state.read();
  const row = env.pctx.state.snapshot().recallOutcomes[file];
  assert.equal(recallOutcomeWeight(row, revision, { query: 'staging release' }), 1);
  assert.equal(recallOutcomeWeight(row, revision, { query: 'production release' }), 0);
  assert.equal(recallOutcomeWeight(row, revision, { query: 'release' }), 0);
  const focus = await buildFocus(env.pctx);
  assert.deepEqual(focus.correctionSessions, ['production-failed', 'staging-first', 'staging-second']);
  assert.match(focus.text, /failed recalled action or verification in production/u);
  assert.match(focus.text, /verified recovery in staging/u);
  assert.match(focus.text, /If the cause is unresolved, preserve the counterexample/u);
});

test('five equal review slots target the five replayed failures without revisiting healthy notes', async (t) => {
  const plain = await toolsEnv(t);
  const ledger = await toolsEnv(t);
  const affected = new Set(Array.from({ length: 5 }, (_, i) => 'project_z_bad_' + i + '.md'));
  const files = [...Array.from({ length: 5 }, (_, i) => 'project_a_good_' + i + '.md'), ...affected];
  for (const env of [plain, ledger]) {
    for (const name of files) await env.pctx.store.writeRawEntry(name, {
      type: 'project', body: affected.has(name) ? 'Use the old manifest builder.' : 'Use the current manifest builder.',
    });
  }
  for (const name of affected) {
    const { revision } = await ledger.pctx.store.readEntry(name);
    const signal = executionFeedback([...attempted, call(3, 'fix', repair), result(4, 'fix', 9)], exposure(note(name, revision)));
    assert.equal(signal.kind, 'failed');
    await ledger.pctx.state.recordRecallOutcomeSignal([name], signal.kind, 1000, {
      revision, receipt: signal.receipt, evidence: { sessionId: name, seq: signal.seq },
    });
  }
  const review = async (env) => {
    const examined = [];
    for (let slot = 0; slot < 5; slot += 1) {
      const { files: focused, maintenance } = await buildFocus(env.pctx, { onUse: true });
      const selected = focused.find(({ file }) => !examined.includes(file))?.file ?? files.find((name) => !examined.includes(name));
      examined.push(selected);
      // A finished Dream review marks the outcome evidence it was given.
      await env.pctx.state.markRecallOutcomesReviewed(maintenance.filter(({ file }) => file === selected));
      // The same deterministic reviewer sees the fixture's current answer for whichever note got the slot.
      if (affected.has(selected)) await env.pctx.store.writeRawEntry(selected, {
        type: 'project', body: 'Use the current manifest builder.',
      });
    }
    const recovered = await Promise.all([...affected].map(async (name) => (await env.pctx.store.readEntry(name)).body));
    return { examined, repaired: recovered.filter((body) => body.includes('current')).length };
  };
  assert.deepEqual(await review(plain), { examined: files.slice(0, 5), repaired: 0 });
  assert.deepEqual(await review(ledger), { examined: [...affected], repaired: 5 });
  assert.deepEqual((await buildFocus(ledger.pctx, { onUse: true })).files, []);
});

test('green after an unlisted test or fixture edit is not a verified recovery; the original check going green is "recovered"', () => {
  const editCall = (seq, id, file) => ev(seq, 'tool/call', { callId: id, name: 'edit', arguments: { file_path: file, old_string: 'a', new_string: 'b' } });
  const edited = (seq, id) => ev(seq, 'tool/result', { message: { toolCallId: id, content: [] } });
  const observed = exposure(note(file));
  const fixed = [...attempted, call(3, 'fix', repair), result(4, 'fix', 0)];
  const green = executionFeedback([...fixed, call(5, 'check', original), result(6, 'check', 0)], observed);
  assert.deepEqual([green.kind, green.recovered], ['helped', true]);
  const viaVerify = note(file, 'v1', 'Run `' + repair + '`.', [repair]);
  viaVerify.verify = ['heron health --env staging'];
  const health = executionFeedback([...fixed, call(5, 'h', 'heron health --env staging'), result(6, 'h', 0)], exposure(viaVerify));
  assert.deepEqual([health.kind, health.recovered], ['helped', false]);
  for (const edit of ['test/heron.test.js', 'src/__snapshots__/a.snap', 'fixtures/staging.json']) {
    const touched = [...attempted, editCall(3, 't', edit), edited(4, 't'), call(5, 'fix', repair), result(6, 'fix', 0),
      call(7, 'check', original), result(8, 'check', 0)];
    assert.equal(executionFeedback(touched, observed)?.kind, 'executed', edit);
  }
  // The note named that file in `edit` before the session: the edit is the remedy itself.
  const named = exposure(recalledEvidence({ item: { file, scope: 'project', revision: 'v1', frontmatter: { edit: ['test/heron.test.js'] } },
    text: 'HERON-503: fix the test.', mode: 'passages' }));
  assert.equal(executionFeedback([...attempted, editCall(3, 't', 'test/heron.test.js'), edited(4, 't'), call(5, 'check', original), result(6, 'check', 0)], named)?.kind, 'helped');
});

test('followed and passed: a run command, then the verify command as written with exit 0, needs no earlier failure', () => {
  const verify = 'heron health --env staging';
  const opening = { key: 'id:first', opening: [{ ...recalledEvidence({ item: { file, scope: 'project', revision: 'v1', frontmatter: { run: [repair], verify: [verify] } },
    text: 'HERON-503: rebuild.', mode: 'passages' }), step: 1 }] };
  const first = user(0, 'first', 'Rebuild staging.');
  const ran = [first, call(1, 'fix', repair), result(2, 'fix', 0)];
  const [signal] = procedureOutcomes([...ran, call(3, 'h', verify), result(4, 'h', 0)], opening);
  assert.deepEqual([signal.kind, signal.file, signal.afterFailure, signal.verifyCommand], ['followed', file, false, verify]);
  assert.deepEqual(procedureOutcomes([...ran, call(3, 'h', verify + ' --quick'), result(4, 'h', 0)], opening), [], 'verify runs exactly as written');
  assert.equal(procedureOutcomes([...ran, call(3, 'h', verify), result(4, 'h', 2)], opening)[0].kind, 'failed');
  assert.deepEqual(procedureOutcomes([first, call(1, 'h', verify), result(2, 'h', 0)], opening), [], 'the note was not followed first');
  assert.deepEqual(procedureOutcomes([first, call(1, 'fix', repair), result(2, 'fix', 3), call(3, 'h', verify), result(4, 'h', 0)], opening), []);
  const [failedFirst] = procedureOutcomes([...ran, call(3, 'h', verify), result(4, 'h', 2), call(5, 'h2', verify), result(6, 'h2', 0)], opening);
  assert.equal(failedFirst.kind, 'followed');
  assert.equal(failedFirst.afterFailure, true);
  const row = { revision: 'v1', observations: [{ kind: 'failed', revision: 'v1', environment: 'staging', verification: { command: verify, exitCode: 2 } }] };
  assert.equal(verifyFailedBefore(row, 'cd app && ' + verify, 'v1', 'staging'), true);
  assert.equal(verifyFailedBefore({ revision: 'v1', observations: [] }, verify, 'v1', 'staging'), false);
  assert.equal(verifyFailedBefore(row, verify, 'v2', 'staging'), false);
  assert.equal(verifyFailedBefore(row, verify, 'v1', 'production'), false);
});

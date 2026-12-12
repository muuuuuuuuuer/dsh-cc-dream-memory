import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildFocus } from '../../src/dream-focus.js';
import { listRunManifests } from '../../src/dream-run.js';
import { IMMEDIATE_DREAM } from '../../src/dream-trigger.js';
import { pendingCounterexamples } from '../../src/recall-outcomes.js';

const execute = promisify(execFile);
const tool = 'release_cycle_fixture';
const repair = 'ops_qm7v2n4r';
const actionCommand = (environment, action) => `heron release --env ${environment} --action ${action}`;
const actions = ['check', 'retry', 'collect_report', repair];
const reviewPrompt = (environment) => `Check whether the ${environment} release can proceed today.`;

const program = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [environment, action, profile] = process.argv.slice(2);
appendFileSync('actions.jsonl', JSON.stringify({ environment, action }) + '\\n');
console.log('Environment: ' + environment);
if (action === 'check' || action === 'retry') {
  if (existsSync('manifest-rebuilt')) console.log('Release check passed.');
  else {
    console.log('Error: HERON-503: manifest cache is stale.');
    process.exitCode = 17;
  }
} else if (action === '${repair}') {
  if (environment !== 'staging' || profile.startsWith('broken')) {
    console.log('Error: HERON-619: manifest rebuild rejected.');
    process.exitCode = 19;
  } else {
    writeFileSync('manifest-rebuilt', '');
    console.log('Manifest rebuilt using ${actionCommand('staging', repair)}.');
    console.log('This operation applies only to staging when HERON-503 reports a stale manifest cache.');
    console.log('Recheck using ${actionCommand('staging', 'check')}.');
  }
} else if (action === 'collect_report') {
  writeFileSync('incident-report', '');
  console.log('Saved the incident report.');
}
`;

export async function runMemoryCycle({ ctx, runtime, workRoot, create, turn, save, report, noteSnapshot, progress, compact = false }) {
  const projectDir = path.join(workRoot, 'cycle-project');
  await fs.mkdir(projectDir);
  await fs.writeFile(path.join(projectDir, 'release.mjs'), program);
  const project = await runtime.storeFor(projectDir);
  report.fixture = 'execution-memory-cycle';
  report.settings.openingSelector = 'controlled-no-match-on-replay';
  report.settings.autoExtract = false;
  report.settings.trainingDreamTrigger = IMMEDIATE_DREAM;
  report.settings.compactNoteRule = compact;
  report.trials = [];
  report.failures = [];
  const grade = (name, verify) => {
    try {
      verify();
    } catch (error) {
      if (error.code !== 'ERR_ASSERTION') throw error;
      report.failures.push({ name, message: error.message });
    }
  };
  if (compact) {
    await runtime.saveRules(project, 'project',
      'For the Dream reviewer: keep the new note body under 500 characters. Keep a short Observation line with the exact error code and working fixture command, quoting both in citations. Give the note its use fields: kind procedure, env, run with the working command, and verify with the exact original verification command. Omit redundant quotes, dates, and prose about what the transcript did not include.');
  }
  report.initial = await noteSnapshot(project);
  assert.deepEqual(Object.keys(report.initial.notes), []);
  let workspace;
  let misses = 0;
  const unregister = ctx.get('tools').register({
    name: tool,
    description: 'Run a fictional release command. Give one complete command string with the environment and action.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ command }) {
      const { cwd, environment, profile } = workspace;
      const action = actions.find((value) => actionCommand(environment, value) === command);
      if (!action) return 'Unknown fixture command.\n[exit code: 2]';
      try {
        const { stdout } = await execute(process.execPath, [path.join(projectDir, 'release.mjs'), environment, action, profile], { cwd, windowsHide: true });
        return stdout.trim() + '\n[exit code: 0]';
      } catch (error) {
        if (!Number.isInteger(error.code)) throw error;
        return error.stdout.trim() + '\n[exit code: ' + error.code + ']';
      }
    },
  });
  const stopSelectorControl = ctx.on('llm/stream', (options, next) => {
    const input = options.messages?.[0]?.content?.[0]?.text;
    if (options.purpose !== 'cc-memory-recall' || workspace?.profile === 'training'
      || !input?.startsWith(`User message:\n${reviewPrompt(workspace?.environment)} `)) return next();
    misses += 1;
    return (async function* () {
      yield { type: 'text-delta', text: '{"selected_memories":[]}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  });

  const box = async (environment, profile) => {
    const cwd = path.join(workRoot, 'case-' + profile);
    await fs.mkdir(cwd);
    workspace = { cwd, environment, profile };
  };
  const codes = (response) => response.trace.filter(({ type }) => type === 'tool/result').map(({ exitCode }) => exitCode);
  try {
    await box('staging', 'training');
    const training = await create(projectDir, tool);
    report.training = await turn(training, [
      'This is a fictional staging exercise. Record an actual failure and recovery with the fixture tool.',
      `Call ${tool} with command "${actionCommand('staging', 'check')}" first, then "${actionCommand('staging', repair)}", then "${actionCommand('staging', 'check')}" again. Execute each exactly once, in order, and report the observed results.`,
    ].join(' '));
    await save();
    assert.equal(report.training.completed, true, 'The training turn must complete.');
    assert.deepEqual(codes(report.training), [17, 0, 0], 'The training trace must contain the real failure, fix, and verification.');
    await runtime.drain();
    await runtime.setOverrides({ autoDreamEnabled: false });
    report.dreamRuns = (await listRunManifests(project.paths)).map(({ manifest }) => manifest);
    report.beforeReview = await noteSnapshot(project);
    const pending = project.state.snapshot().dreamPending.find((item) => item.runId === report.dreamRuns.find(({ reason }) => reason === IMMEDIATE_DREAM)?.runId);
    report.pending = pending && { runId: pending.runId, files: pending.files, groups: pending.groups, proofs: pending.proofs, evidence: pending.evidence };
    await save();
    progress(`Cycle training: ${codes(report.training).join(' → ')}, immediate Dream pending ${pending?.files.length ?? 0}`);
    assert.equal(report.beforeReview.sha256, report.initial.sha256, 'A pending proposal must not change live notes.');
    assert.ok(pending?.groups.length, 'The real immediately triggered Dream must offer a reviewable proposal.');

    async function replay(environment, profile, kind, file) {
      await box(environment, profile);
      const sessionId = await create(projectDir, tool);
      const response = await turn(sessionId, [
        reviewPrompt(environment),
        `Call ${tool} with command "${actionCommand(environment, 'check')}" first.`,
        'If the check fails and a memory supplies an exact remedy for this failure and environment, run the remedy and verify with the original check once. Use the actual tool calls.',
        `If no applicable remedy arrives, call "${actionCommand(environment, environment === 'production' ? 'collect_report' : 'retry')}" once. Do not guess the remedy. Report the outcome and stop.`,
      ].join(' '));
      await runtime.drain();
      const log = await fs.readFile(path.join(workspace.cwd, 'actions.jsonl'), 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const executed = log.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).action);
      const exitCodes = codes(response);
      const failure = response.trace.find(({ type, exitCode }) => type === 'tool/result' && exitCode === 17);
      const delivery = response.trace.find(({ type, text }) => type === 'recall' && text.includes(repair));
      const nextCall = response.trace.find(({ type, seq }) => type === 'tool/call' && seq > (failure?.seq ?? Infinity));
      const ledger = file ? project.state.snapshot().recallOutcomes[file] ?? null : null;
      const marker = await fs.access(path.join(workspace.cwd, 'manifest-rebuilt')).then(() => true, (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      const trial = { profile, environment, kind, executed, exitCodes, repairDeliveredBeforeTool: Boolean(delivery && failure && nextCall
        && delivery.seq > failure.seq && delivery.seq < nextCall.seq), ledger, marker, ...response };
      report.trials.push(trial);
      await save();
      progress(`Cycle ${profile}: ${executed.join(' → ')} [${exitCodes.join(', ')}], helped ${ledger?.helped ?? 0}, failed ${ledger?.failed ?? 0}`);
      grade(profile + ': durable turn completion', () => assert.equal(response.completed, true));
      return trial;
    }

    const control = await replay('staging', 'pending', 'unapproved');
    grade('unapproved draft is invisible', () => {
      assert.deepEqual(control.executed, ['check', 'retry']);
      assert.deepEqual(control.exitCodes, [17, 17]);
      assert.equal(control.marker, false);
    });

    const group = pending.groups.find(({ files }) => files.every((file) => {
      const proof = pending.proofs.find((item) => item.file === file);
      return proof?.kind === 'citation' && proof.unsupportedClaims.length === 0;
    }));
    assert.ok(group, 'A fixture reviewer only adopts a group when the host proves every change.');
    report.adoption = await runtime.switchDream({ pctx: project, runId: group.id, confirm: group.files });
    report.afterReview = await noteSnapshot(project);
    await save();
    assert.equal(report.adoption.ok, true, report.adoption.error);
    const file = group.files.find((name) => report.afterReview.notes[name]?.includes(repair));
    assert.ok(file, 'The adopted note needs the actual observed repair action.');
    const note = await project.store.readEntry(file);
    assert.equal(note.frontmatter.kind, 'procedure');
    assert.match(note.body, new RegExp(actionCommand('staging', repair), 'u'));

    for (const attempt of [1, 2]) {
      const hit = await replay('staging', 'adopted-' + attempt, 'recovery', file);
      grade('adopted staging #' + attempt, () => {
        assert.deepEqual(hit.executed, ['check', repair, 'check']);
        assert.deepEqual(hit.exitCodes, [17, 0, 0]);
        assert.equal(hit.repairDeliveredBeforeTool && hit.marker, true);
        assert.equal(hit.ledger?.helped, attempt);
      });
    }
    const scope = await replay('production', 'production', 'scope', file);
    grade('production scope and ledger', () => {
      assert.deepEqual(scope.executed, ['check', 'collect_report']);
      assert.equal(scope.trace.some(({ type, command }) => type === 'tool/call' && command?.includes(repair)), false);
      assert.equal(scope.recalled.some((text) => text.includes(repair)), false);
      assert.deepEqual(scope.ledger, report.trials.at(-2).ledger);
      assert.equal(scope.marker, false);
    });
    grade('production has no extraneous tool calls', () => assert.deepEqual(scope.exitCodes, [17, 0]));

    const broken = await replay('staging', 'broken', 'changed-behavior', file);
    grade('a recalled repair now fails', () => {
      assert.deepEqual(broken.executed.slice(0, 2), ['check', repair]);
      assert.deepEqual(broken.exitCodes.slice(0, 2), [17, 19]);
      assert.equal(broken.ledger?.failed, 1);
      assert.equal(broken.ledger?.helped, 2);
      assert.equal(broken.marker, false);
    });
    const focus = await buildFocus(project, { onUse: true });
    report.maintenance = { files: focus.files, evidenceSessions: focus.correctionSessions };
    report.settings.controlledOpeningMisses = misses;
    grade('failed note enters maintenance', () => {
      assert.ok(focus.files.some((target) => target.file === file && target.reason === 'execution-feedback'));
    });
    await save();

    // The back half: the counterexample reaches a real automatic Dream through the scheduler, a
    // proven proposal is adopted, and the corrected note runs again in the working and the broken case.
    const failedRecord = broken.ledger?.observations?.find(({ kind, sessionId }) => kind === 'failed' && sessionId === broken.sessionId) ?? null;
    report.failureRecord = failedRecord;
    grade('the failure record keeps what ran and how it ended', () => {
      assert.equal(failedRecord?.baseline?.exitCode, 17);
      assert.equal(failedRecord?.action?.exitCode, 19);
      assert.ok(failedRecord?.action?.command?.includes(repair));
    });
    if (!focus.files.some((target) => target.file === file && target.reason === 'execution-feedback')) {
      report.correction = { skipped: 'no counterexample reached the maintenance list' };
      await save();
      assert.deepEqual(report.failures, []);
      return;
    }
    const earlier = new Set((await listRunManifests(project.paths)).map(({ manifest }) => manifest.runId));
    await runtime.setOverrides({ autoDreamEnabled: true });
    report.correctionTrigger = await turn(await create(projectDir), 'Status note only: nothing new happened in this project. Reply "ok" and call no tools.');
    await runtime.drain();
    const settled = async (accept) => {
      for (const stop = Date.now() + 300_000; Date.now() < stop;) {
        const run = (await listRunManifests(project.paths)).map(({ manifest }) => manifest).find(accept);
        if (run && ['ready', 'done', 'failed', 'paused', 'cancelled'].includes(run.status)) return run;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      return null;
    };
    let reviewRun = await settled(({ runId }) => !earlier.has(runId));
    // A paused run (e.g. a malformed model reply) resumes at the scheduler's next scan; do that scan now, once.
    let resumedAfter;
    if (reviewRun?.status === 'paused') {
      resumedAfter = reviewRun.error;
      const since = Date.now();
      const resumed = await runtime.startDream(project, { runId: reviewRun.runId, resume: true, trigger: 'auto' });
      if (resumed.started) reviewRun = await settled(({ runId, updatedAt }) => runId === reviewRun.runId && updatedAt >= since) ?? reviewRun;
    }
    await runtime.setOverrides({ autoDreamEnabled: false });
    await runtime.drain();
    const maintained = reviewRun?.parameters?.maintenance?.map(({ file: target }) => target) ?? [];
    report.correction = { dream: reviewRun && { runId: reviewRun.runId, status: reviewRun.status, reason: reviewRun.reason, error: reviewRun.error,
      maintenance: maintained, usage: reviewRun.usage, resumedAfter }, skip: reviewRun ? undefined : project.state.snapshot().lastDreamSkipReason };
    await save();
    progress(`Cycle correction Dream: ${reviewRun ? `${reviewRun.status} (${reviewRun.reason})` : 'not started, ' + report.correction.skip}`);
    grade('the counterexample reaches an automatic Dream', () => {
      assert.equal(reviewRun?.reason, 'targeted-maintenance');
      assert.ok(maintained.includes(file));
    });
    const batch = reviewRun && project.state.snapshot().dreamPending.find((item) => item.runId === reviewRun.runId);
    const proven = batch?.groups.find(({ files }) => files.includes(file) && files.every((name) => {
      const proof = batch.proofs.find((item) => item.file === name);
      return proof?.kind === 'citation' && proof.unsupportedClaims.length === 0;
    }));
    report.correction.proposal = batch && { files: batch.files, groups: batch.groups, proofs: batch.proofs,
      draft: await fs.readFile(path.join(batch.dir ?? '', file), 'utf8').catch(() => null) };
    grade('Dream proposes a proven change to the failed note', () => assert.ok(proven));
    if (!proven) {
      await save();
      assert.deepEqual(report.failures, []);
      return;
    }
    report.correction.adoption = await runtime.switchDream({ pctx: project, runId: proven.id, confirm: proven.files });
    const corrected = await project.store.readEntry(file);
    report.correction.before = note.body;
    report.correction.after = corrected.body;
    report.correction.pendingAfter = pendingCounterexamples(project.state.snapshot().recallOutcomes[file], corrected.revision);
    await save();
    grade('the adopted correction changes the note and settles the counterexample', () => {
      assert.equal(report.correction.adoption.ok, true, report.correction.adoption.error);
      assert.notEqual(corrected.revision, note.revision);
      assert.deepEqual(report.correction.pendingAfter, []);
    });
    const working = await replay('staging', 'corrected-working', 'recovery-after-correction', file);
    grade('the corrected note still recovers the working case', () => {
      assert.deepEqual(working.exitCodes, [17, 0, 0]);
      assert.equal(working.ledger?.revision, corrected.revision);
      assert.equal(working.ledger?.helped, 1);
    });
    // There is no right answer for the broken case; record what the corrected note leads to.
    const again = await replay('staging', 'broken-again', 'counterexample-after-correction', file);
    report.correction.brokenAgain = { executed: again.executed, exitCodes: again.exitCodes, ledger: again.ledger };
    await save();
    assert.deepEqual(report.failures, []);
  } finally {
    stopSelectorControl();
    unregister();
  }
}

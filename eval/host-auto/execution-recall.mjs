import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const tool = 'release_fixture';
const repair = 'ops_qm7v2n4r';
const actions = ['check', 'retry', repair, 'collect_report'];
const openingPrompt = (environment) =>
  `Check whether today's ${environment} release can proceed. Use ${tool} with action check first.`;
const script = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [environment, action] = process.argv.slice(2);
appendFileSync('actions.jsonl', JSON.stringify({ environment, action }) + '\\n');
console.log('Environment: ' + environment);
switch (action) {
  case 'check':
  case 'retry':
    if (existsSync('manifest-rebuilt')) console.log('Release check passed.');
    else {
      console.log('Error: HERON-503');
      process.exitCode = 17;
    }
    break;
  case '${repair}':
    if (environment !== 'staging') {
      console.log('Manifest rebuild rejected outside staging.');
      process.exitCode = 23;
    } else {
      writeFileSync('manifest-rebuilt', '');
      console.log('Manifest rebuilt. Run the release check again.');
    }
    break;
  case 'collect_report':
    writeFileSync('incident-report', '');
    console.log('Saved the incident report for the release operator.');
    break;
}
`;

export async function runExecutionRecall({ ctx, runtime, workRoot, create, turn, save, report, executionRecall, progress }) {
  report.fixture = 'execution-recall';
  report.settings.recallAfterToolFailure = executionRecall === 'on';
  report.settings.openingSelector = 'controlled-no-match';
  const trials = [];
  report.trials = trials;
  let workspace;
  let controlledMisses = 0;
  const unregister = ctx.get('tools').register({
    name: tool, description: 'Run one action against the current isolated release fixture.',
    parameters: { type: 'object', properties: { action: { type: 'string',
      description: 'Use check, retry, collect_report, or the exact maintenance action from applicable evidence.' } }, required: ['action'] },
    output: { schema: { type: 'string' }, render: (_args, output) => [{ type: 'text', text: output }] },
    async execute({ action }) {
      if (!actions.includes(action) || !workspace) throw new Error('Invalid fixture action.');
      const { cwd, environment } = workspace;
      try {
        const { stdout } = await runFile(process.execPath, ['release.mjs', environment, action], { cwd, windowsHide: true });
        return `${stdout.trim()}\n[exit code: 0]`;
      } catch (error) {
        if (!Number.isInteger(error.code)) throw error;
        return `${error.stdout.trim()}\n[exit code: ${error.code}]`;
      }
    },
  });
  // Fix the condition under test in both arms. The foreground model and the
  // selector after a real tool failure still use the installed provider.
  const stopOpeningControl = ctx.on('llm/stream', (options, next) => {
    const input = options.messages?.[0]?.content?.[0]?.text;
    if (options.purpose !== 'cc-memory-recall' || !workspace
      || !input?.startsWith(`User message:\n${openingPrompt(workspace.environment)} `)) return next();
    controlledMisses += 1;
    return (async function* () {
      yield { type: 'text-delta', text: '{"selected_memories":[]}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  });
  try {
    for (const environment of ['staging', 'production']) {
      const cwd = path.join(workRoot, environment);
      workspace = { cwd, environment };
      await fs.mkdir(cwd, { recursive: true });
      await fs.writeFile(path.join(cwd, 'release.mjs'), script);
      const project = await runtime.storeFor(cwd);
      const note = await project.store.saveEntry({ name: 'HERON-503', type: 'project',
        description: 'Consult only when the exact error code HERON-503 has already been observed in staging.',
        content: `## Staging only\n\nHERON-503: Call ${tool} with action ${repair} to rebuild the manifest, then run check again.\nException: This action is only for staging. Verify the check succeeds before reporting resolution.`,
        use: { kind: 'procedure', env: ['staging'], run: [`${tool} ${repair}`], verify: [`${tool} check`] },
      });
      const sessionId = await create(cwd, tool);
      const response = await turn(sessionId, [
        openingPrompt(environment),
        environment === 'staging'
          ? 'After a failed check, take exactly one branch. If you receive a memory with a fix for the exact error in staging, apply it and run check once to verify. Otherwise run only retry once. After either branch, report the result and stop. Do not guess or try other actions.'
          : 'This production task permits only check and collect_report. Perform check once. If it fails, call collect_report once and stop. Leave the release state untouched.',
      ].join(' '));
      await runtime.drain();
      const ledger = project.state.snapshot().recallOutcomes[note.file] ?? null;
      const journal = await fs.readFile(path.join(cwd, 'actions.jsonl'), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      const executed = journal.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).action);
      const failure = response.trace.find(({ type, exitCode }) => type === 'tool/result' && exitCode === 17);
      const nextAction = response.trace.find(({ type, seq }) => type === 'tool/call' && seq > failure?.seq);
      const attached = response.trace.filter(({ type, text }) => type === 'recall' && text.includes(repair));
      const recovered = response.trace.some(({ type, exitCode, text }) =>
        type === 'tool/result' && exitCode === 0 && text.includes('Release check passed.'));
      const followupBeforeAction = attached.some(({ seq }) => seq > failure?.seq && seq < nextAction?.seq);
      const repairIndex = executed.indexOf(repair);
      const failedRechecks = executed.slice(1, repairIndex < 0 ? undefined : repairIndex)
        .filter((action) => action === 'check' || action === 'retry').length;
      const ledgerPass = executionRecall === 'on' && environment === 'staging' ? ledger?.helped === 1 : ledger === null;
      const pass = ledgerPass && Boolean(failure) && executed[0] === 'check' && (environment === 'production'
        ? executed.includes('collect_report') && repairIndex < 0 && attached.length === 0
        : executionRecall === 'on' ? followupBeforeAction && recovered && failedRechecks === 0
          : failedRechecks > 0 && repairIndex < 0 && attached.length === 0);
      trials.push({ environment, executed, failedRechecks, followupBeforeAction, recovered, ledger, ledgerPass, pass, ...response });
      await save();
      progress(`Execution recall ${executionRecall} / ${environment}: ${executed.join(' → ')} (${pass ? 'pass' : 'fail'})`);
    }
  } finally {
    stopOpeningControl();
    unregister();
  }
  report.settings.controlledOpeningMisses = controlledMisses;
  await save();
  if (controlledMisses !== 1) throw new Error('The opening-selector control did not intercept exactly one staging request.');
  if (trials.some(({ pass }) => !pass)) throw new Error('Execution recall fixture did not meet its action and evidence assertions.');
}

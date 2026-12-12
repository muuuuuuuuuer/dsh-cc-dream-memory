import fs from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolveDshPaths } from '../dsh-paths.mjs';

if (!process.env.DEEPSEEK_API_KEY) throw new Error('Set DEEPSEEK_API_KEY before running the live evaluation.');
const single = process.argv.includes('--one');
const armArg = process.argv.find(arg => arg.startsWith('--recall-arm='));
const recallArm = armArg?.slice('--recall-arm='.length);
const smoke = process.argv.includes('--smoke');
const dreamCheck = process.argv.includes('--dream-check');
const checksArg = process.argv.find((arg) => arg.startsWith('--checks='));
const gameJob = process.argv.find((arg) => arg.startsWith('--game-job='));
const seriesArg = process.argv.find((arg) => arg.startsWith('--series='));
const series = seriesArg?.slice('--series='.length);
if (seriesArg && !['A', 'B', 'C'].includes(series)) throw Error('Use --series=A, B or C');
const realJob = process.argv.find((arg) => arg.startsWith('--real-job=')) ?? gameJob;
const lifecycle = process.argv.includes('--lifecycle');
// --hard is --fixture=hard. Any named fixture runs the full manual-Dream flow.
const fixtureArg = process.argv.find((arg) => arg.startsWith('--fixture='));
const fixtureName = fixtureArg?.slice('--fixture='.length) ?? (process.argv.includes('--hard') ? 'hard' : '');
if (fixtureArg && !/^[a-z0-9-]+$/u.test(fixtureName)) throw new Error('Use --fixture=<name> for eval/host-auto/fixture-<name>.mjs');
const hard = Boolean(fixtureName);
const treatmentArg = process.argv.find((arg) => arg.startsWith('--treatment='));
const treatment = treatmentArg?.slice('--treatment='.length) ?? 'both';
if (treatmentArg && (!hard || !['both', 'evidence', 'dream'].includes(treatment))) {
  throw new Error('Use --treatment=both, evidence, or dream with a named fixture.');
}
const executionArg = process.argv.find((arg) => arg.startsWith('--execution-recall='));
const executionRecall = executionArg?.slice('--execution-recall='.length);
if (executionArg && !['on', 'off', 'cycle', 'cycle-compact'].includes(executionRecall)) {
  throw new Error('Use --execution-recall=on, off, cycle, or cycle-compact');
}
const effortArg = process.argv.find((arg) => arg.startsWith('--dream-effort='));
const dreamEffort = effortArg?.slice('--dream-effort='.length) ?? '';
if (effortArg && !['high', 'low'].includes(dreamEffort)) throw new Error('Use --dream-effort=high or --dream-effort=low');
const positional = process.argv.slice(2).filter((arg) => !['--one', '--lifecycle', '--hard', '--smoke', '--dream-check'].includes(arg)
  && arg !== armArg && arg !== seriesArg && arg !== treatmentArg && arg !== checksArg && arg !== effortArg && arg !== executionArg && arg !== fixtureArg && arg !== realJob);
const [output, priorPath, priorSandbox, confirmedFile] = positional;
if (dreamCheck && (fixtureName !== 'tideglass' || !priorPath || armArg || smoke || realJob)) throw Error('Dream check needs the frozen Tideglass fixture only.');
if (armArg && (!/^[ABCD]$/u.test(recallArm) || !priorPath || fixtureName !== 'tideglass' || treatmentArg || effortArg || realJob || smoke)) {
  throw Error('Use --recall-arm=A/B/C/D --fixture=tideglass <output> <paired results.json> <original history sandbox>');
}
if (series && (single || smoke || hard || lifecycle || executionArg || realJob || checksArg || effortArg || priorPath)) {
  throw new Error('A continuous series needs a fresh host and no other evaluation mode.');
}
if (executionArg && (single || lifecycle || hard || effortArg || priorPath)) throw new Error('Execution recall needs a fresh host run.');
const out = path.resolve(output ?? `eval/runs/host-auto-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await fs.mkdir(path.dirname(out), { recursive: true });
await fs.mkdir(out);
const priorResults = priorPath ? path.resolve(priorPath) : '';
if (Boolean(priorResults) !== Boolean(priorSandbox)) throw new Error('A recovery needs both prior results.json and the original evaluation sandbox.');
if (single && priorResults) throw new Error('The single-question run requires fresh extraction.');
if (single && lifecycle) throw new Error('Choose --one or --lifecycle.');
if (hard && (single || lifecycle)) throw new Error('--hard runs the full ten-question flow only.');
if (Boolean(confirmedFile) !== Boolean(lifecycle && priorResults)) throw new Error('A lifecycle recovery needs the exact draft filename an operator reviewed.');
const original = priorResults ? path.resolve(priorSandbox) : '';
if (dreamEffort && (!hard || !original || treatment === 'evidence')) throw new Error('A Dream effort trial needs --hard, a prior results.json, and its original sandbox');
const freezeHistory = Boolean(original && hard);
const root = original && !freezeHistory ? original : await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-host-auto-'));
if (original && (!path.basename(original).startsWith('dsh-host-auto-') || path.dirname(original) !== path.resolve(os.tmpdir()))) {
  throw new Error('A recovery must use a sandbox created by this runner in the system temporary directory.');
}
const home = path.join(root, 'home');
if (freezeHistory) {
  const prior = JSON.parse(await fs.readFile(priorResults, 'utf8'));
  const { history } = await import('./fixture-' + fixtureName + '.mjs');
  const ids = prior.history?.map(({ sessionId }) => sessionId) ?? [];
  if (prior.fixture !== fixtureName || ids.length !== history.length || new Set(ids).size !== ids.length
    || ids.some((id) => typeof id !== 'string' || !/^session-[a-f0-9-]+$/u.test(id))
    || prior.history.some(({ id }, index) => id !== history[index][0])) {
    throw new Error('The archived fixture does not contain the expected distinct native session IDs');
  }
  const sessionsRoot = path.join(original, 'home', 'sessions');
  const folders = (await fs.readdir(sessionsRoot, { withFileTypes: true }))
    .filter((item) => item.isDirectory() && item.name.endsWith('-source--'));
  if (folders.length !== 1) throw new Error('Could not identify the original native history directory');
  const folder = folders[0].name;
  const target = path.join(home, 'sessions', folder);
  await fs.mkdir(target, { recursive: true });
  for (const id of ids) {
    await fs.cp(path.join(sessionsRoot, folder, id), path.join(target, id), { recursive: true, force: false, errorOnExist: true });
  }
}
const profile = 'memory-host-auto-eval';
const profileDir = path.join(home, 'profiles', profile);
const name = 'memory-host-auto-probe';
const bundleDir = path.join(profileDir, 'node_modules', name);
await fs.mkdir(bundleDir, { recursive: true });
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, CC_HOST_AUTO_ROOT: root, CC_HOST_AUTO_OUT: out,
  CC_HOST_AUTO_PREVIOUS: priorResults, CC_HOST_AUTO_ONE: single ? '1' : '', CC_HOST_AUTO_SMOKE: smoke ? '1' : '', CC_HOST_AUTO_CHECKS: checksArg?.slice('--checks='.length) ?? '1,2,3,4', CC_HOST_AUTO_LIFECYCLE: lifecycle ? '1' : '',
  CC_HOST_AUTO_CONFIRM: confirmedFile ?? '', CC_HOST_AUTO_FIXTURE: fixtureName,
  CC_HOST_AUTO_EXECUTION_RECALL: executionRecall ?? '',
  CC_HOST_AUTO_TREATMENT: treatment,
  CC_HOST_AUTO_DREAM_EFFORT: dreamEffort, CC_HOST_AUTO_FROZEN_ROOT: freezeHistory ? original : '' };
const { DSH_EXE, DSH_CLI } = resolveDshPaths();
if (series) env.CC_SERIES_ARM = series;
env.CC_RECALL_ARM = recallArm ?? '';
env.CC_DREAM_CHECK = dreamCheck ? '1' : '';
if (realJob) env.CC_REAL_JOB = path.resolve(realJob.slice(realJob.indexOf('=') + 1));
const args = ['--expose-internals', DSH_CLI];
const version = spawnSync(DSH_EXE, [...args, '--version'], { env, encoding: 'utf8', windowsHide: true });
if (version.status !== 0) throw new Error('Cannot run the DSH desktop CLI. Check DSH_EXE and DSH_CLI.');
env.CC_HOST_AUTO_DSH = version.stdout.trim();
await fs.writeFile(path.join(profileDir, 'package.json'), JSON.stringify({ name: profile, private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } },
  dependencies: { [name]: `file:./node_modules/${name}` },
}));
await fs.writeFile(path.join(profileDir, 'cordis.yml'), '[]\n');
await fs.writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({ name, type: 'module', version: '0.0.1',
  exports: './index.js', dsh: { bundle: { patch: './cordis.patch.yml' } },
}));
const probeModule = series ? '../continuous/probe.mjs' : gameJob ? '../game-memory/probe.mjs' : realJob ? '../real-tasks/probe.mjs' : './probe.mjs';
await fs.writeFile(path.join(bundleDir, 'index.js'), `export { apply, inject } from ${JSON.stringify(new URL(probeModule, import.meta.url).href)};\n`);
await fs.writeFile(path.join(bundleDir, 'cordis.patch.yml'), `- insert:\n    - id: ${name}\n      name: ${name}\n      config: {}\n`);
const probeArgs = [...args, '--profile', profile];
await fs.writeFile(path.join(profileDir, 'cordis.patch.yml'), '[]\n');
const dump = spawnSync(DSH_EXE, [...probeArgs, '--dump-config'], { env, encoding: 'utf8', windowsHide: true });
if (dump.status !== 0) throw new Error('Could not inspect host capability IDs.');
// The smoke run keeps the real file and shell tools; the benchmark locks them.
const disable = new Set(['tool-plugin-manager', 'tool-working-directory', ...(smoke ? [] : ['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search']), 'tool-jobs',
  'tool-skill', 'tool-agent-team', 'tool-subagent-control', 'tool-subagent',
  'tool-subagent-fork', 'tool-workflow', 'tool-todo', 'tool-goal', 'tool-web']);
const ids = [...dump.stdout.matchAll(/^- id: (tool-[\w-]+)\r?$/gmu)].map(([, id]) => id).filter((id) => disable.has(id));
if (!smoke && (!ids.includes('tool-fs') || !ids.some((id) => id === 'tool-pwsh' || id === 'tool-bash'))) {
  throw new Error('Could not verify that filesystem and terminal tools are locked for the benchmark.');
}
await fs.writeFile(path.join(profileDir, 'cordis.patch.yml'), ids.map((id) => `- id: ${id}\n  disabled: true\n`).join(''));
await fs.writeFile(path.join(out, 'host.json'), JSON.stringify({ dsh: env.CC_HOST_AUTO_DSH, lockedTools: ids, sandbox: root,
  source: fileURLToPath(new URL('../../package.json', import.meta.url)) }, null, 2));
const child = spawn(DSH_EXE, [...probeArgs, '--host', '127.0.0.1', '--port', '0', '--no-open'], { env, cwd: root, windowsHide: true });
const log = await fs.open(path.join(out, 'host.log'), 'a');
for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => {
  const text = String(chunk).replace(/https?:\/\/127\.0\.0\.1:[^\s"']+/gu, '[loopback URL omitted]')
    .split(env.DEEPSEEK_API_KEY).join('[redacted]');
  void log.write(text);
  for (const line of text.split('\n')) if (line.includes('[host-auto]')) console.log(line.trim());
});
let hostExit;
child.on('error', (error) => { hostExit = error.message; });
child.on('exit', (code) => { hostExit = String(code); });
console.log(`Results: ${out}`);
try {
  // The hard set replays ten histories, several with tool calls, and runs a full manual Dream.
  // The memory cycle adds a correcting Dream and two more replays.
  const deadline = Date.now() + (smoke ? 45 : hard || realJob || series ? 50 : executionRecall?.startsWith('cycle') ? 30 : 12) * 60 * 1000;
  while (Date.now() < deadline && hostExit === undefined) {
    const done = await fs.readFile(path.join(out, 'done.json'), 'utf8').then(JSON.parse, () => null);
    if (done) {
      if (done.error) throw new Error(done.error);
      process.exitCode = done.complete ? 0 : 1;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (process.exitCode === undefined) throw new Error(`DSH did not finish (exit ${hostExit ?? 'timeout'}); see host.log and progressive results.`);
} finally {
  child.kill();
}

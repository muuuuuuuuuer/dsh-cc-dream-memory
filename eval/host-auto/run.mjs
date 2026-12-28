// Run the current on-demand memory workflow in an isolated DSH profile.
// The old automatic extraction benchmark is reproducible at tag v0.36.0.
import fs from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolveDshPaths } from '../dsh-paths.mjs';
import { startBudget } from './messages.mjs';

const args = process.argv.slice(2);
const flags = args.filter(arg => arg.startsWith('--'));
const outputs = args.filter(arg => !arg.startsWith('--'));
const [mode = '--offline'] = flags;
const series = /^--series=([ABC])$/u.exec(mode)?.[1];
const job = /^--(game|real)-job=(.+)$/u.exec(mode);
const external = Boolean(series || job);
const pair = ['--flash-pair', '--flash-dry'].includes(mode);
const trial = /^--agent-(dry|live)=(base|local|demand)-([012])$/u.exec(mode);
if (flags.length > 1 || outputs.length > 1 || (!trial && !pair && !external && !['--live', '--offline', '--schedule'].includes(mode))) {
  throw Error('Use node eval/host-auto/run.mjs [--offline|--schedule|--live|--flash-dry|--flash-pair] [new output directory]. For automatic extraction experiments use tag v0.36.0.');
}
const live = mode === '--live';
if (process.env.CC_HOST_TEST_SEMANTIC === '1' && mode !== '--offline') {
  throw Error('CC_HOST_TEST_SEMANTIC=1 requires --offline.');
}
const key = process.env.DEEPSEEK_API_KEY;
if ((live || external || mode === '--flash-pair' || trial?.[1] === 'live') && !key) throw Error('Set DEEPSEEK_API_KEY before running live evaluations.');
const out = path.resolve(outputs[0] ?? 'eval/runs/host-auto-' + Date.now());
await fs.mkdir(path.dirname(out), { recursive: true });
await fs.mkdir(out);
console.log('Results: ' + out);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-host-auto-'));
const home = path.join(root, 'home');
const profile = 'memory-host-auto-eval';
const profileDir = path.join(home, 'profiles', profile);
const name = 'memory-host-auto-probe';
const bundleDir = path.join(profileDir, 'node_modules', name);
await fs.mkdir(bundleDir, { recursive: true });
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, CC_HOST_AUTO_ROOT: root,
  CC_HOST_AUTO_OUT: out, CC_HOST_LIVE: live ? '1' : '', CC_SCHEDULE_ONLY: mode === '--schedule' ? '1' : '', CC_SERIES_ARM: series ?? '',
  CC_REAL_JOB: job ? path.resolve(job[2]) : '' };
if (!external) {
  for (const k of Object.keys(env)) if (/KEY|SECRET|TOKEN|PASSWORD|^DEEPSEEK_/i.test(k)) delete env[k];
  env.DEEPSEEK_API_KEY = 'offline';
}
const { DSH_EXE, DSH_CLI } = resolveDshPaths();
// Resolve SDK modules from the very CLI that runs this isolated profile.
env.CC_HOST_RETRIEVAL_CLI = mode === '--offline' && env.CC_HOST_TEST_RETRIEVAL === '1' ? path.resolve(DSH_CLI) : '';
const launch = ['--expose-internals', DSH_CLI];
const opts = { env, cwd: root, encoding: 'utf8', windowsHide: true };
const version = spawnSync(DSH_EXE, [...launch, '--version'], opts);
if (version.status !== 0) throw Error('Cannot run the DSH desktop CLI. Check DSH_EXE and DSH_CLI.');
env.CC_HOST_AUTO_DSH = version.stdout.trim();
if (trial) {
  env.CC_TRIAL_ARM = trial[2];
  env.CC_TRIAL_BLOCK = trial[3];
  env.CC_TRIAL_PLUGIN = new URL(trial[2] === 'base' ? '../../.baseline/before-autonomous/index.js' : '../../index.js', import.meta.url).href;
}
const entry = trial ? '../agent-pair/probe.mjs' : pair ? '../flash-pair/probe.mjs' : series ? '../continuous/probe.mjs' : job?.[1] === 'game' ? '../game-memory/probe.mjs'
  : job ? '../real-tasks/probe.mjs' : './probe.mjs';
await fs.writeFile(path.join(profileDir, 'package.json'), JSON.stringify({ name: profile, private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } },
  dependencies: { [name]: 'file:./node_modules/' + name },
}));
await fs.writeFile(path.join(profileDir, 'cordis.yml'), '[]\n');
await fs.writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({ name, type: 'module', version: '0.0.1',
  exports: './index.js', dsh: { bundle: { patch: './cordis.patch.yml' } },
}));
const semantic = env.CC_HOST_TEST_SEMANTIC === '1';
const schema = mode === '--offline' && (semantic || env.CC_HOST_TEST_INSPECT === '1' || env.CC_HOST_TEST_FTS === '1')
  ? 'export { Config } from ' + JSON.stringify(new URL('../../index.js', import.meta.url).href) + ';\n' : '';
await fs.writeFile(path.join(bundleDir, 'index.js'), schema + 'export { apply, inject } from ' + JSON.stringify(new URL(entry, import.meta.url).href) + ';\n');
const hostRow = mode === '--offline' && env.CC_SSH_TEST_DIR
  ? '    - id: cc-memory-exec-test\n      name: "@deepseek-ai/dsh-exec-host"\n      config: {}\n' : '';
await fs.writeFile(path.join(bundleDir, 'cordis.patch.yml'), '- insert:\n' + hostRow + '    - id: ' + name + '\n      name: ' + name + '\n      config: {}\n');
const probeArgs = [...launch, '--profile', profile];
const patch = path.join(profileDir, 'cordis.patch.yml');
await fs.writeFile(patch, '[]\n');
const dump = spawnSync(DSH_EXE, [...probeArgs, '--dump-config'], opts);
if (dump.status !== 0) throw Error('Could not inspect host capability IDs.');
const disable = new Set(['tool-plugin-manager', 'tool-working-directory', 'tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search', 'tool-jobs',
  'tool-skill', 'tool-agent-team', 'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-todo', 'tool-goal', 'tool-web']);
if (!external) disable.add('session-title-llm');
const ids = [...dump.stdout.matchAll(/^- id: ([\w-]+)\r?$/gmu)].map(([, id]) => id).filter(id => disable.has(id));
if (!ids.includes('tool-fs') || !ids.some(id => id === 'tool-pwsh' || id === 'tool-bash')) throw Error('Missing tool controls.');
const budget = trial ? await (await import('../agent-pair/relay.mjs')).agentRelay(trial[1] === 'live' ? key : null, trial[2], +trial[3])
  : pair ? await (await import('../flash-pair/relay.mjs')).startRelay(mode === '--flash-pair' ? key : null)
  : live ? await startBudget(key) : null;
let child;
try {
  if (budget) env.DEEPSEEK_API_KEY = budget.credential;
  const route = external ? '' : '- id: llm-deepseek\n  config:\n    baseURL: ' + (budget?.url ?? 'http://127.0.0.1:1') + '\n'
    + (pair || trial ? '    thinking: enabled\n    reasoningEffort: high\n' : '');
  const cuaOff = mode === '--offline' && env.CC_HOST_TEST_CUA === 'off'
    ? '- id: ui-cua\n  config:\n    enabled: false\n' : '';
  const fts = mode === '--offline' && env.CC_HOST_TEST_FTS === '1'
    ? "- id: session-query-sqlite\n  config:\n    path: ':memory:'\n    openAt: first-search\n" : '';
  const review = semantic ? '- id: ' + name + '\n  config:\n    semanticReview: true\n' : '';
  const receipts = mode === '--offline' && env.CC_HOST_TEST_RC1 === '1'
    ? '- id: session-search-sqlite\n  config:\n    indexToolResults: true\n    maxToolResultBytes: 4096\n' : '';
  await fs.writeFile(patch, ids.map(id => '- id: ' + id + '\n  disabled: true\n').join('') + route + cuaOff + fts + review + receipts);
  await fs.writeFile(path.join(out, 'host.json'), JSON.stringify({ dsh: env.CC_HOST_AUTO_DSH, mode, lockedTools: ids, sandbox: root,
    source: fileURLToPath(new URL('../../package.json', import.meta.url)) }, null, 2));
  child = spawn(DSH_EXE, [...probeArgs, '--host', '127.0.0.1', '--port', '0', '--no-open'], opts);
  let exit;
  child.on('error', error => { exit = error.message; });
  child.on('exit', code => { exit = String(code); });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    const text = String(chunk).replace(/https?:\/\/127\.0\.0\.1:[^\s"']+/gu, '[loopback URL omitted]')
      .split(env.DEEPSEEK_API_KEY).join('[redacted]');
    for (const line of text.split('\n')) if (line.includes('[host-auto]')) console.log(line.trim());
    if (external) void fs.appendFile(path.join(out, 'host.log'), text);
  });
  const deadline = Date.now() + (external ? 50 : pair || trial ? 30 : live ? 8 : mode === '--schedule' ? 4 : 1) * 60000;
  while (Date.now() < deadline && exit === undefined) {
    const done = await fs.readFile(path.join(out, 'done.json'), 'utf8').then(JSON.parse, () => null);
    if (done) {
      if (done.error) throw Error(done.error);
      if (!done.complete || (live && !budget.attempts.length)) throw Error('Incomplete run. Check results.json.');
      console.log('Completed ' + mode);
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (exit !== undefined || Date.now() >= deadline) throw Error('DSH did not finish (' + (exit ?? 'timeout') + ')');
} finally {
  child?.kill();
  budget?.close();
  if (!external) await fs.writeFile(path.join(out, 'requests.json'), JSON.stringify(budget?.attempts ?? []));
}

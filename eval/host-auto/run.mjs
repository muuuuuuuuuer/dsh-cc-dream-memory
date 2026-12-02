import fs from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolveDshPaths } from '../dsh-paths.mjs';

if (!process.env.DEEPSEEK_API_KEY) throw new Error('Set DEEPSEEK_API_KEY before running the live evaluation.');
const single = process.argv.includes('--one');
const lifecycle = process.argv.includes('--lifecycle');
const hard = process.argv.includes('--hard');
const positional = process.argv.slice(2).filter((arg) => !['--one', '--lifecycle', '--hard'].includes(arg));
const [output, priorPath, priorSandbox, confirmedFile] = positional;
const out = path.resolve(output ?? `eval/runs/host-auto-${new Date().toISOString().replace(/[:.]/g, '-')}`);
await fs.mkdir(path.dirname(out), { recursive: true });
await fs.mkdir(out);
const priorResults = priorPath ? path.resolve(priorPath) : '';
if (Boolean(priorResults) !== Boolean(priorSandbox)) throw new Error('A recovery needs both prior results.json and the original evaluation sandbox.');
if (single && priorResults) throw new Error('The single-question run requires fresh extraction.');
if (single && lifecycle) throw new Error('Choose --one or --lifecycle.');
if (hard && (single || lifecycle)) throw new Error('--hard runs the full ten-question flow only.');
if (Boolean(confirmedFile) !== Boolean(lifecycle && priorResults)) throw new Error('A lifecycle recovery needs the exact draft filename an operator reviewed.');
const root = priorResults ? path.resolve(priorSandbox) : await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-host-auto-'));
if (priorResults && (!path.basename(root).startsWith('dsh-host-auto-') || path.dirname(root) !== path.resolve(os.tmpdir()))) {
  throw new Error('A recovery must use a sandbox created by this runner in the system temporary directory.');
}
const home = path.join(root, 'home');
const profile = 'memory-host-auto-eval';
const profileDir = path.join(home, 'profiles', profile);
const name = 'memory-host-auto-probe';
const bundleDir = path.join(profileDir, 'node_modules', name);
await fs.mkdir(bundleDir, { recursive: true });
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, CC_HOST_AUTO_ROOT: root, CC_HOST_AUTO_OUT: out,
  CC_HOST_AUTO_PREVIOUS: priorResults, CC_HOST_AUTO_ONE: single ? '1' : '', CC_HOST_AUTO_LIFECYCLE: lifecycle ? '1' : '',
  CC_HOST_AUTO_CONFIRM: confirmedFile ?? '', CC_HOST_AUTO_FIXTURE: hard ? 'hard' : '' };
const { DSH_EXE, DSH_CLI } = resolveDshPaths();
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
await fs.writeFile(path.join(bundleDir, 'index.js'), `export { apply, inject } from ${JSON.stringify(new URL('./probe.mjs', import.meta.url).href)};\n`);
await fs.writeFile(path.join(bundleDir, 'cordis.patch.yml'), `- insert:\n    - id: ${name}\n      name: ${name}\n      config: {}\n`);
const probeArgs = [...args, '--profile', profile];
await fs.writeFile(path.join(profileDir, 'cordis.patch.yml'), '[]\n');
const dump = spawnSync(DSH_EXE, [...probeArgs, '--dump-config'], { env, encoding: 'utf8', windowsHide: true });
if (dump.status !== 0) throw new Error('Could not inspect host capability IDs.');
const disable = new Set(['tool-plugin-manager', 'tool-working-directory', 'tool-bash', 'tool-pwsh', 'tool-jobs',
  'tool-fs', 'tool-fs-search', 'tool-skill', 'tool-agent-team', 'tool-subagent-control', 'tool-subagent',
  'tool-subagent-fork', 'tool-workflow', 'tool-todo', 'tool-goal', 'tool-web']);
const ids = [...dump.stdout.matchAll(/^- id: (tool-[\w-]+)\r?$/gmu)].map(([, id]) => id).filter((id) => disable.has(id));
if (!ids.includes('tool-fs') || !ids.some((id) => id === 'tool-pwsh' || id === 'tool-bash')) {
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
  const deadline = Date.now() + (hard ? 50 : 12) * 60 * 1000;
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

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digest, trials } from './plan.mjs';

const [mode, name] = process.argv.slice(2);
if (!['--live', '--dry'].includes(mode) || !/^[a-z0-9][a-z0-9_-]+$/u.test(name ?? '')) {
  throw Error('Use node eval/agent-pair/run.mjs --dry|--live new-run-name');
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const out = path.join(root, 'eval/runs', name);
const hashTree = dir => {
  const files = ['index.js', ...fs.readdirSync(path.join(dir, 'src')).filter(f => f.endsWith('.js')).sort().map(f => 'src/' + f)];
  return digest(files.map(f => f + digest(fs.readFileSync(path.join(dir, f), 'utf8'))).join('\n'));
};
const inputs = () => ({
  base: hashTree(path.join(root, '.baseline/before-autonomous')),
  current: hashTree(root),
  ...Object.fromEntries(['questions.json', 'notes.json', 'plan.mjs', 'probe.mjs', 'relay.mjs'].map(file =>
    [file, digest(fs.readFileSync(path.join(root, 'eval/agent-pair', file), 'utf8'))])),
});
const snapshot = JSON.stringify(inputs());
fs.mkdirSync(out);
fs.writeFileSync(path.join(out, 'inputs.json'), snapshot);
for (const { block, arm } of trials) {
  if (JSON.stringify(inputs()) !== snapshot) throw Error('Benchmark inputs changed');
  const key = arm + '-' + block;
  const result = spawnSync(process.execPath, ['eval/host-auto/run.mjs', '--agent-' + mode.slice(2) + '=' + key, path.join(out, key)],
    { cwd: root, stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw Error('Host trial failed: ' + key);
}
if (JSON.stringify(inputs()) !== snapshot) throw Error('Benchmark inputs changed');

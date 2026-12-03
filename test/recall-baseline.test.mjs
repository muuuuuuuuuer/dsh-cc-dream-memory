import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './helpers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const runner = 'eval/opt-baseline/run.mjs';
const reference = 'eval/opt-baseline/baseline-v2.json';

function run(...args) {
  return spawnSync(process.execPath, [runner, ...args], {
    cwd: root, encoding: 'utf8', timeout: 45_000,
  });
}

test('recall baseline gate runs the current fixtures and enforces the versioned offline baseline', () => {
  const result = run('--check', '--compare', reference);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[recall gate\] PASS \d+\/\d+/u);
});

test('recall baseline rejects changed fixtures before spending live API calls', async (t) => {
  const folder = await makeTempDir(t);
  const file = path.join(folder, 'changed-fixture.json');
  const snapshot = JSON.parse(await fs.readFile(path.join(root, reference), 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...snapshot, casesHash: 'different-fixture' }));
  const result = run('--live', '--compare', file);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Cases hash mismatch/u);
});

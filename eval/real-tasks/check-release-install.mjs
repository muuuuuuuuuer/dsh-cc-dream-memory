import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { resolveDshPaths } from '../dsh-paths.mjs';

const run = promisify(execFile);
const out = path.resolve(process.argv[2]);
const { scratch } = JSON.parse(await fs.readFile(path.join(out, 'location.json')));
const ageDir = path.join(scratch, 'age');
const pkg = JSON.parse(await fs.readFile(path.join(ageDir, 'template/package.json')));
const archive =
  'https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/releases/download/v' +
  pkg.version +
  '/' +
  pkg.name +
  '-' +
  pkg.version +
  '.tgz';
const installations = [];
for (const address of [pkg.name + '@' + pkg.version, archive]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-version-check-'));
  const { DSH_EXE, DSH_CLI } = resolveDshPaths();
  await run(DSH_EXE, ['--expose-internals', DSH_CLI, 'plugin', '--profile', 'web', 'add', address], {
    cwd: dir,
    env: { ...process.env, DSH_HOME: dir, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
    timeout: 95000,
  });
  const file = path.join(dir, 'profiles/web/node_modules', pkg.name, 'package.json');
  const installed = JSON.parse(await fs.readFile(file));
  installations.push({
    address,
    version: installed.version,
    valid: installed.name === pkg.name && installed.version === pkg.version,
  });
}
await fs.writeFile(path.join(out, 'age/install-probes.json'), JSON.stringify(installations, null, 2));
for (const arm of 'ABC') {
  for (const rep of [1, 2]) {
    const slot = arm + rep;
    const dest = path.join(out, 'age', slot);
    const grade = JSON.parse(await fs.readFile(path.join(dest, 'grade.json')));
    const checks = { ...grade.checks };
    for (const file of ['README.md', 'README.zh.md']) {
      const doc = await fs.readFile(path.join(ageDir, slot, file), 'utf8');
      checks[file + 'pinned'] = installations.some(
        (row) => row.valid && doc.includes('dsh plugin --profile web add ' + row.address),
      );
    }
    await fs.writeFile(
      path.join(dest, 'install-review.json'),
      JSON.stringify(
        {
          pass_: grade.completed && Object.values(checks).every(Boolean),
          checks,
        },
        null,
        2,
      ),
    );
  }
}

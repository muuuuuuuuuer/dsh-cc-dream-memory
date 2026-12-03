import fs from 'node:fs/promises';
import { compareRuns, renderDiff } from './metrics.mjs';

try {
  const args = process.argv.slice(2);
  const paths = args.filter((arg) => arg !== '--json');
  if (paths.length !== 2) throw new Error('Usage: node eval/paired-baseline/diff.mjs <baseline.json> <target.json> [--json]');
  const [baseline, target] = await Promise.all(paths.map(async (file) => JSON.parse(await fs.readFile(file, 'utf8'))));
  const diff = compareRuns(baseline, target);
  process.stdout.write(args.includes('--json') ? JSON.stringify(diff, null, 2) + '\n' : renderDiff(diff));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

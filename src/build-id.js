import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUILD_FILES = [
  'package.json',
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'src/status.js',
  'src/status-common.js',
  'src/status-dream.js',
  'src/status-backups.js',
  'src/status-notes.js',
  'src/status-settings.js',
  'src/opening.js',
  'src/http.js',
  'src/inject.js',
  'src/dream-run.js',
];

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function fileDigest(file) {
  try {
    const bytes = readFileSync(path.join(rootDir, file));
    return { file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex').slice(0, 16) };
  } catch {
    return { file, bytes: 0, sha256: 'missing' };
  }
}

const files = BUILD_FILES.map(fileDigest);
const buildId = createHash('sha256')
  .update(files.map((item) => `${item.file}:${item.sha256}`).join('\n'))
  .digest('hex')
  .slice(0, 12);

let packageVersion = '';
try {
  packageVersion = String(JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version ?? '');
} catch {
  packageVersion = '';
}

export function buildIdentity() {
  return {
    id: buildId,
    packageVersion,
    rootDir,
    files: files.length,
    digests: files.map(({ file, sha256 }) => `${file}:${sha256}`),
  };
}

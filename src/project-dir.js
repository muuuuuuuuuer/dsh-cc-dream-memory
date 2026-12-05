/** Resolve legacy ownership before opening a project's memory files. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { withFileLock } from './lock.js';
import { canonicalProjectRoot, legacyProjectSlug, projectLayout, projectPathStem, resolveProjectRoot } from './paths.js';
import { renameWithRetry } from './store.js';

const MARKER = '.project-root';
const fold = process.platform === 'win32' || process.platform === 'darwin';
const compare = (value) => fold ? value.toLowerCase() : value;

async function exists(file) {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function readMarker(dir) {
  try {
    return (await fs.readFile(path.join(dir, MARKER), 'utf8')).trim();
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

/** Inspect only filesystem branches that can produce the old directory name. */
async function hasLegacyCollision(paths) {
  const name = compare(paths.legacyProjectDirName);
  const target = name.slice(2, -2);
  const projectStem = projectPathStem(paths.projectRoot);
  const original = compare(projectStem);
  const truncated = projectStem.length > 120;
  const fits = (prefix, stem) => !prefix || prefix === stem || stem.startsWith(prefix + '-');
  const pending = [path.parse(paths.projectRoot).root];
  let inspected = 0;
  while (pending.length > 0) {
    // Incomplete inspection is insufficient evidence to assign old data.
    if (++inspected > 512) return true;
    const dir = pending.pop();
    try {
      if (compare(legacyProjectSlug(dir)) === name
        && compare(canonicalProjectRoot(resolveProjectRoot(dir))) !== compare(paths.canonicalRoot)) return true;
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const child = path.join(dir, entry.name);
        const prefix = compare(projectPathStem(child));
        if (!fits(prefix, target) && !(truncated && fits(prefix, original))) continue;
        if (entry.isDirectory() || await fs.stat(child).then((stat) => stat.isDirectory(), (error) => {
          if (error.code === 'ENOENT') return false;
          throw error;
        })) pending.push(child);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') return true;
    }
  }
  return false;
}

async function markOwner(dir, root) {
  const marker = path.join(dir, MARKER);
  if (compare(await readMarker(dir)) === compare(root)) return;
  await withFileLock(marker + '.lock', async () => {
    const owner = await readMarker(dir);
    if (owner && compare(owner) !== compare(root)) throw new Error('Memory directory belongs to another project: ' + dir);
    if (!owner) await fs.writeFile(marker, root + '\n', { encoding: 'utf8', flag: 'wx' });
  }, { strict: true, reclaimDeadOwner: true, waitMs: 2_000 });
}

/** Keep collision-prone legacy data at its original path unless ownership is known. */
export async function prepareProjectDir(paths) {
  // Explicit project IDs opt into intentional sharing.
  if (!paths.canonicalRoot || !paths.legacyProjectDirName) return paths;
  const legacyDir = path.join(paths.root, 'projects', paths.legacyProjectDirName);
  const prepare = async () => {
    if (!await exists(legacyDir)) return paths;
    const owner = await readMarker(legacyDir);
    if (owner && compare(owner) !== compare(paths.canonicalRoot)) return paths;
    if (!owner && await hasLegacyCollision(paths)) {
      const migrationWarning = 'Legacy memory has ambiguous project ownership and was kept at ' + legacyDir;
      console.warn('[cc-memory] project directory migration: ' + migrationWarning);
      return { ...paths, migrationWarning };
    }
    if (await exists(paths.projectDir)) return paths;
    await markOwner(legacyDir, paths.canonicalRoot);
    try {
      await renameWithRetry(legacyDir, paths.projectDir);
      return paths;
    } catch (error) {
      console.warn('[cc-memory] project directory migration: could not move ' + legacyDir + ' (' + (error?.message ?? error) + '); using the old directory');
      return { ...paths, projectDirName: paths.legacyProjectDirName, ...projectLayout(legacyDir) };
    }
  };
  const active = legacyDir !== paths.projectDir && await exists(legacyDir)
    ? await withFileLock(legacyDir + '.migration.lock', prepare, { strict: true, reclaimDeadOwner: true, waitMs: 2_000 })
    : paths;
  await markOwner(active.projectDir, paths.canonicalRoot);
  return active;
}

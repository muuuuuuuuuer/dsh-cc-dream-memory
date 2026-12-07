/** Resolve legacy ownership before opening a project's memory files. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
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
  // Windows may enumerate a long name where the original path uses its 8.3
  // alias. Inspect the original ancestors too so their siblings are checked.
  const pending = [paths.projectRoot];
  for (let dir = paths.projectRoot; path.dirname(dir) !== dir;) {
    dir = path.dirname(dir);
    pending.push(dir);
  }
  const seen = new Set();
  let inspected = 0;
  while (pending.length > 0) {
    const dir = pending.pop();
    const key = compare(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    // Incomplete inspection is insufficient evidence to assign old data.
    if (++inspected > 512) return true;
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

// Only the marker and the store's empty initial index can be replaced automatically.
async function isPlaceholder(dir, owner) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === MARKER && entry.isFile() && compare(await readMarker(dir)) === compare(owner)) continue;
    if (entry.name !== 'memory' || !entry.isDirectory()) return false;
    for (const file of await fs.readdir(path.join(dir, 'memory'), { withFileTypes: true })) {
      if (file.name !== 'MEMORY.md' || !file.isFile()
        || (await fs.stat(path.join(dir, 'memory', file.name))).size !== 0) return false;
    }
  }
  return true;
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
    if (await exists(paths.projectDir)) {
      const migrationWarning = 'Both memory directories exist: ' + paths.projectDir + ' and ' + legacyDir
        + '. Merge the legacy notes with /memory import --format=legacy "' + legacyDir + '".';
      if (!owner || !await isPlaceholder(paths.projectDir, owner)) return { ...paths, migrationWarning };
      // Park the placeholder intact. A failed move can be retried without deleting either store.
      const parking = await fs.mkdtemp(path.join(paths.root, '.migration-'));
      const placeholder = path.join(parking, 'placeholder');
      try {
        await renameWithRetry(paths.projectDir, placeholder);
        if (!await isPlaceholder(placeholder, owner)) {
          await renameWithRetry(placeholder, paths.projectDir);
          return { ...paths, migrationWarning };
        }
        await renameWithRetry(legacyDir, paths.projectDir);
      } catch (error) {
        if (!await exists(paths.projectDir)) await renameWithRetry(placeholder, paths.projectDir).catch(() => {});
        console.warn('[cc-memory] legacy migration: ' + error.message);
        return { ...paths, migrationWarning };
      }
      // Best-effort cleanup of the parked placeholder after legacyDir is already in place.
      try {
        await fs.rm(path.join(placeholder, 'memory', 'MEMORY.md'), { force: true });
        await fs.rm(path.join(placeholder, MARKER), { force: true });
        await fs.rmdir(path.join(placeholder, 'memory')).catch((error) => { if (error.code !== 'ENOENT') throw error; });
        await fs.rmdir(placeholder);
      } catch (error) {
        console.warn('[cc-memory] legacy migration placeholder cleanup: ' + error.message);
      } finally {
        await fs.rmdir(parking).catch(() => {});
      }
      return paths;
    }
    await markOwner(legacyDir, paths.canonicalRoot);
    try {
      await renameWithRetry(legacyDir, paths.projectDir);
      return paths;
    } catch (error) {
      console.warn('[cc-memory] project directory migration: could not move ' + legacyDir + ' (' + (error?.message ?? error) + '); using the old directory');
      return { ...paths, projectDirName: paths.legacyProjectDirName, ...projectLayout(legacyDir) };
    }
  };
  // The legacy basename may already use nearly all of the filesystem's
  // component length. Hash it so the shared migration lock always fits.
  const lockId = createHash('sha256').update(compare(paths.legacyProjectDirName)).digest('hex');
  const lockFile = path.join(paths.root, 'projects', `.migration-${lockId}.lock`);
  const active = legacyDir !== paths.projectDir && await exists(legacyDir)
    ? await withFileLock(lockFile, prepare, { strict: true, reclaimDeadOwner: true, waitMs: 2_000 })
    : paths;
  await markOwner(active.projectDir, paths.canonicalRoot);
  return active;
}

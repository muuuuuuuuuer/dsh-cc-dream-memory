/** Detect a project directory in the layout used before 0.33.0. It is not migrated. */
import fs from 'node:fs/promises';
import path from 'node:path';

const PRE_033_WARNING = 'This memory was written by a version before 0.33. Install 0.34, open this project once so it migrates, then upgrade.';

async function exists(file) {
  try {
    await fs.stat(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Warn while this project's pre-0.33 directory is still there: 0.34 moves it
 * when it migrates, so a leftover one means its notes were never migrated.
 */
export async function detectPre033Layout(paths) {
  if (!paths.legacyProjectDirName) return paths;
  const oldDir = path.join(paths.root, 'projects', paths.legacyProjectDirName);
  if (oldDir === paths.projectDir || !await exists(oldDir)) return paths;
  console.warn('[cc-memory] ' + PRE_033_WARNING + ' (' + oldDir + ')');
  return { ...paths, pre033Warning: PRE_033_WARNING };
}

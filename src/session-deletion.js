import fs from 'node:fs/promises';
import path from 'node:path';
import { mapNoteFiles } from './async-io.js';
import { resolveMemoryRoot } from './paths.js';
import { forgetToolEvidence } from './tool-evidence.js';
import { warn } from './log.js';

// Disposals and archive requests also happen on ordinary navigation.
// Only the post-commit notification confirms which IDs are gone.
export function registerDeletion(ctx, runtime) {
  return ctx.on?.('workspace/session-deleted', ({ sessionIds } = {}) => {
    if (!Array.isArray(sessionIds)) return;
    const ids = [...new Set(sessionIds.filter(id => typeof id === 'string' && id))];
    if (!ids.length) return;
    return runtime.track(removeDeleted(runtime, ids).catch(error => warn('session deletion', error)));
  });
}

async function removeDeleted(runtime, ids) {
  for (const id of ids) runtime.forgetSession(id);
  await runtime.sourceState().restoreRevocations(ids);
  await runtime.invalidateAllInjections('source-revocation');
  const root = resolveMemoryRoot(runtime.config.memoryRoot, runtime.homeDir);
  // One session may have visited more than one directory, including cold stores.
  for (const kind of ['projects', 'hosts']) {
    const base = path.join(root, kind);
    const dirs = await fs.readdir(base, { withFileTypes: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    await mapNoteFiles(dirs.filter(d => d.isDirectory()), async dir => {
      for (const id of ids) {
        try { await forgetToolEvidence(path.join(base, dir.name), id); }
        catch (error) { warn('deleted session index', error); }
      }
    });
  }
}

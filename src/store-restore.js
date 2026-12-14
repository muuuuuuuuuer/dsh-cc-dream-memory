/** Restore a published batch, a backup or a trash entry without overwriting a subsequent edit. */

import path from 'node:path';
import { mergeIndexText, hashText, recoverDreamSwitch, startRestoreJournal } from './store-publication.js';
import { warn } from './log.js';
import { memoryError } from './store-format.js';

/** Metadata of the last publication must be updated atomically with the undo cursor. */
export async function saveUndoMeta(store, meta, patch) {
  const { file, batch, ...data } = meta;
  await store.backend.atomicWrite(file, `${JSON.stringify({ ...data, ...patch }, null, 2)}\n`);
}

/** Called inside the same transaction as the updated index and undo record. */
export async function restoreSwitchFiles(store, meta) {
  const { paths } = store;
  const hashes = meta.hashes && typeof meta.hashes === 'object' ? meta.hashes : {};
  const backupDir = meta.backupDir;
  const rewritten = Array.isArray(meta.rewritten) ? meta.rewritten.filter((name) => hashes[name]) : [];
  const created = Array.isArray(meta.created) ? meta.created.filter((name) => hashes[name]) : [];
  // Pages the switch removed come back from the backup, unless a page of
  // that name exists again (then it is the human's, and undo stops).
  const removed = Array.isArray(meta.removed) ? meta.removed.filter((name) => typeof name === 'string' && name !== '') : [];
  const conflicts = [];
  const alreadyRestored = new Set();
  const removing = new Set(Array.isArray(meta.undoRemoving) ? meta.undoRemoving : []);
  const backupHash = async (name) => {
    try {
      return `sha256:${hashText(await store.backend.readFile(path.join(backupDir, name), 'utf8'))}`;
    } catch {
      return '';
    }
  };
  for (const name of removed) {
    if (await store.backend.stat(path.join(paths.memoryDir, name)).then(() => true, () => false)) {
      // A retry after a partial undo: the backup is already live again.
      if ((await backupHash(name)) === `sha256:${hashText(await store.backend.readFile(path.join(paths.memoryDir, name), 'utf8'))}`) {
        alreadyRestored.add(name);
        continue;
      }
      conflicts.push({ file: name, expected: 'missing', actual: 'present', reason: 'recreated since the switch' });
    }
  }
  for (const name of [...rewritten, ...created]) {
    if (alreadyRestored.has(name)) continue;
    const expected = hashes[name];
    let actual = 'missing';
    try {
      actual = `sha256:${hashText((await store.readEntry(name, 'project')).raw)}`;
    } catch {
      if (actual === 'missing' && created.includes(name) && removing.has(name)
        && !(await store.backend.exists(path.join(paths.memoryDir, name)))) continue;
    }
    if (actual !== expected) {
      if (actual === (await backupHash(name))) {
        alreadyRestored.add(name);
        continue;
      }
      conflicts.push({ file: name, expected, actual, reason: 'edited since the switch' });
    }
  }
  if (conflicts.length > 0) return { ok: false, error: 'conflict', conflicts };
  const restored = [];
  const failed = [];
  for (const name of [...rewritten, ...removed]) {
    if (alreadyRestored.has(name)) {
      restored.push(name);
      continue;
    }
    try {
      const raw = await store.backend.readFile(path.join(backupDir, name), 'utf8');
      await store.backend.atomicWrite(path.join(paths.memoryDir, name), raw);
      restored.push(name);
    } catch (error) {
      failed.push({ file: name, error: error?.message ?? String(error) });
      warn(`restore ${name}`, error);
    }
  }
  const trashed = [];
  for (const name of created) {
    try {
      if (removing.has(name) && !(await store.backend.exists(path.join(paths.memoryDir, name)))) {
        trashed.push(name);
        continue;
      }
      removing.add(name);
      await saveUndoMeta(store, meta, { undoRemoving: [...removing] });
      await store.trashEntry(name, { scope: 'project', reason: 'dream undo', expectedHash: hashes[name].slice(7) });
      trashed.push(name);
    } catch (error) {
      failed.push({ file: name, error: error?.message ?? String(error) });
      warn(`trash ${name}`, error);
    }
  }
  if (failed.length > 0) {
    // Keep the batch undoable: the retry sees restored files as already done.
    await store.refreshIndex('project').catch(() => {});
    return { ok: false, error: 'undo-partial', partial: true, restored, trashed, failed, backupDir };
  }
  // Reconciliation preserves existing hooks, so restore just this batch's
  // index lines from the backup before reconciling the restored pages.
  const backupIndex = (await store.backend.readText(path.join(backupDir, 'MEMORY.md'))) ?? '';
  const touched = new Set([...rewritten, ...removed, ...created]);
  await store.writeIndex(mergeIndexText(await store.indexText('project'), backupIndex, touched), 'project');
  await store.refreshIndex('project');
  return { ok: true, restored, trashed, rewritten, backupDir, removing };
}

async function readRestoreBytes(store, file, { optional = false } = {}) {
  let info;
  try {
    info = await store.backend.lstat(file);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile()) throw memoryError('invalid-file', `not a regular memory file: ${path.basename(file)}`);
  return store.backend.readFile(file);
}

export async function restoreBatch(store, { selected, sourceDir, kind }) {
  return store.withWriteTransaction(async () => {
    // Read the full batch before touching live files. Retention may have removed
    // a source since listing, and trash must stay recoverable until this commits.
    const plan = [];
    for (const file of selected) {
      const source = path.join(sourceDir, file);
      const { name, target } = await store.backend.canonicalTarget(file, 'project');
      plan.push({ name, source, target,
        next: await readRestoreBytes(store, source),
        previous: await readRestoreBytes(store, target, { optional: true }),
      });
    }
    const commit = await startRestoreJournal(store, plan);
    let audit;
    try {
      for (const item of plan) await store.backend.atomicWrite(item.target, item.next);
      audit = await store.reconcileIndex('project');
      await commit();
    } catch (error) {
      try {
        await recoverDreamSwitch(store);
      } catch (rollbackError) {
        throw memoryError('restore-partial', rollbackError.message);
      }
      throw error;
    }
    for (const { name, source, previous } of plan) {
      await store.notes.recordHistory(name, previous?.toString('utf8'));
      if (kind === 'trash' && await store.backend.unlink(source).then(() => true, () => false)) {
        await store.backend.unlink(`${source}.reason.txt`).catch(() => {});
      }
    }
    return { restored: plan.map(({ name }) => name), audit };
  });
}

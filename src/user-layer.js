/**
 * The shared user layer inside a Dream run.
 *
 * A run works on a copy of the project notes. With `userMemory: 'global'` that
 * copy also holds the user-layer notes, named `user-layer--<file>`, so Dream
 * can read them and propose an edit or a deletion with the same tools and the
 * same citations as any other change. They differ in what happens next: such a
 * change always needs the reviewer's explicit confirmation (never the safe
 * auto-apply), it is checked against the live user note's hash before anything
 * is published, and it is written to the user store, not the project.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const sha256 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex');

/** File-name prefix of a user-layer note inside the shadow copy and the pending draft. */
export const USER_LAYER_PREFIX = 'user-layer--';

export function isUserLayerFile(file) {
  return typeof file === 'string' && file.startsWith(USER_LAYER_PREFIX);
}

/** The note's name in the user store. */
export function userLayerNote(file) {
  return isUserLayerFile(file) ? file.slice(USER_LAYER_PREFIX.length) : file;
}

/**
 * The live project store, but a `user-layer--` name reads the user store.
 * Everything else, including writes, goes to the project store untouched.
 */
export function withUserLayer(store, userStore) {
  if (!store || !userStore) return store;
  const readEntry = async (file, scope) => (isUserLayerFile(file)
    ? { ...await userStore.readEntry(userLayerNote(file), scope), file }
    : store.readEntry(file, scope));
  const entryBodyHash = async (file, scope) => (isUserLayerFile(file)
    ? userStore.entryBodyHash(userLayerNote(file), scope)
    : store.entryBodyHash(file, scope));
  // Every other member runs on the real store, so its write queue, caches and
  // transaction identity stay one (a prototype copy would fork them).
  return new Proxy(store, {
    get(target, key) {
      if (key === 'readEntry') return readEntry;
      if (key === 'entryBodyHash') return entryBodyHash;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** A user-layer change is never safe to apply unseen: it needs explicit review. */
export function markUserLayerProofs(proofs) {
  return proofs.map((proof) => (isUserLayerFile(proof.file)
    ? {
        ...proof,
        requiresExplicitReview: true,
        highImpact: true,
        userLayer: true,
        impactKinds: [...new Set([...(Array.isArray(proof.impactKinds) ? proof.impactKinds : []), 'user-layer'])],
      }
    : proof));
}

/** Whether a Dream change moves content into or out of a user-layer note. */
export function linksUserLayer(change) {
  const names = [change?.moved_to, ...(Array.isArray(change?.merges) ? change.merges : [])]
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
  return isUserLayerFile(change?.file) ? names.length > 0 : names.some(isUserLayerFile);
}

async function liveNote(userStore, file) {
  try {
    return await userStore.readEntry(userLayerNote(file), 'project');
  } catch (error) {
    if (error?.code === 'NOT_FOUND') return null;
    throw error;
  }
}

/**
 * Staleness check before a switch: a user note must still be the version the
 * run copied (`base`), and the copy must still be the version the reviewer read
 * (the proof revision). Nothing is written here.
 * @returns {Promise<Array<{file:string, reason:string}>>}
 */
export async function userLayerConflicts({ userStore, shadowStore, files, base, proofs }) {
  const conflicts = [];
  for (const { file, action } of files) {
    const live = await liveNote(userStore, file);
    const baseHash = base?.[file];
    if (typeof baseHash !== 'string') {
      conflicts.push({ file, reason: 'the version this change was made against is not recorded' });
    } else if (action === 'removed') {
      if (live && sha256(live.raw) !== baseHash) conflicts.push({ file, reason: 'edited since the dream ran' });
    } else if (!live) {
      conflicts.push({ file, reason: 'deleted since the dream ran' });
    } else if (sha256(live.raw) !== baseHash) {
      conflicts.push({ file, reason: 'edited since the dream ran' });
    } else {
      let shadowRaw;
      try {
        shadowRaw = (await shadowStore.readEntry(file, 'project')).raw;
      } catch {
        conflicts.push({ file, reason: 'the reviewed copy is missing' });
        continue;
      }
      if (sha256(shadowRaw) !== proofs.get(file)?.revision) {
        conflicts.push({ file, reason: 'the reviewed copy changed' });
      }
    }
  }
  return conflicts;
}

/**
 * Write confirmed shared changes under the caller's user-store transaction.
 * Journal each write's exact bytes before it can change the live store.
 * @returns {Promise<{changed:number, removed:number, notes:Array<{name:string, action:string, hash?:string, before?:string|null}>}>}
 */
export async function applyUserLayer({ userStore, shadowStore, files, base, proofs, backupDir, recordJournal }) {
  const backupRoot = backupRootOf(backupDir);
  await fs.mkdir(backupRoot, { recursive: true });
  await userStore._atomicWrite(path.join(backupRoot, 'MEMORY.md'), await userStore.indexText('project') ?? '');
  const counts = { changed: 0, removed: 0, notes: [] };
  const journal = [];
  for (const { file, action } of files) {
    const name = userLayerNote(file);
    const live = await liveNote(userStore, file);
    if (!live && action === 'removed') continue;
    if (!live || sha256(live.raw) !== base[file]) throw new Error('Shared note changed after review: ' + name);
    const before = base[file];
    await userStore._atomicWrite(path.join(backupRoot, name), live.raw);
    const record = async (after) => {
      journal.push({ name, before, after });
      await recordJournal(journal);
    };
    if (action === 'removed') {
      await record(null);
      await userStore.trashEntry(name, { scope: 'project', reason: 'dream: reviewed deletion of a shared user note', expectedHash: before });
      counts.removed += 1;
      counts.notes.push({ name, action, before });
      continue;
    }
    const { frontmatter, body, raw } = await shadowStore.readEntry(file, 'project');
    if (sha256(raw) !== proofs.get(file)?.revision) throw new Error('Reviewed shared note changed: ' + name);
    let after;
    await userStore.writeRawEntry(name, {
      scope: 'project',
      name: frontmatter.name,
      type: frontmatter.type,
      description: frontmatter.description,
      body,
      sources: [],
      sourceVersions: [],
      expectedHash: before,
      source: { via: 'dream-agent', evidenceSessions: frontmatter.evidence_sessions ?? [] },
    }, { onMutate(raw) { after = sha256(raw); return record(after); } });
    counts.changed += 1;
    counts.notes.push({ name, action, hash: `sha256:${after}`, after, before });
  }
  return counts;
}

const backupRootOf = (backupDir) => path.join(path.dirname(backupDir), 'user-layer');

/**
 * Undo, step one: nothing is written. A changed note must still be the text the
 * switch left; a removed note must still be absent. Either may already equal the
 * kept copy (a retry after a partial undo). A note edited or recreated since is
 * a conflict, so a shared note is never overwritten by an undo.
 * @returns {Promise<{conflicts:Array<{file:string, reason:string}>, done:Set<string>}>}
 */
export async function userLayerUndoConflicts({ userStore, notes, backupDir }) {
  const conflicts = [];
  const done = new Set();
  for (const { name, action, hash } of notes) {
    const file = `${USER_LAYER_PREFIX}${name}`;
    let backup;
    try {
      backup = await fs.readFile(path.join(backupRootOf(backupDir), name), 'utf8');
    } catch {
      conflicts.push({ file, reason: 'the kept copy of this shared note is missing' });
      continue;
    }
    const live = await liveNote(userStore, name);
    const liveHash = live ? `sha256:${sha256(live.raw)}` : '';
    if (live && liveHash === `sha256:${sha256(backup)}`) done.add(name);
    else if (action === 'removed' && live) conflicts.push({ file, reason: 'recreated since the switch' });
    else if (action !== 'removed' && !live) conflicts.push({ file, reason: 'deleted since the switch' });
    else if (action !== 'removed' && liveHash !== hash) conflicts.push({ file, reason: 'edited since the switch' });
  }
  return { conflicts, done };
}

/**
 * Undo, step two: re-verify every shared user note INSIDE the user store write
 * lock (preventing cross-project TOCTOU overwrites) before restoring kept copies.
 * @returns {Promise<{restored:string[], failed:Array<{file:string, error:string}>, conflicts:Array<{file:string, reason:string}>}>}
 */
export async function restoreUserLayer({ userStore, notes, backupDir, done = new Set() }) {
  const restored = [];
  const failed = [];
  const conflicts = [];
  const dir = userStore._scopeDir('project');
  await userStore.withWriteTransaction(async () => {
    const checked = await userLayerUndoConflicts({ userStore, notes, backupDir });
    if (checked.conflicts.length > 0) {
      conflicts.push(...checked.conflicts);
      return;
    }
    const alreadyDone = new Set([...done, ...checked.done]);
    for (const { name } of notes) {
      if (alreadyDone.has(name)) {
        restored.push(name);
        continue;
      }
      try {
        const raw = await fs.readFile(path.join(backupRootOf(backupDir), name), 'utf8');
        await userStore._atomicWrite(path.join(dir, name), raw);
        restored.push(name);
      } catch (error) {
        failed.push({ file: `${USER_LAYER_PREFIX}${name}`, error: error?.message ?? String(error) });
      }
    }
    await userStore.refreshIndex('project');
  });
  return { restored, failed, conflicts };
}

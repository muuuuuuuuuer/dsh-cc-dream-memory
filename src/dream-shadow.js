/**
 * Dream works on a copy of the memory directory.
 *
 * The analyzer and the organizer write into that copy, never into the live
 * notes. When the run finishes the human sees a file-level diff and either
 * switches to the copy or throws it away. This is the upstream dream shape: a
 * run produces a new store, and adopting it is one explicit step.
 *
 * Nothing in this module writes to the live memory directory except
 * `switchShadow`, which backs the live notes up first.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from './store.js';
import { WIKI_INDEX_FILE, isMemoryNoteFile, isWikiFile } from './store-format.js';
import { mapNoteFiles } from './async-io.js';
import { affectsWikiLinks, wikiBatchProblems } from './wiki.js';
import { validRunId } from './dream-run.js';
import { USER_LAYER_PREFIX } from './user-layer.js';
import { hashText, mergeIndexText, publishStagedPages } from './store-publication.js';

export { hashText, mergeIndexText, dreamSwitchJournalPath, recoverDreamSwitch, startRestoreJournal } from './store-publication.js';

/** Directory holding the pending copy, beside the run artifacts. */
export function shadowDirOf(paths, runId) {
  if (!validRunId(runId)) throw new Error('Invalid Dream run ID');
  return path.join(paths.dreamsDir, runId, 'shadow');
}

/**
 * A paths object whose memory directory is the shadow copy. Its trash lives
 * inside the copy, so a page the run deletes never shows up in the live trash
 * and disappears with a discarded copy.
 */
export function shadowPathsOf(paths, dir) {
  return {
    ...paths,
    memoryDir: dir,
    indexFile: path.join(dir, 'MEMORY.md'),
    trashRoot: path.join(dir, '.trash'),
  };
}

/** Remove the pending copy, if any. */
export async function clearShadow(paths, runId) {
  await fs.rm(shadowDirOf(paths, runId), { recursive: true, force: true });
}

/**
 * Copy the live project notes into a fresh shadow directory.
 * @param {{store: import('./store.js').MemoryStore, paths: Record<string, string>}} input
 * @returns {Promise<{shadowStore: import('./store.js').MemoryStore, base: Record<string, string>}>}
 */
export async function prepareShadow({ store, paths, config, runId, userStore }) {
  await clearShadow(paths, runId);
  const shadowPaths = shadowPathsOf(paths, shadowDirOf(paths, runId));
  await fs.mkdir(shadowPaths.memoryDir, { recursive: true });
  const copyFrom = (from, prefix) => async ({ file }) => {
    try {
      const live = await from.readEntry(file, 'project');
      await fs.writeFile(path.join(shadowPaths.memoryDir, prefix + file), live.raw, 'utf8');
      return { file: prefix + file, hash: hashText(live.raw) };
    } catch (error) {
      // Wait for the other copy workers before a caller can clean up the shadow.
      return { error };
    }
  };
  const snapshots = [
    ...await mapNoteFiles(await store.listEntries('project'), copyFrom(store, '')),
    // Shared user notes, under a prefix: Dream reads and cites them but cannot change them (user-layer.js).
    ...(userStore ? await mapNoteFiles(await userStore.listEntries('project'), copyFrom(userStore, USER_LAYER_PREFIX)) : []),
  ];
  const failed = snapshots.find(({ error }) => error);
  if (failed) throw failed.error;
  const base = Object.fromEntries(snapshots.map(({ file, hash }) => [file, hash]));
  // Not a page, so not in the list above: Dream reads it like the live one.
  const catalog = await store.readEntry(WIKI_INDEX_FILE, 'project').catch(() => null);
  if (catalog) await fs.writeFile(path.join(shadowPaths.memoryDir, WIKI_INDEX_FILE), catalog.raw, 'utf8');
  const indexText = await store.indexText('project');
  if (typeof indexText === 'string' && indexText !== '') {
    await fs.writeFile(shadowPaths.indexFile, indexText, 'utf8');
  }
  // `.history` is keyed off the live project dir; the copy needs none (the
  // switch backs up the live notes), so its rewrites must not fill it.
  const shadowStore = new MemoryStore({ paths: shadowPaths, getConfig: () => ({ ...config, keepHistory: false }) });
  return { shadowStore, base };
}

/** Seal only changed pages and their index lines for later human review. */
export async function sealDreamDraft(paths, runId, shadowStore, files) {
  if (!validRunId(runId)) throw new Error('Invalid Dream run ID');
  const dir = path.join(paths.dreamsDir, runId, 'pending');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const draft = await captureShadowDraft(shadowStore, files);
  for (const { file, raw } of draft.pages) {
    if (raw !== null) await fs.writeFile(path.join(dir, file), raw, 'utf8');
  }
  await fs.writeFile(path.join(dir, 'MEMORY.md'), mergeIndexText('', draft.index, new Set(files)), 'utf8');
  return dir;
}

/** Save only pages Dream touched. The regular shadow remains disposable. */
export async function captureShadowDraft(shadowStore, files) {
  const pages = [];
  for (const file of new Set(files)) {
    const entry = await shadowStore.readEntry(file, 'project').catch((error) => {
      if (error?.code !== 'NOT_FOUND') throw error;
      return null;
    });
    pages.push({ file, raw: entry?.raw ?? null });
  }
  return { pages, index: await shadowStore.indexText('project') };
}

export async function restoreShadowDraft(shadowStore, draft, { exactIndex = false } = {}) {
  for (const { file, raw } of draft.pages) {
    if (raw === null) {
      await shadowStore.trashEntry(file, { scope: 'project', reason: 'restore Dream checkpoint' }).catch((error) => {
        if (error?.code !== 'NOT_FOUND') throw error;
      });
    } else {
      await shadowStore.restoreNoteBytes(file, raw);
    }
  }
  const index = exactIndex ? draft.index : mergeIndexText(await shadowStore.indexText('project'), draft.index,
    new Set(draft.pages.map(({ file }) => file)));
  await shadowStore.writeIndex(index, 'project');
  await shadowStore.syncWikiIndexFile?.();
}

/**
 * File-level difference between the live notes and the pending copy.
 *
 * With `base` (the snapshot hashes the copy was made from) the diff is what
 * the run changed: a copy page that still matches its snapshot is untouched
 * even if the live page moved on, and a live page newer than the snapshot is
 * not a removal. Live edits to pages the run did change are conflicts
 * ({@link shadowConflicts}).
 * @param {{store:object, shadowStore:object, base?:Record<string,string>}} input
 * @returns {Promise<{added: string[], changed: string[], removed: string[], files: Array<{file: string, action: 'added'|'changed'|'removed'}>}>}
 */
export async function diffShadow({ store, shadowStore, base }) {
  const copy = new Map((await shadowStore.listEntries('project')).map((entry) => [entry.file, entry]));
  const added = [];
  const changed = [];
  const removed = [];
  if (base && typeof base === 'object') {
    const has = (file) => Object.prototype.hasOwnProperty.call(base, file);
    const existing = [];
    for (const file of copy.keys()) (has(file) ? existing : added).push(file);
    const edited = await mapNoteFiles(existing, async (file) => {
      const there = await shadowStore.readEntry(file, 'project').then((item) => item.raw).catch(() => null);
      return hashText(there) !== base[file] ? file : undefined;
    });
    changed.push(...edited);
    for (const file of Object.keys(base)) {
      if (!copy.has(file)) removed.push(file);
    }
    return {
      added,
      changed,
      removed,
      files: [
        ...added.map((file) => ({ file, action: 'added' })),
        ...changed.map((file) => ({ file, action: 'changed' })),
        ...removed.map((file) => ({ file, action: 'removed' })),
      ],
    };
  }
  const live = new Map((await store.listEntries('project')).map((entry) => [entry.file, entry]));
  for (const [file, entry] of copy) {
    const before = live.get(file);
    if (!before) {
      added.push(file);
      continue;
    }
    // \`listEntries\` carries metadata only, so the body comparison reads both
    // sides in full (each store caches what it read for this operation).
    const [here, there] = await Promise.all([
      store.readEntry(file, 'project').then((item) => item.raw).catch(() => null),
      shadowStore.readEntry(file, 'project').then((item) => item.raw).catch(() => null),
    ]);
    if (
      before.name !== entry.name
      || before.description !== entry.description
      || hashText(here) !== hashText(there)
    ) changed.push(file);
  }
  for (const file of live.keys()) {
    if (!copy.has(file)) removed.push(file);
  }
  const files = [
    ...added.map((file) => ({ file, action: 'added' })),
    ...changed.map((file) => ({ file, action: 'changed' })),
    ...removed.map((file) => ({ file, action: 'removed' })),
  ];
  return { added, changed, removed, files };
}

/**
 * Notes edited while the run was building the copy.
 * @returns {Promise<Array<{file: string, reason: string}>>}
 */
export async function shadowConflicts({ store, base, files }) {
  if (files) {
    // MEMORY.md and wiki_index.md are generated, not pages: Dream may read them, but they never conflict.
    return mapNoteFiles([...files].filter(isMemoryNoteFile), async (file) => {
      const live = await store.readEntry(file, 'project').catch((error) => {
        if (error?.code !== 'NOT_FOUND') throw error;
        return null;
      });
      if (!Object.hasOwn(base ?? {}, file)) return live ? { file, reason: 'created while the dream ran' } : undefined;
      if (!live) return { file, reason: 'deleted while the dream ran' };
      if (hashText(live.raw) !== base[file]) return { file, reason: 'edited while the dream ran' };
      return undefined;
    });
  }
  const conflicts = [];
  if (base && typeof base === 'object') {
    // A note created after the snapshot is not in `base`; switchShadow would
    // otherwise treat it as "removed" and trash it. Treat it as a conflict.
    for (const entry of await store.listEntries('project')) {
      if (!Object.prototype.hasOwnProperty.call(base, entry.file)) {
        conflicts.push({ file: entry.file, reason: 'created while the dream ran' });
      }
    }
  }
  for (const [file, hash] of Object.entries(base ?? {})) {
    let live = null;
    try {
      live = await store.readEntry(file, 'project');
    } catch {
      live = null;
    }
    if (!live) {
      conflicts.push({ file, reason: 'deleted while the dream ran' });
      continue;
    }
    if (hashText(live.raw) !== hash) conflicts.push({ file, reason: 'edited while the dream ran' });
  }
  return conflicts;
}

/**
 * Apply the passed changes of the pending copy to the live notes.
 *
 * `files` are the changed files the human passed; every other file of the
 * copy is ignored. Order matters: the backup is complete before the first live
 * file changes, so a failure part-way through is recoverable by restoring that
 * directory.
 * @param {{store:object, shadowStore:object, paths:object, base?:Record<string,string>, stamp?:string, files:Iterable<string>}} input
 * @returns {Promise<{ok: boolean, error?: string, conflicts?: Array<{file:string,reason:string}>, backupDir?: string, counts?: Record<string, number>}>}
 */
export async function switchShadow({ store, readStore, shadowStore, paths, base, stamp = '', files, revisions, dependencies = [], beforePublish, recordSwitch }) {
  const passed = new Set(files);
  return store.withWriteTransaction(async () => {
    // Only a passed file can be overwritten, so only its live edits conflict.
    const required = new Set([...passed, ...dependencies]);
    const conflicts = await shadowConflicts({ store: readStore ?? store, base, files: required });
    if (conflicts.length > 0) return { ok: false, error: 'conflict', conflicts };
    const live = new Map((await store.listEntries('project')).map((entry) => [entry.file, entry]));
    const copy = new Map((await shadowStore.listEntries('project')).map((entry) => [entry.file, entry]));
    const liveFiles = new Set(live.keys());
    const changes = [...passed].map((file) => ({ file, op: copy.has(file) ? 'write' : 'delete' }));
    const staged = new Map();
    for (const change of changes) {
      let page;
      try {
        page = change.op === 'write' ? await shadowStore.readEntry(change.file, 'project') : null;
      } catch (error) {
        return { ok: false, error: 'switch-failed', cause: error?.message ?? String(error) };
      }
      const fingerprint = page ? hashText(page.raw) : 'removed';
      if (revisions && revisions.get(change.file) !== fingerprint) {
        return { ok: false, error: 'stale-dream', cause: 'The reviewed copy changed: ' + change.file };
      }
      staged.set(change.file, page);
      if (page && isWikiFile(change.file)) change.body = page.body;
    }
    if (affectsWikiLinks(liveFiles, changes)) {
      const problems = await wikiBatchProblems({ store, files: liveFiles, changes });
      if (problems.length > 0) return { ok: false, error: 'wiki-links', message: problems.join('\n') };
    }
    const revoked = await beforePublish?.() ?? [];
    if (revoked.length > 0) return { ok: false, error: 'evidence-required', files: revoked,
      message: 'A cited session was changed, withdrawn, or could not be read. Rebuild this proposal from available sources.' };
    return publishStagedPages({ store, shadowStore, paths, stamp, staged, live, passed, base, recordSwitch });
  });
}

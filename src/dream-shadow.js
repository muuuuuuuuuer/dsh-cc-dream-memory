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

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore, WIKI_INDEX_FILE, isMemoryNoteFile, isWikiFile, mapNoteFiles } from './store.js';
import { affectsWikiLinks, wikiBatchProblems } from './wiki.js';
import { validRunId } from './dream-run.js';
import { USER_LAYER_PREFIX, isUserLayerFile } from './user-layer.js';
import { buildUserPaths, projectLayout } from './paths.js';

/** Hash of one file's text, used to notice a note edited during a run. */
function hashText(value) {
  return crypto.createHash('sha256').update(Buffer.isBuffer(value) ? value : String(value ?? ''), 'utf8').digest('hex');
}

/** Directory holding the pending copy, beside the run artifacts. */
export function shadowDirOf(paths, runId) {
  if (runId && !validRunId(runId)) throw new Error('Invalid Dream run ID');
  return runId ? path.join(paths.dreamsDir, runId, 'shadow') : path.join(paths.dreamsDir, 'shadow');
}

/**
 * A paths object whose memory directory is the shadow copy. Its trash lives
 * inside the copy, so a page the run deletes never shows up in the live trash
 * and disappears with a discarded copy.
 */
export function shadowPathsOf(paths, dir = shadowDirOf(paths)) {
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
    // Shared user notes, under a prefix: Dream may propose changes to them, held for review (user-layer.js).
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
  const projectFiles = new Set([...files].filter((file) => !isUserLayerFile(file)));
  await fs.writeFile(path.join(dir, 'MEMORY.md'), mergeIndexText('', draft.index, projectFiles), 'utf8');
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
      const { target } = shadowStore._entryTarget(file, 'project');
      await shadowStore._atomicWrite(target, raw);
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

const INDEX_FILE_RE = /\]\(([^)\s]+\.md)\)/u;

/**
 * The live index with the lines of the passed files taken from the copy. A
 * rejected file keeps its live line; a passed removal keeps the copy's
 * `MOVED TO` stub when it has one.
 */
export function mergeIndexText(liveText, shadowText, passed) {
  const fileOf = (line) => INDEX_FILE_RE.exec(line)?.[1] ?? '';
  const copyLines = new Map();
  for (const line of String(shadowText).split('\n')) {
    const file = fileOf(line);
    if (file !== '' && !copyLines.has(file)) copyLines.set(file, line);
  }
  const out = [];
  const placed = new Set();
  for (const line of String(liveText).split('\n')) {
    const file = fileOf(line);
    if (file === '' || !passed.has(file)) {
      out.push(line);
      continue;
    }
    if (copyLines.has(file)) {
      out.push(copyLines.get(file));
      placed.add(file);
    }
  }
  const added = [...copyLines].filter(([file]) => passed.has(file) && !placed.has(file)).map(([, line]) => line);
  return `${[...out, ...added].join('\n').replace(/\n+$/u, '')}\n`;
}

export function dreamSwitchJournalPath(paths) {
  return path.join(paths.projectDir, '.dream-switch.json');
}

function recoveryUserStore(projectStore) {
  const paths = buildUserPaths({ memoryRoot: projectStore.paths.root });
  return new MemoryStore({ paths, getConfig: () => projectStore.config,
    writeRecovery: { file: dreamSwitchJournalPath(paths), recover: recoverDreamSwitch } });
}

/** A shared store can recover its own interrupted publication before serving any project. */
export async function journalSharedDream(store, project, stamp, entries) {
  const owner = path.basename(project.projectDir);
  if (path.dirname(project.projectDir) !== path.join(project.root, 'projects')) {
    throw new Error('Unsupported owner of a shared Dream transaction');
  }
  await store._atomicWrite(dreamSwitchJournalPath(store.paths), JSON.stringify({ mode: 'shared', owner, stamp, entries }));
}

async function recoverSharedDream(store, { owner, stamp, entries }) {
  const { paths } = store;
  if (paths.projectDir !== buildUserPaths({ memoryRoot: paths.root }).projectDir
    || typeof owner !== 'string' || !/^[^/\\:]+$/u.test(owner) || owner === '.' || owner === '..'
    || !/^[0-9TZ-]+$/u.test(stamp) || !Array.isArray(entries)) {
    throw new Error('Invalid shared Dream switch journal');
  }
  const project = projectLayout(path.join(paths.root, 'projects', owner));
  const raw = await store._readText(project.stateFile);
  if (!raw || JSON.parse(raw)?.dreamSwitchReceipt !== stamp) {
    await recoverUserLayer(store, path.join(project.dreamsDir, stamp), entries);
  }
  await fs.rm(dreamSwitchJournalPath(paths), { force: true });
}

async function recoverUserLayer(store, backupBatch, entries) {
  const userPaths = store.paths;
  const backupRoot = path.join(backupBatch, 'user-layer');
  await store.withWriteTransaction(async () => {
    const restore = [];
    const touched = new Set();
    for (const item of entries) {
      if (!item || typeof item.name !== 'string' || !isMemoryNoteFile(item.name)
        || (item.userDir !== undefined && path.relative(userPaths.memoryDir, item.userDir) !== '')) {
        throw new Error('Invalid shared Dream recovery record');
      }
      const target = path.join(userPaths.memoryDir, item.name);
      const current = await store._readText(target);
      const currentHash = current === undefined ? null : hashText(current);
      if (currentHash !== item.before && currentHash !== item.after) {
        console.warn('[cc-memory] shared Dream recovery preserved a newer edit of ' + item.name);
        continue;
      }
      touched.add(item.name);
      if (currentHash === item.before) continue;
      const original = item.before === null ? null : await fs.readFile(path.join(backupRoot, item.name), 'utf8');
      if (original !== null && hashText(original) !== item.before) throw new Error('Shared Dream backup changed for ' + item.name);
      restore.push({ target, original });
    }
    if (touched.size === 0) return;
    const backupIndex = await fs.readFile(path.join(backupRoot, 'MEMORY.md'), 'utf8');
    for (const { target, original } of restore) {
      if (original === null) await fs.rm(target, { force: true });
      else await store._atomicWrite(target, original);
    }
    await store.writeIndex(mergeIndexText(await store.indexText('project'), backupIndex, touched), 'project');
    await store.refreshIndex('project');
  });
}

/** The caller holds the project write lock, including during startup recovery. */
export async function recoverDreamSwitch(store, userStore) {
  const { paths } = store;
  const journalPath = dreamSwitchJournalPath(paths);
  const raw = await store._readText(journalPath);
  if (raw === undefined) return;
  const journal = JSON.parse(raw);
  if (journal.mode === 'shared') return recoverSharedDream(store, journal);
  const { stamp, files, mode, committed, userLayer, sharedUser } = journal;
  if (!/^[0-9TZ-]+$/u.test(stamp) || !Array.isArray(files)
    || files.some(({ file }) => !isMemoryNoteFile(file))) {
    throw new Error('Invalid Dream switch recovery record');
  }
  const restoreMode = mode === 'restore';
  let state = {};
  if (!restoreMode) {
    try {
      const stateRaw = await store._readText(paths.stateFile);
      state = stateRaw ? JSON.parse(stateRaw) : {};
    } catch {
      state = {};
    }
  }
  const backupBatch = path.join(paths.dreamsDir, restoreMode ? 'restore-' + stamp : stamp);
  const backup = path.join(backupBatch, 'memory');
  if (!restoreMode && sharedUser === true) {
    await (userStore ?? recoveryUserStore(store)).withWriteTransaction(() => {});
  }
  if (restoreMode ? !committed : state?.dreamSwitchReceipt !== stamp) {
    // Check all targets before restoring any. A manual edit while the host was
    // stopped is neither the published revision nor the one we backed up.
    const restore = [];
    for (const { file, before, after } of files) {
      const target = path.join(paths.memoryDir, file);
      const current = restoreMode ? await fs.readFile(target).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      }) : await store._readText(target);
      const currentHash = current === undefined ? null : hashText(current);
      if (currentHash === before) continue;
      if (currentHash !== after) throw new Error('Dream recovery conflicts with an external edit of ' + file);
      const original = before === null ? null : await fs.readFile(path.join(backup, file), restoreMode ? undefined : 'utf8');
      if (original !== null && hashText(original) !== before) throw new Error('Dream recovery backup changed for ' + file);
      restore.push({ target, original });
    }
    const index = await fs.readFile(path.join(backup, 'MEMORY.md'), 'utf8');
    for (const { target, original } of restore) {
      if (original === null) await fs.rm(target, { force: true });
      else await store._atomicWrite(target, original);
    }
    await store._atomicWrite(paths.indexFile, index);
    await store.syncWikiIndexFile();
    if (!restoreMode && Array.isArray(userLayer) && userLayer.length > 0) {
      await recoverUserLayer(userStore ?? recoveryUserStore(store), backupBatch, userLayer);
    }
    await fs.rm(path.join(backupBatch, 'meta.json'), { force: true });
  }
  await fs.rm(journalPath, { force: true });
  if (restoreMode) await fs.rm(backupBatch, { recursive: true, force: true }).catch(() => {});
}

/** Use the same durable publication journal for an ordinary backup or trash restore. */
export async function startRestoreJournal(store, plan) {
  const { paths } = store;
  const stamp = String(Date.now()) + '-' + String(crypto.randomInt(100_000_000));
  const backup = path.join(paths.dreamsDir, 'restore-' + stamp, 'memory');
  await fs.mkdir(backup, { recursive: true });
  await fs.copyFile(paths.indexFile, path.join(backup, 'MEMORY.md'));
  for (const { name, previous } of plan) {
    if (previous !== undefined) await store._atomicWrite(path.join(backup, name), previous);
  }
  const files = plan.map(({ name, previous, next }) => ({
    file: name, before: previous === undefined ? null : hashText(previous), after: hashText(next),
  }));
  const journal = { stamp, files, mode: 'restore' };
  const file = dreamSwitchJournalPath(paths);
  await store._atomicWrite(file, JSON.stringify(journal));
  return async () => {
    await store._atomicWrite(file, JSON.stringify({ ...journal, committed: true }));
    await recoverDreamSwitch(store).catch((error) => console.warn('[cc-memory] clear restore journal:', error?.message ?? error));
  };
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
export async function switchShadow({ store, readStore, userStore, shadowStore, paths, base, stamp = '', files, revisions, dependencies = [], beforePublish, recordSwitch }) {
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
    const backupStamp = stamp || Date.now().toString();
    const backupDir = path.join(paths.dreamsDir, backupStamp, 'memory');
    await fs.mkdir(backupDir, { recursive: true });
    await fs.cp(paths.memoryDir, backupDir, { recursive: true });
    const journalPath = dreamSwitchJournalPath(paths);
    const journal = {
      stamp: backupStamp,
      files: [...staged].map(([file, page]) => ({
        file,
        before: base?.[file] ?? null,
        after: page ? hashText(page.raw) : null,
      })),
    };
    await store._atomicWrite(journalPath, JSON.stringify(journal));
    const counts = { added: 0, changed: 0, removed: 0 };
    try {
      for (const [file, page] of staged) {
        if (page) {
          await store._atomicWrite(path.join(paths.memoryDir, file), page.raw);
          counts[live.has(file) ? 'changed' : 'added'] += 1;
        } else if (live.has(file)) {
          await store.trashEntry(file, { scope: 'project', reason: 'dream consolidation' });
          counts.removed += 1;
        }
      }
      await store.writeIndex(mergeIndexText(await store.indexText('project'), await shadowStore.indexText('project'), passed), 'project');
      await store.refreshIndex('project');
      const updateJournal = async (patch) => {
        Object.assign(journal, patch);
        await store._atomicWrite(journalPath, JSON.stringify(journal));
      };
      await recordSwitch?.({ backupDir, counts, switchReceipt: backupStamp, updateJournal });
    } catch (error) {
      const rollbackFailed = [];
      try {
        await recoverDreamSwitch(store, userStore);
      } catch (rollbackError) {
        rollbackFailed.push({ file: '.dream-switch.json', error: String(rollbackError?.message ?? rollbackError) });
      }
      return { ok: false, error: 'switch-failed', partial: rollbackFailed.length > 0,
        backupDir, rollbackFailed, cause: error?.message ?? String(error) };
    }
    // If cleanup is interrupted, the state receipt tells the next opener that
    // publication committed and the live pages must be kept.
    await fs.rm(journalPath, { force: true }).catch((error) => {
      console.warn('[cc-memory] clear committed Dream journal:', error?.message ?? error);
    });
    return { ok: true, backupDir, counts };
  });
}

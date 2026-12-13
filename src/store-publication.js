/** Journal, publication and recovery of an approved set of note revisions. */

import { warn } from './log.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { isMemoryNoteFile } from './store-format.js';

/** Hash of one file's text, used to notice a note edited during a run. */
export function hashText(value) {
  return crypto.createHash('sha256').update(Buffer.isBuffer(value) ? value : String(value ?? ''), 'utf8').digest('hex');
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

/** The caller holds the project write lock, including during startup recovery. */
export async function recoverDreamSwitch(store) {
  const { paths } = store;
  const journalPath = dreamSwitchJournalPath(paths);
  const raw = await store.backend.readText(journalPath);
  if (raw === undefined) return;
  const journal = JSON.parse(raw);
  const { stamp, files, mode, committed } = journal;
  if (!/^[0-9TZ-]+$/u.test(stamp) || !Array.isArray(files)
    || files.some(({ file }) => !isMemoryNoteFile(file))) {
    throw new Error('Invalid Dream switch recovery record');
  }
  const restoreMode = mode === 'restore';
  let state = {};
  if (!restoreMode) {
    try {
      const stateRaw = await store.backend.readText(paths.stateFile);
      state = stateRaw ? JSON.parse(stateRaw) : {};
    } catch {
      state = {};
    }
  }
  const backupBatch = path.join(paths.dreamsDir, restoreMode ? 'restore-' + stamp : stamp);
  const backup = path.join(backupBatch, 'memory');
  if (restoreMode ? !committed : state?.dreamSwitchReceipt !== stamp) {
    // Check all targets before restoring any. A manual edit while the host was
    // stopped is neither the published revision nor the one we backed up.
    const restore = [];
    for (const { file, before, after } of files) {
      const target = path.join(paths.memoryDir, file);
      const current = restoreMode ? await store.backend.readFile(target).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      }) : await store.backend.readText(target);
      const currentHash = current === undefined ? null : hashText(current);
      if (currentHash === before) continue;
      if (currentHash !== after) throw new Error('Dream recovery conflicts with an external edit of ' + file);
      const original = before === null ? null : await store.backend.readFile(path.join(backup, file), restoreMode ? undefined : 'utf8');
      if (original !== null && hashText(original) !== before) throw new Error('Dream recovery backup changed for ' + file);
      restore.push({ target, original });
    }
    const index = await store.backend.readFile(path.join(backup, 'MEMORY.md'), 'utf8');
    for (const { target, original } of restore) {
      if (original === null) await store.backend.rm(target, { force: true });
      else await store.backend.atomicWrite(target, original);
    }
    await store.backend.atomicWrite(paths.indexFile, index);
    await store.syncWikiIndexFile();
    await store.backend.rm(path.join(backupBatch, 'meta.json'), { force: true });
  }
  await store.backend.rm(journalPath, { force: true });
  if (restoreMode) await store.backend.rm(backupBatch, { recursive: true, force: true }).catch(() => {});
}

/** Use the same durable publication journal for an ordinary backup or trash restore. */
export async function startRestoreJournal(store, plan) {
  const { paths } = store;
  const stamp = String(Date.now()) + '-' + String(crypto.randomInt(100_000_000));
  const backup = path.join(paths.dreamsDir, 'restore-' + stamp, 'memory');
  await store.backend.mkdir(backup, { recursive: true });
  await store.backend.copyFile(paths.indexFile, path.join(backup, 'MEMORY.md'));
  for (const { name, previous } of plan) {
    if (previous !== undefined) await store.backend.atomicWrite(path.join(backup, name), previous);
  }
  const files = plan.map(({ name, previous, next }) => ({
    file: name, before: previous === undefined ? null : hashText(previous), after: hashText(next),
  }));
  const journal = { stamp, files, mode: 'restore' };
  const file = dreamSwitchJournalPath(paths);
  await store.backend.atomicWrite(file, JSON.stringify(journal));
  return async () => {
    await store.backend.atomicWrite(file, JSON.stringify({ ...journal, committed: true }));
    await recoverDreamSwitch(store).catch((error) => warn('clear restore journal', error));
  };
}

/**
 * Write `meta.json` beside the backup copy: what changed, which files, the
 * hashes the switch produced (undo refuses when a note moved since).
 */
export async function writeSwitchMeta(store, paths, payload) {
  const backupDir = payload.backupDir;
  const dir = path.dirname(backupDir);
  const diff = Array.isArray(payload.files) ? payload.files : [];
  const created = diff.filter((item) => item.action === 'added').map((item) => item.file);
  const rewritten = diff.filter((item) => item.action === 'changed').map((item) => item.file);
  const removed = diff.filter((item) => item.action === 'removed').map((item) => item.file);
  const hashes = {};
  for (const file of [...created, ...rewritten]) {
    hashes[file] = `sha256:${hashText(await store.backend.readFile(path.join(paths.memoryDir, file), 'utf8'))}`;
  }
  await store.backend.atomicWrite(path.join(dir, 'meta.json'), `${JSON.stringify({
    kind: 'dream-switch',
    stamp: payload.stamp,
    appliedAt: Date.now(),
    runId: payload.runId,
    summary: payload.summary,
    sessions: payload.sessions,
    ...(payload.proposalId ? { proposalId: payload.proposalId, readRanges: payload.readRanges } : {}),
    counts: payload.counts,
    files: diff.map((item) => item.file),
    created,
    rewritten,
    removed,
    // Changes the reviewer accepted after reading the diff, without a checked source.
    confirmedWithoutSource: Array.isArray(payload.confirmedWithoutSource) ? payload.confirmedWithoutSource : [],
    evidence: payload.evidence,
    ...(payload.priorVerification ? { priorVerification: payload.priorVerification } : {}),
    backupDir,
    hashes,
  }, null, 2)}\n`);
}

/** Commit only validated pages while the caller holds the store write transaction. */
export async function publishStagedPages({ store, shadowStore, paths, stamp, staged, live, passed, base, recordSwitch }) {
  const backupStamp = stamp || Date.now().toString();
  const backupDir = path.join(paths.dreamsDir, backupStamp, 'memory');
  await store.backend.mkdir(backupDir, { recursive: true });
  await store.backend.cp(paths.memoryDir, backupDir, { recursive: true });
  const journalPath = dreamSwitchJournalPath(paths);
  const journal = {
    stamp: backupStamp,
    files: [...staged].map(([file, page]) => ({
      file,
      before: base?.[file] ?? null,
      after: page ? hashText(page.raw) : null,
    })),
  };
  await store.backend.atomicWrite(journalPath, JSON.stringify(journal));
  const counts = { added: 0, changed: 0, removed: 0 };
  try {
    for (const [file, page] of staged) {
      if (page) {
        await store.backend.atomicWrite(path.join(paths.memoryDir, file), page.raw);
        counts[live.has(file) ? 'changed' : 'added'] += 1;
      } else if (live.has(file)) {
        await store.trashEntry(file, { scope: 'project', reason: 'dream consolidation' });
        counts.removed += 1;
      }
    }
    await store.writeIndex(mergeIndexText(await store.indexText('project'), await shadowStore.indexText('project'), passed), 'project');
    await store.refreshIndex('project');
    await recordSwitch?.({ backupDir, counts, switchReceipt: backupStamp });
  } catch (error) {
    const rollbackFailed = [];
    try {
      await recoverDreamSwitch(store);
    } catch (rollbackError) {
      rollbackFailed.push({ file: '.dream-switch.json', error: String(rollbackError?.message ?? rollbackError) });
    }
    return { ok: false, error: 'switch-failed', partial: rollbackFailed.length > 0,
      backupDir, rollbackFailed, cause: error?.message ?? String(error) };
  }
  // If cleanup is interrupted, the state receipt tells the next opener that
  // publication committed and the live pages must be kept.
  await store.backend.rm(journalPath, { force: true }).catch((error) => {
    warn('clear committed Dream journal', error);
  });
  return { ok: true, backupDir, counts };
}

/** Backup browsing, import, export and restore requests. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { memorySourceStatus } from './memory-source-policy.js';
import { detectImportFormat, exportClaudeMemory, exportFullBackup, importClaudeMemory, importFullBackup } from './import-export.js';
import { restoreBatch } from './store-restore.js';
import { isMemoryNoteFile } from './store-format.js';
import { mapNoteFiles } from './async-io.js';
import { isInside } from './paths.js';
import { coded, requireStore, panelFile } from './status-common.js';

/**
 * Validate one single path component (a backup/trash batch id or a file name).
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function safeComponent(value, label) {
  if (typeof value !== 'string') throw coded('invalid-id', `${label} is required`);
  const name = value.trim();
  if (
    name === '' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    path.isAbsolute(name)
  ) {
    throw coded('invalid-id', `invalid ${label}: ${String(value)}`);
  }
  return name;
}

/** Parse a batch directory name (`YYYY-MM-DDTHH-MM-SS[-MMMZ]`) into a millisecond timestamp. */
function timestampOf(name, fallback) {
  const iso = name.replace(
    /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3})Z)?/,
    (_match, date, hour, minute, second, ms) => (ms !== undefined ? `${date}T${hour}:${minute}:${second}.${ms}Z` : `${date}T${hour}:${minute}:${second}`),
  );
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function readJsonSafe(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function listDirFiles(dir, { notesOnly = false } = {}) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((file) => notesOnly ? isMemoryNoteFile(file) : !file.endsWith('.reason.txt'))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Resolve one backup batch under `<projectDir>/.dreams/`: Dream switch batches store notes inside
 * `<stamp>/memory/` with `meta.json` (`kind: 'dream-switch'`). Dream run directories are never backups.
 */
async function resolveBackupBatch(baseDir, id, dirInfo) {
  if (typeof baseDir !== 'string' || baseDir === '' || typeof id !== 'string' || id === '') {
    return null;
  }
  const dir = path.resolve(baseDir, id);
  if (!isInside(baseDir, dir) || path.resolve(dir) === path.resolve(baseDir)) return null;
  let info = dirInfo;
  if (!info) {
    try {
      info = await fs.lstat(dir);
    } catch {
      return null;
    }
  }
  if (!info.isDirectory()) return null;
  const meta = await readJsonSafe(path.join(dir, 'meta.json'));
  if (meta?.kind === 'dream-switch') {
    const sourceDir = path.join(dir, 'memory');
    const memInfo = await fs.lstat(sourceDir).catch(() => null);
    if (!memInfo?.isDirectory()) return null;
    const appliedAt = Number(meta.appliedAt);
    return {
      id,
      at: Number.isFinite(appliedAt) && appliedAt > 0 ? appliedAt : timestampOf(id, info.mtimeMs),
      sourceDir,
      files: await listDirFiles(sourceDir, { notesOnly: true }),
    };
  }
  return null;
}

/**
 * List timestamped batches (dream backups or trash batches) newest first.
 * @param {string} baseDir
 * @returns {Promise<Array<{id:string, at:number, files:string[]}>>}
 */
export async function listBatches(baseDir) {
  if (typeof baseDir !== 'string' || baseDir === '') return [];
  let names;
  try {
    names = await fs.readdir(baseDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const items = [];
  for (const name of names) {
    const dir = path.join(baseDir, name);
    let info;
    try {
      info = await fs.stat(dir);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    items.push({ id: name, at: timestampOf(name, info.mtimeMs), files: await listDirFiles(dir) });
  }
  items.sort((left, right) => right.at - left.at || right.id.localeCompare(left.id));
  return items;
}

/** List restorable Dream backups under `<projectDir>/.dreams/`, newest first. */
async function listBackupBatches(baseDir) {
  if (typeof baseDir !== 'string' || baseDir === '') return [];
  let names;
  try {
    names = await fs.readdir(baseDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const items = [];
  for (const name of names) {
    const batch = await resolveBackupBatch(baseDir, name);
    if (!batch || batch.files.length === 0) continue;
    items.push({ id: batch.id, at: batch.at, files: batch.files });
  }
  items.sort((left, right) => right.at - left.at || right.id.localeCompare(left.id));
  return items;
}

export function createBackupService(rt) {
  /** Dream backups under `<projectDir>/.dreams/`, newest first. */
  async function backups(pctx) {
    return { items: await listBackupBatches(pctx?.paths?.dreamsDir) };
  }

  /** Trash batches under `<projectDir>/.trash/`, newest first. */
  async function trash(pctx) {
    const user = await rt.userContext?.(pctx);
    const [projectItems, userItems] = await Promise.all([listBatches(pctx?.paths?.trashRoot), listBatches(user?.paths.trashRoot)]);
    return { items: [...projectItems, ...userItems.map((item) => ({ ...item, id: `user/${item.id}` }))].sort((a, b) => b.at - a.at) };
  }

  /**
   * Restore one dream backup or trashed file back into the memory directory and
   * repair the index. Writes a changelog audit line.
   * @param {object} pctx
   * @param {{kind?:'backup'|'trash',id?:string,file?:string}} [request]
   * @returns {Promise<{restored:string[], reconciled:{missing:string[],dangling:string[]}}>}
   */
  async function restore(pctx, request = {}) {
    const kind = String(request?.kind ?? '').toLowerCase();
    if (kind !== 'backup' && kind !== 'trash') {
      throw coded('invalid-kind', 'restore kind must be "backup" or "trash"');
    }
    const requestedId = typeof request.id === 'string' ? request.id : '';
    const { target, file: rawId, prefix } = await panelFile(rt, pctx, kind === 'trash' ? requestedId : '');
    const id = safeComponent(kind === 'trash' ? rawId : requestedId, 'restore id');
    const store = requireStore(target);
    const paths = target?.paths ?? {};
    const baseDir = kind === 'backup' ? paths.dreamsDir : paths.trashRoot;
    if (typeof baseDir !== 'string' || baseDir === '') {
      throw coded('unavailable', `the ${kind} directory is unavailable`);
    }
    const batchDir = path.resolve(baseDir, id);
    if (!isInside(baseDir, batchDir) || path.resolve(batchDir) === path.resolve(baseDir)) throw coded('invalid-id', `unknown ${kind}: ${id}`);
    let info;
    try {
      info = await fs.lstat(batchDir);
    } catch {
      throw coded('not-found', `unknown ${kind}: ${id}`);
    }
    if (!info.isDirectory()) throw coded('not-found', `unknown ${kind}: ${id}`);
    const requestedFile =
      request?.file === undefined || request?.file === null || request?.file === ''
        ? ''
        : safeComponent(request.file, 'restore file');
    let sourceDir = batchDir;
    let available;
    if (kind === 'backup') {
      const batch = await resolveBackupBatch(baseDir, id, info);
      if (!batch) throw coded('not-found', `unknown ${kind}: ${id}`);
      sourceDir = batch.sourceDir;
      available = batch.files;
    } else {
      const names = await fs.readdir(sourceDir, { withFileTypes: true });
      available = names
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter(isMemoryNoteFile);
    }
    const selected = requestedFile === '' ? available : available.filter((name) => name === requestedFile);
    if (selected.length === 0) {
      throw coded('not-found', `the ${kind} batch ${id} has no matching files`);
    }
    const memoryDir = typeof paths.memoryDir === 'string' ? paths.memoryDir : '';
    if (memoryDir === '') throw coded('no-project', 'the memory directory is unavailable');
    const { restored, audit } = await restoreBatch(store, { selected, sourceDir, kind }).catch(async error => {
      if (error.code === 'restore-partial') await rt.invalidateMemory(pctx, 'restore', prefix ? 'user' : 'project');
      throw error;
    });
    const reconciled = {
      missing: Array.isArray(audit?.appended) ? audit.appended : [],
      dangling: Array.isArray(audit?.removed) ? audit.removed : [],
    };
    const changelog = [
      `## ${new Date().toISOString()}`,
      `- restore: kind=${kind} id=${id} files=${restored.length}${requestedFile === '' ? '' : ` file=${requestedFile}`}`,
    ].join('\n');
    try {
      await store.writeChangelog(changelog);
    } catch {
      /* the restore already happened; the audit line is best-effort */
    }
    await rt.invalidateMemory(pctx, 'restore', prefix ? 'user' : 'project');
    return { restored: restored.map((file) => prefix + file), reconciled };
  }

  /**
   * Import a Claude Code memory directory or full plugin backup through `src/import-export.js`.
   * @param {object} pctx
   * @param {{sourceDir?:string,format?:'auto'|'claude'|'full',overwrite?:boolean}} [request]
   */
  async function importMemory(pctx, request = {}) {
    const store = requireStore(pctx);
    const sourceDir = String(request?.sourceDir ?? '').trim();
    if (sourceDir === '') throw coded('invalid-path', 'a source directory path is required');
    const requestedFormat = String(request?.format ?? 'auto').toLowerCase();
    if (!['auto', 'claude', 'full'].includes(requestedFormat)) {
      throw coded('invalid-format', 'format must be "auto", "claude", or "full"');
    }
    const format = requestedFormat === 'auto' ? await detectImportFormat(sourceDir) : requestedFormat;
    const user = format === 'full' ? await rt.userContext?.(pctx) : null;
    const result = format === 'full'
      ? await importFullBackup({
        paths: pctx.paths,
        sourceDir,
        store,
        userStore: user?.store,
        state: pctx.state,
        overwrite: request?.overwrite === true,
      })
      : await importClaudeMemory({ paths: pctx.paths, sourceDir, store });
    if (result && result.ok === false) {
      throw coded(
        typeof result.error === 'string' ? result.error : 'import-failed',
        `import failed: ${result.error ?? 'unknown error'}`,
      );
    }
    const imported = Array.isArray(result?.imported) ? result.imported : [];
    const userImported = Array.isArray(result?.userImported) ? result.userImported : [];
    const sourceAvailability = { available: 0, unavailable: [] };
    if (format !== 'claude') {
      const inspect = await memorySourceStatus(rt, pctx).catch(() => null);
      const inspectUser = userImported.length ? await memorySourceStatus(rt, { ...pctx, paths: user.paths }).catch(() => null) : null;
      const checkImported = (files, layerStore, sourceStatus, prefix = '') => mapNoteFiles(files, async (file) => {
        if (!sourceStatus) return { file, reason: 'source-check-unavailable' };
        try {
          const status = await sourceStatus(await layerStore.readEntry(file.slice(prefix.length)));
          return status.reason ? { file, ...status } : undefined;
        } catch {
          return { file, reason: 'source-check-unavailable' };
        }
      });
      sourceAvailability.unavailable = await checkImported(imported, store, inspect);
      if (userImported.length) sourceAvailability.unavailable.push(...await checkImported(userImported, user.store, inspectUser, 'user/'));
      sourceAvailability.available = imported.length + userImported.length - sourceAvailability.unavailable.length;
    }
    if (imported.length || userImported.length || result.rulesRestored) {
      await rt.invalidateMemory(pctx, result.rulesRestored ? 'rules' : 'import', userImported.length ? 'user' : 'project');
    }
    return {
      ok: true,
      format,
      imported,
      ...(Array.isArray(result?.wikiImported) ? { wikiImported: result.wikiImported } : {}),
      ...(Array.isArray(result?.userImported) ? { userImported: result.userImported } : {}),
      ...(result?.rulesRestored !== undefined ? { rulesRestored: result.rulesRestored } : {}),
      ...(format !== 'claude' ? { sourceAvailability } : {}),
      skipped: Array.isArray(result?.skipped) ? result.skipped : [],
      errors: Array.isArray(result?.errors) ? result.errors : [],
      sourceDir: typeof result?.sourceDir === 'string' ? result.sourceDir : sourceDir,
    };
  }

  /**
   * Export this project's memory into a Claude Code layout or full plugin backup through
   * `src/import-export.js`.
   * @param {object} pctx
   * @param {{targetDir?:string,format?:'claude'|'full'}} [request]
   */
  async function exportMemory(pctx, request = {}) {
    const store = requireStore(pctx);
    const targetDir = String(request?.targetDir ?? '').trim();
    if (targetDir === '') throw coded('invalid-path', 'a target directory path is required');
    const format = String(request?.format ?? 'claude').toLowerCase();
    if (!['claude', 'full'].includes(format)) {
      throw coded('invalid-format', 'format must be "claude" or "full"');
    }
    const user = format === 'full' ? await rt.userContext?.(pctx) : null;
    let allowClaudeEntry;
    if (format === 'claude') {
      const statusOf = await memorySourceStatus(rt, pctx).catch(() => null);
      allowClaudeEntry = statusOf ? async (entry) => !(await statusOf(entry)).reason : () => false;
    }
    const result = format === 'full'
      ? await exportFullBackup({
        paths: pctx.paths,
        targetDir,
        store,
        userStore: user?.store,
        state: pctx.state,
      })
      : await exportClaudeMemory({ paths: pctx.paths, targetDir, store, allowEntry: allowClaudeEntry });
    if (result && result.ok === false) {
      throw coded(
        typeof result.error === 'string' ? result.error : 'export-failed',
        `export failed: ${result.error ?? 'unknown error'}`,
      );
    }
    const exportedFiles = Array.isArray(result?.exported) ? result.exported : [];
    return {
      ok: true,
      format,
      // The HTTP contract reports a count; the file list rides along for the UI.
      exported: exportedFiles.length,
      exportedFiles,
      ...(Array.isArray(result?.wikiExported) ? { wikiExported: result.wikiExported } : {}),
      ...(Array.isArray(result?.userExported) ? { userExported: result.userExported } : {}),
      ...(result?.conflicts?.length ? { conflicts: result.conflicts } : {}),
      targetDir: format === 'full' && typeof result?.targetDir === 'string' && result.targetDir !== '' ? result.targetDir : targetDir,
      rules: result?.rules === true,
    };
  }

  return { backups, trash, restore, importMemory, exportMemory };
}

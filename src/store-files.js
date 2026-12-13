/** Per-project filesystem operations, caches, locking and transaction lifetime. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry, retryFile } from './atomic-file.js';
import { withFileLock } from './lock.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { warn } from './log.js';
import { isInside } from './paths.js';
import { INDEX_NAME, CHANGELOG_NAME, CASE_INSENSITIVE_FS, memoryError, isMissing, validateFileName } from './store-format.js';

const writeTransaction = new AsyncLocalStorage();

export class StorageBackend {
  /**
   * @param {{ paths: Record<string, string>, getConfig: () => Record<string, any> }} input
   *   `paths` is the object returned by `src/paths.js`. The store reads every
   *   setting through `getConfig` on demand, so runtime toggles take effect in
   *   an already-created store without a reload.
   */
  constructor({ paths, getConfig, writeRecovery } = {}) {
    if (!paths || typeof paths !== 'object') {
      throw new TypeError('MemoryStore requires a paths object');
    }
    if (typeof paths.memoryDir !== 'string' || paths.memoryDir === '') {
      throw new TypeError('MemoryStore requires paths.memoryDir');
    }
    this._paths = StorageBackend.resolvePaths(paths);
    if (typeof getConfig !== 'function') throw new TypeError('MemoryStore requires getConfig');
    this._getConfig = getConfig;
    this._writeRecovery = writeRecovery;
    this._tail = Promise.resolve();
    // Content cache: one read per file per operation. Entries are validated
    // with stat (mtime + size) so an edit made outside the store is still
    // seen, and every write clears the cache (see `run`).
    this._contentCache = new Map();
    // Real topic-file reads (cache misses). Exposed as a counter so tests and
    // the health payload can report how much disk a request actually costs.
    this.contentReads = 0;
  }

  /**
   * Normalize a paths object, deriving any optional field the caller omitted so
   * the store still works with a minimal `{ memoryDir }`.
   * @param {Record<string, string>} paths
   * @returns {Record<string, string>}
   */
  static resolvePaths(paths) {
    const memoryDir = path.resolve(String(paths.memoryDir));
    const projectDir = paths.projectDir ? path.resolve(String(paths.projectDir)) : path.dirname(memoryDir);
    const root = paths.root ? path.resolve(String(paths.root)) : path.dirname(projectDir);
    return {
      ...paths,
      root,
      projectDir,
      memoryDir,
      indexFile: paths.indexFile ? path.resolve(String(paths.indexFile)) : path.join(memoryDir, INDEX_NAME),
      stateFile: paths.stateFile ? path.resolve(String(paths.stateFile)) : path.join(projectDir, '.state.json'),
      lockFile: paths.lockFile ? path.resolve(String(paths.lockFile)) : path.join(projectDir, '.consolidate-lock'),
      changelogFile: paths.changelogFile
        ? path.resolve(String(paths.changelogFile))
        : path.join(projectDir, CHANGELOG_NAME),
      dreamsDir: paths.dreamsDir ? path.resolve(String(paths.dreamsDir)) : path.join(projectDir, '.dreams'),
      // v10 cross-process write lock (Lead's paths.writeLockFile when present).
      writeLockFile: paths.writeLockFile
        ? path.resolve(String(paths.writeLockFile))
        : path.join(projectDir, '.write.lock'),
    };
  }

  /** Resolved absolute paths used by this store. */
  get paths() {
    return this._paths;
  }

  /** Live plugin config used by this store. */
  get config() {
    return this._getConfig();
  }

  /** Maximum index lines accepted before the warning triggers. */
  get indexMaxLines() {
    const value = Number(this.config.indexMaxLines);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 200;
  }

  /** Maximum index bytes accepted before the warning triggers. */
  get indexMaxBytes() {
    const value = Number(this.config.indexMaxBytes);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 25 * 1024;
  }

  /** Maximum bytes of one memory body. */
  get maxContentBytes() {
    const value = Number(this.config.maxContentBytes);
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 128 * 1024;
  }

  /** Whether overwritten memory content is kept under `.history/` (v12). */
  get keepHistoryEnabled() {
    return this.config.keepHistory !== false;
  }

  /** Maximum history snapshots kept per memory file (v12). */
  get historyMaxPerFile() {
    const value = Number(this.config.historyMaxPerFile);
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 20;
  }

  /** Absolute history root: `<projectDir>/.history`. */
  get historyRoot() {
    return path.join(this._paths.projectDir, '.history');
  }

  /** Absolute soft-delete root. */
  get trashRoot() {
    return path.resolve(this._paths.trashRoot);
  }

  // ---------------------------------------------------------------------------
  // Scope and path helpers
  // ---------------------------------------------------------------------------

  /** Directory that stores this project's memory files. */
  scopeDir() {
    return this._paths.memoryDir;
  }

  /** Index file of this project's memory. */
  indexFile() {
    return this._paths.indexFile;
  }

  /** Index file name. */
  indexName() {
    return path.basename(this.indexFile());
  }

  /** Resolve one validated file name to its absolute target inside the scope. */
  entryTarget(file, scope) {
    const name = validateFileName(file);
    const dir = this.scopeDir(scope);
    const target = path.resolve(dir, name);
    if (!isInside(dir, target)) {
      throw memoryError('PATH_ESCAPE', `memory file must resolve inside ${dir}: ${name}`);
    }
    return { name, target };
  }

  /** Resolve aliases for preflight comparisons without exposing the target path. */
  async canonicalNoteName(file) {
    return (await this.canonicalTarget(file, 'project')).name;
  }

  /** Restore the exact reviewed bytes. The batch owner restores its index separately. */
  restoreNoteBytes(file, raw, { missingOnly = false } = {}) {
    return this.run(async () => {
      const { target } = await this.canonicalTarget(file, 'project');
      if (missingOnly && await this.exists(target)) return;
      await this.atomicWrite(target, raw);
    });
  }

  /** On case-insensitive filesystems (Windows/macOS), resolve an existing regular file to its exact on-disk casing without following symlinks. */
  async canonicalTarget(file, scope) {
    const entry = this.entryTarget(file, scope);
    if (!CASE_INSENSITIVE_FS) return entry;
    try {
      const info = await this.lstat(entry.target);
      if (info.isSymbolicLink()) return entry;
      const actual = path.basename(await retryFile(() => fs.realpath(entry.target)));
      // Reuse the spelling; callers still validate the original directory and target.
      if (actual !== entry.name && actual.toLowerCase() === entry.name.toLowerCase()) {
        return this.entryTarget(actual, scope);
      }
    } catch {
      // The operation itself handles missing or unreadable targets.
    }
    return entry;
  }

  fileRevision(info) {
    return `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
  }

  contentVersion(target) {
    const cached = this._contentCache.get(target);
    return cached && { revision: cached.revision, modifiedMs: cached.modifiedMs };
  }

  appendFile(...args) { return fs.appendFile(...args); }
  copyFile(...args) { return retryFile(() => fs.copyFile(...args)); }
  cp(...args) { return fs.cp(...args); }
  lstat(...args) { return retryFile(() => fs.lstat(...args)); }
  mkdir(...args) { return retryFile(() => fs.mkdir(...args)); }
  readFile(...args) { return retryFile(() => fs.readFile(...args)); }
  readdir(...args) { return retryFile(() => fs.readdir(...args)); }
  rename(...args) { return retryFile(() => fs.rename(...args)); }
  rm(...args) { return retryFile(() => fs.rm(...args)); }
  stat(...args) { return retryFile(() => fs.stat(...args)); }
  unlink(...args) { return retryFile(() => fs.unlink(...args)); }
  writeFile(...args) { return fs.writeFile(...args); }

  /** Serialize mutating operations so index read-modify-write cannot interleave. */
  run(operation) {
    const transaction = writeTransaction.getStore();
    if (transaction?.store === this && transaction.active) {
      return Promise.resolve().then(operation).finally(() => {
        this._contentCache.clear();
      });
    }
    const locked = async () => {
      try {
        return await this._withWriteLock(operation);
      } finally {
        this._contentCache.clear();
      }
    };
    const next = this._tail.then(locked, locked);
    this._tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Run a batch and its awaited store mutations under the normal write lock. */
  withWriteTransaction(operation) {
    const current = writeTransaction.getStore();
    if (current?.store === this && current.active) return operation();
    return this.run(() => this._insideWriteTransaction(operation));
  }

  async _insideWriteTransaction(operation) {
    const transaction = { store: this, active: true };
    try {
      return await writeTransaction.run(transaction, operation);
    } finally {
      transaction.active = false;
    }
  }

  async recoverBeforeRead() {
    if (!this._writeRecovery) return;
    const transaction = writeTransaction.getStore();
    if (transaction?.store === this && transaction.active) return;
    if (await this.exists(this._writeRecovery.file)) await this.withWriteTransaction(() => {});
  }

  /**
   * Run one mutating operation under the cross-process write lock (v10).
   * The wait is bounded. A busy lock must fail the write, since it may
   * protect a Dream switch or undo.
   * @param {() => Promise<any>} operation
   */
  async _withWriteLock(operation) {
    return withFileLock(this._paths.writeLockFile, async () => {
      if (this._writeRecovery && await this.exists(this._writeRecovery.file)) {
        await this._insideWriteTransaction(() => this._writeRecovery.recover());
        this._contentCache.clear();
      }
      return operation();
    }, {
      ttlMs: 30_000,
      waitMs: 2_000,
      strict: true,
      reclaimDeadOwner: true,
      onDegrade: (error) => warn('write lock degrade', error),
    });
  }

  /** Read a text file, returning `undefined` when it does not exist. */
  async readText(file) {
    try {
      return await this.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /** Read a text file without following a final symbolic link; returns `undefined` when missing. */
  async readSafeText(file, label = path.basename(file)) {
    let info;
    try {
      info = await this.lstat(file);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${label}`);
    }
    if (!info.isFile()) return undefined;
    try {
      return await this.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /**
   * Read one file through the content cache so a single operation reads each
   * topic file at most once. Refuses symbolic links.
   * @param {string} file absolute path.
   * @returns {Promise<string|undefined>} `undefined` when the file is gone.
   */
  async readContent(file) {
    let info;
    try {
      info = await this.lstat(file);
    } catch (error) {
      if (isMissing(error)) {
        this._contentCache.delete(file);
        return undefined;
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${path.basename(file)}`);
    }
    if (!info.isFile()) return undefined;
    const revision = this.fileRevision(info);
    const cached = this._contentCache.get(file);
    if (cached?.revision === revision) return cached.raw;
    let raw;
    try {
      raw = await this.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        this._contentCache.delete(file);
        return undefined;
      }
      throw error;
    }
    this._contentCache.set(file, { revision, raw, modifiedMs: info.mtimeMs });
    this.contentReads += 1;
    return raw;
  }

  /** Whether a path exists (without following a final symbolic link). */
  async exists(file) {
    try {
      await this.lstat(file);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  /**
   * Atomic write: temp file in the same directory, then rename.
   * A final symbolic link is refused instead of followed.
   */
  async atomicWrite(target, data) {
    const dir = path.dirname(target);
    await this.mkdir(dir, { recursive: true });
    try {
      const existing = await this.lstat(target);
      if (existing.isSymbolicLink()) {
        throw memoryError('PATH_ESCAPE', `refusing to write through symbolic link: ${path.basename(target)}`);
      }
    } catch (error) {
      if (error?.code === 'PATH_ESCAPE') throw error;
      if (!isMissing(error)) throw error;
    }
    const temporary = path.join(
      dir,
      `.${path.basename(target)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
    );
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close().catch(() => {});
      }
      await renameWithRetry(temporary, target);
    } catch (error) {
      try {
        await this.unlink(temporary);
      } catch {
        // The temporary file may never have been created; nothing to clean.
      }
      throw error;
    }
  }

  /** Reject a symbolic link / non-file target before reading it. */
  async assertReadableFile(target, file) {
    let info;
    try {
      info = await this.lstat(target);
    } catch (error) {
      if (isMissing(error)) throw memoryError('NOT_FOUND', `memory file not found: ${file}`);
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${file}`);
    }
    if (!info.isFile()) throw memoryError('NOT_FOUND', `memory file not found: ${file}`);
    return info;
  }
}

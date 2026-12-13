/** Per-project filesystem operations, caches, locking and transaction lifetime. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from './atomic-file.js';
import { withFileLock } from './lock.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { warn } from './log.js';
import { isInside } from './paths.js';
import { INDEX_NAME, CHANGELOG_NAME, CASE_INSENSITIVE_FS, memoryError, isMissing, validateFileName } from './store-format.js';

/** Whether a head buffer contains the complete `---` frontmatter block. */
export function hasCompleteFrontmatter(raw) {
  if (!raw.startsWith('---')) return true;
  return /\n---[ \t]*(?:\r?\n|$)/.test(raw.slice(3));
}

const writeTransaction = new AsyncLocalStorage();

export function fileRevision(info) {
  return `${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
}

export class StoreFiles {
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
    this._paths = StoreFiles.resolvePaths(paths);
    if (typeof getConfig !== 'function') throw new TypeError('MemoryStore requires getConfig');
    this._getConfig = getConfig;
    this._writeRecovery = writeRecovery;
    this._tail = Promise.resolve();
    this._ensured = null;
    // Content cache: one read per file per operation. Entries are validated
    // with stat (mtime + size) so an edit made outside the store is still
    // seen, and every write clears the cache (see `_run`).
    this._contentCache = new Map();
    // Metadata cache: listing a directory only needs frontmatter, never the
    // full body. Entries are validated with stat and cleared by writes.
    this._metaCache = new Map();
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
  _scopeDir() {
    return this._paths.memoryDir;
  }

  /** Index file of this project's memory. */
  _indexFile() {
    return this._paths.indexFile;
  }

  /** Index file name. */
  _indexName() {
    return path.basename(this._indexFile());
  }

  /** Resolve one validated file name to its absolute target inside the scope. */
  _entryTarget(file, scope) {
    const name = validateFileName(file);
    const dir = this._scopeDir(scope);
    const target = path.resolve(dir, name);
    if (!isInside(dir, target)) {
      throw memoryError('PATH_ESCAPE', `memory file must resolve inside ${dir}: ${name}`);
    }
    return { name, target };
  }

  /** Resolve aliases for preflight comparisons without exposing the target path. */
  async canonicalNoteName(file) {
    return (await this._canonicalTarget(file, 'project')).name;
  }

  /** Restore the exact reviewed bytes. The batch owner restores its index separately. */
  restoreNoteBytes(file, raw, { missingOnly = false } = {}) {
    return this._run(async () => {
      const { target } = await this._canonicalTarget(file, 'project');
      if (missingOnly && await this._exists(target)) return;
      await this._atomicWrite(target, raw);
    });
  }

  /** On case-insensitive filesystems (Windows/macOS), resolve an existing regular file to its exact on-disk casing without following symlinks. */
  async _canonicalTarget(file, scope) {
    const entry = this._entryTarget(file, scope);
    if (!CASE_INSENSITIVE_FS) return entry;
    try {
      const info = await fs.lstat(entry.target);
      if (info.isSymbolicLink()) return entry;
      const actual = path.basename(await fs.realpath(entry.target));
      // Reuse the spelling; callers still validate the original directory and target.
      if (actual !== entry.name && actual.toLowerCase() === entry.name.toLowerCase()) {
        return this._entryTarget(actual, scope);
      }
    } catch {
      // The operation itself handles missing or unreadable targets.
    }
    return entry;
  }

  /** Serialize mutating operations so index read-modify-write cannot interleave. */
  _run(operation) {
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
    return this._run(() => this._insideWriteTransaction(operation));
  }

  async _insideWriteTransaction(operation) {
    const transaction = { store: this, active: true };
    try {
      return await writeTransaction.run(transaction, operation);
    } finally {
      transaction.active = false;
    }
  }

  async _recoverBeforeRead() {
    if (!this._writeRecovery) return;
    const transaction = writeTransaction.getStore();
    if (transaction?.store === this && transaction.active) return;
    if (await this._exists(this._writeRecovery.file)) await this.withWriteTransaction(() => {});
  }

  /**
   * Run one mutating operation under the cross-process write lock (v10).
   * The wait is bounded. A busy lock must fail the write, since it may
   * protect a Dream switch or undo.
   * @param {() => Promise<any>} operation
   */
  async _withWriteLock(operation) {
    return withFileLock(this._paths.writeLockFile, async () => {
      if (this._writeRecovery && await this._exists(this._writeRecovery.file)) {
        await this._insideWriteTransaction(() => this._writeRecovery.recover(this));
        this._contentCache.clear();
        this._metaCache.clear();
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
  async _readText(file) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  /** Read a text file without following a final symbolic link; returns `undefined` when missing. */
  async _readSafeText(file, label = path.basename(file)) {
    let info;
    try {
      info = await fs.lstat(file);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${label}`);
    }
    if (!info.isFile()) return undefined;
    try {
      return await fs.readFile(file, 'utf8');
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
  async _readContent(file) {
    let info;
    try {
      info = await fs.lstat(file);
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
    const revision = fileRevision(info);
    const cached = this._contentCache.get(file);
    if (cached?.revision === revision) return cached.raw;
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        this._contentCache.delete(file);
        return undefined;
      }
      throw error;
    }
    this._contentCache.set(file, { revision, raw });
    this.contentReads += 1;
    return raw;
  }

  /**
   * Read only the frontmatter head of a topic file. Listing a directory needs
   * name/description/type, not the body; reading the full file there is the
   * hot-path waste this method removes.
   * @param {string} file absolute path.
   * @param {number} limit maximum bytes to read.
   * @returns {Promise<string|undefined>}
   */
  async _readHead(file, limit = 8192) {
    let handle;
    try {
      handle = await fs.open(file, 'r');
      const info = await handle.stat();
      const size = Math.min(limit, info.size);
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buffer, 0, size, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  /** Whether a path exists (without following a final symbolic link). */
  async _exists(file) {
    try {
      await fs.lstat(file);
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
  async _atomicWrite(target, data) {
    const dir = path.dirname(target);
    await fs.mkdir(dir, { recursive: true });
    try {
      const existing = await fs.lstat(target);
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
        await fs.unlink(temporary);
      } catch {
        // The temporary file may never have been created; nothing to clean.
      }
      throw error;
    }
  }

  /** Reject a symbolic link / non-file target before reading it. */
  async _assertReadableFile(target, file) {
    let info;
    try {
      info = await fs.lstat(target);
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

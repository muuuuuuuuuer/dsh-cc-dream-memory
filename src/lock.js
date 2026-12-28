/**
 * Cross-process file lock for project memory writes (v10).
 *
 * The lock is advisory: callers wrap a mutation with `withFileLock(lockFile, fn)`.
 * A held lock gets a small retry window; stale locks (older than `ttlMs`) are
 * reclaimed when the owner is gone. Strict callers fail closed on contention.
 * Only best-effort data such as metrics may proceed without the lock.
 */
import { retryFile } from './atomic-file.js';
import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_WAIT_MS = 2_000;
const RETRY_BASE_MS = 15;

/**
 * Windows reports transient lock-file races as EPERM/EACCES/EBUSY (the file is
 * delete-pending or scanned by AV). Those are contention, not fatal errors: a
 * short retry is the correct behavior, otherwise concurrent writers silently
 * degrade and can drop index updates.
 */
const CONTENTION_CODES = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Is the process that wrote the lock still alive? EPERM means "alive, other owner". */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

/**
 * @param {string} file lock file path.
 * @param {() => Promise<any>} fn critical section.
 * @param {{ttlMs?:number, waitMs?:number, strict?:boolean, reclaimDeadOwner?:boolean, onDegrade?:(error:unknown)=>void}} [options]
 * @returns {Promise<any>} fn's result.
 */
export async function withFileLock(file, fn, options = {}) {
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Math.max(1_000, Number(options.ttlMs)) : DEFAULT_TTL_MS;
  const waitMs = Number.isFinite(Number(options.waitMs)) ? Math.max(0, Number(options.waitMs)) : DEFAULT_WAIT_MS;
  const startedAt = Date.now();
  let handle = null;
  let reclaimed = false;
  // Always attempt once, even with waitMs 0: a zero wait means "do not queue",
  // not "skip the lock". Contention with no handle is either degraded
  // best-effort (default) or a hard failure (strict callers such as Dream).
  do {
    reclaimed = false;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      handle = await fs.open(file, 'wx');
      // Metadata write is part of acquisition: on failure release the empty
      // lock and retry instead of leaving a lock that claims ownership.
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      } catch (writeError) {
        try {
          await handle.close();
        } catch {
          /* already closed */
        }
        handle = null;
        try {
          await retryFile(() => fs.unlink(file));
        } catch {
          /* lock already gone */
        }
        throw writeError;
      }
      break;
    } catch (error) {
      const code = error && typeof error.code === 'string' ? error.code : '';
      if (CONTENTION_CODES.has(code)) {
        // A fresh lock means wait; a missing/stale lock means retry now.
        try {
          if (options.reclaimDeadOwner && await reclaimDeadLock(file, ttlMs)) {
            reclaimed = true;
            continue;
          }
          if (!options.reclaimDeadOwner && await reclaimStaleLock(file, ttlMs)) {
            reclaimed = true;
            continue;
          }
          await sleep(RETRY_BASE_MS + Math.floor(Math.random() * 20));
        } catch {
          await sleep(RETRY_BASE_MS);
        }
        continue;
      }
      // Non-contention failure (permissions on the parent, bad path, ...):
      // degrade so a broken lock file can never wedge memory writes.
      try {
        options.onDegrade?.(error);
      } catch {
        /* ignore diagnostics */
      }
      break;
    }
  } while (reclaimed || Date.now() - startedAt < waitMs);
  if (handle === null && options.strict === true) {
    const error = new Error('another process holds the lock');
    error.code = 'LOCK_BUSY';
    throw error;
  }
  try {
    return await fn();
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        /* already closed */
      }
      try {
        await retryFile(() => fs.unlink(file));
      } catch {
        /* lock already reclaimed */
      }
    }
  }
}

/** Serialize recovery so two contenders cannot remove each other's new lock. */
async function reclaimDeadLock(file, ttlMs) {
  async function stale() {
    const stat = await fs.stat(file);
    const pid = Number((await readLock(file))?.pid);
    return !isProcessAlive(pid) && ((Number.isInteger(pid) && pid > 0) || Date.now() - stat.mtimeMs > ttlMs);
  }
  if (!await stale()) return false;
  return withFileLock(`${file}.reclaim`, async () => {
    if (!await stale()) return false;
    await retryFile(() => fs.unlink(file));
    return true;
  }, { waitMs: 0, strict: true });
}

/** Serialize age-based stale recovery for callers that do not set `reclaimDeadOwner`. */
async function reclaimStaleLock(file, ttlMs) {
  async function stale() {
    const stat = await fs.stat(file);
    if (Date.now() - stat.mtimeMs <= ttlMs) return false;
    const parsed = await readLock(file);
    const pid = Number(parsed?.pid);
    return !isProcessAlive(pid);
  }
  if (!await stale()) return false;
  // Reclaim locks are themselves reclaimed purely by age so a dead reclaimer cannot wedge recovery.
  if (file.endsWith('.reclaim')) {
    try {
      await retryFile(() => fs.unlink(file));
      return true;
    } catch {
      return false;
    }
  }
  return withFileLock(`${file}.reclaim`, async () => {
    if (!await stale()) return false;
    await retryFile(() => fs.unlink(file));
    return true;
  }, { waitMs: 0, strict: true });
}

/** Read the current lock metadata, or null when the lock is absent. */
export async function readLock(file) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const queues = new Map();

export function queueKey(key) {
  return process.platform === 'win32' || process.platform === 'darwin' ? String(key).toLowerCase() : key;
}

/** Run `task` after every earlier task of the same file key in this process. */
export function serialized(key, task) {
  const mapKey = queueKey(key);
  const next = (queues.get(mapKey) ?? Promise.resolve()).then(task, task);
  const tail = next.then(() => undefined, () => undefined);
  queues.set(mapKey, tail);
  tail.then(() => {
    if (queues.get(mapKey) === tail) queues.delete(mapKey);
  });
  return next;
}

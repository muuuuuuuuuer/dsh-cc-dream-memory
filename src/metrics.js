/**
 * Per-project effect metrics.
 *
 * One JSON document per project (`paths.metricsFile`, `.metrics.json` beside
 * the memory directory) records how often memory is injected, which files are
 * read and written (and when), how many searches ran, which notes recall
 * attached and how many dreams were applied.
 *
 * Concurrency and robustness:
 * - writes are serialized in-process per metrics file and additionally guarded
 *   by `<metrics>.lock` (`withFileLock`) so two Host processes sharing one
 *   profile merge instead of clobbering;
 * - every mutation re-reads the document before changing it (read-merge-write)
 *   and persists with a temp file in the OS temp directory + rename (atomic, and
 *   it can never resurrect a project directory deleted by a test teardown);
 * - corrupt or missing files fall back to empty metrics; unknown fields (such as
 *   the daily buckets, adoptions and costs older versions wrote) are ignored; a
 *   failed write only warns and never disturbs the main flow.
 *
 * @module dsh-cc-dream-memory/metrics
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withFileLock } from './lock.js';

/** Schema version written by this module. */
export const METRICS_VERSION = 1;
/** Lock considered stale after this long (crashed writer). */
const LOCK_TTL_MS = 10_000;
/** Give up waiting for the lock after this long and write unlocked. */
const LOCK_MAX_WAIT_MS = 1_500;
/** Default number of most-read files in a summary. */
export const TOP_READ_LIMIT = 5;

function warn(scope, error) {
  // eslint-disable-next-line no-console
  console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
}

/** Non-negative integer, or the fallback. */
function nonNegativeInt(value, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(0, Math.trunc(number));
}

/** True when the error means "the file does not exist". */
function isMissing(error) {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

/**
 * A fresh empty metrics document.
 * @param {number} [since] first-observation timestamp (0 until the first write).
 * @returns {object}
 */
export function emptyMetrics(since = 0) {
  return {
    version: METRICS_VERSION,
    since: nonNegativeInt(since),
    updatedAt: 0,
    injections: { count: 0, lastAt: 0 },
    entries: {},
    searches: { count: 0, hits: 0 },
    // `appliedOps` is added by the first applied dream.
    dreams: { proposed: 0, applied: 0, rejected: 0, failed: 0 },
  };
}

/**
 * Normalize one parsed document into the current schema: unknown fields are
 * ignored, invalid counters become 0 and a broken entries map becomes empty.
 * @param {unknown} raw
 * @returns {object}
 */
export function normalizeMetrics(raw) {
  const metrics = emptyMetrics(0);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return metrics;
  const source = raw;
  metrics.since = nonNegativeInt(source.since, 0);
  metrics.updatedAt = nonNegativeInt(source.updatedAt, 0);
  metrics.injections = {
    count: nonNegativeInt(source.injections?.count, 0),
    lastAt: nonNegativeInt(source.injections?.lastAt, 0),
  };
  metrics.searches = {
    count: nonNegativeInt(source.searches?.count, 0),
    hits: nonNegativeInt(source.searches?.hits, 0),
  };
  // Added by the first automatic recall.
  if (source.recalls && typeof source.recalls === 'object') {
    const lastOutcome = typeof source.recalls.lastOutcome === 'string' && source.recalls.lastOutcome.trim() !== ''
      ? source.recalls.lastOutcome.trim()
      : undefined;
    metrics.recalls = {
      count: nonNegativeInt(source.recalls.count, 0),
      files: nonNegativeInt(source.recalls.files, 0),
      lastAt: nonNegativeInt(source.recalls.lastAt, 0),
      ...(source.recalls.dismissed > 0 ? { dismissed: nonNegativeInt(source.recalls.dismissed, 0) } : {}),
      ...(source.recalls.timeouts > 0 ? {
        timeouts: nonNegativeInt(source.recalls.timeouts, 0),
        lastTimeoutAt: nonNegativeInt(source.recalls.lastTimeoutAt, 0),
      } : {}),
      ...(source.recalls.invalidReplies > 0 ? { invalidReplies: nonNegativeInt(source.recalls.invalidReplies, 0) } : {}),
      ...(source.recalls.errors > 0 ? { errors: nonNegativeInt(source.recalls.errors, 0) } : {}),
      ...(source.recalls.budgetTruncated > 0 ? { budgetTruncated: nonNegativeInt(source.recalls.budgetTruncated, 0) } : {}),
      ...(lastOutcome ? { lastOutcome } : {}),
    };
  }
  metrics.dreams = {
    proposed: nonNegativeInt(source.dreams?.proposed, 0),
    applied: nonNegativeInt(source.dreams?.applied, 0),
    rejected: nonNegativeInt(source.dreams?.rejected, 0),
    failed: nonNegativeInt(source.dreams?.failed, 0),
  };
  if (source.dreams && source.dreams.appliedOps !== undefined) {
    metrics.dreams.appliedOps = nonNegativeInt(source.dreams.appliedOps, 0);
  }
  const entries =
    source.entries && typeof source.entries === 'object' && !Array.isArray(source.entries)
      ? source.entries
      : {};
  const rawEntryList = Object.entries(entries)
    .filter(([file, value]) => typeof file === 'string' && file !== '' && value && typeof value === 'object');
  const boundedEntries = rawEntryList.length > 2000
    ? rawEntryList
      .sort(([, a], [, b]) => Math.max(nonNegativeInt(b.lastReadAt, 0), nonNegativeInt(b.lastWriteAt, 0), nonNegativeInt(b.lastRecallAt, 0))
        - Math.max(nonNegativeInt(a.lastReadAt, 0), nonNegativeInt(a.lastWriteAt, 0), nonNegativeInt(a.lastRecallAt, 0)))
      .slice(0, 2000)
    : rawEntryList;
  for (const [file, value] of boundedEntries) {
    metrics.entries[file] = {
      reads: nonNegativeInt(value.reads, 0),
      writes: nonNegativeInt(value.writes, 0),
      lastReadAt: nonNegativeInt(value.lastReadAt, 0),
      lastWriteAt: nonNegativeInt(value.lastWriteAt, 0),
      // Added by the first recall / "not relevant" of this file.
      ...(value.recalls > 0 ? { recalls: nonNegativeInt(value.recalls, 0), lastRecallAt: nonNegativeInt(value.lastRecallAt, 0) } : {}),
      ...(value.dismissals > 0 ? { dismissals: nonNegativeInt(value.dismissals, 0) } : {}),
    };
  }
  return metrics;
}

/** Absolute metrics file for one project ('' when paths are unusable). */
function metricsFileOf(paths) {
  const file = paths?.metricsFile;
  if (typeof file === 'string' && file !== '') return path.resolve(file);
  const projectDir = paths?.projectDir;
  if (typeof projectDir === 'string' && projectDir !== '') {
    return path.join(path.resolve(projectDir), '.metrics.json');
  }
  return '';
}

/** Absolute lock file for one project's metrics file. */
function metricsLockFileOf(paths, metricsFile) {
  const file = paths?.metricsLockFile;
  if (typeof file === 'string' && file !== '') return path.resolve(file);
  return metricsFile === '' ? '' : `${metricsFile}.lock`;
}

/**
 * Read and normalize one project's metrics. A missing or corrupt document is
 * reported as empty metrics instead of throwing.
 * @param {object} paths `buildPaths()` result
 * @returns {Promise<object>}
 */
export async function readMetrics(paths) {
  const file = metricsFileOf(paths);
  if (file === '') return emptyMetrics();
  try {
    const text = await fs.readFile(file, 'utf8');
    return normalizeMetrics(JSON.parse(text));
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) warn('read metrics', error);
    return emptyMetrics();
  }
}

/** Per-metrics-file in-process serialization queue. */
const queues = new Map();

/**
 * Run one task after every earlier task for the same file settled.
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
function serialized(key, task) {
  const mapKey = process.platform === 'win32' || process.platform === 'darwin' ? String(key).toLowerCase() : key;
  const previous = queues.get(mapKey) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  queues.set(mapKey, tail);
  tail.then(() => {
    if (queues.get(mapKey) === tail) queues.delete(mapKey);
  });
  return next;
}

/** Atomically persist one metrics document (temp file + rename). */
async function writeMetricsAtomic(file, metrics) {
  const dir = path.dirname(file);
  // Never resurrect a project directory that was deleted between the read and
  // the write (for example a test tearing its temp project down while a tracked
  // metrics write is still in flight). The store creates the directory before
  // any metrics write, so a missing directory means the project is gone.
  const info = await fs.stat(dir);
  if (!info.isDirectory()) {
    const error = new Error('the metrics directory is not a directory');
    error.code = 'ENOTDIR';
    throw error;
  }
  // The temporary file lives in the OS temp directory, not beside the target:
  // if the project directory is being removed concurrently, rename fails with
  // ENOENT and never leaves a stray file inside the project tree.
  const temporary = path.join(os.tmpdir(), `cc-memory-metrics-${process.pid}-${Math.random().toString(36).slice(2, 10)}.json`);
  let moved = false;
  try {
    const payload = `${JSON.stringify(metrics, null, 2)}\n`;
    await fs.writeFile(temporary, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await fs.rename(temporary, file);
          moved = true;
          break;
        } catch (renameErr) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(renameErr?.code) || attempt === 4) throw renameErr;
          await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
        }
      }
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error;
      // Cross-device project root: write temp beside target and rename atomically on the same filesystem.
      const localTmp = path.join(dir, `.metrics.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
      try {
        await fs.writeFile(localTmp, payload, { encoding: 'utf8', mode: 0o600 });
        await fs.rename(localTmp, file);
      } catch (localErr) {
        await fs.unlink(localTmp).catch(() => {});
        throw localErr;
      }
    }
  } finally {
    if (!moved) {
      await fs.unlink(temporary).catch(() => {});
    }
  }
}

/**
 * Read-merge-write one mutation under the in-process queue and the file lock.
 * Never rejects; a failed write only warns and returns the last read shape.
 * @param {object} paths
 * @param {(metrics: object) => object} change
 * @returns {Promise<object>} the persisted metrics (or empty on failure)
 */
function mutate(paths, change) {
  const file = metricsFileOf(paths);
  if (file === '') return Promise.resolve(emptyMetrics());
  return serialized(file, async () => {
    try {
      // A project directory deleted by a teardown must not be recreated by the lock.
      await fs.stat(path.dirname(file));
      // A contended lock degrades to a best-effort unlocked write; losing one
      // counter is better than failing the memory operation that produced it.
      return await withFileLock(metricsLockFileOf(paths, file), async () => {
        const next = change(await readMetrics(paths));
        next.version = METRICS_VERSION;
        next.updatedAt = Date.now();
        if (!next.since || next.since <= 0) next.since = next.updatedAt;
        await writeMetricsAtomic(file, next);
        return next;
      }, { ttlMs: LOCK_TTL_MS, waitMs: LOCK_MAX_WAIT_MS, onDegrade: (error) => warn('metrics lock', error) });
    } catch (error) {
      // A vanished project directory is a teardown race, not a metrics failure.
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') warn('record metrics', error);
      return emptyMetrics();
    }
  });
}

/** Get or create the per-file counter row. */
function entryOf(metrics, file) {
  if (!metrics.entries || typeof metrics.entries !== 'object') metrics.entries = {};
  const existing = metrics.entries[file];
  if (existing && typeof existing === 'object') {
    existing.reads = nonNegativeInt(existing.reads, 0);
    existing.writes = nonNegativeInt(existing.writes, 0);
    existing.lastReadAt = nonNegativeInt(existing.lastReadAt, 0);
    existing.lastWriteAt = nonNegativeInt(existing.lastWriteAt, 0);
    return existing;
  }
  const created = { reads: 0, writes: 0, lastReadAt: 0, lastWriteAt: 0 };
  metrics.entries[file] = created;
  return created;
}

/** Count one non-empty prompt injection. */
export async function recordInjection(paths) {
  return mutate(paths, (metrics) => {
    metrics.injections.count += 1;
    metrics.injections.lastAt = Date.now();
    return metrics;
  });
}

/** Count one automatic recall and the memories it attached (`files`: their names). */
export async function recordRecall(paths, fileCount, files = []) {
  return mutate(paths, (metrics) => {
    const recalls = metrics.recalls ?? { count: 0, files: 0, lastAt: 0 };
    recalls.count += 1;
    recalls.files += Math.max(0, Number(fileCount) || 0);
    recalls.lastAt = Date.now();
    metrics.recalls = recalls;
    for (const file of Array.isArray(files) ? files : []) {
      if (typeof file !== 'string' || file === '') continue;
      const entry = entryOf(metrics, file);
      entry.recalls = nonNegativeInt(entry.recalls, 0) + 1;
      entry.lastRecallAt = recalls.lastAt;
    }
    return metrics;
  });
}

/** Count one recall selector timeout so slow-model timeouts stay visible in metrics/status. */
export async function recordRecallTimeout(paths) {
  return mutate(paths, (metrics) => {
    const recalls = metrics.recalls ?? { count: 0, files: 0, lastAt: 0 };
    recalls.timeouts = nonNegativeInt(recalls.timeouts, 0) + 1;
    recalls.lastTimeoutAt = Date.now();
    metrics.recalls = recalls;
    return metrics;
  });
}

/** Record non-attachment recall outcomes (invalid replies, errors, budget truncations). */
export async function recordRecallOutcome(paths, { status = '', omittedByBudget = 0 } = {}) {
  if (!paths) return readMetrics(paths);
  return mutate(paths, (metrics) => {
    const recalls = metrics.recalls ?? { count: 0, files: 0, lastAt: 0 };
    if (status === 'invalid-reply' || status === 'incomplete-reply') {
      recalls.invalidReplies = nonNegativeInt(recalls.invalidReplies, 0) + 1;
    } else if (status === 'error' || status === 'no-model') {
      recalls.errors = nonNegativeInt(recalls.errors, 0) + 1;
    }
    if (omittedByBudget > 0) {
      recalls.budgetTruncated = nonNegativeInt(recalls.budgetTruncated, 0) + 1;
    }
    if (status) recalls.lastOutcome = status;
    metrics.recalls = recalls;
    return metrics;
  });
}

/** Count one "not relevant" action on a recalled file. */
export async function recordDismissal(paths, file) {
  if (typeof file !== 'string' || file === '') return readMetrics(paths);
  return mutate(paths, (metrics) => {
    const recalls = metrics.recalls ?? { count: 0, files: 0, lastAt: 0 };
    recalls.dismissed = nonNegativeInt(recalls.dismissed, 0) + 1;
    metrics.recalls = recalls;
    const entry = entryOf(metrics, file);
    entry.dismissals = nonNegativeInt(entry.dismissals, 0) + 1;
    return metrics;
  });
}

/** Count one read of one memory file. */
export async function recordRead(paths, file) {
  if (typeof file !== 'string' || file === '') return readMetrics(paths);
  return mutate(paths, (metrics) => {
    const now = Date.now();
    const entry = entryOf(metrics, file);
    entry.reads += 1;
    entry.lastReadAt = now;
    return metrics;
  });
}

/** Count one write of one memory file. */
export async function recordWrite(paths, file) {
  if (typeof file !== 'string' || file === '') return readMetrics(paths);
  return mutate(paths, (metrics) => {
    const now = Date.now();
    const entry = entryOf(metrics, file);
    entry.writes += 1;
    entry.lastWriteAt = now;
    return metrics;
  });
}

/** Count one search and the number of hits it returned. */
export async function recordSearch(paths, hits = 0) {
  const count = nonNegativeInt(hits, 0);
  return mutate(paths, (metrics) => {
    metrics.searches.count += 1;
    metrics.searches.hits += count;
    return metrics;
  });
}

/**
 * Record one dream lifecycle event. Only `applied` is recorded by the
 * pipeline today; `applied` also accumulates `dreams.appliedOps` when `ops` is
 * a number. This function never touches state or the changelog.
 *
 * @param {object} paths
 * @param {{event:'proposed'|'applied'|'rejected'|'failed', ops?:number}} [event]
 * @returns {Promise<object>}
 */
export async function recordDream(paths, event = {}) {
  const type = String(event?.event ?? '');
  if (!['proposed', 'applied', 'rejected', 'failed'].includes(type)) return readMetrics(paths);
  return mutate(paths, (metrics) => {
    metrics.dreams[type] = nonNegativeInt(metrics.dreams[type], 0) + 1;
    if (type === 'applied' && Number.isFinite(Number(event.ops))) {
      metrics.dreams.appliedOps = nonNegativeInt(metrics.dreams.appliedOps, 0) + nonNegativeInt(event.ops, 0);
    }
    return metrics;
  });
}

/**
 * Human/UI summary of one metrics document.
 * @param {unknown} metrics parsed or normalized metrics
 * @param {{topLimit?:number}} [options]
 * @returns {object}
 */
export function metricsSummary(metrics, options = {}) {
  const normalized = normalizeMetrics(metrics);
  const topLimit = nonNegativeInt(options.topLimit, TOP_READ_LIMIT) || TOP_READ_LIMIT;
  const rows = Object.entries(normalized.entries).map(([file, value]) => ({
    file,
    reads: value.reads,
    writes: value.writes,
    lastReadAt: value.lastReadAt,
    lastWriteAt: value.lastWriteAt,
  }));
  const readTotal = rows.reduce((total, row) => total + row.reads, 0);
  const writeTotal = rows.reduce((total, row) => total + row.writes, 0);
  const top = rows
    .filter((row) => row.reads > 0)
    .sort((left, right) => right.reads - left.reads || left.file.localeCompare(right.file))
    .slice(0, topLimit)
    .map((row) => ({ file: row.file, reads: row.reads }));
  const decided = normalized.dreams.applied + normalized.dreams.rejected;
  const appliedOps = nonNegativeInt(normalized.dreams.appliedOps, 0);
  return {
    since: normalized.since,
    updatedAt: normalized.updatedAt,
    injections: { count: normalized.injections.count, lastAt: normalized.injections.lastAt },
    reads: { total: readTotal, top },
    writes: { total: writeTotal },
    searches: { count: normalized.searches.count, hits: normalized.searches.hits },
    recalls: {
      count: normalized.recalls?.count ?? 0,
      files: normalized.recalls?.files ?? 0,
      lastAt: normalized.recalls?.lastAt ?? 0,
      ...(normalized.recalls?.dismissed > 0 ? { dismissed: normalized.recalls.dismissed } : {}),
      ...(normalized.recalls?.timeouts > 0 ? { timeouts: normalized.recalls.timeouts, lastTimeoutAt: normalized.recalls.lastTimeoutAt ?? 0 } : {}),
    },
    dreams: {
      proposed: normalized.dreams.proposed,
      applied: normalized.dreams.applied,
      rejected: normalized.dreams.rejected,
      failed: normalized.dreams.failed,
      acceptanceRate: decided === 0 ? 0 : Math.round((normalized.dreams.applied / decided) * 1000) / 1000,
      appliedOps,
    },
  };
}

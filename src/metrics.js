/**
 * Per-note usage counters for ranking.
 *
 * One JSON document per project (`paths.metricsFile`, `.metrics.json` beside the
 * memory directory) holds `entries[file] = { reads, recalls, lastRecallAt }`:
 * injection ranks the index by `reads + recalls`, and Dream orders its focus by
 * `recalls` since the last Dream (`lastRecallAt`).
 *
 * Writes are serialized in-process and guarded by `paths.metricsLockFile`, and
 * every mutation re-reads the document first so two Host processes sharing a
 * profile merge. A corrupt or missing file reads as empty; unknown fields are
 * ignored on read and dropped on the next write; a failed write only warns.
 *
 * @module dsh-cc-dream-memory/metrics
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from './dream-run.js';
import { withFileLock } from './lock.js';

const METRICS_VERSION = 1;

function warn(scope, error) {
  // eslint-disable-next-line no-console
  console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
}

/** Non-negative integer, or 0. */
function nonNegativeInt(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
}

/** True when the error means "the file does not exist". */
function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function emptyMetrics() {
  return { version: METRICS_VERSION, entries: {} };
}

/** Keep only the known counters of each entry; invalid values become 0. */
function normalizeMetrics(raw) {
  const metrics = emptyMetrics();
  const entries = raw?.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries) ? raw.entries : {};
  for (const [file, value] of Object.entries(entries)) {
    if (file === '' || !value || typeof value !== 'object') continue;
    metrics.entries[file] = {
      reads: nonNegativeInt(value.reads),
      recalls: nonNegativeInt(value.recalls),
      lastRecallAt: nonNegativeInt(value.lastRecallAt),
    };
  }
  return metrics;
}

/** Absolute metrics file for one project ('' when paths are unusable). */
function metricsFileOf(paths) {
  const file = paths?.metricsFile;
  return typeof file === 'string' && file !== '' ? path.resolve(file) : '';
}

/**
 * Read and normalize one project's metrics. A missing or corrupt document is
 * reported as empty metrics instead of throwing.
 * @param {object} paths `buildPaths()` result
 * @returns {Promise<{version:number, entries:Record<string,{reads:number,recalls:number,lastRecallAt:number}>}>}
 */
export async function readMetrics(paths) {
  const file = metricsFileOf(paths);
  if (file === '') return emptyMetrics();
  try {
    return normalizeMetrics(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) warn('read metrics', error);
    return emptyMetrics();
  }
}

const queues = new Map();

/** Run one task after every earlier task for the same file settled. */
function serialized(key, task) {
  const mapKey = process.platform === 'win32' || process.platform === 'darwin' ? String(key).toLowerCase() : key;
  const next = (queues.get(mapKey) ?? Promise.resolve()).then(task, task);
  const tail = next.then(() => undefined, () => undefined);
  queues.set(mapKey, tail);
  tail.then(() => {
    if (queues.get(mapKey) === tail) queues.delete(mapKey);
  });
  return next;
}

/** Read-merge-write one mutation under the in-process queue and the file lock. Never rejects. */
function mutate(paths, change) {
  const file = metricsFileOf(paths);
  if (file === '') return Promise.resolve(emptyMetrics());
  return serialized(file, async () => {
    try {
      await fs.stat(path.dirname(file));
      // A contended lock degrades to a best-effort unlocked write.
      return await withFileLock(paths.metricsLockFile ?? `${file}.lock`, async () => {
        const next = change(await readMetrics(paths));
        await writeJsonAtomic(file, next);
        return next;
      }, { ttlMs: 10_000, waitMs: 1_500, onDegrade: (error) => warn('metrics lock', error) });
    } catch (error) {
      // A vanished project directory is a teardown race, not a metrics failure.
      if (!isMissing(error)) warn('record metrics', error);
      return emptyMetrics();
    }
  });
}

/** Get or create the per-file counter row. */
function entryOf(metrics, file) {
  return (metrics.entries[file] ??= { reads: 0, recalls: 0, lastRecallAt: 0 });
}

/** Count one read of one memory file. */
export async function recordRead(paths, file) {
  if (typeof file !== 'string' || file === '') return readMetrics(paths);
  return mutate(paths, (metrics) => {
    entryOf(metrics, file).reads += 1;
    return metrics;
  });
}

/** Count one automatic recall of each memory file in `files`. */
export async function recordRecall(paths, files = []) {
  return mutate(paths, (metrics) => {
    const now = Date.now();
    for (const file of Array.isArray(files) ? files : []) {
      if (typeof file !== 'string' || file === '') continue;
      const entry = entryOf(metrics, file);
      entry.recalls += 1;
      entry.lastRecallAt = now;
    }
    return metrics;
  });
}

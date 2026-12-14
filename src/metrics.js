import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic, retryFile } from './atomic-file.js';
import { serialized, withFileLock } from './lock.js';
import { warn } from './log.js';

const METRICS_VERSION = 1;

function nonNegativeInt(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.trunc(number)) : 0;
}

// True when the error means "the file does not exist".
function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function emptyMetrics() {
  return { version: METRICS_VERSION, entries: {} };
}

// Keep only the known counters of each entry; invalid values become 0.
function normalizeMetrics(raw) {
  const metrics = emptyMetrics();
  const entries = raw?.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries) ? raw.entries : {};
  for (const [file, value] of Object.entries(entries)) {
    if (file === '' || !value || typeof value !== 'object') continue;
    metrics.entries[file] = {
      reads: nonNegativeInt(value.reads),
    };
  }
  return metrics;
}

// Absolute metrics file for one project ('' when paths are unusable).
function metricsFileOf(paths) {
  const file = paths?.metricsFile;
  return typeof file === 'string' && file !== '' ? path.resolve(file) : '';
}

// Read and normalize one project's metrics.
export async function readMetrics(paths) {
  const file = metricsFileOf(paths);
  if (file === '') return emptyMetrics();
  try {
    return normalizeMetrics(JSON.parse(await retryFile(() => fs.readFile(file, 'utf8'))));
  } catch (error) {
    if (!isMissing(error) && !(error instanceof SyntaxError)) warn('read metrics', error);
    return emptyMetrics();
  }
}

// Read-merge-write one mutation under the in-process queue and the file lock.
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

function entryOf(metrics, file) {
  return (metrics.entries[file] ??= { reads: 0 });
}

export async function recordRead(paths, file) {
  if (typeof file !== 'string' || file === '') return readMetrics(paths);
  return mutate(paths, (metrics) => {
    entryOf(metrics, file).reads += 1;
    return metrics;
  });
}

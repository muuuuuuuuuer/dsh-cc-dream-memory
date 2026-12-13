/** Cancel a pending wait or bound concurrent reads. No store or host dependency. */

import { addAbortListener } from 'node:events';

export async function untilAborted(promise, signal) {
  if (!signal) return promise;
  const pending = Promise.resolve(promise);
  if (signal.aborted) {
    pending.catch(() => {});
    throw signal.reason;
  }
  let listener;
  try {
    return await Promise.race([pending, new Promise((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    })]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

const NOTE_READ_CONCURRENCY = 4;

/** Overlap note I/O with a fixed number of workers and keep input order. */
export async function mapNoteFiles(items, read) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(items.length, NOTE_READ_CONCURRENCY) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await read(items[index]);
    }
  });
  await Promise.all(workers);
  return results.filter(Boolean);
}

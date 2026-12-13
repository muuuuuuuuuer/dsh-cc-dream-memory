import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Windows can transiently refuse a rename over a destination another handle
 * holds (antivirus, editor, a concurrent reader). Retry those specific codes a
 * few times; every other failure surfaces immediately.
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export async function renameWithRetry(from, to, attempts = 5) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!RENAME_RETRY_CODES.has(error?.code) || attempt + 1 === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(20 * (attempt + 1), 150)));
    }
  }
  throw lastError;
}

export async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Unique per call: several units can finish in the same millisecond, and a
  // shared temp name would make one rename fail with ENOENT after the other
  // already moved the file away.
  const tmp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    // Status polling can keep a manifest open for longer on Windows.
    await renameWithRetry(tmp, file, 25);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

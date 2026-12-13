import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * Windows can transiently refuse a rename over a destination another handle
 * holds (antivirus, editor, a concurrent reader). Retry those specific codes a
 * few times; every other failure surfaces immediately.
 */
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
export async function retryFile(operation, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      return await operation();
    } catch (error) {
      if (!TRANSIENT.has(error?.code) || i >= attempts) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(i * 20, 150)));
    }
  }
}

export function renameWithRetry(from, to, attempts) {
  return retryFile(() => fs.rename(from, to), attempts);
}

export async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Unique per call: several units can finish in the same millisecond, and a
  // shared temp name would make one rename fail with ENOENT after the other
  // already moved the file away.
  const tmp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Status polling can keep a manifest open for longer on Windows.
    await renameWithRetry(tmp, file, 25);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

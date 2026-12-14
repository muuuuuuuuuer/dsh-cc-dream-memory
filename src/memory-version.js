import { createHash } from 'node:crypto';
import { stripVerification } from './memory-body.js';

// Exact bytes for optimistic writes and pins. Field fingerprints below ignore host metadata.
export const memoryHash = (raw) => createHash('sha256').update(raw).digest('hex');

export function bodyHashOf(body = '') {
  return memoryHash(stripVerification(String(body ?? ''))).slice(0, 16);
}

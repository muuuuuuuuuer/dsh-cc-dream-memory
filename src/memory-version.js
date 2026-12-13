import { createHash } from 'node:crypto';
import { stripVerification } from './memory-body.js';
import { useOf } from './memory-applicability.js';

// Exact bytes for optimistic writes and pins. Field fingerprints below ignore host metadata.
export const memoryHash = (raw) => createHash('sha256').update(raw).digest('hex');

export function fieldHash(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Hash of the fields that decide where a note's commands apply or are refused (`env`, `not_env`, `avoid`, `run`).
 * A record that carries it proves the user held those values too; one without it proves only the text.
 * @param {object} [data] parsed frontmatter
 */
export function ruleHashOf(data = {}) {
  const use = useOf(data);
  return fieldHash(JSON.stringify(['env', 'not_env', 'avoid', 'run'].map((key) => use[key] ?? [])));
}

/**
 * Hash of a page body as the ledger sees it. Host markers do not count, so
 * re-stamping a page does not invalidate a record.
 * @param {string} [body]
 * @returns {string}
 */
export function bodyHashOf(body = '') {
  return fieldHash(stripVerification(String(body ?? '')));
}

/**
 * Fingerprints of the three parts of a note: name, summary and body.
 * @param {{name?:string, description?:string, body?:string}} [page]
 * @returns {{nameHash:string, descriptionHash:string, bodyHash:string}}
 */
export function fieldHashes({ name = '', description = '', body = '' } = {}) {
  return {
    nameHash: fieldHash(name),
    descriptionHash: fieldHash(description),
    bodyHash: bodyHashOf(body),
  };
}

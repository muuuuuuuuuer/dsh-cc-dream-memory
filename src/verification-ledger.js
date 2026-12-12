/**
 * Host verification ledger.
 *
 * A `VERIFIED: <date>` line typed into a page proves nothing: any caller can
 * write that line. The record behind the trust badge in the Memory panel
 * therefore lives beside the memory files and is written only by the host, from
 * the exact version that was just written. It means the note cites words the
 * user actually wrote (a held citation of a user message) or that the user
 * saved it themselves. It does not mean the content was checked.
 *
 * Each record holds one fingerprint per part of the line a later session would
 * show — name, description and body — so a summary edited without touching the
 * body stops counting as verified instead of riding along on a whole-page hash.
 * Only per-field records count: a record without those fingerprints is dropped
 * when the ledger is read.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { serialized, withFileLock } from './lock.js';
import { stripVerification } from './memory-body.js';
import { useOf } from './memory-applicability.js';

const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readFileWithRetry(file) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      lastError = error;
      if (!RETRY_CODES.has(error?.code) || attempt === 4) throw error;
      await sleep(20 * (attempt + 1));
    }
  }
  throw lastError;
}

// A dot file, so the memory folder a user opens or copies holds only notes.
export const LEDGER_FILE = '.verification.json';
export const LEDGER_VERSION = 2;

function ledgerPath(store, scope) {
  return path.join(store._scopeDir(scope), LEDGER_FILE);
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Hash of the fields that decide where a note's commands apply or are refused (`env`, `not_env`, `avoid`, `run`).
 * A record that carries it proves the user held those values too; one without it proves only the text.
 * @param {object} [data] parsed frontmatter
 */
export function ruleHashOf(data = {}) {
  const use = useOf(data);
  return digest(JSON.stringify(['env', 'not_env', 'avoid', 'run'].map((key) => use[key] ?? [])));
}

/**
 * Hash of a page body as the ledger sees it. Host markers do not count, so
 * re-stamping a page does not invalidate a record.
 * @param {string} [body]
 * @returns {string}
 */
export function bodyHashOf(body = '') {
  return digest(stripVerification(String(body ?? '')));
}

/**
 * Fingerprints of the three parts of a note: name, summary and body.
 * @param {{name?:string, description?:string, body?:string}} [page]
 * @returns {{nameHash:string, descriptionHash:string, bodyHash:string}}
 */
export function fieldHashes({ name = '', description = '', body = '' } = {}) {
  return {
    nameHash: digest(name),
    descriptionHash: digest(description),
    bodyHash: bodyHashOf(body),
  };
}

/** True when one ledger record covers exactly this name, summary and body. */
export function matchesRecord(record, { name = '', description = '', body = '' } = {}) {
  if (!isFieldRecord(record)) return false;
  const hashes = fieldHashes({ name, description, body });
  return (
    record.nameHash === hashes.nameHash
    && record.descriptionHash === hashes.descriptionHash
    && record.bodyHash === hashes.bodyHash
  );
}

/** True when a record carries the per-field fingerprints. */
function isFieldRecord(record) {
  return Boolean(record)
    && typeof record.nameHash === 'string'
    && typeof record.descriptionHash === 'string';
}

async function parseLedgerFile(store, scope, { strict = false } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(await readFileWithRetry(ledgerPath(store, scope)));
  } catch (error) {
    if (strict && error?.code !== 'ENOENT') throw error;
    return { version: LEDGER_VERSION, entries: {} };
  }
  const entries = {};
  for (const [file, record] of Object.entries(parsed?.entries ?? {})) {
    if (isFieldRecord(record)) entries[file] = record;
  }
  const pins = Array.isArray(parsed?.pins) ? parsed.pins.filter(pin =>
    typeof pin?.file === 'string' && typeof pin.hash === 'string').slice(0, 3) : [];
  return { version: LEDGER_VERSION, entries, ...(pins.length ? { pins } : {}) };
}

/** Read the ledger; a missing or unreadable file means "nothing verified". */
export async function readLedger(store, scope = 'project') {
  return parseLedgerFile(store, scope, { strict: false });
}

async function writeLedger(store, scope, ledger) {
  await store._atomicWrite(ledgerPath(store, scope), `${JSON.stringify(ledger, null, 2)}\n`);
}

// Human-selected opening references are project-local and separate from
// verification. A pin grants neither trust nor authority over tool calls.
export async function setOpeningPin(store, file, hash, stale = []) {
  const key = ledgerPath(store, 'project');
  return serialized(key, () => withFileLock(`${key}.lock`, async () => {
    const ledger = await parseLedgerFile(store, 'project', { strict: true });
    const pins = (ledger.pins ?? []).filter(pin => pin.file !== file
      && !stale.some(old => old.file === pin.file && old.hash === pin.hash));
    if (hash) {
      if (pins.length >= 3) throw new Error('Three pins already set. Unpin one with /memory unpin <file>.');
      pins.push({ file, hash });
    }
    if (pins.length) ledger.pins = pins;
    else delete ledger.pins;
    await writeLedger(store, 'project', ledger);
  }, { strict: true, reclaimDeadOwner: true }));
}

/**
 * Store one record, serialized per ledger file and stamped with today's date.
 * @returns {Promise<object>} the stored record
 */
async function writeRecord({ store, scope, file, record }) {
  const key = ledgerPath(store, scope);
  const dated = {
    ...record,
    date: typeof record.date === 'string' && record.date !== ''
      ? record.date
      : new Date().toISOString().slice(0, 10),
  };
  return serialized(key, () => withFileLock(`${key}.lock`, async () => {
    const ledger = await parseLedgerFile(store, scope, { strict: true });
    ledger.entries[file] = dated;
    await writeLedger(store, scope, ledger);
    return dated;
  }, { strict: true, reclaimDeadOwner: true }));
}

/**
 * Record that the host verified this exact page content. Called by the write and
 * apply layers after the bytes are on disk, never by a model-facing tool.
 * @returns {Promise<object|null>} the ledger record
 */
export async function recordVerification({
  store,
  scope = 'project',
  file,
  name = '',
  description = '',
  body = '',
  date,
  source = '',
  rulesHash,
}) {
  if (typeof file !== 'string' || file === '') return null;
  return writeRecord({
    store,
    scope,
    file,
    record: { ...fieldHashes({ name, description, body }), date, source, ...(rulesHash ? { rulesHash } : {}) },
  });
}

/**
 * Record the version a write just produced. The caller passes what the store
 * reported about the bytes it wrote (name, description, bodyHash) — never the
 * file: re-reading here could record another session's edit as if the user had
 * approved it.
 * @param {{store:object, scope?:string, file:string, name?:string,
 *   description?:string, bodyHash:string, date?:string, source?:string}} options
 * @returns {Promise<object|null>}
 */
export async function recordVerifiedEntry({
  store,
  scope = 'project',
  file,
  name = '',
  description = '',
  bodyHash,
  date,
  source = 'user-explicit',
  rulesHash,
}) {
  if (typeof file !== 'string' || file === '') return null;
  if (typeof bodyHash !== 'string' || bodyHash === '') {
    throw new Error('recordVerifiedEntry needs the written body hash');
  }
  return writeRecord({
    store,
    scope,
    file,
    record: {
      nameHash: digest(name),
      descriptionHash: digest(description),
      bodyHash,
      date,
      source,
      ...(rulesHash ? { rulesHash } : {}),
    },
  });
}

/** Remove one file's ledger entry when that file is deleted, renamed, or undone. */
export async function removeVerification(store, scope = 'project', file) {
  if (typeof file !== 'string' || file === '') return false;
  const key = ledgerPath(store, scope);
  return serialized(key, () => withFileLock(`${key}.lock`, async () => {
    const ledger = await parseLedgerFile(store, scope, { strict: true });
    if (!Object.hasOwn(ledger.entries, file)) return false;
    delete ledger.entries[file];
    await writeLedger(store, scope, ledger);
    return true;
  }, { strict: true, reclaimDeadOwner: true }));
}

/** Restore a previously captured verification ledger record (used by Dream undo and full backup import). */
export async function restoreVerificationRecord({ store, scope = 'project', file, record }) {
  if (typeof file !== 'string' || file === '' || !isFieldRecord(record)) return null;
  return writeRecord({ store, scope, file, record });
}

/**
 * True only when the ledger holds a record whose name, summary and body all
 * match what is about to be injected.
 */
export async function verifiedPage({ store, scope = 'project', entry, body = '' }) {
  if (!entry || typeof entry.file !== 'string') return false;
  const ledger = await readLedger(store, scope);
  return matchesRecord(ledger.entries[entry.file], {
    name: entry.name,
    description: entry.description,
    body,
  });
}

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

import { fieldHash, fieldHashes } from './memory-version.js';
import { readLedger, isFieldRecord, editLedger } from './store-ledger.js';

export { bodyHashOf, ruleHashOf, fieldHashes } from './memory-version.js';

export { LEDGER_FILE, LEDGER_VERSION, readLedger } from './store-ledger.js';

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

// Human-selected opening references are project-local and separate from
// verification. A pin grants neither trust nor authority over tool calls.
export async function setOpeningPin(store, file, hash, stale = []) {
  return editLedger(store, 'project', ledger => {
    const pins = (ledger.pins ?? []).filter(pin => pin.file !== file
      && !stale.some(old => old.file === pin.file && old.hash === pin.hash));
    if (hash) {
      if (pins.length >= 3) throw new Error('Three pins already set. Unpin one with /memory unpin <file>.');
      pins.push({ file, hash });
    }
    if (pins.length) ledger.pins = pins;
    else delete ledger.pins;
  });
}

/**
 * Store one record, serialized per ledger file and stamped with today's date.
 * @returns {Promise<object>} the stored record
 */
async function writeRecord({ store, scope, file, record }) {
  const dated = {
    ...record,
    date: typeof record.date === 'string' && record.date !== ''
      ? record.date
      : new Date().toISOString().slice(0, 10),
  };
  return editLedger(store, scope, ledger => {
    ledger.entries[file] = dated;
    return dated;
  });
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
      nameHash: fieldHash(name),
      descriptionHash: fieldHash(description),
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
  return editLedger(store, scope, ledger => {
    if (!Object.hasOwn(ledger.entries, file)) return false;
    delete ledger.entries[file];
    return true;
  });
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

/**
 * Record a save the user made deliberately: a `/remember` command, a panel
 * save, or an `/memory edit`. All three mean "the user looked at these exact
 * bytes and committed them", so they share one post-save step: mark the bytes
 * verified (the trust badge in the Memory panel). The record is best-effort: a
 * note that is written but not recorded is still saved.
 * @param {{store:object, scope?:string, file?:string,
 *   entry?:{name?:string, description?:string, bodyHash?:string}}} [options]
 * @returns {Promise<'recorded'|'pending'>} whether this exact version is in the
 *   ledger now; `pending` means the bytes are on disk but not recorded
 */
export async function recordUserConfirmedSave({ store, scope = 'project', file, entry } = {}) {
  if (typeof file !== 'string' || file === '') return 'pending';
  if (!entry || typeof entry.bodyHash !== 'string' || entry.bodyHash === '') return 'pending';
  try {
    const record = await recordVerifiedEntry({
      store,
      scope,
      file,
      name: entry.name ?? '',
      description: entry.description ?? '',
      bodyHash: entry.bodyHash,
      rulesHash: entry.rulesHash,
    });
    return record ? 'recorded' : 'pending';
  } catch {
    /* a note that is written but not recorded is still saved */
    return 'pending';
  }
}

/** On-disk verification ledger and project pin records. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { serialized, withFileLock } from './lock.js';

import { retryFile } from './atomic-file.js';

// A dot file, so the memory folder a user opens or copies holds only notes.
export const LEDGER_FILE = '.verification.json';
export const LEDGER_VERSION = 2;

function ledgerPath(store, scope) {
  return path.join(store._scopeDir(scope), LEDGER_FILE);
}

/** True when a record carries the per-field fingerprints. */
export function isFieldRecord(record) {
  return Boolean(record)
    && typeof record.nameHash === 'string'
    && typeof record.descriptionHash === 'string';
}

async function parseLedgerFile(store, scope, { strict = false } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(await retryFile(() => fs.readFile(ledgerPath(store, scope), 'utf8')));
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


/** Mutate under both locks. Returning false means that nothing changed. */
export function editLedger(store, scope, change) {
  const key = ledgerPath(store, scope);
  return serialized(key, () => withFileLock(`${key}.lock`, async () => {
    const ledger = await parseLedgerFile(store, scope, { strict: true });
    const result = change(ledger);
    if (result !== false) await writeLedger(store, scope, ledger);
    return result;
  }, { strict: true, reclaimDeadOwner: true }));
}

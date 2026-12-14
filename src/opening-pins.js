import { memorySourcePolicy } from './memory-source-policy.js';
import path from 'node:path';
import { serialized, withFileLock } from './lock.js';
import { currentBody, isCurrentPage, stripVerification } from './memory-body.js';
import { memoryUseRules, useOf } from './memory-applicability.js';
import { isMemoryNoteFile } from './store-format.js';
import { scanSecrets } from './secrets.js';
import { memoryHash } from './memory-version.js';

// A pin is an exact, short fact. Never truncate a condition or silently
// substitute a later version. Scoped procedures and guides need a full read.
export async function openingFact(project, user, allowEntry, ref, expectedHash) {
  const shared = ref.startsWith('user/');
  const layer = shared ? user : project;
  const file = shared ? ref.slice(5) : ref;
  if (!layer || !isMemoryNoteFile(file)) return null;
  const entry = await layer.store.readEntry(file).catch(() => null);
  if (!entry || !isCurrentPage(entry) || !await allowEntry(entry)) return null;
  const hash = memoryHash(entry.raw);
  if (expectedHash !== undefined && hash !== expectedHash) return null;
  const data = entry.frontmatter;
  if (data.type === 'wiki' || data.sources?.length || data.valid_from || Object.keys(useOf(data)).length
    || memoryUseRules(entry.body, data).appliesWhen) return null;
  const text = stripVerification(currentBody(entry.body)).trim();
  if (!text || text.length > 180 || text.includes('\n') || scanSecrets(ref + '\n' + text).matches.length) return null;
  return { file: ref, text, hash };
}

export async function openingPins(project, user, allowEntry, saved) {
  const pins = saved ?? await readPins(project.store);
  const facts = await Promise.all(pins.map(pin => openingFact(project, user, allowEntry, pin.file, pin.hash)));
  return facts.filter(Boolean);
}

const pinPath = store => path.join(store.backend.scopeDir('project'), '.pins.json');

export async function readPins(store) {
  let pins;
  try {
    pins = JSON.parse(await store.backend.readFile(pinPath(store), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try {
      const old = path.join(store.backend.scopeDir('project'), '.verification.json');
      pins = JSON.parse(await store.backend.readFile(old, 'utf8')).pins ?? [];
    } catch (legacy) {
      if (legacy.code === 'ENOENT') return [];
      throw legacy;
    }
  }
  if (!Array.isArray(pins)) throw new Error('Invalid pin list');
  return pins.filter(pin => typeof pin?.file === 'string' && typeof pin.hash === 'string').slice(0, 3);
}

export async function setOpeningPin(store, file, hash, stale = []) {
  const key = pinPath(store);
  return serialized(key, () => withFileLock(key + '.lock', async () => {
    const pins = (await readPins(store)).filter(pin => pin.file !== file
      && !stale.some(old => old.file === pin.file && old.hash === pin.hash));
    if (hash) {
      if (pins.length >= 3) throw new Error('Three pins already set. Unpin one with /memory unpin <file>.');
      pins.push({ file, hash });
    }
    await store.backend.atomicWrite(key, JSON.stringify(pins) + '\n');
  }, { strict: true, reclaimDeadOwner: true }));
}

// Commands and the panel must validate and subscribe to the same version.
export async function changePin(runtime, pctx, file, pin, expectedHash) {
  if (!file || typeof file !== 'string') throw new Error('Missing pin filename');
  let hash, stale;
  if (pin) {
    const user = await runtime.userContext?.(pctx);
    const allowed = await memorySourcePolicy(runtime, pctx);
    const pins = await readPins(pctx.store);
    const active = await openingPins(pctx, user, allowed, pins);
    stale = pins.filter(pin => !active.some(item => item.file === pin.file));
    const fact = await openingFact(pctx, user, allowed, file, expectedHash);
    if (!fact) throw new Error('Pin a current, accessible, unscoped fact on one line of at most 180 characters.');
    hash = fact.hash;
  }
  await setOpeningPin(pctx.store, file, hash, stale);
  await runtime.invalidateMemory(pctx, 'manual');
}

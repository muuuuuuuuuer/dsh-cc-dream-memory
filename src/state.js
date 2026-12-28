// Durable per-project dream state.

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { withFileLock } from './lock.js';
import { renameWithRetry, retryFile } from './atomic-file.js';
import { warn } from './log.js';
import { STATE_VERSION, MAX_CORRECTED, emptyState, normalizeSessionFlags, normalize } from './state-format.js';
import { DreamState } from './state-dream.js';

const LOCK_TTL_MS = 10_000;
const LOCK_MAX_WAIT_MS = 3_000;
// Read a text file; `undefined` when it is missing.
async function readTextRetry(file) {
  try {
    return await retryFile(() => fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

// Corrupt files already warned about in this process: one warning per backup.
const warnedCorrupt = new Set();

// Keep a copy of an unreadable file named by its content (retries against the same bytes share one copy), warn once, and describe the recovery.
async function backupUnreadable(file, text, reason, action = 'starting fresh') {
  const backup = `${file}.corrupt-${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
  try {
    await fs.writeFile(backup, text, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') warn('state backup', error);
  }
  if (!warnedCorrupt.has(backup)) {
    warnedCorrupt.add(backup);
    warn('state', `${path.basename(file)} was unreadable (${reason}); ${action}, the old content is kept in ${backup}`);
  }
  return { at: Date.now(), backup };
}

export class ProjectState {
  constructor(paths) {
    this.paths = paths;
    this.stateFile = paths.stateFile;
    this.lockFile = `${paths.stateFile}.lock`;
    // Per-session privacy flags live beside the state file, so resetting the
    // (busy, rebuildable) scheduling state never drops a learn-off or isolate.
    this.flagsFile = path.join(path.dirname(paths.stateFile), '.session-flags.json');
    this.flagsBackupFile = `${this.flagsFile}.backup`;
    this.flagsLockFile = `${this.flagsFile}.lock`;
    this.flagsUnavailable = false;
    this.flagsMirrored = false;
    this.flagsRevision = 0;
    this.state = emptyState();
    this.loaded = false;
    const storage = {
      mutate: change => this._mutate(change),
      read: () => this.read(),
      readForMutation: () => this._readForMutation(),
      current: () => this.state,
    };
    this.dream = new DreamState(storage);
    this.saving = Promise.resolve();
  }

  async load() {
    if (this.loaded) return this.state;
    this.loaded = true;
    return this.read();
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  async read() {
    let raw;
    try {
      raw = await this._readForMutation();
    } catch {
      // Transient read error: keep the in-memory state (first writer wins).
    }
    await this._refreshFlags().catch(() => {});
    // Scheduling state does not own the independently persisted flags.
    if (raw !== undefined) this.state = { ...normalize(raw), sessionFlags: this.state.sessionFlags };
    this.loaded = true;
    return this.state;
  }

  // Atomically replace `file` with `value` as JSON; the data is synced before the rename.
  async _writeJson(file, value) {
    const payload = JSON.stringify(value, null, 2);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      // fsync before the rename: after a power loss the target is the old file
      // or the complete new one, never an empty file.
      const handle = await fs.open(tmp, 'w');
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameWithRetry(tmp, file);
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async _writeState(state) {
    const { sessionFlags, ...persisted } = state;
    await this._writeJson(this.stateFile, persisted);
  }

  // Mutate the latest persisted state under a cross-process lock.
  async _mutate(mutator) {
    return withFileLock(this.lockFile, async () => {
      const raw = await this._readForMutation();
      const fresh = normalize(raw);
      // The flags are not part of this file; refresh them from their own file.
      fresh.sessionFlags = await this._refreshFlags().catch(() => this.state.sessionFlags);
      await mutator(fresh);
      await this._writeState(fresh);
      fresh.sessionFlags = this.state.sessionFlags;
      this.state = fresh;
      this.loaded = true;
      return fresh;
    }, { ttlMs: LOCK_TTL_MS, waitMs: LOCK_MAX_WAIT_MS, strict: true, reclaimDeadOwner: true });
  }

  // Read the persisted state for a mutation.
  async _readForMutation() {
    const raw = await readTextRetry(this.stateFile);
    if (raw === undefined) return undefined;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return { stateRecovery: await backupUnreadable(this.stateFile, raw, error.message) };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { stateRecovery: await backupUnreadable(this.stateFile, raw, 'not a JSON object') };
    }
    return parsed;
  }

  async _readFlagCopy(file) {
    const raw = await readTextRetry(file);
    if (raw === undefined) return undefined;
    try {
      const flags = JSON.parse(raw)?.sessionFlags;
      if (!flags || typeof flags !== 'object' || Array.isArray(flags)
        || Object.values(flags).some((value) => !value || typeof value !== 'object' || Array.isArray(value)
          || ['learn', 'isolate'].some((key) => Object.hasOwn(value, key) && typeof value[key] !== 'boolean'))) {
        throw new Error('invalid session flags');
      }
      return normalizeSessionFlags(flags);
    } catch (error) {
      await backupUnreadable(file, raw, error.message, 'preserving privacy settings');
      throw Object.assign(new Error('Unreadable session privacy settings: ' + file), { code: 'SESSION_FLAGS_CORRUPT' });
    }
  }

  async _readFlags() {
    let corrupt;
    try {
      const primary = await this._readFlagCopy(this.flagsFile);
      if (primary !== undefined) return primary;
    } catch (error) {
      if (error.code !== 'SESSION_FLAGS_CORRUPT') throw error;
      corrupt = error;
    }
    const backup = await this._readFlagCopy(this.flagsBackupFile);
    if (backup === undefined && corrupt) throw corrupt;
    return backup;
  }

  async _syncFlags() {
    let stored = await this._readFlags();
    if (stored === undefined) {
      stored = {};
    } else if (!this.flagsMirrored) {
      const backup = await this._readFlagCopy(this.flagsBackupFile).catch(() => undefined);
      if (backup === undefined) stored = await this._mutateFlags(() => {});
      this.flagsMirrored = true;
    }
    return stored;
  }

  async _refreshFlags() {
    const revision = this.flagsRevision;
    try {
      const flags = await this._syncFlags();
      // A local edit can finish while a read is still returning older bytes.
      if (this.flagsRevision === revision) {
        this.state.sessionFlags = flags;
        this.flagsUnavailable = false;
      }
      return this.state.sessionFlags;
    } catch (error) {
      if (this.flagsRevision !== revision) return this.state.sessionFlags;
      this.flagsUnavailable = true;
      throw error;
    }
  }

  // Change the flags under their own cross-process lock; same discipline as the state file.
  async _mutateFlags(mutator) {
    return withFileLock(this.flagsLockFile, async () => {
      let flags = await this._readFlags() ?? {};
      const before = { ...flags };
      mutator(flags);
      flags = normalizeSessionFlags(flags);
      const record = (sessionFlags) => ({ version: STATE_VERSION, sessionFlags });
      // An interruption between replacements may keep extra restrictions, but
      // the fallback must never lose one present before or during the change.
      const ids = new Set([...Object.keys(before), ...Object.keys(flags)]);
      const protectedFlags = Object.fromEntries([...ids].map((id) => [id, { ...before[id], ...flags[id] }]));
      await this._writeJson(this.flagsBackupFile, record(protectedFlags));
      await this._writeJson(this.flagsFile, record(flags));
      await this._writeJson(this.flagsBackupFile, record(flags)).catch((error) => warn('privacy settings backup', error));
      this.flagsRevision += 1;
      this.state.sessionFlags = flags;
      this.flagsUnavailable = false;
      this.flagsMirrored = true;
      return flags;
    }, { ttlMs: LOCK_TTL_MS, waitMs: LOCK_MAX_WAIT_MS, strict: true, reclaimDeadOwner: true });
  }

  async save() {
    const write = async () => {
      await this._mutate(() => {});
      return this.state;
    };
    this.saving = this.saving.then(write, write);
    return this.saving;
  }

  async noteUserCorrection(files) {
    await this._mutate((state) => {
      state.lastCorrection = { at: Date.now(), files: files.slice(0, 4) };
    });
  }

  async takeUserCorrection(after = -1) {
    let taken = null;
    await this._mutate((state) => {
      const { lastCorrection } = state;
      if (lastCorrection && lastCorrection.at <= after) return;
      if (lastCorrection && Date.now() - lastCorrection.at < 24 * 60 * 60 * 1000) taken = lastCorrection;
      state.lastCorrection = null;
    });
    return taken;
  }

  flagsOf(sessionId) {
    if (this.flagsUnavailable) return { learn: false, isolate: true };
    const stored = this.state.sessionFlags?.[sessionId] ?? {};
    if (stored.isolate === true) return { learn: false, isolate: true };
    return { learn: stored.learn !== false };
  }

  // The flags on disk (fresh, for decisions that must not use a stale copy).
  async readSessionFlags() {
    return this._refreshFlags();
  }

  isSessionIsolated(sessionId) {
    return this.flagsOf(sessionId).isolate === true;
  }

  async setSessionFlag(sessionId, key, value) {
    if (typeof sessionId !== 'string' || sessionId === '' || !['learn', 'isolate'].includes(key)) return;
    await this._mutateFlags((all) => {
      const flags = { ...(all[sessionId] ?? {}) };
      if (value === (key === 'isolate')) flags[key] = value;
      else delete flags[key];
      delete all[sessionId];
      if (Object.keys(flags).length > 0) all[sessionId] = flags;
    });
  }

  async restoreRevocations(ids, isolated = []) {
    if (!ids.length && !isolated.length) return;
    await this._mutateFlags((all) => {
      const restrict = (id, flags) => Object.defineProperty(all, id, {
        value: { ...all[id], ...flags }, enumerable: true, configurable: true, writable: true,
      });
      for (const id of ids) restrict(id, { learn: false });
      for (const id of isolated) restrict(id, { isolate: true });
    });
  }

  // Restore backup metadata (wikiCorrections, correctedFiles) after a full backup import.
  async restoreBackupState({ wikiCorrections, correctedFiles, correctionVersions } = {}, imported) {
    await this._mutate((state) => {
      if (wikiCorrections && typeof wikiCorrections === 'object') {
        for (const [file, version] of Object.entries(wikiCorrections)) {
          if ((!imported || imported.has(file)) && file.endsWith('.md') && typeof version === 'string' && /^[a-f0-9-]{36}$/u.test(version)) {
            state.wikiCorrections = { ...state.wikiCorrections, [file]: version };
          }
        }
      }
      if (Array.isArray(correctedFiles)) {
        const restored = correctedFiles.filter((file) => typeof file === 'string' && file !== '' && (!imported || imported.has(file)));
        const merged = [...new Set([...state.correctedFiles, ...restored])].slice(-MAX_CORRECTED);
        state.correctedFiles = merged;
        if (correctionVersions && typeof correctionVersions === 'object') {
          for (const file of restored.filter((file) => merged.includes(file))) {
            if (typeof correctionVersions[file] === 'string' && correctionVersions[file] !== '') {
              state.correctionVersions = { ...state.correctionVersions, [file]: correctionVersions[file] };
            }
          }
        }
      }
    });
  }

  restoreDreamProcessed(...args) { return this.dream.restoreDreamProcessed(...args); }
  markDreamFailed(error) { return this.dream.markDreamFailed(error); }
  markDreamDone(...args) { return this.dream.markDreamDone(...args); }
  enqueueDreamPending(...args) { return this.dream.enqueueDreamPending(...args); }
  supersedeScheduledPending(...args) { return this.dream.supersedeScheduledPending(...args); }
  settleShadowPending(...args) { return this.dream.settleShadowPending(...args); }
  dropStaleShadowPending(...args) { return this.dream.dropStaleShadowPending(...args); }
  noteCorrected(...args) { return this.dream.noteCorrected(...args); }
  clearWikiCorrection(...args) { return this.dream.clearWikiCorrection(...args); }
  carryWikiCorrection(...args) { return this.dream.carryWikiCorrection(...args); }

}

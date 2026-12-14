import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { resolveMemoryRoot } from './paths.js';
import { renameWithRetry } from './atomic-file.js';
import { withFileLock } from './lock.js';
import { warnLegacyMode, isAutoMemoryDisabledByEnv, RECALL_MODES, resolveConfig } from './config.js';
import { warn } from './log.js';

/** Boolean runtime overrides users may toggle without editing the profile. */
const OVERRIDE_KEYS = [
  'enabled',
  'autoMemoryEnabled',
  'autoDreamEnabled',
  'autoExtract',
];

function runtimeOverrides(data) {
  const clean = {};
  if (data?.recallMode === 'model') {
    warnLegacyMode();
    clean.recallMode = 'agent';
  }
  if (RECALL_MODES.includes(data?.recallMode)) clean.recallMode = data.recallMode;
  for (const key of OVERRIDE_KEYS) {
    if (typeof data?.[key] === 'boolean') clean[key] = data[key];
  }
  if (typeof data?.dreamAnalyzerProvider === 'string' && typeof data?.dreamAnalyzerModel === 'string') {
    const provider = data.dreamAnalyzerProvider.trim();
    const model = data.dreamAnalyzerModel.trim();
    if (Boolean(provider) === Boolean(model)) {
      clean.dreamAnalyzerProvider = provider;
      clean.dreamAnalyzerModel = model;
    }
  }
  return clean;
}

function readOverrides(file) {
  let data;
  try {
    data = JSON.parse(fsSync.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  return runtimeOverrides(data);
}

export class RuntimeConfig {
  constructor(ctx, config, options, { homeDir, track, invalidate }) {
    this.track = track;
    this.invalidate = invalidate;
    this.ctx = ctx;
    this.baseConfig = config;
    this._rawConfig = options?.rawConfig && typeof options.rawConfig === 'object' && !Array.isArray(options.rawConfig)
      ? options.rawConfig
      : null;
    this._configEnv = options?.env && typeof options.env === 'object' ? options.env : {};
    this._tuning = options?.tuning;
    this._volatileKeys = this._rawConfig
      ? Object.entries(this._rawConfig)
        .filter(([, value]) => value && typeof value === 'object' && typeof value.get === 'function')
        .map(([key]) => key)
      : [];
    this._volatileRawValues = new Map();
    for (const key of this._volatileKeys) {
      try {
        this._volatileRawValues.set(key, this._rawConfig[key].get());
      } catch {
        this._volatileRawValues.set(key, undefined);
      }
    }
    // A native, editable volatile value owns its key even across restarts.
    this._nativeConfigKeys = new Set(
      typeof ctx?.get?.('configEditor')?.edit === 'function' && ctx?.fiber?.entry !== undefined
        ? this._volatileKeys : [],
    );
    this._volatileSupersedes = new Set();
    /** Global runtime override file; toggles apply immediately, no reload. */
    this.overrideFile = path.join(resolveMemoryRoot(config.memoryRoot, homeDir), '.plugin-state.json');
    this._overrideCache = { at: 0, data: {} };
  }

  /**
   * Poll any Schemastery `.volatile()` getters attached to `rawConfig` so live
   * host config edits take effect immediately without requiring a plugin reload
   * and are not silently shadowed by older `.plugin-state.json` entries.
   */
  _syncVolatileConfig() {
    if (this._volatileKeys.length === 0 || !this._rawConfig) return;
    const changedKeys = [];
    for (const key of this._volatileKeys) {
      let current;
      try {
        current = this._rawConfig[key]?.get?.();
      } catch {
        continue;
      }
      if (!Object.is(current, this._volatileRawValues.get(key))) {
        this._volatileRawValues.set(key, current);
        changedKeys.push(key);
      }
    }
    if (changedKeys.length === 0) return;
    this.baseConfig = resolveConfig(this._rawConfig, { env: this._configEnv, tuning: this._tuning });
    const localKeys = changedKeys.filter((key) => !this._nativeConfigKeys.has(key));
    for (const key of localKeys) this._volatileSupersedes.add(key);
    if (localKeys.length > 0) {
      this.track(this._editOverrides((current) => {
        for (const key of localKeys) {
          if (this._volatileSupersedes.has(key)) delete current[key];
        }
      }).catch((error) => warn('persist volatile update', error)));
    }
    this.invalidate();
  }

  /**
   * Effective configuration: the resolved row config (including live Schemastery
   * `.volatile()` updates) merged with runtime overrides written by `/memory`
   * and the Web UI. Read `runtime.config` everywhere so toggles apply without reload.
   */
  get config() {
    this._syncVolatileConfig();
    const local = Object.entries(this.overrides()).filter(([key]) =>
      !this._nativeConfigKeys.has(key) && !this._volatileSupersedes.has(key));
    const merged = local.length === 0
      ? this.baseConfig
      : { ...this.baseConfig, ...Object.fromEntries(local) };
    if (isAutoMemoryDisabledByEnv(this._configEnv) && (merged.autoMemoryEnabled !== false || merged.recallMode !== 'off')) {
      return Object.freeze({ ...merged, autoMemoryEnabled: false, recallMode: 'off' });
    }
    return local.length === 0 ? this.baseConfig : Object.freeze(merged);
  }

  /** Snapshot of the persistent runtime overrides (1s cache, external edits visible). */
  overrides() {
    const now = Date.now();
    if (this._overrideCache && now - this._overrideCache.at < 1000) return this._overrideCache.data;
    let clean;
    try {
      clean = readOverrides(this.overrideFile);
    } catch {
      clean = {};
    }
    this._overrideCache = { at: now, data: clean };
    return clean;
  }

  async _editOverrides(edit) {
    return withFileLock(`${this.overrideFile}.lock`, async () => {
      let current;
      try {
        current = readOverrides(this.overrideFile);
      } catch (error) {
        if (error instanceof SyntaxError) {
          warn('read overrides', new Error(`corrupt ${path.basename(this.overrideFile)}; resetting overrides`));
          current = {};
        } else {
          throw error;
        }
      }
      const updated = { ...current };
      edit(updated);
      if (JSON.stringify(updated) !== JSON.stringify(current) || !fsSync.existsSync(this.overrideFile)) {
        const temporary = `${this.overrideFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        try {
          await fs.writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
          await renameWithRetry(temporary, this.overrideFile);
        } catch (error) {
          await fs.rm(temporary, { force: true }).catch(() => {});
          throw error;
        }
      }
      this._overrideCache = { at: Date.now(), data: updated };
      return updated;
    }, { strict: true, reclaimDeadOwner: true });
  }

  /** Persist profile keys in the profile; keys outside the profile schema go to the local overrides file. */
  async setOverrides(patch) {
    const cleanPatch = runtimeOverrides(patch);
    const native = Object.keys(cleanPatch).filter((key) => this._nativeConfigKeys.has(key));
    const local = Object.keys(cleanPatch).filter((key) => !this._nativeConfigKeys.has(key));
    const editor = this.ctx?.get?.('configEditor');
    const entry = this.ctx?.fiber?.entry;
    if (native.length > 0) {
      const nativePatch = Object.fromEntries(native.map((key) => [key, cleanPatch[key]]));
      await editor.edit(entry, (current) => ({ ...current, ...nativePatch }));
    }
    this._syncVolatileConfig();
    for (const key of local) this._volatileSupersedes.delete(key);
    const next = await this._editOverrides((current) => {
      for (const key of native) delete current[key];
      for (const key of local) current[key] = cleanPatch[key];
    });
    this.invalidate();
    return next;
  }
}

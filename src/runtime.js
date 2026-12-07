/**
 * Runtime registry: one project context per workspace, one per live agent.
 *
 * Everything memory-facing resolves through this object so the store, state,
 * prompt cache, tools, commands and the dream scheduler all agree on the same
 * directory and the same cadence state.
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { createHash } from 'node:crypto';
import { buildPaths, buildUserPaths, isInside, projectLayout, resolveMemoryRoot, resolveWorkspaceRoot } from './paths.js';
import { prepareProjectDir } from './project-dir.js';
import { resolveIdentity } from './identity.js';
import { MemoryStore, renameWithRetry } from './store.js';
import { DreamEngine } from './dream.js';
import { dreamSwitchJournalPath, recoverDreamSwitch } from './dream-shadow.js';
import { DreamAgent } from './dream-agent.js';
import { SubagentTracker } from './dream-subagent.js';
import { isDelegated } from './session-kind.js';
import { ProjectState } from './state.js';
import { withFileLock } from './lock.js';
import { loadRules, saveRulesFile } from './rules.js';
import { isAutoMemoryDisabledByEnv, resolveConfig } from './config.js';

function warn(scope, error) {
  // eslint-disable-next-line no-console
  console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
}

/** Case-folded canonical path key on Windows/macOS so differing path casing shares one cache entry. */
function canonicalMapKey(dir) {
  const resolved = path.resolve(String(dir ?? ''));
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

function sameWorkspacePath(a, b) {
  if (!a || !b) return false;
  return canonicalMapKey(a) === canonicalMapKey(b);
}

/**
 * The preset name doubles as the per-agent memory namespace. The host session
 * header has no stable agent-name field, so `agentPreset` is the durable name;
 * fall back to an explicit `name` for embedders that provide one.
 */
function agentNamespace(agent) {
  const header = agent?.session?.header ?? agent?.header ?? {};
  const preset = typeof header.agentPreset === 'string' ? header.agentPreset.trim() : '';
  if (preset) return preset;
  return typeof agent?.name === 'string' ? agent.name.trim() : '';
}

/** Keep the directory name portable and inside `agents/`. */
function safeAgentDirName(name) {
  const safe = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\.+$/u, '')
    .trim()
    .slice(0, 80);
  return safe || '';
}

/** Boolean runtime overrides users may toggle without editing the profile. */
const OVERRIDE_KEYS = [
  'enabled',
  'autoMemoryEnabled',
  'autoDreamEnabled',
  'autoExtract',
  'recallAfterToolFailure',
  'autoRecallWholeStore',
  'inlineSmallStore',
  'dreamAutoApplySafe',
];

function runtimeOverrides(data) {
  const clean = {};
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
  if (typeof data?.dreamReasoningEffort === 'string') clean.dreamReasoningEffort = data.dreamReasoningEffort.trim();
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

export class MemoryRuntime {
  #dreamEngine;
  #dreamAgent;

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx
   * @param {Readonly<Record<string, unknown>>} config
   * @param {{rawConfig?:unknown, env?:Record<string, string|undefined>}} [options]
   */
  constructor(ctx, config, options = {}) {
    this.ctx = ctx;
    this.baseConfig = config;
    this._rawConfig = options?.rawConfig && typeof options.rawConfig === 'object' && !Array.isArray(options.rawConfig)
      ? options.rawConfig
      : null;
    this._configEnv = options?.env && typeof options.env === 'object' ? options.env : {};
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
    /** Host subagent runs; Dream's own children are kept apart. */
    this.subagents = new SubagentTracker();
    this._disposeController = new AbortController();
    this.homeDir = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    /** Global runtime override file; toggles apply immediately, no reload. */
    this.overrideFile = path.join(resolveMemoryRoot(config.memoryRoot, this.homeDir), '.plugin-state.json');
    this._overrideCache = { at: 0, data: {} };
    /** @type {Map<string, {workspaceDir:string, paths:ReturnType<typeof buildPaths>, store:MemoryStore, state:ProjectState}>} */
    this.byWorkspace = new Map();
    /** @type {Map<string, object>} */
    this.bySession = new Map();
    this.maxSessionCache = 500;
    /** @type {Map<string, object>} projectRoot -> one context per project (shared across subdirectories) */
    this.byProject = new Map();
    /** @type {Map<string, object>} projectDir/agents/<preset> -> one store per named agent */
    this.agentProjects = new Map();
    /** @type {Map<string, Promise<object>>} in-flight per-agent store resolutions */
    this.agentProjectPromises = new Map();
    /** @type {Map<string, Promise<object>>} in-flight agent resolutions */
    this.agentPromises = new Map();
    /** @type {Map<string, Promise<object>>} in-flight workspace resolutions */
    this.workspacePromises = new Map();
    /** @type {Map<string, Promise<object>>} in-flight project resolutions, keyed by project directory */
    this.projectPromises = new Map();
    /** @type {Map<string, {projectId:string,projectRoot:string,source:string,markerPath?:string}>} */
    this.identityByWorkspace = new Map();
    /** @type {Map<string, {turns:number, writeSeq:number, consumedWriteSeq:number, lastTurnAt:number}>} */
    this.turnState = new Map();
    /** Last event seq each session has already offered to auto-extract. */
    this.extractCursors = new Map();
    /** Last recall outcome per session for miss/timeout diagnostics. */
    this._lastRecalls = new Map();
    this._recallFeedback = new Map();
    /** @type {Promise<{paths:object, store:MemoryStore}>|null} the one shared user-memory store */
    this._userContext = null;
    /** @type {Set<(info:{sessionId:string, agent?:object}) => void>} */
    this.listeners = new Set();
    this.#dreamEngine = new DreamEngine({ runtime: this });
    this.#dreamAgent = new DreamAgent({ ctx, runtime: this });
    /** Background promises tracked so dispose() can drain them. */
    this.pending = new Set();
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
    this.baseConfig = resolveConfig(this._rawConfig, { env: this._configEnv });
    const localKeys = changedKeys.filter((key) => !this._nativeConfigKeys.has(key));
    for (const key of localKeys) this._volatileSupersedes.add(key);
    if (localKeys.length > 0) {
      this.track(this._editOverrides((current) => {
        for (const key of localKeys) {
          if (this._volatileSupersedes.has(key)) delete current[key];
        }
      }).catch((error) => warn('persist volatile update', error)));
    }
    this.invalidateAllInjections('config');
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

  /** Track one background promise so `drain()` can wait for it. */
  track(promise) {
    const pending = Promise.resolve(promise).catch(() => {}).finally(() => this.pending.delete(pending));
    this.pending.add(pending);
    return pending;
  }

  /** Wait until every tracked background promise settled. */
  async drain() {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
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

  /** Persist native keys in the profile and keep a local fallback for legacy hosts. */
  async setOverrides(patch) {
    const cleanPatch = runtimeOverrides(patch);
    const native = Object.keys(cleanPatch).filter((key) => this._nativeConfigKeys.has(key));
    const legacy = Object.keys(cleanPatch).filter((key) => !this._nativeConfigKeys.has(key));
    const editor = this.ctx?.get?.('configEditor');
    const entry = this.ctx?.fiber?.entry;
    if (native.length > 0) {
      const nativePatch = Object.fromEntries(native.map((key) => [key, cleanPatch[key]]));
      await editor.edit(entry, (current) => ({ ...current, ...nativePatch }));
    }
    this._syncVolatileConfig();
    for (const key of legacy) this._volatileSupersedes.delete(key);
    const next = await this._editOverrides((current) => {
      for (const key of native) delete current[key];
      for (const key of legacy) current[key] = cleanPatch[key];
    });
    this.invalidateAllInjections('config');
    return next;
  }

  /** True unless the master switch is off. */
  effectiveEnabled() {
    return this.config.enabled !== false;
  }

  /** Resolve the editable rules for one project (project > global > default). */
  rulesFor(projectContext) {
    const maxChars = Number(this.config.rulesMaxChars) || 8000;
    return loadRules(projectContext?.paths ?? {}, { maxChars });
  }

  /** Persist a rules override for one scope and refresh the prompt caches. */
  async saveRules(projectContext, scope, text, options = {}) {
    const file =
      scope === 'global'
        ? projectContext?.paths?.globalRulesFile
        : projectContext?.paths?.projectRulesFile;
    const maxChars = Number(this.config.rulesMaxChars) || 8000;
    await saveRulesFile(file, text, { maxChars });
    await this._auditRulesChange(projectContext, scope, text, options.source || 'api');
    this.invalidateAllInjections("rules");
    return this.rulesFor(projectContext);
  }

  /** Append one audit line for a rules change (persistent prompt surface). */
  async _auditRulesChange(projectContext, scope, text, source) {
    try {
      const file = projectContext?.paths?.rulesLogFile;
      if (!file) return;
      const value = typeof text === 'string' ? text : '';
      const digest = createHash('sha256').update(value).digest('hex').slice(0, 16);
      const line = `${new Date().toISOString()} scope=${scope} source=${source} bytes=${Buffer.byteLength(value)} sha256=${digest} preview=${JSON.stringify(value.slice(0, 120))}\n`;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, line, 'utf8');
    } catch (error) {
      warn('rules audit', error);
    }
  }

  /** Refresh every known session's injected prompt text (including attached sessions not yet in bySession). */
  invalidateAllInjections(reason = "config") {
    const notified = new Set(this.bySession.keys());
    const updates = [...notified].map((sessionId) => this.invalidateInjection(sessionId, reason));
    for (const listener of [...this.listeners]) {
      try {
        const update = listener({ all: true, reason, notified });
        if (update) updates.push(update);
      } catch (error) {
        warn('invalidate listener', error);
      }
    }
    return Promise.allSettled(updates);
  }

  /** Drop every cached reference for one disposed session (v12 leak fix). */
  forgetSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    this.agentPromises.delete(sessionId);
    this.turnState.delete(sessionId);
    this.extractCursors.delete(sessionId);
    this._lastRecalls.delete(sessionId);
    this._recallFeedback.delete(sessionId);
    return this.bySession.delete(sessionId);
  }

  setLastRecall(sessionId, info) {
    if (typeof sessionId !== 'string' || sessionId === '' || !info || typeof info !== 'object') return;
    this._lastRecalls.delete(sessionId);
    this._lastRecalls.set(sessionId, info);
    while (this._lastRecalls.size > this.maxSessionCache) {
      const oldest = this._lastRecalls.keys().next().value;
      if (oldest === undefined) break;
      this._lastRecalls.delete(oldest);
    }
  }

  getLastRecall(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    return this._lastRecalls.get(sessionId) ?? null;
  }

  rememberRecallFeedback(sessionId, key, patch, projectContext) {
    const recent = this.recallFeedback(sessionId, projectContext);
    const previous = recent.find((item) => item.key === key);
    const merged = { ...previous, ...patch, key };
    if (Array.isArray(previous?.opening) || Array.isArray(patch?.opening)) {
      const seen = new Set();
      const combined = [];
      for (const item of [...(previous?.opening ?? []), ...(patch?.opening ?? [])]) {
        if (!item || typeof item !== 'object') continue;
        const id = `${item.scope ?? 'project'}:${item.file ?? ''}:${item.revision ?? ''}`;
        if (seen.has(id)) continue;
        seen.add(id);
        combined.push(item);
      }
      merged.opening = combined;
    }
    this._recallFeedback.delete(sessionId);
    this._recallFeedback.set(sessionId, [...recent.filter((item) => item.key !== key), merged].slice(-4));
    while (this._recallFeedback.size > this.maxSessionCache) {
      this._recallFeedback.delete(this._recallFeedback.keys().next().value);
    }
    if (projectContext?.state?.recordRecallExposure) {
      this.track(projectContext.state.recordRecallExposure(sessionId, { ...patch, key })
        .catch((error) => warn('persist recall exposure', error)));
    }
  }

  recallFeedback(sessionId, projectContext) {
    const inMemory = this._recallFeedback.get(sessionId);
    if (inMemory && inMemory.length > 0) return inMemory;
    const persisted = projectContext?.state?.recallExposuresOf?.(sessionId);
    if (Array.isArray(persisted) && persisted.length > 0) {
      this._recallFeedback.set(sessionId, persisted);
      return persisted;
    }
    return [];
  }

  /** Keep the recent files and evidence events a main-agent write already covered. */
  noteMemoryWrite(sessionId, at = Date.now(), receipt) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const state = this.turnState.get(sessionId) ?? {
      turns: 0,
      turnsSinceExtract: 0,
      writeSeq: 0,
      consumedWriteSeq: 0,
      lastTurnAt: 0,
    };
    state.writeSeq += 1;
    state.lastWriteAt = Number(at) || Date.now();
    if (receipt?.file && receipt.seqs?.length) state.writes = [...(state.writes ?? []), receipt].slice(-32);
    this.turnState.set(sessionId, state);
  }

  memoryWritesFor(sessionId, scope, seqs) {
    const wanted = new Set(seqs);
    return (this.turnState.get(sessionId)?.writes ?? [])
      .filter((item) => item.scope === scope && item.seqs.some((seq) => wanted.has(seq))).map(({ file }) => file);
  }

  /**
   * Advance the turn counter at `turn/end` and report whether this turn had a
   * model write after the previous turn ended. The counter is per session and
   * only advanced for mainline (non-delegated) sessions by the scheduler.
   */
  noteTurnEnd(sessionId, at = Date.now()) {
    if (typeof sessionId !== 'string' || sessionId === '') return { turns: 0, turnsSinceExtract: 0, wrote: false };
    const state = this.turnState.get(sessionId) ?? {
      turns: 0,
      turnsSinceExtract: 0,
      writeSeq: 0,
      consumedWriteSeq: 0,
      lastTurnAt: 0,
    };
    state.turns += 1;
    const wrote = state.writeSeq > state.consumedWriteSeq;
    state.consumedWriteSeq = state.writeSeq;
    state.turnsSinceExtract = (Number(state.turnsSinceExtract) || 0) + 1;
    state.lastTurnAt = Number(at) || Date.now();
    this.turnState.set(sessionId, state);
    return { turns: state.turns, turnsSinceExtract: state.turnsSinceExtract, wrote };
  }

  /** Clear the unextracted-turn counter after an extraction attempt starts. */
  resetExtractTurns(sessionId) {
    const state = this.turnState.get(sessionId);
    if (state) state.turnsSinceExtract = 0;
  }

  /** @returns {Promise<object|undefined>} project context for one live agent. */
  /**
   * Dream's children work in a shadow copy under the memory root. Neither they
   * nor any other session there is a project with memory of its own.
   */
  isMemoryWorkspace(sessionId, cwd) {
    if (this.subagents.isOwn(sessionId)) return true;
    if (typeof cwd !== 'string' || cwd === '') return false;
    return isInside(resolveMemoryRoot(this.config.memoryRoot, this.homeDir), path.resolve(cwd));
  }

  /** Whether this session is one of Dream's children (live or saved). */
  async isDreamSession(sessionId) {
    if (this.subagents.isOwn(sessionId)) return true;
    const agent = this.ctx.get?.('agents')?.get?.(sessionId);
    const cwd = agent?.session?.header?.cwd ?? (await this._persistedCwd(sessionId));
    return this.isMemoryWorkspace(sessionId, cwd);
  }

  async forAgent(agent) {
    if (!agent || typeof agent !== 'object' || typeof agent.id !== 'string') return undefined;
    const headerCwd = typeof agent.session?.header?.cwd === 'string' && agent.session.header.cwd.trim() !== ''
      ? agent.session.header.cwd
      : (typeof agent.cwd === 'string' && agent.cwd.trim() !== '' ? agent.cwd : '');
    if (this.isMemoryWorkspace(agent.id, headerCwd || agent.session?.header?.cwd)) return undefined;
    const cached = this.bySession.get(agent.id);
    if (cached) {
      let liveCwd = headerCwd;
      if (!liveCwd) {
        try {
          const wd = this.ctx.get?.('workingDirectory');
          if (typeof wd?.current === 'function') liveCwd = await wd.current(agent) ?? '';
          else if (typeof wd?.get === 'function') liveCwd = await wd.get(agent) ?? '';
          else if (typeof wd?.ensure === 'function') liveCwd = await wd.ensure(agent) ?? '';
        } catch {
          liveCwd = '';
        }
      }
      if (!liveCwd || sameWorkspacePath(cached.workspaceDir, liveCwd)) {
        cached.agent = agent;
        return cached;
      }
      this.bySession.delete(agent.id);
      this.invalidateInjection(agent.id, 'config');
    }
    const pending = this.agentPromises.get(agent.id);
    if (pending) return pending;
    const promise = this._resolveAgent(agent).finally(() => this.agentPromises.delete(agent.id));
    this.agentPromises.set(agent.id, promise);
    return promise;
  }

  /**
   * The preset namespace for an agent that opted into private memory, or ''.
   *
   * Only delegated sessions qualify: the main session already owns the shared
   * project store, and `subagentMemory:'own'` is the only mode that opens one.
   * @param {object} agent
   * @returns {string}
   */
  agentMemoryName(agent) {
    const config = this.config;
    if (config.subagentMemory !== 'own') return '';
    if (!isDelegated(agent)) return '';
    const name = agentNamespace(agent);
    const dirName = safeAgentDirName(name);
    if (!dirName) return '';
    const allow = Array.isArray(config.agentMemoryPresets) ? config.agentMemoryPresets : [];
    if (allow.length > 0 && !allow.includes(name)) return '';
    return name;
  }

  /** True when this agent reads and writes `agents/<preset>/memory`. */
  agentMemoryEnabled(agent) {
    return this.agentMemoryName(agent) !== '';
  }

  /** Whether an agent may use the memory snapshot and write its own notes. */
  canWriteMemory(agent) {
    // A Dream child works only on the shadow copy, whatever subagentMemory says.
    if (this.subagents.isOwn(agent?.id)) return false;
    return !isDelegated(agent) || this.config.subagentMemory === 'shared' || this.agentMemoryEnabled(agent);
  }

  /**
   * The private agent stores Dream may read, by preset directory name. Empty
   * unless `subagentMemory` is `own`. Only directories that exist are returned
   * and nothing is created: Dream reads these stores and never writes them.
   * @returns {Promise<Map<string, MemoryStore>>}
   */
  async agentMemoryStores(pctx) {
    const config = this.config;
    if (config.subagentMemory !== 'own' || !pctx?.paths) return new Map();
    const agentsDir = path.join(pctx.paths.projectDir, 'agents');
    const allow = (Array.isArray(config.agentMemoryPresets) ? config.agentMemoryPresets : []).map(safeAgentDirName);
    const dirs = await fs.readdir(agentsDir, { withFileTypes: true }).catch(() => []);
    return new Map(dirs.filter((dir) => dir.isDirectory() && (allow.length === 0 || allow.includes(dir.name))).map(({ name }) => [name,
      new MemoryStore({ paths: { ...pctx.paths, ...projectLayout(path.join(agentsDir, name)) }, getConfig: () => config })]));
  }

  /**
   * Open (and cache) the private store for one named agent.
   *
   * The store is deliberately project-local and separate from the main store:
   * its index, history and trash never leak into the shared memory. Dream reads
   * it (see agentMemoryStores) but never writes it. Rules and global state stay
   * on the base context.
   */
  async _agentContextFor(base, agent, name) {
    const dirName = safeAgentDirName(name);
    const agentsDir = path.join(base.paths.projectDir, 'agents');
    const key = canonicalMapKey(path.join(agentsDir, dirName));
    const paths = { ...base.paths, ...projectLayout(path.join(agentsDir, dirName)) };
    let store = this.agentProjects.get(key);
    if (!store) {
      let pending = this.agentProjectPromises.get(key);
      if (!pending) {
        const opened = new MemoryStore({ paths, getConfig: () => this.config,
          writeRecovery: { file: dreamSwitchJournalPath(paths), recover: recoverDreamSwitch } });
        pending = opened.ensure().then(() => {
          this.agentProjects.set(key, opened);
          return opened;
        }).finally(() => this.agentProjectPromises.delete(key));
        this.agentProjectPromises.set(key, pending);
      }
      store = await pending;
    }
    return { ...base, paths, store, agent, agentMemory: true,
      agentMemoryName: name, baseProjectContext: base };
  }

  /**
   * The cross-project user memory layer for one project context, or undefined
   * when `userMemory` is `project` or the context is a subagent's own store.
   * One store instance serves every project, so its writes serialize.
   * @returns {Promise<{paths:object, store:MemoryStore}|undefined>}
   */
  async userContext(pctx) {
    if (this.config.userMemory !== 'global' || !pctx || pctx.agentMemory === true) return undefined;
    this._userContext ??= (async () => {
      const paths = buildUserPaths({ memoryRoot: this.config.memoryRoot, homeDir: this.homeDir });
      const store = new MemoryStore({ paths, getConfig: () => this.config,
        writeRecovery: { file: dreamSwitchJournalPath(paths), recover: recoverDreamSwitch } });
      await store.ensure();
      return { paths, store };
    })().catch((error) => {
      this._userContext = null;
      throw error;
    });
    return this._userContext;
  }

  sourceState() {
    this._sourceState ??= new ProjectState(buildUserPaths({ memoryRoot: this.config.memoryRoot, homeDir: this.homeDir }));
    return this._sourceState;
  }

  async readEvidenceFlags(pctx) {
    const local = await pctx?.state?.readSessionFlags?.() ?? {};
    const profile = await this.sourceState().readSessionFlags();
    return { ...local, ...Object.fromEntries(Object.entries(profile).filter(([, value]) => value.revoke === true)
      .map(([id]) => [id, { ...local[id], revoke: true }])) };
  }

  /** Per-session switches (`use` loads memory and recall, `learn` allows auto-extract and Dream, `isolate` also blocks tools). */
  sessionFlags(pctx, sessionId, agent) {
    const own = pctx?.state?.flagsOf?.(sessionId) ?? { use: true, learn: true };
    const agents = this.ctx?.get?.('agents');
    const findAgent = (id) => agents?.get?.(id) ?? this.bySession.get(id)?.agent;
    const liveAgent = agent ?? (pctx?.agent?.id === sessionId ? pctx.agent : findAgent(sessionId));
    let parentId = liveAgent?.session?.header?.parentSession;
    const seen = new Set([sessionId]);
    const flags = { ...own };
    while (typeof parentId === 'string' && parentId !== '' && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = pctx?.state?.flagsOf?.(parentId);
      if (parent) {
        if (parent.isolate) flags.isolate = true;
        if (parent.revoke) flags.revoke = true;
        flags.use = !flags.isolate && !flags.revoke && flags.use !== false && parent.use !== false;
        flags.learn = !flags.isolate && !flags.revoke && flags.learn !== false && parent.learn !== false;
      }
      parentId = findAgent(parentId)?.session?.header?.parentSession;
    }
    return flags;
  }

  /** Resolve one agent once; `forAgent` dedupes concurrent first calls. */
  async _resolveAgent(agent) {
    let workspaceDir = '';
    try {
      const workingDirectory = this.ctx.get('workingDirectory');
      if (workingDirectory && typeof workingDirectory.ensure === 'function') {
        workspaceDir = await workingDirectory.ensure(agent);
      }
    } catch (error) {
      warn('workingDirectory.ensure', error);
    }
    if (!workspaceDir) {
      // Never guess a project from the Host process cwd: that would write this
      // session's memory into an unrelated project directory.
      warn('workingDirectory', new Error('no working directory for this session; memory features are disabled for it'));
      return undefined;
    }
    const bindWorkspace = (ctxObj, dir) => {
      const wsRoot = resolveWorkspaceRoot(dir);
      return ctxObj.paths?.workspaceRoot === wsRoot
        ? { ...ctxObj, workspaceDir: dir }
        : { ...ctxObj, workspaceDir: dir, paths: { ...ctxObj.paths, workspaceRoot: wsRoot } };
    };
    let projectContext = { ...bindWorkspace(await this.storeFor(workspaceDir), workspaceDir), agent, sessionId: agent.id };
    const agentMemoryName = this.agentMemoryName(agent);
    if (agentMemoryName) {
      try {
        projectContext = await this._agentContextFor(projectContext, agent, agentMemoryName);
      } catch (error) {
        // Fail closed: never hand a private-memory subagent the main project or
        // global user store if its isolated store failed to initialize.
        warn('agent memory', error);
        return undefined;
      }
    }
    this.bySession.delete(agent.id);
    this.bySession.set(agent.id, projectContext);
    while (this.bySession.size > this.maxSessionCache) {
      const oldest = this.bySession.keys().next().value;
      if (oldest === undefined) break;
      this.bySession.delete(oldest);
    }
    return projectContext;
  }

  /** @returns {Promise<object|undefined>} project context for a session id. */
  async forSessionId(sessionId, cwdHint) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined;
    if (this.isMemoryWorkspace(sessionId, cwdHint)) return undefined;
    const cached = this.bySession.get(sessionId);
    if (cached) {
      if (typeof cwdHint !== 'string' || cwdHint.trim() === '' || sameWorkspacePath(cached.workspaceDir, cwdHint)) {
        return cached;
      }
      this.bySession.delete(sessionId);
      this.invalidateInjection(sessionId, 'config');
    }
    const pending = this.agentPromises.get(sessionId);
    if (pending) return pending;
    const promise = this._resolveSession(sessionId, cwdHint).finally(() => this.agentPromises.delete(sessionId));
    this.agentPromises.set(sessionId, promise);
    return promise;
  }

  /** Resolve one session once, preferring its live agent. */
  async _resolveSession(sessionId, cwdHint) {
    try {
      const agents = this.ctx.get('agents');
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
      if (agent) return this.forAgent(agent);
    } catch (error) {
      warn('agents.get', error);
    }
    const header = await this._persistedHeader(sessionId);
    const cwd = cwdHint || (typeof header?.cwd === 'string' ? header.cwd : '');
    if (!cwd || this.isMemoryWorkspace(sessionId, cwd)) return undefined;
    const setCachedSession = (id, context) => {
      this.bySession.delete(id);
      this.bySession.set(id, context);
      while (this.bySession.size > this.maxSessionCache) {
        const oldest = this.bySession.keys().next().value;
        if (oldest === undefined) break;
        this.bySession.delete(oldest);
      }
      return context;
    };
    const bindWorkspace = (ctxObj, dir) => {
      const wsRoot = resolveWorkspaceRoot(dir);
      return ctxObj.paths?.workspaceRoot === wsRoot
        ? { ...ctxObj, workspaceDir: dir }
        : { ...ctxObj, workspaceDir: dir, paths: { ...ctxObj.paths, workspaceRoot: wsRoot } };
    };
    const syntheticAgent = header ? { id: sessionId, session: { header } } : null;
    if (syntheticAgent && isDelegated(syntheticAgent)) {
      if (this.config.subagentMemory === 'off') return undefined;
      const base = { ...bindWorkspace(await this.storeFor(cwd), cwd), sessionId };
      const name = this.agentMemoryName(syntheticAgent);
      if (this.config.subagentMemory === 'own') {
        if (!name) return undefined;
        try {
          const isolated = await this._agentContextFor(base, syntheticAgent, name);
          return setCachedSession(sessionId, isolated);
        } catch (error) {
          warn('agent memory', error);
          return undefined;
        }
      }
      return setCachedSession(sessionId, base);
    }
    const projectContext = { ...bindWorkspace(await this.storeFor(cwd), cwd), sessionId };
    return setCachedSession(sessionId, projectContext);
  }

  async _persistedHeader(sessionId) {
    try {
      const sessionQuery = this.ctx.get('sessionQuery');
      if (!sessionQuery || typeof sessionQuery.filterSessions !== 'function') return null;
      const records = await sessionQuery.filterSessions([{ kind: 'id', values: [sessionId] }]);
      const record = Array.isArray(records) ? records.find((item) => item?.header?.id === sessionId) : undefined;
      return record?.header ?? null;
    } catch (error) {
      warn('sessionQuery.filterSessions', error);
      return null;
    }
  }

  /**
   * The directory a saved (not live) session was created in. An old
   * conversation reopened in the app has no agent yet, but its header still
   * names its own project, so it never has to borrow whichever one is loaded.
   */
  async _persistedCwd(sessionId) {
    const header = await this._persistedHeader(sessionId);
    return typeof header?.cwd === 'string' ? header.cwd : '';
  }

  /**
   * Resolve (and cache) the project context for a workspace directory.
   *
   * Memory is keyed by the project root (the git repository root, or the
   * workspace itself without git), so `repo/` and `repo/pkg` share one store
   * and one state file instead of racing two instances over the same files.
   * @param {string} workspaceDir absolute working directory.
   */
  /** Resolve (and cache) the project identity for a workspace. */
  identityFor(workspaceDir) {
    const resolved = path.resolve(String(workspaceDir || process.cwd()));
    const key = canonicalMapKey(resolved);
    const cached = this.identityByWorkspace.get(key);
    if (cached) return cached;
    const identity = resolveIdentity({ workspaceDir: resolved, config: this.config });
    this.identityByWorkspace.set(key, identity);
    return identity;
  }

  async storeFor(workspaceDir) {
    const resolved = path.resolve(String(workspaceDir || process.cwd()));
    const key = canonicalMapKey(resolved);
    const cached = this.byWorkspace.get(key);
    if (cached) return cached;
    const pending = this.workspacePromises.get(key);
    if (pending) return pending;
    const identity = this.identityFor(resolved);
    const promise = this._openProject(resolved, key, identity).finally(() => this.workspacePromises.delete(key));
    this.workspacePromises.set(key, promise);
    return promise;
  }

  /** Open and cache one project; concurrent opens of one project share one promise. */
  async _openProject(workspaceDir, workspaceKey, identity) {
    const resolvedIdentity = identity || this.identityFor(workspaceDir);
    const planned = buildPaths({
      memoryRoot: this.config.memoryRoot,
      homeDir: this.homeDir,
      workspaceDir,
      projectId: resolvedIdentity.projectId,
    });
    const projectKey = canonicalMapKey(planned.projectDir);
    const resident = this.byProject.get(projectKey);
    if (resident) {
      this.byWorkspace.set(workspaceKey, resident);
      return resident;
    }
    const pending = this.projectPromises.get(projectKey);
    if (pending) {
      const shared = await pending;
      this.byWorkspace.set(workspaceKey, shared);
      return shared;
    }
    const promise = (async () => {
      // Move an older-named directory first: nothing may open files in the new one before that.
      const paths = await prepareProjectDir(planned);
      // Live provider: runtime toggles must reach an already-open store.
      const store = new MemoryStore({
        paths, getConfig: () => this.config,
        writeRecovery: { file: dreamSwitchJournalPath(paths), recover: recoverDreamSwitch },
      });
      await store.ensure();
      const state = new ProjectState(paths);
      await state.load();
      const projectContext = { workspaceDir, paths, store, state, identity: resolvedIdentity };
      this.byProject.set(projectKey, projectContext);
      return projectContext;
    })().finally(() => this.projectPromises.delete(projectKey));
    this.projectPromises.set(projectKey, promise);
    const projectContext = await promise;
    this.byWorkspace.set(workspaceKey, projectContext);
    return projectContext;
  }

  /** Every resolved project context, one per project root (debugging/status). */
  projects() {
    return [...this.byProject.values()];
  }

  /** Notify prompt-cache owners that one session's memory changed. */
  invalidateInjection(sessionId, reason = "memory-write") {
    const updates = [];
    for (const listener of [...this.listeners]) {
      try {
        const update = listener({ sessionId, agent: this.bySession.get(sessionId)?.agent, reason });
        if (update) updates.push(update);
      } catch (error) {
        warn('invalidate listener', error);
      }
    }
    return Promise.allSettled(updates);
  }

  /** Force one session's injected snapshot to be rebuilt now (manual refresh). */
  refreshSession(sessionId) {
    if (typeof sessionId === 'string' && sessionId !== '') this.invalidateInjection(sessionId, 'manual');
    return { sessionId };
  }

  /** Subscribe to memory-change notifications. @returns {() => void} dispose. */
  onInvalidate(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get disposeSignal() {
    return this._disposeController.signal;
  }

  /** Abort in-flight Dream runs and auto-extract loops before unloading. */
  async abortBackground(reason = new Error('plugin disposed')) {
    if (!this._disposeController.signal.aborted) {
      this._disposeController.abort(reason);
    }
    await this.#dreamAgent.abortAll(reason);
  }

  /** Start a fresh Dream or continue an identified checkpoint in the background. */
  async startDream(pctx, options = {}) {
    const signal = options.signal
      ? AbortSignal.any([options.signal, this._disposeController.signal])
      : this._disposeController.signal;
    return this.#dreamAgent.start({ pctx, ...options, signal });
  }

  /** Run ids a Dream worker in this process is executing. */
  liveDreamRunIds() {
    return this.#dreamAgent.liveRunIds();
  }

  /** Read one Dream run (or the newest) from disk. */
  async dreamRun(pctx, runId = '') {
    return this.#dreamAgent.status(pctx, runId);
  }

  /** Ask a running Dream run to stop; its copy is thrown away. */
  async cancelDreamRun(pctx, runId = '') {
    return this.#dreamAgent.cancel(pctx, runId);
  }

  /** Each conversation of this project and whether Dream has reviewed it. */
  async dreamCoverage(pctx) {
    return this.#dreamAgent.coverage(pctx);
  }

  async estimateDream(pctx, options = {}) {
    return this.#dreamAgent.estimate({ pctx, ...options });
  }

  /**
   * Start a dream and wait for its result. Same launcher as {@link startDream};
   * the run never touches the live notes: it ends with a pending copy the human
   * switches to or discards.
   * @param {object} options
   * @returns {Promise<object>}
   */
  async dream({ agent, pctx, sessionId, ...options } = {}) {
    const projectContext = pctx ?? (agent ? await this.forAgent(agent) : await this.forSessionId(sessionId));
    if (!projectContext) {
      return { ran: false, ready: false, skipped: true, skipReason: 'no-project' };
    }
    const started = await this.startDream(projectContext, { agent: agent ?? projectContext.agent, sessionId, ...options });
    return started.done ? started.done : started;
  }

  /**
   * Apply the pending copy, except the files named in `reject`. The live
   * memory is backed up first, so {@link undoLastDream} can put it back.
   * @param {{agent?:object, pctx?:object, reject?:string[]}} [options]
   */
  async switchDream({ agent, pctx, reject = [], defer = [], confirm = [], runId = '', autoApply = false } = {}) {
    const projectContext = pctx ?? (agent ? await this.forAgent(agent) : undefined);
    if (!projectContext) return { ok: false, error: 'no-project' };
    try {
      const result = await this.#dreamEngine.switchShadow({ pctx: projectContext, agent: agent ?? projectContext.agent, reject, defer, confirm, runId, autoApply });
      if (result?.ok === true) {
        try {
          this.invalidateAllInjections('dream-switch');
        } catch {
          /* cache refresh is best-effort */
        }
      }
      return result;
    } catch (error) {
      warn('switchDream', error);
      return { ok: false, error: 'switch-failed', message: String(error?.message ?? error) };
    }
  }

  /**
   * Discard the pending copy. Live memory is untouched.
   * @param {{agent?:object, pctx?:object}} [options]
   */
  async discardDream({ agent, pctx, runId = '' } = {}) {
    const projectContext = pctx ?? (agent ? await this.forAgent(agent) : undefined);
    if (!projectContext) return { discarded: false, error: 'no-project' };
    try {
      return await this.#dreamEngine.discardShadow({ pctx: projectContext, runId });
    } catch (error) {
      warn('discardDream', error);
      return { discarded: false, error: 'discard-failed', message: String(error?.message ?? error) };
    }
  }

  /**
   * Undo the most recent applied dream batch (v10): restores the pre-apply
   * backup, trashes files created after it, restores the index and reconciles.
   * @param {object|string} projectContextOrAgent project context, or an agent.
   * @param {{agent?:object}} [options]
   */
  async undoLastDream(projectContextOrAgent, options = {}) {
    let projectContext = projectContextOrAgent;
    let agent = options.agent;
    const looksLikeContext =
      projectContext
      && typeof projectContext === 'object'
      && projectContext.paths
      && projectContext.store;
    if (!looksLikeContext) {
      const targetAgent = agent ?? projectContextOrAgent;
      projectContext = targetAgent ? await this.forAgent(targetAgent) : undefined;
      agent = targetAgent;
    }
    if (!projectContext) return { ok: false, error: 'no-project' };
    try {
      const result = await this.#dreamEngine.undoLastDream({ pctx: projectContext, agent: agent ?? projectContext.agent });
      try {
        this.invalidateAllInjections('undo');
      } catch {
        /* cache refresh is best-effort */
      }
      return result;
    } catch (error) {
      warn('undoLastDream', error);
      return { ok: false, error: 'undo-failed', message: String(error?.message ?? error) };
    }
  }
}

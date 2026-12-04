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
import { buildPaths, buildUserPaths, isInside, projectLayout, resolveMemoryRoot } from './paths.js';
import { resolveIdentity } from './identity.js';
import { MemoryStore } from './store.js';
import { DreamEngine } from './dream.js';
import { DreamAgent } from './dream-agent.js';
import { SubagentTracker } from './dream-subagent.js';
import { isDelegated } from './session-kind.js';
import { ProjectState } from './state.js';
import { withFileLock } from './lock.js';
import { loadRules, saveRulesFile } from './rules.js';

function warn(scope, error) {
  // eslint-disable-next-line no-console
  console.warn(`[cc-memory] ${scope}:`, error?.message ?? error);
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
   */
  constructor(ctx, config) {
    this.ctx = ctx;
    this.baseConfig = config;
    /** Host subagent runs; Dream's own children are kept apart. */
    this.subagents = new SubagentTracker();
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
   * Effective configuration: the resolved row config merged with the live
   * runtime overrides written by `/memory plugin on|off` and the Web UI.
   * Read `runtime.config` everywhere so toggles apply without a reload.
   */
  get config() {
    const overrides = this.overrides();
    return Object.freeze(Object.keys(overrides).length ? { ...this.baseConfig, ...overrides } : this.baseConfig);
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

  /**
   * Merge and persist runtime overrides, then refresh every prompt cache.
   * @param {object} patch validated runtime overrides
   * @returns {Promise<object>} the persisted overrides.
   */
  async setOverrides(patch) {
    const cleanPatch = runtimeOverrides(patch);
    const next = await withFileLock(`${this.overrideFile}.lock`, async () => {
      const updated = { ...readOverrides(this.overrideFile), ...cleanPatch };
      const temporary = `${this.overrideFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        await fs.writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
        await fs.rename(temporary, this.overrideFile);
      } catch (error) {
        await fs.rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
      this._overrideCache = { at: Date.now(), data: updated };
      return updated;
    }, { strict: true });
    // Also persist to the active DSH profile patch when configEditor is
    // available (references/configuration.md), keeping one source of truth.
    const editor = this.ctx?.get?.('configEditor');
    const entry = this.ctx?.fiber?.entry;
    if (editor && typeof editor.edit === 'function' && entry !== undefined && Object.keys(cleanPatch).length > 0) {
      try {
        await editor.edit(entry, (current) => ({
          ...(current && typeof current === 'object' ? current : {}),
          ...cleanPatch,
        }));
      } catch (error) {
        // Higher-layer overrides or read-only profiles keep the local override active.
        // eslint-disable-next-line no-console
        console.warn('[cc-memory] configEditor.edit skipped:', error?.message ?? error);
      }
    }
    this.invalidateAllInjections("config");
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

  /** Refresh every known session's injected prompt text. */
  invalidateAllInjections(reason = "config") {
    for (const sessionId of [...this.bySession.keys()]) {
      this.invalidateInjection(sessionId, reason);
    }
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

  rememberRecallFeedback(sessionId, key, patch) {
    const recent = this._recallFeedback.get(sessionId) ?? [];
    const previous = recent.find((item) => item.key === key);
    this._recallFeedback.delete(sessionId);
    this._recallFeedback.set(sessionId, [...recent.filter((item) => item.key !== key), { ...previous, ...patch, key }].slice(-4));
    while (this._recallFeedback.size > this.maxSessionCache) {
      this._recallFeedback.delete(this._recallFeedback.keys().next().value);
    }
  }

  recallFeedback(sessionId) {
    return this._recallFeedback.get(sessionId) ?? [];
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
    if (this.isMemoryWorkspace(agent.id, agent.session?.header?.cwd)) return undefined;
    const cached = this.bySession.get(agent.id);
    if (cached) {
      cached.agent = agent;
      return cached;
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
    const key = path.resolve(path.join(agentsDir, dirName));
    const cached = this.agentProjects.get(key);
    if (cached) return cached;
    const pending = this.agentProjectPromises.get(key);
    if (pending) return pending;
    const promise = (async () => {
      const paths = { ...base.paths, ...projectLayout(path.join(agentsDir, dirName)) };
      const store = new MemoryStore({ paths, getConfig: () => this.config });
      await store.ensure();
      const projectContext = {
        ...base,
        paths,
        store,
        // Shared state is only used for the main project's Dream cadence; a
        // private agent store never runs Dream of its own.
        state: base.state,
        agent,
        agentMemory: true,
        agentMemoryName: name,
        baseProjectContext: base,
      };
      this.agentProjects.set(key, projectContext);
      return projectContext;
    })().finally(() => this.agentProjectPromises.delete(key));
    this.agentProjectPromises.set(key, promise);
    return promise;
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
      const store = new MemoryStore({ paths, getConfig: () => this.config });
      await store.ensure();
      return { paths, store };
    })().catch((error) => {
      this._userContext = null;
      throw error;
    });
    return this._userContext;
  }

  /** Per-session switches (`use` loads memory and recall, `learn` allows auto-extract and Dream, `isolate` also blocks tools). */
  sessionFlags(pctx, sessionId) {
    return pctx?.state?.flagsOf?.(sessionId) ?? { use: true, learn: true };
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
    let projectContext = { ...(await this.storeFor(workspaceDir)), workspaceDir, agent, sessionId: agent.id };
    const agentMemoryName = this.agentMemoryName(agent);
    if (agentMemoryName) {
      try {
        projectContext = await this._agentContextFor(projectContext, agent, agentMemoryName);
      } catch (error) {
        warn('agent memory', error);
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
    if (cached) return cached;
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
    const cwd = cwdHint || (await this._persistedCwd(sessionId));
    if (!cwd || this.isMemoryWorkspace(sessionId, cwd)) return undefined;
    const projectContext = { ...(await this.storeFor(cwd)), workspaceDir: cwd, sessionId };
    this.bySession.set(sessionId, projectContext);
    return projectContext;
  }

  /**
   * The directory a saved (not live) session was created in. An old
   * conversation reopened in the app has no agent yet, but its header still
   * names its own project, so it never has to borrow whichever one is loaded.
   */
  async _persistedCwd(sessionId) {
    try {
      const sessionQuery = this.ctx.get('sessionQuery');
      if (!sessionQuery || typeof sessionQuery.filterSessions !== 'function') return '';
      const records = await sessionQuery.filterSessions([{ kind: 'id', values: [sessionId] }]);
      const record = Array.isArray(records) ? records.find((item) => item?.header?.id === sessionId) : undefined;
      const cwd = record?.header?.cwd;
      return typeof cwd === 'string' ? cwd : '';
    } catch (error) {
      warn('sessionQuery.filterSessions', error);
      return '';
    }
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
    const key = path.resolve(String(workspaceDir || process.cwd()));
    const cached = this.identityByWorkspace.get(key);
    if (cached) return cached;
    const identity = resolveIdentity({ workspaceDir: key, config: this.config });
    this.identityByWorkspace.set(key, identity);
    return identity;
  }

  async storeFor(workspaceDir) {
    const key = path.resolve(String(workspaceDir || process.cwd()));
    const cached = this.byWorkspace.get(key);
    if (cached) return cached;
    const pending = this.workspacePromises.get(key);
    if (pending) return pending;
    const identity = this.identityFor(key);
    const promise = this._openProject(key, identity).finally(() => this.workspacePromises.delete(key));
    this.workspacePromises.set(key, promise);
    return promise;
  }

  /** Open and cache one project; concurrent opens of one project share one promise. */
  async _openProject(workspaceKey, identity) {
    const resolvedIdentity = identity || this.identityFor(workspaceKey);
    const paths = buildPaths({
      memoryRoot: this.config.memoryRoot,
      homeDir: this.homeDir,
      workspaceDir: workspaceKey,
      projectId: resolvedIdentity.projectId,
    });
    const projectKey = path.resolve(paths.projectDir);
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
      // Live provider: runtime toggles must reach an already-open store.
      const store = new MemoryStore({ paths, getConfig: () => this.config });
      await store.ensure();
      const state = new ProjectState(paths);
      await state.load();
      const projectContext = { workspaceDir: workspaceKey, paths, store, state, identity: resolvedIdentity };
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
    for (const listener of [...this.listeners]) {
      try {
        listener({ sessionId, agent: this.bySession.get(sessionId)?.agent, reason });
      } catch (error) {
        warn('invalidate listener', error);
      }
    }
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

  /** Start a fresh Dream or continue an identified checkpoint in the background. */
  async startDream(pctx, options = {}) {
    return this.#dreamAgent.start({ pctx, ...options });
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
  async switchDream({ agent, pctx, reject = [], defer = [], confirm = [], runId = '' } = {}) {
    const projectContext = pctx ?? (agent ? await this.forAgent(agent) : undefined);
    if (!projectContext) return { ok: false, error: 'no-project' };
    try {
      const result = await this.#dreamEngine.switchShadow({ pctx: projectContext, agent: agent ?? projectContext.agent, reject, defer, confirm, runId });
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

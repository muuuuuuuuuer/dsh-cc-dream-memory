// Runtime registry: one project context per workspace, one per live agent.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { buildPaths, buildUserPaths, projectLayout, isInside, resolveMemoryRoot, resolveWorkspaceRoot } from './paths.js';
import { resolveIdentity } from './identity.js';
import { MemoryStore } from './store.js';
import { dreamSwitchJournalPath, recoverDreamSwitch } from './store-publication.js';
import { SubagentTracker } from './dream-subagent.js';
import { isDelegated } from './session-kind.js';
import { parentIds, inheritWithdrawals } from './session-lineage.js';
import { remoteSources } from './remote-sources.js';
import { currentSessionCwd, currentHostKey, sessionLocation, executionHost, hostKey } from './session-cwd.js';
import { ProjectState } from './state.js';
import { loadRules, saveRulesFile } from './rules.js';
import { warn } from './log.js';
import { RuntimeConfig } from './runtime-config.js';
import { BackgroundTasks } from './runtime-background.js';

// Case-folded canonical path key on Windows/macOS so differing path casing shares one cache entry.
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

function bindWorkspace(project, workspaceDir) {
  if (project.hostKey) return { ...project, workspaceDir };
  const workspaceRoot = resolveWorkspaceRoot(workspaceDir);
  const paths = project.paths.workspaceRoot === workspaceRoot
    ? project.paths : { ...project.paths, workspaceRoot };
  return { ...project, workspaceDir, paths };
}

export class MemoryRuntime {

  constructor(ctx, config, options = {}) {
    this.ctx = ctx;
    this.subagents = new SubagentTracker();
    this.homeDir = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    this.byWorkspace = new Map();
    this.bySession = new Map();
    this.maxSessionCache = 500;
    this.byProject = new Map();
    this.agentPromises = new Map();
    this.workspacePromises = new Map();
    this.projectPromises = new Map();
    this.identityByWorkspace = new Map();
    this._userContext = null;
    this.listeners = new Set();
    this.settings = new RuntimeConfig(ctx, config, options, {
      homeDir: this.homeDir,
      track: promise => this.track(promise),
      invalidate: () => this.invalidateAllInjections("config"),
    });
    this.background = new BackgroundTasks(ctx, this);
  }

  get overrideFile() { return this.settings.overrideFile; }
  get baseConfig() { return this.settings.baseConfig; }
  set baseConfig(value) { this.settings.baseConfig = value; }
  get config() { return this.settings.config; }
  overrides(...args) { return this.settings.overrides(...args); }
  setOverrides(...args) { return this.settings.setOverrides(...args); }

  // True unless the master switch is off.
  effectiveEnabled() {
    return this.config.enabled !== false;
  }

  rulesFor(projectContext) {
    const maxChars = Number(this.config.rulesMaxChars) || 8000;
    return loadRules(projectContext?.paths ?? {}, { maxChars });
  }

  // Persist a rules override for one scope and refresh the prompt caches.
  async saveRules(projectContext, scope, text, options = {}) {
    const file =
      scope === 'global'
        ? projectContext?.paths?.globalRulesFile
        : projectContext?.paths?.projectRulesFile;
    const maxChars = Number(this.config.rulesMaxChars) || 8000;
    await saveRulesFile(file, text, { maxChars });
    await this._auditRulesChange(projectContext, scope, text, options.source || 'api');
    await this.invalidateMemory(projectContext, 'rules', scope === 'global' ? 'user' : 'project');
    return this.rulesFor(projectContext);
  }

  // Append one audit line for a rules change (persistent prompt surface).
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

  // Refresh every known session's injected prompt text (including attached sessions not yet in bySession).
  invalidateAllInjections(reason = "config") {
    const notified = new Set(this.bySession.keys());
    const updates = [...notified].map((sessionId) => this.invalidateInjection(sessionId, reason));
    updates.push(this.#notify({ all: true, reason, notified }));
    return Promise.allSettled(updates);
  }

  // A project owns one store across its worktrees, even when the session cache evicts an agent.
  invalidateMemory(project, reason, scope = 'project') {
    if (scope === 'user') return this.invalidateAllInjections(reason);
    return this.#notify({ projectStore: project.store, reason });
  }

  // Drop every cached reference for one disposed session (v12 leak fix).
  forgetSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false;
    this.agentPromises.delete(sessionId);
    return this.bySession.delete(sessionId);
  }

  isMemoryWorkspace(sessionId, cwd) {
    if (this.subagents.isOwn(sessionId)) return true;
    if (typeof cwd !== 'string' || cwd === '') return false;
    return isInside(resolveMemoryRoot(this.config.memoryRoot, this.homeDir), path.resolve(cwd));
  }

  async isDreamSession(sessionId) {
    if (this.subagents.isOwn(sessionId)) return true;
    const agent = this.ctx.get?.('agents')?.get?.(sessionId);
    const cwd = agent?.session?.header?.cwd ?? (await this._persistedCwd(sessionId));
    return this.isMemoryWorkspace(sessionId, cwd);
  }

  _liveWorkingDir(agent) {
    if (!agent?.session) return '';
    const workingDirectory = this.ctx?.get?.('workingDirectory');
    if (typeof workingDirectory?.get !== 'function') return '';
    try {
      const current = workingDirectory.get(agent.session);
      return typeof current === 'string' && current.trim() !== '' ? current : '';
    } catch {
      return '';
    }
  }

  isHostReadOnly(agent) {
    const session = agent?.session;
    if (!session) return false;
    const policy = this.ctx?.get?.('sandboxPolicy');
    if (typeof policy?.resolve !== 'function') return false;
    try {
      return policy.resolve({ session })?.mode === 'read-only';
    } catch {
      return true;
    }
  }

  async forAgent(agent) {
    if (!agent || typeof agent !== 'object' || typeof agent.id !== 'string') return undefined;
    const headerCwd = typeof agent.session?.header?.cwd === 'string' && agent.session.header.cwd.trim() !== ''
      ? agent.session.header.cwd
      : (typeof agent.cwd === 'string' && agent.cwd.trim() !== '' ? agent.cwd : '');
    const workingDirectory = this.ctx.get?.('workingDirectory');
    let liveCwd = this._liveWorkingDir(agent) || headerCwd;
    if (!liveCwd && typeof workingDirectory?.ensure === 'function') {
      try {
        liveCwd = await workingDirectory.ensure(agent) ?? '';
      } catch {
        liveCwd = '';
      }
    }
    if (this.isMemoryWorkspace(agent.id, liveCwd || agent.session?.header?.cwd)) return undefined;
    const host = currentHostKey(this.ctx, agent.session?.header, agent);
    if (host === null) return undefined;
    const cached = this.bySession.get(agent.id);
    if (cached) {
      if ((cached.hostKey ?? '') === host && (!liveCwd || sameWorkspacePath(cached.workspaceDir, liveCwd))) {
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

  canPropose(agent) {
    return this.config.subagentMemory === 'propose' && isDelegated(agent) && !this.subagents.isOwn(agent?.id);
  }

  canWriteMemory(agent) {
    // A Dream child works only on the shadow copy, whatever subagentMemory says.
    if (this.subagents.isOwn(agent?.id)) return false;
    return !isDelegated(agent) || this.config.subagentMemory === 'shared';
  }

  // The cross-project user memory layer for one project context, or undefined when `userMemory` is `project` or the context is a subagent's own store.
  async userContext(pctx) {
    if (this.config.userMemory !== 'global' || !pctx || pctx.hostKey) return undefined;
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

  async readEvidenceFlags(pctx, live) {
    const local = await pctx?.state?.readSessionFlags?.() ?? {};
    const profile = await this.sourceState().readSessionFlags();
    return this._combinedFlags(local, profile, live);
  }

  _combinedFlags(local, profile, live) {
    const merged = { ...local };
    for (const [id, value] of Object.entries(profile)) {
      if (value?.learn !== false && value?.isolate !== true) continue;
      merged[id] = {
        ...merged[id],
        ...(value.learn === false ? { learn: false } : {}),
        ...(value.isolate === true ? { isolate: true, learn: false } : {}),
      };
    }
    return inheritWithdrawals(this.ctx, merged, live);
  }

  // A withdrawn conversation cannot supply evidence. Isolation also disables the tools.
  async sessionFlags(pctx, sessionId, agent) {
    let local = {};
    let profile = {};
    let localUnavailable = false;
    let profileUnavailable = false;
    try {
      local = await pctx?.state?.readSessionFlags?.() ?? {};
    } catch {
      localUnavailable = true;
    }
    try {
      profile = await this.sourceState().readSessionFlags();
    } catch {
      profileUnavailable = true;
    }
    const flagsFor = (id) => {
      const own = local[id] ?? {};
      const remote = profile[id] ?? {};
      const flags = { learn: true };
      if (own.learn === false || remote.learn === false) flags.learn = false;
      if (own.isolate === true || remote.isolate === true) {
        flags.isolate = true;
        flags.learn = false;
      }
      if (localUnavailable || profileUnavailable) {
        flags.learn = false;
        flags.isolate = true;
        flags.flagsUnavailable = true;
      }
      return flags;
    };
    const agents = this.ctx?.get?.('agents');
    const findAgent = (id) => agents?.get?.(id) ?? this.bySession.get(id)?.agent;
    const liveAgent = agent ?? (pctx?.agent?.id === sessionId ? pctx.agent : findAgent(sessionId));
    const flags = flagsFor(sessionId);
    const header = liveAgent?.session?.header ?? liveAgent?.header ?? (pctx?.sessionId === sessionId ? pctx.header : undefined);
    try {
      if (header?.isSeeded || header?.parentSession) {
        const inherited = (await this._combinedFlags(local, profile, liveAgent?.session))[sessionId];
        if (inherited?.isolate) flags.isolate = true;
        if (inherited?.isolate || inherited?.learn === false) flags.learn = false;
      }
      for (const id of await parentIds(this.ctx, header, id => findAgent(id)?.session?.header)) {
        const parent = flagsFor(id);
        if (parent.isolate) flags.isolate = true;
        if (!parent.learn) flags.learn = false;
      }
    } catch {
      return { learn: false, isolate: true, flagsUnavailable: true };
    }
    return flags;
  }

  // Resolve one agent once; `forAgent` dedupes concurrent first calls.
  async _resolveAgent(agent) {
    let workspaceDir = '';
    try {
      const workingDirectory = this.ctx.get('workingDirectory');
      if (workingDirectory && typeof workingDirectory.ensure === 'function') {
        workspaceDir = await workingDirectory.ensure(agent);
      } else {
        workspaceDir = this._liveWorkingDir(agent);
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
    const remote = executionHost(this.ctx, agent.session?.header, agent);
    if (remote === null) return undefined;
    const project = bindWorkspace(await this.storeFor(workspaceDir, hostKey(remote), remote), workspaceDir);
    return this._cacheSession(agent.id, { ...project, agent, sessionId: agent.id });
  }

  _cacheSession(id, projectContext) {
    this.bySession.delete(id);
    this.bySession.set(id, projectContext);
    while (this.bySession.size > this.maxSessionCache) {
      const oldest = this.bySession.keys().next().value;
      if (oldest === undefined) break;
      this.bySession.delete(oldest);
    }
    return projectContext;
  }

  async forSessionId(sessionId, cwdHint) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined;
    if (this.isMemoryWorkspace(sessionId, cwdHint)) return undefined;
    const cached = this.bySession.get(sessionId);
    const agents = this.ctx?.get?.('agents');
    const liveAgent = (typeof agents?.get === 'function' ? agents.get(sessionId) : undefined) ?? cached?.agent;
    const explicitHint = typeof cwdHint === 'string' && cwdHint.trim() !== '' ? cwdHint : '';
    const liveCwd = explicitHint || this._liveWorkingDir(liveAgent);
    if (liveCwd && this.isMemoryWorkspace(sessionId, liveCwd)) return undefined;
    if (cached) {
      const currentCwd = liveCwd || currentSessionCwd(this.ctx, await this._persistedHeader(sessionId));
      const host = currentHostKey(this.ctx, liveAgent?.session?.header ?? cached.header, liveAgent);
      if (host === null) return this._resolveSession(sessionId, cwdHint);
      if ((cached.hostKey ?? '') === host && (!currentCwd || sameWorkspacePath(cached.workspaceDir, currentCwd))) {
        return cached;
      }
      this.bySession.delete(sessionId);
      this.invalidateInjection(sessionId, 'config');
      if (!explicitHint && liveAgent) return this.forAgent(liveAgent);
    }
    const pending = this.agentPromises.get(sessionId);
    if (pending) return pending;
    const promise = this._resolveSession(sessionId, cwdHint).finally(() => this.agentPromises.delete(sessionId));
    this.agentPromises.set(sessionId, promise);
    return promise;
  }

  async _resolveSession(sessionId, cwdHint) {
    try {
      const agents = this.ctx.get('agents');
      const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
      if (agent) return this.forAgent(agent);
    } catch (error) {
      warn('agents.get', error);
    }
    const header = await this._persistedHeader(sessionId);
    const location = await sessionLocation(this.ctx, header);
    if (!location) return undefined;
    const { host } = location;
    const cwd = cwdHint || location.cwd;
    if (!cwd || this.isMemoryWorkspace(sessionId, cwd)) return undefined;
    const syntheticAgent = header ? { id: sessionId, session: { header } } : null;
    if (syntheticAgent && isDelegated(syntheticAgent) && this.config.subagentMemory === 'off') return undefined;
    const projectContext = { ...bindWorkspace(await this.storeFor(cwd, host, location.remote), cwd), sessionId, header };
    return this._cacheSession(sessionId, projectContext);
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

  // The effective directory of a saved (not live) session.
  async _persistedCwd(sessionId) {
    const header = await this._persistedHeader(sessionId);
    return header ? currentSessionCwd(this.ctx, header) : '';
  }

  // Resolve (and cache) the project context for a workspace directory.
  // Resolve (and cache) the project identity for a workspace.
  identityFor(workspaceDir) {
    const resolved = path.resolve(String(workspaceDir || process.cwd()));
    const key = canonicalMapKey(resolved);
    const cached = this.identityByWorkspace.get(key);
    if (cached) return cached;
    const identity = resolveIdentity({ workspaceDir: resolved, config: this.config });
    this.identityByWorkspace.set(key, identity);
    return identity;
  }

  async storeFor(workspaceDir, host = '', remote) {
    const resolved = path.resolve(String(workspaceDir || process.cwd()));
    const key = host || canonicalMapKey(resolved);
    const cached = this.byWorkspace.get(key);
    if (cached) return cached;
    const pending = this.workspacePromises.get(key);
    if (pending) return pending;
    const identity = host ? { source: 'remote', projectId: host, remote } : this.identityFor(resolved);
    const promise = this._openProject(resolved, key, identity).finally(() => this.workspacePromises.delete(key));
    this.workspacePromises.set(key, promise);
    return promise;
  }

  // Open and cache one project; concurrent opens of one project share one promise.
  async _openProject(workspaceDir, workspaceKey, identity) {
    const resolvedIdentity = identity || this.identityFor(workspaceDir);
    const remote = resolvedIdentity.source === 'remote';
    const root = resolveMemoryRoot(this.config.memoryRoot, this.homeDir);
    const planned = remote ? {
      root, projectId: resolvedIdentity.projectId, projectRoot: '', workspaceRoot: '', sourceRoot: remoteSources(this.ctx, resolvedIdentity.remote),
      ...projectLayout(path.join(root, 'hosts', resolvedIdentity.projectId)),
    } : buildPaths({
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
      const paths = planned;
      // Live provider: runtime toggles must reach an already-open store.
      const store = new MemoryStore({
        paths, getConfig: () => this.config,
        writeRecovery: { file: dreamSwitchJournalPath(paths), recover: recoverDreamSwitch },
      });
      await store.ensure();
      const state = new ProjectState(paths);
      await state.load();
      const projectContext = { workspaceDir, paths, store, state, identity: resolvedIdentity, ...(remote ? { hostKey: resolvedIdentity.projectId } : {}) };
      this.byProject.set(projectKey, projectContext);
      return projectContext;
    })().finally(() => this.projectPromises.delete(projectKey));
    this.projectPromises.set(projectKey, promise);
    const projectContext = await promise;
    this.byWorkspace.set(workspaceKey, projectContext);
    return projectContext;
  }

  projects() {
    return [...this.byProject.values()];
  }

  // Notify prompt-cache owners that one session's memory changed.
  invalidateInjection(sessionId, reason = "memory-write") {
    return this.#notify({ sessionId, agent: this.bySession.get(sessionId)?.agent, reason });
  }

  #notify(event) {
    const updates = [];
    for (const listener of [...this.listeners]) {
      try {
        const update = listener(event);
        if (update) updates.push(update);
      } catch (error) {
        warn('invalidate listener', error);
      }
    }
    return Promise.allSettled(updates);
  }

  refreshSession(sessionId) {
    if (typeof sessionId === 'string' && sessionId !== '') this.invalidateInjection(sessionId, 'manual');
    return { sessionId };
  }

  // Subscribe to memory-change notifications.
  onInvalidate(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get pending() { return this.background.pending; }
  track(...args) { return this.background.track(...args); }
  drain(...args) { return this.background.drain(...args); }
  get disposeSignal() { return this.background.disposeSignal; }
  abortBackground(...args) { return this.background.abortBackground(...args); }
  startDream(...args) { return this.background.startDream(...args); }
  liveDreamRunIds(...args) { return this.background.liveDreamRunIds(...args); }
  dreamRun(...args) { return this.background.dreamRun(...args); }
  cancelDreamRun(...args) { return this.background.cancelDreamRun(...args); }
  dream(...args) { return this.background.dream(...args); }
  switchDream(...args) { return this.background.switchDream(...args); }
  discardDream(...args) { return this.background.discardDream(...args); }
  undoLastDream(...args) { return this.background.undoLastDream(...args); }
}

// Only notes explicitly saved by a human belong here. History, automatic
// writes, relative sources and Dream all stay in their original repositories.
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isInside, projectLayout } from './paths.js';
import { ProjectState } from './state.js';
import { MemoryStore } from './store.js';
import { memorySourcePolicy } from './memory-source-policy.js';

const stores = new WeakMap();

export async function workspaceNotes(runtime, project, { create = false } = {}) {
  const id = project?.sessionId;
  if (!id || project.hostKey) return;
  const registry = runtime.ctx?.get?.('workspaceRegistry');
  const workspace = registry?.resolveBySession?.(id);
  if (!workspace?.id || !workspace.defaultEnvironmentId) return;
  const cwd = await fs.realpath(project.workspaceDir).catch(() => null);
  if (!cwd) return;
  const current = () => {
    const active = registry.resolveBySession(id);
    if (active?.id !== workspace.id || active.defaultEnvironmentId !== workspace.defaultEnvironmentId) return false;
    const env = registry.environments.get(active.defaultEnvironmentId);
    // Windows can supply a short directory name while realpath returns
    // the long form. Re-resolve both at delivery in case a junction moved.
    try {
      if (realpathSync.native(project.workspaceDir) !== cwd) return false;
    } catch { return false; }
    return env?.resources?.some(r => {
      if (r.kind !== 'dir' || typeof r.path !== 'string' || !path.isAbsolute(r.path)) return false;
      try { return isInside(realpathSync.native(r.path), cwd); }
      catch { return false; }
    }) ?? false;
  };
  if (!current()) return;
  const key = createHash('sha256').update(workspace.id).digest('hex');
  const root = project.paths.root;
  const paths = { root, projectRoot: '', ...projectLayout(path.join(root, 'workspaces', key)) };
  if (!stores.has(runtime)) stores.set(runtime, new Map());
  const byWorkspace = stores.get(runtime);
  if (!byWorkspace.has(key)) {
    if (!create && !await fs.stat(paths.memoryDir).then(s => s.isDirectory(), () => false)) return;
    const store = new MemoryStore({ paths, getConfig: () => runtime.config });
    if (create) await store.ensure();
    byWorkspace.set(key, { paths, store, state: new ProjectState(paths) });
  }
  if (!current()) return;
  const layer = byWorkspace.get(key);
  const allow = await memorySourcePolicy(runtime, layer);
  return { ...layer, current, allowEntry: async entry => current() && await allow(entry) };
}

import { untilAborted } from './async-io.js';
import { isDelegated } from './session-kind.js';
import path from 'node:path';
import { resolveIdentity } from './identity.js';
import { resolveProjectRoot } from './paths.js';
import { ignoredDirs } from './git-ignored.js';

/**
 * The top-level conversations of this project: delegated sessions are left
 * out, and only sessions whose directory resolves to this project count.
 * @returns {Promise<{scopeOf:(cwd:string)=>string|undefined, sessions:Array<{id:string, header:object}>}>}
 */
export async function projectSessions({ ctx, pctx, config, signal, wanted = null }) {
  const sessionQuery = ctx?.get?.('sessionQuery');
  if (typeof sessionQuery?.filterSessions !== 'function') return { scopeOf: () => undefined, sessions: [] };
  const records = await sessionQuery.filterSessions(wanted ? [{ kind: 'id', values: [...wanted] }] : [], signal);
  // The storage directory can be shared by worktrees, or overridden for the
  // whole profile. Only related project roots contribute transcripts.
  const scopes = new Map();
  const roots = new Map();
  const scopeOf = (cwd) => {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return undefined;
    if (!scopes.has(cwd)) {
      const identity = resolveIdentity({ workspaceDir: cwd, config });
      const root = identity.source === 'marker' ? resolveProjectRoot(identity.projectRoot) : identity.projectRoot;
      scopes.set(cwd, JSON.stringify([root, identity.projectId]));
      roots.set(cwd, root);
    }
    return scopes.get(cwd);
  };
  const projectScope = scopeOf(pctx.workspaceDir);
  const sessions = [];
  if (projectScope === undefined) return { scopeOf, sessions };
  for (const record of Array.isArray(records) ? records : []) {
    const header = record?.header;
    const id = typeof header?.id === 'string' ? header.id : '';
    if (!id || header?.parentSession || header?.origin === 'subagent') continue;
    if (wanted && !wanted.has(id)) continue;
    if (scopeOf(header.cwd) !== projectScope) continue;
    sessions.push({ id, header });
  }
  // A conversation started in a git-ignored folder (eval runs, build output)
  // is scratch work, not a conversation about the project.
  const byRoot = new Map();
  for (const { header } of sessions) {
    const root = roots.get(header.cwd);
    if (typeof root === 'string' && path.resolve(root) !== path.resolve(header.cwd)) {
      byRoot.set(root, [...(byRoot.get(root) ?? []), header.cwd]);
    }
  }
  const ignored = new Set();
  for (const [root, dirs] of byRoot) for (const dir of await ignoredDirs(root, dirs)) ignored.add(dir);
  return { scopeOf, sessions: ignored.size === 0 ? sessions : sessions.filter(({ header }) => !ignored.has(header.cwd)) };
}

export async function readSnapshot(query, id, signal, sameProject = () => true) {
  const snapshot = await untilAborted(query.readSession(id), signal);
  const header = snapshot?.session;
  if (!Array.isArray(snapshot?.events) || isDelegated(header)
    || (header?.id && header.id !== id) || (header?.cwd && !sameProject(header.cwd))) return null;
  const inherited = Number.isSafeInteger(snapshot.inheritedEventCount) ? Math.max(0, snapshot.inheritedEventCount) : 0;
  return snapshot.events.slice(inherited);
}

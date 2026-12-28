import { mapNoteFiles, untilAborted } from './async-io.js';
import { isDelegated } from './session-kind.js';
import path from 'node:path';
import { ignoredDirs } from './git-ignored.js';
import { localScope, sessionHints, sessionLocation, ownEvents } from './session-cwd.js';

/**
 * The top-level conversations of this project: delegated sessions are left
 * out, and only sessions whose directory resolves to this project count.
 * Candidate membership is a hint. readEvents rechecks the original log.
 */
export async function projectSessions({ ctx, pctx, config, signal, wanted = null, delegatedIds, flags }) {
  const sessionQuery = ctx?.get?.('sessionQuery');
  if (typeof sessionQuery?.filterSessions !== 'function') return { scopeOf: () => undefined, sessions: [] };
  const records = await sessionQuery.filterSessions(wanted ? [{ kind: 'id', values: [...wanted] }] : [], signal);
  // The storage directory can be shared by worktrees, or overridden for the
  // whole profile. Only related project roots contribute transcripts.
  const scopes = new Map();
  const scopeOf = (cwd, host = pctx.hostKey ?? '') => {
    if (host === null) return undefined;
    if (host) return host;
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return undefined;
    if (!scopes.has(cwd)) scopes.set(cwd, localScope(cwd, config));
    return scopes.get(cwd).key;
  };
  const projectScope = scopeOf(pctx.workspaceDir);
  if (projectScope === undefined) return { scopeOf, sessions: [] };
  const sessions = await mapNoteFiles(Array.isArray(records) ? records : [], async record => {
    const header = record?.header;
    const id = header?.id;
    if (typeof id !== 'string' || !id || (isDelegated(header) && !delegatedIds?.has(id)) || (wanted && !wanted.has(id))) return;
    if (flags?.[id]?.isolate || flags?.[id]?.learn === false) return;
    const location = await sessionLocation(ctx, header, signal);
    if (!location || location.host !== (pctx.hostKey ?? '')) return;
    const hints = location.hints ?? sessionHints(ctx, header);
    const cwd = scopeOf(location.cwd, location.host) === projectScope ? location.cwd
      : !location.host && (hints?.local ?? [header.cwd]).find(dir => scopeOf(dir) === projectScope);
    if (!cwd) return;
    const ptc = hints?.ptc || header.agentPreset === 'ptc' ||
      (!hints && ctx.get?.('sessionProjections')?.getProjectionsFromCache?.(header, ['agentPreset'])?.values?.agentPreset === 'ptc');
    // An absent/stale projection on a state-aware Host means unknown, not empty.
    const receipts = hints?.receipts ?? (ctx.get?.('sessionData') ? true : undefined);
    return { id, header, cwd, ptc, receipts };
  });
  // A conversation started in a git-ignored folder (eval runs, build output)
  // is scratch work, not a conversation about the project.
  const byRoot = new Map();
  for (const { cwd } of sessions) {
    const root = scopes.get(cwd)?.root;
    if (typeof root === 'string' && path.resolve(root) !== path.resolve(cwd)) {
      byRoot.set(root, [...(byRoot.get(root) ?? []), cwd]);
    }
  }
  const ignored = new Set();
  for (const [root, dirs] of byRoot) for (const dir of await ignoredDirs(root, dirs)) ignored.add(dir);
  const allowed = sessions.filter(({ cwd }) => !ignored.has(cwd));
  const ids = new Set(allowed.map(row => row.id));
  const sameProject = (cwd, host) => scopeOf(cwd || pctx.workspaceDir, host) === projectScope;
  const readEvents = async id => ids.has(id)
    ? readSnapshot(sessionQuery, id, signal, sameProject, delegatedIds, true) : null;
  return { scopeOf, sessions: allowed, readEvents };
}

export async function readSnapshot(query, id, signal, sameProject, delegatedIds, includeEarlierLocal = false) {
  const snapshot = await untilAborted(query.readSession(id), signal);
  const header = snapshot?.session;
  if (!Array.isArray(snapshot?.events) || (isDelegated(header) && !delegatedIds?.has(id))
    || (header?.id && header.id !== id)) return null;
  const { events, key, cwd } = ownEvents(snapshot, { sameProject });
  if (!sameProject) return key ? null : events;
  if (!sameProject(cwd, key) && !(includeEarlierLocal && !key && events.length)) return null;
  return events;
}

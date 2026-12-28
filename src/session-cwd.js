// Effective session working directory. A Session's header cwd is the directory
// it was created in; a later Host move is recorded as workspace-root/change.
// Project history must follow the Host's current directory, not the header.

import { untilAborted } from './async-io.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { resolveIdentity } from './identity.js';
import { resolveProjectRoot } from './paths.js';
import { evidenceEvents } from './session-events.js';

const valid = (value) => typeof value === 'string' && value.trim() !== '';

// Small DSH-owned routing hints, never an authority for reading evidence.
// No prompts, commands, results or project identities are persisted here.
const historyHints = {
  key: 'cc-memory-history', stateVersion: 2,
  stateSchema: z.object({ local: z.array(z.string()), ptc: z.boolean(), receipts: z.boolean(),
    inherited: z.array(z.string()), first: z.string() }),
  init: header => ({ local: valid(header.cwd) ? [header.cwd] : [], ptc: false, receipts: false,
    inherited: [], first: '' }),
  apply(state, event) {
    // An ordinary fork retains the event prefix but drops parentSession.
    // Match only metadata at segment boundaries, never the message text.
    if (event.type === 'session/end-seed' && event.data?.inherited) {
      return { ...state, inherited: [...state.inherited, state.first], first: '' };
    }
    if (!state.first && Number.isSafeInteger(event.time)) {
      state = { ...state, first: [event.seq, event.time, event.type].join(':') };
    }
    if (!state.receipts && event.type === 'tool/result') return { ...state, receipts: true };
    if (event.type === 'workspace-root/change') {
      if (event.data.host != null) return { ...state, local: [], ptc: false, receipts: false };
      const cwd = event.data.cwd;
      if (valid(cwd) && !state.local.includes(cwd)) return { ...state, local: [...state.local, cwd] };
    }
    return !state.ptc && event.type === 'tool/ptc-dispatch' ? { ...state, ptc: true } : state;
  },
};

export function registerHistoryHints(ctx) {
  return ctx.get?.('sessionData')?.register?.(historyHints);
}

export function sessionHints(ctx, header, session = ctx?.get?.('agents')?.get?.(header.id)?.session) {
  const { key } = historyHints;
  return session?.readonlyView?.().getState?.(key)?.value
    ?? ctx.get?.('sessionData')?.getStatesFromCache?.(header, [key])?.states?.[key];
}

// DSH's human prompt clock ignores scheduler wake-ups and runtime context.
export function lastPromptAt(ctx, header) {
  const view = ctx.get?.('agents')?.get?.(header.id)?.session?.readonlyView?.();
  const meta = view?.getState?.('sessionListMetadata')?.value
    ?? ctx.get?.('sessionProjections')?.getProjectionsFromCache?.(header, ['sessionListMetadata'])?.values?.sessionListMetadata;
  return meta ? meta.lastPromptAt : header.createdAt;
}

// A storage override may span unrelated roots. Evidence requires both.
export function localScope(cwd, config) {
  if (!valid(cwd) || !path.isAbsolute(cwd)) return {};
  const identity = resolveIdentity({ workspaceDir: cwd, config });
  const root = identity.source === 'marker' ? resolveProjectRoot(identity.projectRoot) : identity.projectRoot;
  return { root, key: JSON.stringify([root, identity.projectId]) };
}

// The local checkout is not the SSH workspace. Never resolve a remote path
// against the local filesystem or merge it via the local projectId override.
export function hostKey(host) {
  if (host == null) return '';
  if (!valid(host.id) || !valid(host.cwd)) throw Error('Invalid execution host');
  return 'remote-' + createHash('sha256').update(JSON.stringify([host.id, host.cwd])).digest('hex');
}

export function executionHost(ctx, header, agent) {
  const live = agent ?? ctx?.get?.('agents')?.get?.(header?.id);
  const wd = ctx?.get?.('workingDirectory');
  if (live?.session && typeof wd?.host === 'function') return wd.host(live.session) ?? undefined;
  if (!header) return typeof wd?.host === 'function' ? null : undefined;
  const projection = ctx?.get?.('sessionProjections')?.getProjectionsFromCache?.(
    header, ['workingDirectoryHost'], { acceptLowerFormatVersion: true });
  if (typeof wd?.host === 'function' && !Object.hasOwn(projection?.values ?? {}, 'workingDirectoryHost')) return null;
  return projection?.values?.workingDirectoryHost ?? undefined;
}

export function currentHostKey(ctx, header, agent) {
  const remote = executionHost(ctx, header, agent);
  return remote === null ? null : hostKey(remote);
}

// A cache miss is not a local host. Resolve the selected machine and cwd
// together from the same DSH log, never from the old header alone.
export async function sessionLocation(ctx, header, signal) {
  try {
    const remote = executionHost(ctx, header);
    if (remote !== null) return { remote, host: hostKey(remote), cwd: currentSessionCwd(ctx, header) };
    if (!header?.id || signal?.aborted) return null;
    const query = ctx?.get?.('sessionQuery');
    if (!query?.readSession) return null;
    const deadline = AbortSignal.timeout(1500);
    const snapshot = await untilAborted(query.readSession(header.id), signal ? AbortSignal.any([signal, deadline]) : deadline);
    if (snapshot?.session?.id !== header.id || !Array.isArray(snapshot.events)) return null;
    const last = snapshot.events.findLast(event => event?.type === 'workspace-root/change');
    if (last && !valid(last.data?.cwd)) return null;
    return { remote: last?.data?.host, host: hostKey(last?.data?.host), cwd: last?.data?.cwd ?? snapshot.session.cwd,
      hints: snapshot.events.reduce(historyHints.apply, historyHints.init(header)) };
  } catch { return null; }
}

// A change of execution host cuts off the previous host's receipts, including
// when the session subsequently returns to its original machine.
export function ownEvents(snapshot, { config, sameProject } = {}) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
  let from = Number.isSafeInteger(snapshot?.inheritedEventCount) ? Math.max(0, snapshot.inheritedEventCount) : 0;
  let key = '';
  let cwd = snapshot?.session?.cwd;
  const ranges = [];
  for (const [index, event] of events.entries()) {
    if (event?.type !== 'workspace-root/change') continue;
    const next = hostKey(event.data?.host);
    if (next !== key) ranges.length = 0;
    else if (index > from) ranges.push({ cwd, from, end: index });
    from = Math.max(from, index + 1);
    cwd = event.data?.cwd;
    if (!valid(cwd)) throw Error('Invalid workspace change');
    key = next;
  }
  ranges.push({ cwd, from, end: events.length });
  // A direct citation belongs to the caller's current project. History
  // readers supply their own scope, which may select an earlier local range.
  const target = !key && !sameProject && ranges.length > 1 ? localScope(cwd, config).key : undefined;
  const selected = ranges.filter(range => {
    if (ranges.length > 1 && !valid(range.cwd)) return false;
    if (sameProject) return sameProject(range.cwd, key);
    return key || ranges.length === 1 || (target && localScope(range.cwd, config).key === target);
  });
  return { cwd, key, events: selected.flatMap(range => evidenceEvents(events.slice(range.from, range.end))) };
}

export function currentSessionCwd(ctx, header) {
  if (!header) return '';
  const id = typeof header.id === 'string' ? header.id : '';
  try {
    const agent = id ? ctx?.get?.('agents')?.get?.(id) : undefined;
    if (agent?.session) {
      const cwd = ctx?.get?.('workingDirectory')?.get?.(agent.session);
      if (valid(cwd)) return cwd;
    }
  } catch {
    // Fall through to the persisted projection/header.
  }
  try {
    const projections = ctx?.get?.('sessionProjections');
    if (typeof projections?.getProjectionsFromCache === 'function') {
      const snapshot = projections.getProjectionsFromCache(
        header, ['workingDirectory'], { acceptLowerFormatVersion: true },
      );
      const cwd = snapshot?.values?.workingDirectory;
      if (valid(cwd)) return cwd;
    }
  } catch {
    // Older hosts do not expose the working-directory projection.
  }
  return valid(header.cwd) ? header.cwd : '';
}

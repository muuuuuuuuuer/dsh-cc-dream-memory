import { untilAborted } from './async-io.js';
import { parseWikiCitation } from './wiki-reference.js';
import { wikiNoteSources } from './wiki-citations.js';
import { isUserLayerFile, userLayerNote } from './user-layer.js';

export async function memorySourceStatus(runtime, project, signal) {
  const flags = await runtime.readEvidenceFlags?.(project) ?? await project.state?.readSessionFlags?.() ?? {};
  const query = runtime.ctx?.get?.('sessionQuery');
  let knownSessions;
  const sources = () => {
    if (typeof query?.filterSessions !== 'function') return null;
    if (!knownSessions) {
      const timeout = AbortSignal.timeout(1200);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      knownSessions = untilAborted(Promise.resolve().then(() => query.filterSessions([], stop)), stop)
        .then((rows) => Array.isArray(rows) ? new Set(rows.map((row) => row?.header?.id)) : undefined)
        .catch(() => undefined);
    }
    return knownSessions;
  };
  let user;
  let userUnavailable = false;
  if (project?.store && typeof runtime.userContext === 'function') {
    try {
      user = await runtime.userContext(project);
    } catch {
      userUnavailable = true;
    }
  }
  const projectStore = project?.store && typeof project.store.readEntry === 'function' ? project.store : undefined;
  const userStore = user?.store && typeof user.store.readEntry === 'function' ? user.store : undefined;
  const layers = [['project', projectStore], ['user', userStore]].filter(([, store]) => Boolean(store));
  const inspectOwn = async (entry) => {
    // `entry` is a list item or a read note: both carry `sourceSession` and `evidenceSessions`.
    const ids = entry.evidenceSessions ?? [];
    const cited = entry.frontmatter?.cited ?? entry.cited ?? [];
    const sessions = Array.isArray(cited) ? cited.map(parseWikiCitation).filter(item => item.kind === 'session').map(item => item.id) : [];
    const withdrawn = [...new Set([entry.sourceSession, ...ids, ...sessions])]
      .filter(id => flags[id]?.learn === false || flags[id]?.isolate);
    if (withdrawn.length) return { reason: 'source-withdrawn', sessions: withdrawn };
    if (!ids.length) return {};
    const known = await sources();
    if (known === null) return { reason: 'source-check-unavailable', sessions: ids };
    if (known === undefined) return { reason: 'source-check-unavailable', sessions: ids };
    const missing = ids.filter((id) => !known.has(id));
    return missing.length ? { reason: 'source-session-missing', sessions: missing } : {};
  };
  const dependencyCache = new Map();
  const dependencyEntries = (file) => {
    if (!dependencyCache.has(file)) {
      dependencyCache.set(file, (async () => {
        const entries = [];
        if (isUserLayerFile(file)) {
          if (!userStore) return { error: { reason: 'source-check-unavailable', sessions: [] } };
          try {
            entries.push({ label: 'user', entry: await userStore.readEntry(userLayerNote(file)) });
          } catch (error) {
            if (error?.code !== 'NOT_FOUND') return { error: { reason: 'source-check-unavailable', sessions: [] } };
          }
          return { entries };
        }
        // Match `locate()` precedence: project layer shadows user layer for bare names.
        for (const [label, store] of layers) {
          try {
            entries.push({ label, entry: await store.readEntry(file) });
            return { entries };
          } catch (error) {
            if (error?.code !== 'NOT_FOUND') return { error: { reason: 'source-check-unavailable', sessions: [] } };
          }
        }
        if (userUnavailable) return { error: { reason: 'source-check-unavailable', sessions: [] } };
        return { entries };
      })());
    }
    return dependencyCache.get(file);
  };
  // Older guides can name a source note without carrying its session IDs.
  // A guide must not expose facts the same reader cannot get from that note.
  // Dependencies are recursive and resolve both the project and shared user layers.
  const inspect = async (entry, seen) => {
    const own = await inspectOwn(entry);
    if (own.reason || layers.length === 0) return own;
    for (const file of wikiNoteSources(entry.frontmatter?.cited ?? entry.cited)) {
      const resolved = await dependencyEntries(file);
      if (resolved.error) return resolved.error;
      for (const { label, entry: dependency } of resolved.entries) {
        const key = label + ':' + dependency.file;
        if (seen.has(key)) continue;
        const next = new Set(seen);
        next.add(key);
        const result = await inspect(dependency, next);
        if (result.reason) return result;
      }
    }
    return own;
  };
  return async entry => {
    return inspect(entry, new Set());
  };
}

export async function memorySourcePolicy(runtime, project, signal) {
  const inspect = await memorySourceStatus(runtime, project, signal);
  return async (entry) => !(await inspect(entry)).reason;
}

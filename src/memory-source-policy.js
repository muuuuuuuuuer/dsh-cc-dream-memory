import { untilAborted } from './async-io.js';
import { parseWikiCitation } from './wiki-reference.js';
import { wikiNoteSources } from './wiki-citations.js';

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
  const inspect = async (entry) => {
    // `entry` is a list item or a read note: both carry `sourceSession` and `evidenceSessions`.
    const ids = entry.evidenceSessions ?? [];
    const cited = entry.frontmatter?.cited ?? entry.cited ?? [];
    const sessions = Array.isArray(cited) ? cited.map(parseWikiCitation).filter(item => item.kind === 'session').map(item => item.id) : [];
    const withdrawn = [...new Set([entry.sourceSession, ...ids, ...sessions])]
      .filter(id => flags[id]?.learn === false || flags[id]?.isolate);
    if (withdrawn.length) return { reason: 'source-withdrawn', sessions: withdrawn };
    if (!ids.length) return {};
    const known = await sources();
    if (known === null) return {};
    if (known === undefined) return { reason: 'source-check-unavailable', sessions: ids };
    const missing = ids.filter((id) => !known.has(id));
    return missing.length ? { reason: 'source-session-missing', sessions: missing } : {};
  };
  // Older guides can name a source note without carrying its session IDs.
  // A guide must not expose facts the same reader cannot get from that note.
  const dependencies = new Map();
  return async entry => {
    const own = await inspect(entry);
    if (own.reason || !project?.store?.readEntry) return own;
    for (const file of wikiNoteSources(entry.frontmatter?.cited ?? entry.cited)) {
      if (!dependencies.has(file)) {
        dependencies.set(file, project.store.readEntry(file).then(inspect, error =>
          error?.code === 'NOT_FOUND' ? {} : { reason: 'source-check-unavailable', sessions: [] }));
      }
      const source = await dependencies.get(file);
      if (source.reason) return source;
    }
    return own;
  };
}

export async function memorySourcePolicy(runtime, project, signal) {
  const inspect = await memorySourceStatus(runtime, project, signal);
  return async (entry) => !(await inspect(entry)).reason;
}

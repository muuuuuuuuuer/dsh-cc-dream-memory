import { untilAborted } from './dream-transcript.js';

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
  return async (entry) => {
    // `entry` is a list item or a read note: both carry `sourceSession` and `evidenceSessions`.
    const ids = entry.evidenceSessions ?? [];
    const withdrawn = [...new Set([entry.sourceSession, ...ids])].filter((id) => flags[id]?.learn === false);
    if (withdrawn.length) return { reason: 'source-withdrawn', sessions: withdrawn };
    if (!ids.length) return {};
    const known = await sources();
    if (known === null) return {};
    if (known === undefined) return { reason: 'source-check-unavailable', sessions: ids };
    const missing = ids.filter((id) => !known.has(id));
    return missing.length ? { reason: 'source-session-missing', sessions: missing } : {};
  };
}

export async function memorySourcePolicy(runtime, project, signal) {
  const inspect = await memorySourceStatus(runtime, project, signal);
  return async (entry) => !(await inspect(entry)).reason;
}

import { listSwitches } from './dream-run.js';
import { untilAborted } from './dream-transcript.js';

export function evidenceSessionReader(paths) {
  let legacy;
  return async (entry) => {
    const data = entry.frontmatter ?? entry;
    let ids = data.evidence_sessions ?? data.evidenceSessions ?? [];
    if (!ids.length && data.via === 'dream-agent' && paths?.dreamsDir) {
      legacy ??= listSwitches(paths);
      const last = (await legacy).find((row) => !row.undone && row.files?.includes(entry.file));
      ids = (last?.evidence ?? []).filter((item) => item.file === entry.file && item.verified)
        .map((item) => item.sessionId).filter(Boolean);
    }
    return ids;
  };
}

export async function memorySourceStatus(runtime, project, signal) {
  const flags = await runtime.readEvidenceFlags?.(project) ?? await project.state?.readSessionFlags?.() ?? {};
  const query = runtime.ctx?.get?.('sessionQuery');
  let knownSessions;
  const evidenceOf = evidenceSessionReader(project.paths);
  const sources = () => {
    if (typeof query?.filterSessions !== 'function') return null;
    if (!knownSessions) {
      const timeout = AbortSignal.timeout(1200);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      knownSessions = untilAborted(Promise.resolve().then(() => query.filterSessions([], stop)), stop)
        .then((rows) => Array.isArray(rows) ? new Set(rows.map((row) => (row?.header ?? row?.session ?? row)?.id)) : undefined)
        .catch(() => undefined);
    }
    return knownSessions;
  };
  return async (entry) => {
    const data = entry.frontmatter ?? entry;
    const ids = await evidenceOf(entry);
    const withdrawn = [...new Set([data.source_session ?? data.sourceSession, ...ids])].filter((id) => flags[id]?.revoke === true);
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

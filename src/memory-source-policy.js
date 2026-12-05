import { listSwitches } from './dream-run.js';
import { untilAborted } from './dream-transcript.js';

export async function memorySourcePolicy(runtime, project, signal) {
  const flags = await runtime.readEvidenceFlags?.(project) ?? await project.state?.readSessionFlags?.() ?? {};
  const query = runtime.ctx?.get?.('sessionQuery');
  let knownSessions;
  let legacy;
  const sources = () => {
    if (typeof query?.filterSessions !== 'function') return null;
    if (!knownSessions) {
      const timeout = AbortSignal.timeout(1200);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      knownSessions = untilAborted(query.filterSessions([], stop), stop)
        .then((rows) => new Set((Array.isArray(rows) ? rows : [])
          .map((row) => (row?.header ?? row?.session ?? row)?.id))).catch(() => new Set());
    }
    return knownSessions;
  };
  return async (entry) => {
    const data = entry.frontmatter ?? entry;
    if (flags[data.source_session ?? data.sourceSession]?.revoke === true) return false;
    let ids = data.evidence_sessions ?? data.evidenceSessions ?? [];
    if (!ids.length && data.via === 'dream-agent' && project.paths?.dreamsDir) {
      legacy ??= listSwitches(project.paths);
      const last = (await legacy).find((row) => !row.undone && row.files?.includes(entry.file));
      ids = (last?.evidence ?? []).filter((item) => item.file === entry.file && item.verified)
        .map((item) => item.sessionId).filter(Boolean);
    }
    if (ids.some((id) => flags[id]?.revoke === true)) return false;
    if (!ids.length) return true;
    const known = await sources();
    return known === null || ids.every((id) => known.has(id));
  };
}

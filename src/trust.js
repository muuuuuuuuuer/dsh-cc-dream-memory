/**
 * Unified effective trust state machine across the four underlying signals:
 *   1. Page currentness (`STATUS: historical|retired|stale|superseded|...`)
 *   2. Execution outcome feedback (`contradicted` / `failed` / `helped`)
 *   3. Workspace source drift (`sourcesStatus === 'changed' | 'broken'`)
 *   4. Citation verification ledger (`verified` / `verifiedOutdated`)
 *
 * Priority (highest risk wins so a green "verified" mark never hides a recent
 * execution failure, contradiction, or source drift):
 *   stale > disputed > source-drifted > changed > verified > unverified
 */

/**
 * Compute one canonical trust status for a memory entry.
 * @param {object} entry
 * @returns {'stale'|'disputed'|'source-drifted'|'changed'|'verified'|'unverified'}
 */
export function resolveEffectiveTrust(entry) {
  const record = entry && typeof entry === 'object' ? entry : {};
  if (record.current === false) return 'stale';
  const outcomes = record.outcomes && typeof record.outcomes === 'object' ? record.outcomes : null;
  if ((Number(outcomes?.contradicted) || 0) > 0 || (Number(outcomes?.failed) || 0) > 0 || outcomes?.pendingReview === true) {
    return 'disputed';
  }
  if (record.sourcesStatus === 'changed' || record.sourcesStatus === 'broken') {
    return 'source-drifted';
  }
  if (record.verified && typeof record.verified === 'object') {
    return 'verified';
  }
  if (record.verifiedOutdated === true) {
    return 'changed';
  }
  // Outcomes alone count only at the recall ranking bar (see verifiedEnvironments).
  if (outcomes?.verified === true) {
    return 'verified';
  }
  return 'unverified';
}

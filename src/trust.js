/**
 * The one place that decides a note's trust state. The Memory panel only
 * displays `effectiveTrust`; it never recomputes it. Signals:
 *   1. Page currentness (`current === false`: historical/retired/stale/superseded)
 *   2. Execution outcome feedback (`contradicted` / `failed` / `pendingReview` / `verified`)
 *   3. Workspace source drift (`sourcesStatus === 'changed' | 'broken'`)
 *   4. Citation ledger (`verified` record, `verifiedOutdated`)
 *
 * States, first match wins (so a good mark never hides an execution failure,
 * a contradiction, or source drift):
 *   stale          the page is no longer current
 *   disputed       a failure, a contradiction, or a failure still awaiting review
 *   source-drifted a cited file or symbol changed or vanished
 *   verified       execution verified it: recovery in two sessions, no failure.
 *                  Only this state is called "verified"; the citation ledger never produces it.
 *   confirmed      the user confirmed these exact bytes (ledger source `user-explicit`)
 *   cited          a quote of the note was found in its source (any other ledger source)
 *   changed        edited after its source was checked
 *   unverified     none of the above
 */

/**
 * Compute one canonical trust state for a memory entry.
 * @param {object} entry
 * @returns {'stale'|'disputed'|'source-drifted'|'verified'|'confirmed'|'cited'|'changed'|'unverified'}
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
  // Same bar as the recall ranking bonus (see verifiedEnvironments).
  if (outcomes?.verified === true) return 'verified';
  if (record.verified && typeof record.verified === 'object') {
    return record.verified.source === 'user-explicit' ? 'confirmed' : 'cited';
  }
  if (record.verifiedOutdated === true) return 'changed';
  return 'unverified';
}

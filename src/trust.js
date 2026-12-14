export function resolveEffectiveTrust(entry) {
  if (entry.current === false) return 'historical';
  return entry.needsReview || ['broken', 'changed'].includes(entry.sourcesStatus) ? 'needs-review' : 'active';
}

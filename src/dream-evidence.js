/**
 * Quote-backed checks for Dream.
 *
 * The diff view compares proposed bodies against stored ones, and quotes are
 * matched (`src/citation.js`) ignoring case, whitespace, markdown and
 * punctuation, so a real quote survives reformatting without turning the check
 * into a loose substring test.
 *
 * Dream itself checks only that a cited quote exists and who said it (see
 * `src/citation.js`); whether a note follows from its quote is the
 * model's call and the reviewer's.
 */

import { memoryHash } from './memory-version.js';
import { analyzeClaimSupport } from './claim-support.js';

export {
  ENV_PATTERNS, normalizeForMatch, extractValueTokens, splitEvidenceClauses,
  analyzeClaimSupport, supportedParagraphEdits, bodyLineChanges,
} from './claim-support.js';

/**
 * What the reviewer applies is the exact shadow bytes of each changed page. A
 * page counts as sourced when at least one checked citation was recorded for it;
 * a changed page without one stays 'missing' and needs a direct confirmation.
 * A removed page whose facts moved elsewhere depends on the page they moved to.
 */
export async function citationProofs({ diff, shadowStore, baseStore, links, evidence }) {
  const endOfMove = (file) => {
    const visited = new Set();
    while (Object.hasOwn(links, file)) {
      if (visited.has(file)) return null;
      visited.add(file);
      file = links[file];
    }
    return file;
  };
  const readOptional = async (targetStore, file) => {
    if (!targetStore) return null;
    return targetStore.readEntry(file).catch((error) => {
      if (error?.code !== 'NOT_FOUND') throw error;
      return null;
    });
  };
  const proofs = [];
  for (const { file, action } of diff.files) {
    const [prev, next] = await Promise.all([
      action === 'added' ? null : readOptional(baseStore, file),
      action === 'removed' ? null : readOptional(shadowStore, file),
    ]);
    const fileEvidence = evidence.filter((item) => item.file === file && item.verified === true);
    const kind = fileEvidence.length > 0 ? 'citation' : 'missing';
    const analysis = analyzeClaimSupport({
      before: prev?.body ?? '',
      after: next?.body ?? '',
      quotes: fileEvidence,
      beforeUse: prev?.frontmatter,
      afterUse: next?.frontmatter,
    });
    const impactKinds = action === 'removed' && !analysis.impactKinds.includes('rule-delete')
      ? [...analysis.impactKinds, 'rule-delete']
      : analysis.impactKinds;
    const highImpact = impactKinds.length > 0;
    const unsupportedClaims = kind === 'citation' ? analysis.unsupportedClaims : [];
    const assistantOnly = kind === 'citation'
      && fileEvidence.every((item) => item.source === 'citation' && (item.role === 'assistant' || item.role === 'tool-call'));
    const dest = action === 'removed' && Object.hasOwn(links, file) ? endOfMove(file) : null;
    proofs.push({
      file, action,
      revision: next ? memoryHash(next.raw) : 'removed',
      unsupportedClaims,
      claimReviews: analysis.claimReviews,
      highImpact,
      impactKinds,
      ...(assistantOnly ? { assistantOnly: true } : {}),
      requiresExplicitReview: kind === 'missing' || unsupportedClaims.length > 0 || highImpact,
      kind,
      ...(dest && dest !== file ? { dependsOn: dest } : {}),
    });
  }
  return proofs;
}

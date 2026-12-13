/** Shared write schema, evidence checks and receipts for save and update. */

import { currentBody, isCurrentPage, stripVerification } from './memory-body.js';
import { similarEntries } from './policy.js';
import { WIKI_TYPE } from './store-format.js';
import { checkSources } from './sources.js';
import { USE_ENVIRONMENTS, USE_KINDS, useOf } from './memory-applicability.js';
import { checkSessionCitations } from './citation.js';
import { analyzeClaimSupport, ENV_PATTERNS, extractValueTokens } from './claim-support.js';
import { recordVerifiedEntry, verifiedPage } from './verification-ledger.js';
import { warn } from './log.js';
import { sessionIdOf } from './tool-common.js';

/**
 * Record that a page cites words the user wrote.
 *
 * The ledger feeds the trust badge in the Memory panel and nothing else. A
 * failed ledger write must not undo a successful memory write, so it degrades
 * to a warning.
 * @param {{store:object, scope?:string, file:string,
 *   entry:{name?:string, description?:string, bodyHash?:string}}} input
 * @returns {Promise<'recorded'|'pending'>}
 */
export async function recordExplicitVerification({ store, scope, file, entry }) {
  if (typeof file !== 'string' || file === '') return 'pending';
  if (!entry || typeof entry.bodyHash !== 'string' || entry.bodyHash === '') return 'pending';
  try {
    const record = await recordVerifiedEntry({
      store,
      scope,
      file,
      name: entry.name ?? '',
      description: entry.description ?? '',
      bodyHash: entry.bodyHash,
      rulesHash: entry.rulesHash,
      source: 'user-citation',
    });
    return record ? 'recorded' : 'pending';
  } catch (error) {
    warn('record verification', error);
    return 'pending';
  }
}

/**
 * True when the ledger already recorded this page as it is on disk. A cited
 * summary edit that leaves the body alone can keep that record.
 */
export async function wasVerified(store, scope, existing) {
  try {
    const meta = (await store.listEntries(scope)).find((entry) => entry.file === existing?.file);
    return Boolean(meta) && (await verifiedPage({ store, scope, entry: meta, body: existing?.body ?? '' }));
  } catch {
    return false;
  }
}


/**
 * Quotes from this conversation that a note rests on. The host checks that each
 * quote exists in a non-injected event of the calling session and records who
 * said it; a quote from the user's own words marks the note current and
 * verified. A quote that does not hold is reported back, never a reason to
 * refuse the write.
 */
const USE_ENV_LIST = { type: 'array', items: { type: 'string', enum: USE_ENVIRONMENTS } };
const USE_LIST = { type: 'array', items: { type: 'string' } };
/** Reusable steps and their actual constraints. */
export const DURATION = { type: 'string', enum: ['lasting', 'once', 'historical'] };

export function durationError(duration) {
  if (duration === 'once') return { ok: false, written: false, error: 'SINGLE_USE', message: 'Keep one-off instructions in the current session.' };
  if (duration !== undefined && !DURATION.enum.includes(duration)) return { ok: false, error: 'INVALID_ARGUMENT', message: 'Invalid duration.' };
}

export const USE_SCHEMA = Object.freeze({
  type: 'object',
  description: 'run: required <tool> <action>. lookup: trigger + source. verify: checks. edit: paths.',
  properties: { kind: { type: 'string', enum: USE_KINDS }, env: USE_ENV_LIST, not_env: USE_ENV_LIST, run: USE_LIST, lookup: { ...USE_LIST, maxItems: 3 }, verify: USE_LIST, edit: USE_LIST, avoid: USE_LIST },
});

export const CITATIONS_SCHEMA = Object.freeze({
  type: 'array',
  items: {
    type: 'object',
    properties: {
      quote: { type: 'string' },
      seq: { type: 'integer' },
    },
    required: ['quote'],
  },
  description: 'Exact user quotes.',
});

/**
 * Provenance for one tool write: the calling session plus `tool:<name>`.
 * Falls back to the agent id when the execution carries no session id.
 * @param {object} exec tool execution context
 * @param {string} name tool name
 * @returns {{sessionId:string, via:string}}
 */
export function sourceOf(exec, name) {
  const raw = typeof exec?.sessionId === 'string' && exec.sessionId !== '' ? exec.sessionId : exec?.agent?.id;
  return {
    sessionId: typeof raw === 'string' ? raw : '',
    via: `tool:${name}`,
  };
}

/**
 * Signals for a write that proceeds anyway: a near-duplicate. The model decides
 * whether to merge; nothing here blocks the write.
 * @param {object|null} decision `similarEntries()` result
 * @returns {{advisory?:boolean, candidates?:object[], hint?:string}}
 */
function advisoryOf(decision) {
  if (decision?.action === 'duplicate') {
    return {
      advisory: true,
      candidates: [{ file: decision.existingFile, similarity: decision.similarity }],
      hint: `Written, but ${decision.existingFile} already covers this. Merge the two with memory_update, and delete the extra copy if they are the same.`,
    };
  }
  if (!decision || typeof decision !== 'object' || decision.advisory !== true) return {};
  const candidates = Array.isArray(decision.candidates) ? decision.candidates : [];
  const result = { advisory: true };
  if (candidates.length > 0) {
    result.candidates = candidates;
    result.hint = `Written. Similar memories exist (${candidates[0].file}); prefer memory_update next time instead of creating near-duplicates.`;
  }
  return result;
}

/**
 * The advisory for one write, from the entry list's names and descriptions
 * alone: no note body is read.
 */
export async function writeAdvisory(store, scope, candidate, config, allowEntry, excludeFile = '') {
  const candidates = (await store.listEntries(scope)).filter(entry =>
    entry.file !== excludeFile && entry.type !== WIKI_TYPE && isCurrentPage(entry));
  const entries = (await Promise.all(candidates.map(async entry => await allowEntry(entry) ? entry : null))).filter(Boolean);
  return advisoryOf(similarEntries({ candidate, entries, config }));
}

/**
 * Check a write's citations against the calling session. `userHeld` is true when
 * at least one quote the user actually wrote holds: that is what marks a note
 * current and verified.
 */
export async function citedBy(runtime, exec, citations) {
  const { evidence, problems } = exec?.extractionEvidence
    ? { evidence: exec.extractionEvidence, problems: [] }
    : await checkSessionCitations({ ctx: runtime.ctx, sessionId: sessionIdOf(exec), citations });
  return {
    userHeld: evidence.some((item) => item.role === 'user'),
    singleUse: evidence.length > 0 && evidence.every(item => item.singleUse === true),
    userQuotes: evidence.filter((item) => item.role === 'user'),
    fields: {
      ...(evidence.length > 0 ? { citations: evidence.map(({ seq, role }) => ({ seq, role })) } : {}),
      ...(problems.length > 0 ? { citationProblems: problems } : {}),
    },
  };
}

export function quoteMismatch(cited, claims, file) {
  return {
    ...cited.fields,
    ok: false,
    written: false,
    error: 'CORRECTION_EVIDENCE',
    message: 'Cite a user statement that supports the proposed change.',
    ...(file ? { existingFile: file } : {}),
    verification: 'quote-mismatch',
    citationProblems: [...(cited.fields.citationProblems ?? []), ...claims],
  };
}

export function recordedBody(body) {
  return stripVerification(currentBody(body)).trim();
}

/** Extraction records what the user said: every command, file and value in its use fields needs their words. */
export function extractionUseProblem(input, cited) {
  if (!input.use || typeof input.use !== 'object') return '';
  const use = useOf(input.use);
  const compact = text => text.trim().replace(/\s+/gu, ' ');
  const evidence = (cited?.userQuotes ?? []).map(({ quote }) => compact(quote));
  // Commands and steps must occur intact within one user quote. Environment
  // names are normalized enums and continue through the scope check below.
  for (const key of ['run', 'lookup', 'verify', 'edit', 'avoid']) {
    for (const step of use[key] ?? []) {
      if (!evidence.some(text => text.includes(compact(step)))) return 'Quote the complete user instruction for use.' + key;
    }
  }
  const analysis = analyzeClaimSupport({ afterUse: input.use, quotes: cited?.userQuotes ?? [] });
  return analysis.unsupportedClaims.length ? `Cite the user's words for each use value: ${analysis.unsupportedClaims.join('; ')}` : '';
}

export function extractionSaveProblem(input, cited) {
  const useProblem = extractionUseProblem(input, cited);
  if (useProblem) return useProblem;
  if (typeof input.content !== 'string' || !cited?.userQuotes?.length) return '';
  const analysis = analyzeClaimSupport({ before: '', after: input.content, quotes: cited.userQuotes });
  if (analysis.unsupportedClaims.length === 0) return '';
  return `Cite a user statement supporting the saved values: ${analysis.unsupportedClaims.join('; ')}`;
}

export function extractionCorrectionProblem(existing, input, cited) {
  const useProblem = extractionUseProblem(input, cited);
  if (useProblem) return useProblem;
  if (typeof input.content !== 'string') return '';
  const before = recordedBody(existing.body);
  const after = recordedBody(input.content);
  if (!input.old_text && (before === after || after.startsWith(before + '\n'))) return '';
  if (!input.old_text) return 'Use old_text to replace one passage and keep the rest of the note.';
  const old = input.old_text;
  const oldScope = ENV_PATTERNS.filter((rule) => rule.test(old));
  if (/\r?\n[ \t]*\r?\n/u.test(old) || (oldScope.length > 1 && old.includes('\n'))) {
    return 'Use a shorter old_text containing only the corrected statement. Leave other paragraphs and environments unchanged.';
  }
  if (oldScope.some((rule) => !rule.test(after))) return 'Preserve the environment named in old_text.';
  const newValues = (text) => new Set(extractValueTokens(text).map((value) => value.toLowerCase()));
  const earlier = newValues(old);
  const changed = extractValueTokens(after).filter((value) => !earlier.has(value.toLowerCase()));
  const supported = cited.userQuotes.some(({ quote }) => {
    const quoteScope = ENV_PATTERNS.filter((rule) => rule.test(quote));
    if (oldScope.length && quoteScope.length && oldScope.every((rule) => !quoteScope.includes(rule))) return false;
    const observedNums = new Set(quote.match(/\b\d+(?:\.\d+)*\b/gu) ?? []);
    return changed.every((value) => (/^\d+(?:\.\d+)*$/u.test(value)
      ? observedNums.has(value)
      : quote.toLowerCase().includes(value.toLowerCase())));
  });
  if (!supported) {
    return 'Cite a user statement supporting the replacement value in the same environment. Keep only the corrected statement in content; remove added dates, old values, and annotations the quote does not state.';
  }
  const analysis = analyzeClaimSupport({ before: old, after, quotes: cited.userQuotes });
  if (analysis.unsupportedClaims.length > 0) {
    return `Cite a user statement supporting the replacement value: ${analysis.unsupportedClaims.join('; ')}`;
  }
  return '';
}

/** Learn off: this conversation puts nothing into memory, so a write is refused rather than saved as a withdrawn note. */
export function learningOff(runtime, projectContext, exec) {
  const sessionId = sessionIdOf(exec);
  if (!sessionId || runtime.sessionFlags?.(projectContext, sessionId)?.learn !== false) return null;
  return { ok: false, error: 'learn-off', message: 'learning is off for this conversation, so nothing is saved; run `/memory session learn on` first' };
}

export function scopeNoticeFields(label, target) {
  const sharedAcrossProjects = label === 'user';
  const scopeDir = String(target?.paths?.memoryDir ?? '');
  return {
    scope: label,
    sharedAcrossProjects,
    ...(scopeDir ? { scopeDir } : {}),
    ...(sharedAcrossProjects
      ? { scopeNotice: `Stored in global user memory (shared across all projects on this machine): ${scopeDir}` }
      : {}),
  };
}

/** A write receipt that also warns (never blocks) about sources that do not resolve or were not saved. */
export async function withSourceWarnings(result, root, sources, dropped = []) {
  const check = await checkSources(root, sources);
  const warnings = [
    ...check.broken.map((item) => `source ${item.source}: ${item.status}`),
    ...dropped.map((item) => `source ${item.source} not saved (${item.status}): sources are workspace files; link another note with [[its-name]] in the body`),
  ];
  if (warnings.length === 0) return result;
  return { ...result, warnings: [...(result.warnings ?? []), ...warnings] };
}

/** `sources` parameter: the rules live here, on the parameter, not in the tool description. */
export const sourcesSchema = (description) => ({ type: 'array', items: { type: 'string' }, description });

export function subagentReadonly(runtime, exec) {
  if (runtime.canWriteMemory(exec?.agent)) return null;
  return {
    ok: false,
    error: 'subagent-readonly',
    message: 'this subagent session is read-only under the current subagentMemory policy',
  };
}

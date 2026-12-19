import { isCurrentPage } from './memory-body.js';
import { similarEntries } from './policy.js';
import { WIKI_TYPE } from './store-format.js';
import { checkSources } from './sources.js';
import { USE_ENVIRONMENTS, USE_KINDS } from './memory-applicability.js';
import { checkSessionCitations } from './citation.js';
import { renderValue, sessionIdOf } from './tool-common.js';

const USE_ENV_LIST = { type: 'array', items: { type: 'string', enum: USE_ENVIRONMENTS } };
const USE_LIST = { type: 'array', items: { type: 'string' } };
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

// Provenance for one tool write: the calling session plus `tool:<name>`.
export function sourceOf(exec, name) {
  const raw = typeof exec?.sessionId === 'string' && exec.sessionId !== '' ? exec.sessionId : exec?.agent?.id;
  return {
    sessionId: typeof raw === 'string' ? raw : '',
    via: `tool:${name}`,
  };
}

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

export async function writeAdvisory(store, scope, candidate, config, allowEntry, excludeFile = '') {
  const candidates = (await store.listEntries(scope)).filter(entry =>
    entry.file !== excludeFile && entry.type !== WIKI_TYPE && isCurrentPage(entry));
  const entries = (await Promise.all(candidates.map(async entry => await allowEntry(entry) ? entry : null))).filter(Boolean);
  return advisoryOf(similarEntries({ candidate, entries, config }));
}

export async function citedBy(runtime, exec, citations) {
  const { evidence, problems } = await checkSessionCitations({ ctx: runtime.ctx, config: runtime.config, sessionId: sessionIdOf(exec), citations });
  return {
    evidence,
    userHeld: evidence.some((item) => item.role === 'user'),
    singleUse: evidence.length > 0 && evidence.every(item => item.singleUse === true),
    userQuotes: evidence.filter((item) => item.role === 'user'),
    fields: {
      ...(evidence.length > 0 ? { citations: evidence.map(({ seq, role }) => ({ seq, role })) } : {}),
      ...(problems.length > 0 ? { citationProblems: problems } : {}),
    },
  };
}

// Learn off: this conversation puts nothing into memory, so a write is refused rather than saved as a withdrawn note.
export async function learningOff(runtime, projectContext, exec) {
  const sessionId = sessionIdOf(exec);
  if (!sessionId || (await runtime.sessionFlags?.(projectContext, sessionId))?.learn !== false) return null;
  return { ok: false, error: 'learn-off', message: 'learning is off for this conversation, so nothing is saved; run `/memory session learn on` first' };
}

const sharedNotice = 'Stored in global user memory (shared across all projects on this machine)';

export function renderWrite(args, value) {
  if (!value?.scopeDir) return renderValue(args, value);
  const { scopeDir, ...receipt } = value;
  if (receipt.sharedAcrossProjects) receipt.scopeNotice = sharedNotice;
  return renderValue(args, receipt);
}

export function scopeNoticeFields(label, target) {
  const sharedAcrossProjects = label === 'user';
  const scopeDir = String(target?.paths?.memoryDir ?? '');
  return {
    scope: label,
    sharedAcrossProjects,
    ...(scopeDir ? { scopeDir } : {}),
    ...(sharedAcrossProjects
      ? { scopeNotice: `${sharedNotice}: ${scopeDir}` }
      : {}),
  };
}

// A write receipt that also warns (never blocks) about sources that do not resolve or were not saved.
export async function withSourceWarnings(result, root, sources, dropped = []) {
  const check = await checkSources(root, sources);
  const warnings = [
    ...check.broken.map((item) => `source ${item.source}: ${item.status}`),
    ...dropped.map((item) => `source ${item.source} not saved (${item.status}): sources are workspace files; link another note with [[its-name]] in the body`),
  ];
  if (warnings.length === 0) return result;
  return { ...result, warnings: [...(result.warnings ?? []), ...warnings] };
}

// `sources` parameter: the rules live here, on the parameter, not in the tool description.
export const sourcesSchema = (description) => ({ type: 'array', items: { type: 'string' }, description });

export function subagentReadonly(runtime, exec) {
  if (runtime.canWriteMemory(exec?.agent)) return null;
  return {
    ok: false,
    error: 'subagent-readonly',
    message: 'this subagent session is read-only under the current subagentMemory policy',
  };
}

// DSH's session permission policy is separate from the plugin's own learn/isolate
// switches. A model-facing write must honor a host read-only session even though
// the memory store lives outside the workspace sandbox.
export function hostReadOnly(runtime, exec) {
  if (runtime.isScheduledTurn?.(exec?.agent?.id)) return { ok: false, error: 'scheduled-draft-only' };
  let readOnly = false;
  if (typeof runtime?.isHostReadOnly === 'function') {
    readOnly = runtime.isHostReadOnly(exec?.agent);
  } else {
    const session = exec?.agent?.session;
    const policy = session ? runtime?.ctx?.get?.('sandboxPolicy') : null;
    if (typeof policy?.resolve === 'function') {
      try {
        readOnly = policy.resolve({ session })?.mode === 'read-only';
      } catch {
        readOnly = true;
      }
    }
  }
  if (!readOnly) return null;
  return {
    ok: false,
    error: 'host-read-only',
    message: 'this host session is read-only; memory writes are disabled until the session permission changes',
  };
}

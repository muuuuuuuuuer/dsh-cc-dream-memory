/**
 * Model-facing memory tools (v11: four tools only).
 *
 * The memory directory lives outside the workspace, so these tools are the
 * reliable cross-sandbox read/write path. The model gets exactly four tools:
 * `memory_save`, `memory_update`, `memory_read`, `memory_search` 鈥?their
 * descriptions + parameter schemas stay inside the 4200-character budget so
 * they never crowd the context.
 *
 * Human surfaces keep the full feature set: the `/memory` slash commands, the
 * Web UI and the HTTP API still expose status, dream, list, refresh, delete,
 * recall, import/export and so on. This module intentionally
 * does NOT register those as tools any more.
 *
 * Every tool validates its arguments, resolves the calling agent's project
 * through `MemoryRuntime`, returns a plain JSON value (never throws to the
 * host) and 鈥?after a write 鈥?invalidates the prompt cache so the next request
 * sees the new index.
 *
 * Tool definitions follow the Host `ToolDefinition` contract:
 * `{ name, description, parameters, output: { schema, render }, execute }`,
 * where `render(args, value)` returns model-visible content blocks.
 *
 * @module dsh-cc-dream-memory/tools
 */
import { memorySourcePolicy } from './memory-source-policy.js';
import { currentBody, isCurrentPage, memoryStatusOf, statusHidingMessage, statusHidingPage, stripObservedEvidence, stripVerification } from './memory-body.js';
import { recordRead } from './metrics.js';
import { lookupToolEvidence } from './tool-evidence.js';
import { similarEntries, textSimilarity } from './policy.js';
import { WIKI_READONLY_MESSAGE, WIKI_TYPE, normalizeName, normalizeType } from './store.js';
import { assertWikiDeletes } from './wiki.js';
import { evaluateRecallUse, outcomeTotals, visibleFeedback } from './recall-outcomes.js';
import { wikiCorrectionSources, wikiNoteSources } from './wiki-citations.js';
import { brokenNote, captureSourceVersions, checkSources, dropUnresolvedSources, encodeSourceVersions, normalizeSources, parseSourceVersions, sourcesNeedingReview } from './sources.js';
import { declaredEnvironments, isolatedProcedureScope, memoryUseRules, USE_ENVIRONMENTS, USE_KINDS } from './memory-applicability.js';
import { isDelegated } from './session-kind.js';
import { checkSessionCitations } from './citation.js';
import { analyzeClaimSupport, ENV_PATTERNS, extractValueTokens } from './dream-evidence.js';
import { matchesRecord, readLedger, recordVerifiedEntry, removeVerification, verifiedPage } from './verification-ledger.js';
import { composeCorrection, memoryHash, replacePassage, splitMemoryBody } from './write-review.js';
import { warn } from './log.js';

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
async function recordExplicitVerification({ store, scope, file, entry }) {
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
async function wasVerified(store, scope, existing) {
  try {
    const meta = (await store.listEntries(scope)).find((entry) => entry.file === existing?.file);
    return Boolean(meta) && (await verifiedPage({ store, scope, entry: meta, body: existing?.body ?? '' }));
  } catch {
    return false;
  }
}

/** Permissive output schema: every result is a JSON object. */
const OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'Whether the operation succeeded.' },
    error: { type: 'string', description: 'Stable error code when ok is false.' },
  },
  required: ['ok'],
  additionalProperties: true,
});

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
const USE_SCHEMA = Object.freeze({
  type: 'object',
  description: 'run: commands or "<tool> <action>". lookup: optional gap, trigger and source. verify: outcome checks. edit: repo paths.',
  properties: { kind: { type: 'string', enum: USE_KINDS }, env: USE_ENV_LIST, not_env: USE_ENV_LIST, run: USE_LIST, lookup: { ...USE_LIST, maxItems: 3 }, verify: USE_LIST, edit: USE_LIST, avoid: USE_LIST },
});

const CITATIONS_SCHEMA = Object.freeze({
  type: 'array',
  items: {
    type: 'object',
    properties: {
      quote: { type: 'string' },
      seq: { type: 'integer' },
    },
    required: ['quote'],
  },
  description: 'Exact supporting quotes from this conversation.',
});

/** Maximum number of candidate bodies read for the write policy (v12: the
 * name/description probe ranks entries first, so a save never reads 100 files). */
const POLICY_BODY_CANDIDATES = 12;
/** Body characters kept per entry for policy similarity. */
const POLICY_BODY_LIMIT = 4000;

/** Whether memory writes are enabled (absent fields keep the feature on). */
function autoMemoryOn(config) {
  return !(config && (config.enabled === false || config.autoMemoryEnabled === false));
}

/** Structured result for a write tool while memory is turned off. */
function autoMemoryDisabled(config) {
  if (config && config.enabled === false) {
    return {
      ok: false,
      error: 'plugin-disabled',
      message: 'the memory plugin is disabled; enable it in the Memory panel (Settings) or plugin config',
    };
  }
  return {
    ok: false,
    error: 'auto-memory-disabled',
    message: 'auto memory is off; enable it in the Memory panel (Settings) or plugin config',
  };
}

/** Normalize the model-supplied arguments object. */
function argsOf(args) {
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

/** Turn any thrown value into a structured tool result. */
function toolError(error) {
  const rawCode = typeof error?.code === 'string' && error.code !== '' ? error.code : 'INTERNAL';
  const result = {
    ok: false,
    error: rawCode,
    message: String(error?.message ?? error ?? rawCode),
  };
  if (Array.isArray(error?.warnings)) result.warnings = error.warnings;
  if (Array.isArray(error?.matches)) result.matchers = error.matches.map((match) => match.rule);
  if (typeof error?.existingFile === 'string' && error.existingFile !== '') result.existingFile = error.existingFile;
  return result;
}

/**
 * Provenance for one tool write: the calling session plus `tool:<name>`.
 * Falls back to the agent id when the execution carries no session id.
 * @param {object} exec tool execution context
 * @param {string} name tool name
 * @returns {{sessionId:string, via:string}}
 */
function sourceOf(exec, name) {
  const raw = typeof exec?.sessionId === 'string' && exec.sessionId !== '' ? exec.sessionId : exec?.agent?.id;
  return {
    sessionId: typeof raw === 'string' ? raw : '',
    via: `tool:${name}`,
  };
}

/** Notes older than this come with a reminder to check them. */
const STALE_AFTER_DAYS = 30;

/** How old a note is, so a reader can weigh it. */
function ageOf(entry) {
  const modified = Date.parse(entry?.frontmatter?.modified ?? entry?.modified ?? '');
  if (!Number.isFinite(modified)) return {};
  const ageDays = Math.max(0, Math.floor((Date.now() - modified) / (24 * 60 * 60 * 1000)));
  return ageDays >= STALE_AFTER_DAYS
    ? { ageDays, staleness: `Last updated ${ageDays} days ago. Recheck time-sensitive details.` }
    : { ageDays };
}

/** Session id for one tool execution (falls back to the agent id). */
function sessionIdOf(exec) {
  if (typeof exec?.sessionId === 'string' && exec.sessionId !== '') return exec.sessionId;
  return typeof exec?.agent?.id === 'string' ? exec.agent.id : '';
}

/**
 * Existing entries enriched with bodies for the write policy.
 *
 * v12: the metadata (`listEntries`, no bodies) is ranked against the candidate's
 * name/description first and only the best {@link POLICY_BODY_CANDIDATES} get
 * their body read, so a save against a large memory directory stays cheap.
 * @param {object} store MemoryStore
 * @param {string} scope memory scope ('project').
 * @param {string} [excludeFile] file to skip (memory_update's own target)
 * @param {object} [candidate] candidate text used to rank body reads
 * @returns {Promise<object[]>}
 */
export async function loadPolicyEntries(store, scope, excludeFile = '', candidate = null) {
  const entries = (await store.listEntries(scope)).filter((entry) => entry.file !== excludeFile);
  let ranked = entries;
  if (candidate && typeof candidate === 'object') {
    const probe = `${candidate.name ?? ''}\n${candidate.description ?? ''}`;
    ranked = entries
      .map((entry) => ({
        entry,
        score: textSimilarity(probe, `${entry.name}\n${entry.description}`),
      }))
      .sort((left, right) => right.score - left.score || left.entry.file.localeCompare(right.entry.file))
      .map((item) => item.entry);
  }
  const result = [];
  for (const entry of ranked.slice(0, POLICY_BODY_CANDIDATES)) {
    let body = '';
    try {
      const read = await store.readEntry(entry.file, scope);
      body = typeof read.body === 'string' ? read.body : '';
    } catch {
      body = '';
    }
    result.push({
      file: entry.file,
      name: entry.name,
      description: entry.description,
      type: entry.type,
      body: body.slice(0, POLICY_BODY_LIMIT),
    });
  }
  return result;
}

/** Candidate shape for one policy evaluation. */
export function policyCandidate({ name, type, description, content }) {
  return {
    name: typeof name === 'string' ? name : '',
    type: typeof type === 'string' ? type : '',
    description: typeof description === 'string' ? description : '',
    content: typeof content === 'string' ? content : '',
  };
}

/**
 * `memory_read` answers with `currentBody()`, so the text a caller edits has no
 * `## History` section. Writing that text back would delete the page's history,
 * so the history rides along unless the new body brings one of its own.
 * @param {unknown} existingBody
 * @param {unknown} content
 * @returns {unknown}
 */
function carriedHistory(existingBody, content) {
  if (typeof content !== 'string') return content;
  const prior = splitMemoryBody(existingBody).history;
  if (prior.length === 0) return content;
  const incoming = splitMemoryBody(content);
  if (incoming.history.length === 0) {
    return `${content.replace(/\s+$/u, '')}\n\n## History\n\n${prior.join('\n')}`;
  }
  const seen = new Set(incoming.history.map((line) => line.trim()));
  const missing = prior.filter((line) => !seen.has(line.trim()));
  if (missing.length === 0) return content;
  return `${content.replace(/\s+$/u, '')}\n${missing.join('\n')}`;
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
async function writeAdvisory(store, scope, candidate, config, allowEntry, excludeFile = '') {
  const candidates = (await store.listEntries(scope)).filter(entry =>
    entry.file !== excludeFile && entry.type !== WIKI_TYPE && isCurrentPage(entry));
  const entries = (await Promise.all(candidates.map(async entry => await allowEntry(entry) ? entry : null))).filter(Boolean);
  return advisoryOf(similarEntries({ candidate, entries, config }));
}

/** Render a JSON tool value as one text content block. */
function renderValue(_args, value) {
  let text;
  if (typeof value === 'string') text = value;
  else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  return [{ type: 'text', text: text ?? 'null' }];
}

// The ledger covers the note text. A matching quote does not confirm every
// claim, authorize the steps or establish that a past outcome still holds.
function textEvidence(entry, record) {
  if (!record) return undefined;
  if (!matchesRecord(record, { ...entry.frontmatter, body: entry.body })) return 'edited-since-check';
  return record.source === 'user-explicit' ? 'user-confirmed' : 'user-quote-found';
}

// The store also returns camelCase copies of the session IDs in frontmatter.
// Keep provenance once, after the decision and text, without changing execute().
function renderRead(args, value) {
  if (!value?.ok || !value.frontmatter) return renderValue(args, value);
  const { sourceSession, evidenceSessions, frontmatter, body, ...summary } = value;
  return renderValue(args, { ...summary, body, frontmatter });
}

/**
 * Check a write's citations against the calling session. `userHeld` is true when
 * at least one quote the user actually wrote holds: that is what marks a note
 * current and verified.
 */
async function citedBy(runtime, exec, citations) {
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

function quoteMismatch(cited, claims, file) {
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

function recordedBody(body) {
  return stripVerification(currentBody(body)).trim();
}

/** Extraction records what the user said: every command, file and value in its use fields needs their words. */
function extractionUseProblem(input, cited) {
  if (!input.use || typeof input.use !== 'object') return '';
  const analysis = analyzeClaimSupport({ afterUse: input.use, quotes: cited?.userQuotes ?? [] });
  return analysis.unsupportedClaims.length ? `Cite the user's words for each use value: ${analysis.unsupportedClaims.join('; ')}` : '';
}

function extractionSaveProblem(input, cited) {
  const useProblem = extractionUseProblem(input, cited);
  if (useProblem) return useProblem;
  if (typeof input.content !== 'string' || !cited?.userQuotes?.length) return '';
  const analysis = analyzeClaimSupport({ before: '', after: input.content, quotes: cited.userQuotes });
  if (analysis.unsupportedClaims.length === 0) return '';
  return `Cite a user statement supporting the saved values: ${analysis.unsupportedClaims.join('; ')}`;
}

function extractionCorrectionProblem(existing, input, cited) {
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

/** Resolve the calling agent's project context, or a structured error. */
async function projectFor(runtime, exec) {
  const agent = exec?.agent;
  if (!agent || typeof agent.id !== 'string' || agent.id === '') {
    return { error: { ok: false, error: 'no-agent', message: 'memory tools require a live agent context' } };
  }
  let projectContext;
  try {
    projectContext = await runtime.forAgent(agent);
  } catch (error) {
    return { error: toolError(error) };
  }
  if (!projectContext || !projectContext.store || !projectContext.paths) {
    return {
      error: {
        ok: false,
        error: 'no-project',
        message: "could not resolve this project's memory directory",
      },
    };
  }
  return { agent, projectContext };
}

/** The user layer as a project-shaped context (its own store and paths), or undefined. */
async function userLayer(runtime, projectContext) {
  const user = await runtime.userContext?.(projectContext);
  return user ? { ...projectContext, ...user } : undefined;
}

async function sessionIsolated(runtime, projectContext, exec) {
  await projectContext.state?.read?.().catch(() => {});
  const sessionId = sessionIdOf(exec);
  const flags = sessionId ? runtime.sessionFlags?.(projectContext, sessionId) : null;
  if (flags?.flagsUnavailable === true) {
    return {
      ok: false,
      error: 'session-flags-unavailable',
      message: 'Session privacy settings cannot be read right now; memory tools are paused until the flags file can be read.',
    };
  }
  if (flags?.isolate === true) {
    return {
      ok: false,
      error: 'session-isolated',
      message: 'This session is isolated from memory; read and write memory tools are disabled. Run /memory session isolate off to re-enable.',
    };
  }
  return null;
}

/** Learn off: this conversation puts nothing into memory, so a write is refused rather than saved as a withdrawn note. */
function learningOff(runtime, projectContext, exec) {
  const sessionId = sessionIdOf(exec);
  if (!sessionId || runtime.sessionFlags?.(projectContext, sessionId)?.learn !== false) return null;
  return { ok: false, error: 'learn-off', message: 'learning is off for this conversation, so nothing is saved; run `/memory session learn on` first' };
}

function scopeNoticeFields(label, target) {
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

/**
 * Find a note by file name: the project store first, then the user store.
 * @returns {Promise<{ctx:object, label:'project'|'user', entry:object}>}
 */
async function locate(runtime, projectContext, file) {
  const user = await userLayer(runtime, projectContext);
  const raw = typeof file === 'string' ? file.trim() : '';
  if (raw.startsWith('user/') && user) {
    const name = raw.slice('user/'.length);
    return { ctx: user, label: 'user', entry: await user.store.readEntry(name) };
  }
  const bare = raw.startsWith('project/') ? raw.slice('project/'.length) : raw;
  let missing;
  for (const [label, ctx] of [['project', projectContext], ...(user && !raw.startsWith('project/') ? [['user', user]] : [])]) {
    try {
      return { ctx, label, entry: await ctx.store.readEntry(bare) };
    } catch (error) {
      if (error?.code !== 'NOT_FOUND') throw error;
      missing ??= error;
    }
  }
  throw missing;
}

/** A write receipt that also warns (never blocks) about sources that do not resolve or were not saved. */
async function withSourceWarnings(result, root, sources, dropped = []) {
  const check = await checkSources(root, sources);
  const warnings = [
    ...check.broken.map((item) => `source ${item.source}: ${item.status}`),
    ...dropped.map((item) => `source ${item.source} not saved (${item.status}): sources are workspace files; link another note with [[its-name]] in the body`),
  ];
  if (warnings.length === 0) return result;
  return { ...result, warnings: [...(result.warnings ?? []), ...warnings] };
}

/** `sources` parameter: the rules live here, on the parameter, not in the tool description. */
const sourcesSchema = (description) => ({ type: 'array', items: { type: 'string' }, description });

/** Notify the prompt cache owner after a memory write. */
function invalidate(runtime, agent) {
  try {
    runtime.invalidateInjection(agent.id);
  } catch (error) {
    warn('invalidateInjection', error);
  }
}

function subagentReadonly(runtime, exec) {
  if (runtime.canWriteMemory(exec?.agent)) return null;
  return {
    ok: false,
    error: 'subagent-readonly',
    message: 'this subagent session is read-only under the current subagentMemory policy',
  };
}

/**
 * Register the four model-facing `memory_*` tools on the plugin context.
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
 * @param {object} runtime `MemoryRuntime` from `src/runtime.js`.
 * @returns {() => void} disposer removing every tool registration.
 */
export function registerTools(ctx, runtime) {
  const foregroundReads = new Map();
  const readsFor = (exec) => exec?.memoryReadHashes ?? foregroundReads;
  const readHashKey = (exec, project, file) => JSON.stringify([
    exec?.internal === true, sessionIdOf(exec), project.paths?.projectDir, file,
  ]);
  // Dynamic view over `runtime.config` (a getter): Web/CLI toggles apply
  // immediately without re-registering the tools.
  const config = new Proxy({}, {
    get(_target, key) {
      const current = runtime?.config ?? {};
      return typeof key === 'string' ? current[key] : undefined;
    },
    has(_target, key) {
      const current = runtime?.config ?? {};
      return typeof key === 'string' && key in current;
    },
    ownKeys() {
      return Object.keys(runtime?.config ?? {});
    },
    getOwnPropertyDescriptor(_target, key) {
      const current = runtime?.config ?? {};
      if (typeof key !== 'string' || !(key in current)) return undefined;
      return { configurable: true, enumerable: true, value: current[key] };
    },
  });
  const tools = ctx.get('tools');
  if (!tools) {
    warn('tools service', new Error('the tools service is unavailable; memory tools are not registered'));
    return () => {};
  }

  /** @type {Array<() => void>} */
  const disposers = [];
  /** Registered definitions, shared with auto-extract. */
  const definitions = new Map();
  if (runtime && typeof runtime === 'object') runtime.memoryTools = definitions;
  const register = (definition) => {
    definitions.set(definition.name, definition);
    try {
      const dispose = tools.register(definition);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      warn(`register ${definition.name}`, error);
    }
  };

  // ------------------------------------------------------------------ save --
  register({
    name: 'memory_save',
    description:
      'Save a new durable fact with its evidence. Skip routine successes, secrets and repo facts.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'kebab-case, no extension.' },
        type: {
          type: 'string',
          enum: ['user', 'feedback', 'project', 'reference'],
        },
        description: { type: 'string', description: 'One-line index summary.' },
        content: { type: 'string', description: 'Markdown details.' },
        sources: sourcesSchema('Repo-relative paths or path#symbol to track (max 10).'),
        use: USE_SCHEMA,
        historical: { type: 'boolean' },
        citations: CITATIONS_SCHEMA,
      },
      required: ['name', 'content'],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec) {
      const input = argsOf(args);
      if (!autoMemoryOn(config)) return autoMemoryDisabled(config);
      const blocked = subagentReadonly(runtime, exec);
      if (blocked) return blocked;
      if (typeof input.name !== 'string' || input.name.trim() === '') {
        return { ok: false, error: 'INVALID_NAME', message: 'name must be a non-empty string' };
      }
      if (typeof input.content !== 'string') {
        return { ok: false, error: 'INVALID_ARGUMENT', message: 'content must be a string' };
      }
      const resolved = await projectFor(runtime, exec);
      if (resolved.error) return resolved.error;
      const isolated = await sessionIsolated(runtime, resolved.projectContext, exec);
      if (isolated) return isolated;
      const learnOff = learningOff(runtime, resolved.projectContext, exec);
      if (learnOff) return learnOff;
      let projectContext = resolved.projectContext;
      const sourceRoot = projectContext.paths?.workspaceRoot || projectContext.paths?.projectRoot || '';
      const projectRoot = projectContext.paths?.projectRoot ?? '';
      // The project this save runs in, recorded on a note that goes to the shared layer.
      const originRoot = projectContext.paths?.canonicalRoot ?? projectRoot;
      let scope = 'project';
      let label = 'project';
      let type;
      try {
        type = normalizeType(input.type);
      } catch (error) {
        return toolError(error);
      }
      const source = sourceOf(exec, 'memory_save');
      const candidate = policyCandidate({
        name: input.name,
        type,
        description: input.description,
        content: input.content,
      });
      try {
        const { sources, dropped: droppedSources } = await dropUnresolvedSources(sourceRoot, normalizeSources(input.sources));
        // Type user notes belong to the person, not the project: they go to the shared layer.
        // A note anchored to repo files (`sources`) is project-specific by definition, so it stays here.
        let keptInProject = false;
        if (type === 'user') {
          if ((normalizeSources(input.sources) ?? []).length > 0) {
            keptInProject = true;
          } else {
            const user = await userLayer(runtime, projectContext);
            if (user) {
              projectContext = user;
              label = 'user';
            }
          }
        }
        const cited = await citedBy(runtime, exec, input.citations);
        if (exec?.extractionEvidence) {
          const problem = extractionSaveProblem(input, cited);
          if (problem) return { ok: false, error: 'CORRECTION_EVIDENCE', message: problem };
        }
        const claimCheck = cited.userHeld
          ? analyzeClaimSupport({ before: '', after: input.content, quotes: cited.userQuotes })
          : { unsupportedClaims: [] };
        if (claimCheck.unsupportedClaims.length > 0) return quoteMismatch(cited, claimCheck.unsupportedClaims);
        // A near-duplicate is reported, not refused: the model decides whether to merge.
        const allowEntry = await memorySourcePolicy(runtime, resolved.projectContext);
        const advisory = await writeAdvisory(projectContext.store, scope, candidate, config, allowEntry);
        // Words the user wrote make this the current value only when the claim matches the quote.
        const historical = cited.singleUse || Boolean(exec?.extractionEvidence) && input.historical === true
          && cited.userQuotes.some(({ quote }) => /\b(?:old|former|previous|historical|retired)\b|旧(?:版|的|约定|规程)|历史|已废弃/u.test(quote.toLowerCase()));
        const writeContent = input.content;
        const hiding = input.historical === true ? statusHidingPage(undefined, 'historical') : '';
        if (hiding && !historical) return { ok: false, error: 'STATUS_HIDES_PAGE', message: statusHidingMessage(hiding, false) };
        // The user's own words make this the current value; an old value the user asked to keep is historical.
        const lifecycle = historical ? { status: 'historical' } : cited.userHeld ? {} : undefined;
        const sourceVersions = await captureSourceVersions(sourceRoot, sources);
        const save = () => projectContext.store.saveEntry({
          scope,
          name: input.name,
          createOnly: true,
          type,
          description: input.description,
          content: writeContent,
          source,
          sources,
          sourceVersions,
          use: input.use,
          lifecycle,
          // A shared note records the project it came from; the project's own notes need no origin.
          ...(label === 'user' && originRoot ? { originProject: originRoot } : {}),
        });
        const result = exec?.extractionEvidence ? await projectContext.store.withWriteTransaction(async () => {
          const citedFiles = runtime.memoryWritesFor?.(sessionIdOf(exec), label, cited.userQuotes.map(({ seq }) => seq)) ?? [];
          const savedFiles = (exec.savedRefs ?? []).filter((ref) => ref.startsWith(`${label}/`)).map((ref) => ref.slice(label.length + 1));
          const candidates = new Set([...citedFiles, ...savedFiles, ...(advisory.candidates ?? []).map(({ file }) => file)]);
          for (const file of candidates) {
            const note = await projectContext.store.readEntry(file, scope).catch(() => undefined);
            if (note?.frontmatter.type === type && await allowEntry(note) && isCurrentPage(note) === !historical
              && recordedBody(note.body) === recordedBody(writeContent)) {
              return { ok: true, unchanged: true, written: false, file: note.file, scope: label };
            }
          }
          return save();
        }) : await save();
        if (result.written === false) return result;
        invalidate(runtime, resolved.agent);
        let verification = 'not-applicable';
        if (typeof result?.file === 'string' && result.file !== '') {
          if (cited.userHeld && !historical) {
            verification = await recordExplicitVerification({
              store: projectContext.store,
              scope,
              file: result.file,
              entry: result,
            });
          }
        }
        if (typeof result?.file === 'string' && result.file !== '') {
          runtime.noteMemoryWrite?.(sessionIdOf(exec), Date.now(), {
            file: result.file, scope: label, seqs: cited.userQuotes.map(({ seq }) => seq),
          });
        }
        return {
          ...(await withSourceWarnings(result, sourceRoot, sources, droppedSources)),
          written: true,
          ...scopeNoticeFields(label, projectContext),
          ...(label === 'user' ? {
            scopeNotice: `Saved to the shared user layer: this note is injected into every project on this machine (shared across all projects), recorded as coming from ${originRoot || 'this project'}. Directory: ${projectContext.paths?.memoryDir ?? ''}`,
          } : {}),
          ...(keptInProject ? {
            scopeNotice: 'Kept in this project, not the shared user layer: a note with sources is project-specific.',
          } : {}),
          verification,
          ...cited.fields,
          ...advisory,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  });

  // ---------------------------------------------------------------- update --
  register({
    name: 'memory_update',
    description:
      'Edit a lasting change or delete a note (recoverable). Read before replacing the body. Skip run logs.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        name: { type: 'string', description: 'Renames file and index.' },
        content: { type: 'string', description: 'New body, or the replacement for old_text; omit to keep.' },
        old_text: { type: 'string', description: 'Exact passage to replace; kept in History.' },
        why: { type: 'string', description: 'For procedure appends, state the lasting change or requested record.' },
        description: { type: 'string', description: 'New index summary.' },
        sources: sourcesSchema('Replaces sources; same rules.'),
        use: { ...USE_SCHEMA, description: 'Replaces all use fields. Preserve unaffected fields.' },
        // No description: the tool schemas have a 4200 character budget, and memory_read and recall say when to use it.
        recheckSources: { type: 'boolean' },
        expectedHash: { type: 'string', description: 'Hash from memory_read.' },
        superseded_by: { type: 'string' },
        delete: { type: 'boolean', description: 'Remove this memory.' },
        citations: CITATIONS_SCHEMA,
      },
      required: ['file'],
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec) {
      const input = argsOf(args);
      if (!autoMemoryOn(config)) return autoMemoryDisabled(config);
      const blocked = subagentReadonly(runtime, exec);
      if (blocked) return blocked;
      if (typeof input.file !== 'string' || input.file.trim() === '') {
        return { ok: false, error: 'INVALID_NAME', message: 'file must be a memory file name' };
      }
      const resolved = await projectFor(runtime, exec);
      if (resolved.error) return resolved.error;
      const isolated = await sessionIsolated(runtime, resolved.projectContext, exec);
      if (isolated) return isolated;
      const learnOff = learningOff(runtime, resolved.projectContext, exec);
      if (learnOff) return learnOff;
      let projectContext = resolved.projectContext;
      const projectRoot = projectContext.paths?.workspaceRoot || projectContext.paths?.projectRoot || '';
      let scope = 'project';
      let label = 'project';
      const source = sourceOf(exec, 'memory_update');
      try {
        const requestedSources = normalizeSources(input.sources);
        let existing = null;
        try {
          // Project store first, then the user store.
          ({ ctx: projectContext, label, entry: existing } = await locate(runtime, projectContext, input.file));
        } catch {
          existing = null;
        }
        if (!existing) return { ok: false, error: 'NOT_FOUND', message: `memory file not found: ${input.file}` };
        const allowEntry = await memorySourcePolicy(runtime, resolved.projectContext);
        if (!await allowEntry(existing)) return { ok: false, error: 'SOURCE_WITHDRAWN', message: 'The note has a withdrawn or unavailable source.' };
        if (label === 'user' && Array.isArray(requestedSources) && requestedSources.length > 0) {
          return {
            ok: false,
            error: 'INVALID_SOURCES',
            message: 'Shared user notes cannot carry repo-relative sources; save project code references as a project note.',
          };
        }
        const { sources, dropped: droppedSources } = await dropUnresolvedSources(projectRoot, requestedSources, existing.frontmatter?.sources ?? []);
        if (existing.frontmatter?.type === WIKI_TYPE) return { ok: false, error: 'WIKI_READONLY', message: WIKI_READONLY_MESSAGE };
        const batch = exec?.extractionEvidence && Array.isArray(input.edits) && input.edits.length > 0;
        if (exec?.extractionEvidence && memoryStatusOf(existing) === 'historical') {
          return { ok: false, error: 'HISTORICAL_NOTE', message: 'Preserve this historical note. Save the user’s current decision in a separate note.' };
        }
        const currentHash = memoryHash(existing.raw);
        const seenHash = readsFor(exec).get(readHashKey(exec, projectContext, existing.file));
        const wantedHash = typeof input.expectedHash === 'string' && input.expectedHash !== '' ? input.expectedHash : seenHash;
        if (!wantedHash && input.delete !== true && (batch || typeof input.content === 'string')) {
          return { ok: false, error: 'READ_REQUIRED', message: 'Read this memory before replacing its body.' };
        }
        if (wantedHash && wantedHash !== currentHash) {
          return {
            ok: false,
            error: 'STALE',
            message: 'the file changed since you read it; read it again and merge your change',
            file: input.file,
            expectedHash: wantedHash,
            currentHash,
          };
        }
        if (input.delete === true) {
          await projectContext.store.withWriteTransaction(async () => {
            const cited = await assertWikiDeletes(projectContext.store, [existing.file]);
            await projectContext.store.trashEntry(existing.file, { scope, reason: 'memory_update delete', expectedHash: memoryHash(existing.raw) });
            if (label === 'project') {
              await projectContext.state?.clearWikiCorrection?.(existing.file, { cited: cited.has(existing.file) }).catch(() => {});
            }
          });
          await removeVerification(projectContext.store, scope, existing.file).catch(() => {});
          invalidate(runtime, resolved.agent);
          runtime.invalidateAllInjections?.('memory-delete');
          if (exec?.internal !== true) runtime.noteMemoryWrite?.(sessionIdOf(exec), Date.now());
          return { ok: true, deleted: true, file: input.file, scope: label };
        }
        // Echoing a read is not a refresh. Even with identical text, citations,
        // source checks or other metadata changes still need the normal write path.
        if (typeof input.content === 'string' && !exec?.extractionEvidence
          && Object.keys(input).every(key => ['file', 'content', 'expectedHash', 'description', 'why'].includes(key))
          && (input.description === undefined || input.description === existing.frontmatter.description)
          && input.content === currentBody(existing.body)) {
          return { ok: true, written: false, unchanged: true, file: existing.file, scope: label };
        }
        // One passage of the body: the replaced text stays in History.
        let edited = null;
        const cited = await citedBy(runtime, exec, input.citations);
        if (cited.singleUse) return { ok: false, error: 'SINGLE_USE', message: 'Keep a one-time override local to its task.' };
        const appliedEdits = [];
        const heldEdits = [];
        if (batch) {
          let body = existing.body;
          for (const [index, edit] of input.edits.entries()) {
            const old = edit?.old_text;
            const content = edit?.content;
            const problem = typeof old !== 'string' || !old.trim() || typeof content !== 'string' || !content.trim()
              ? 'Each edit needs a nonempty old_text and content.' : extractionCorrectionProblem(existing, edit, cited);
            const original = problem ? null : replacePassage(existing.body, old, content);
            const replacement = original?.body ? replacePassage(body, old, content) : original;
            if (problem || replacement?.error) {
              heldEdits.push({ index, reason: problem || 'old_text must match one independent passage from memory_read.' });
            } else if (replacement?.body) {
              body = replacement.body;
              appliedEdits.push(edit);
            }
          }
          if (appliedEdits.length === 0) return { ok: heldEdits.length === 0, written: false,
            file: existing.file, ...(heldEdits.length > 0 ? { error: 'CORRECTION_EVIDENCE', heldEdits } : { unchanged: true }) };
          edited = { body };
        } else if (typeof input.old_text === 'string' && input.old_text !== '') {
          if (typeof input.content !== 'string') {
            return { ok: false, error: 'INVALID_ARGUMENT', message: 'old_text needs content: the text that replaces it' };
          }
          edited = replacePassage(existing.body, input.old_text, input.content);
          if (edited.error) {
            return {
              ok: false,
              error: edited.error === 'ambiguous' ? 'OLD_TEXT_AMBIGUOUS' : 'OLD_TEXT_NOT_FOUND',
              message: edited.error === 'ambiguous'
                ? 'old_text matches more than one passage; quote a longer, unique passage'
                : 'old_text is not in the current body; copy it exactly from memory_read',
            };
          }
          if (edited.unchanged) return { ok: true, written: false, unchanged: true, file: existing.file, scope: label };
        }
        const newBody = edited ? edited.body : input.content;
        // A new paragraph at the end of an otherwise unchanged procedure can
        // be a run log. Let the writer identify the durable change. Compare the
        // resulting page so whole-body and old_text edits behave the same.
        if (existing.frontmatter.kind === 'procedure' && typeof newBody === 'string'
          && !exec?.internal && !exec?.extractionEvidence && !cited.userHeld && input.use === undefined
          && !(typeof input.why === 'string' && input.why.trim())) {
          const before = stripObservedEvidence(currentBody(existing.body));
          const after = stripObservedEvidence(currentBody(newBody));
          if (before && after.startsWith(before + '\n')) {
            return { ok: false, written: false, error: 'PROCEDURE_APPEND', file: existing.file,
              message: 'Leave routine runs in session history. Only retry for a lasting change or requested record. Explain the change in "why" or cite the user instruction.' };
          }
        }
        // A partially applied proposal must not leave superseded values in the index summary.
        // Edits that only add text (the replacement keeps old_text) leave the summary as it was.
        const onlyAdds = appliedEdits.every(({ old_text: old, content }) => content.includes(old.trim()));
        const description = batch && (heldEdits.length > 0 || (!input.description && !onlyAdds))
          ? appliedEdits.map(({ content }) => content).join(' ').replace(/\s+/gu, ' ').trim().slice(0, 240)
          : input.description;
        const candidate = policyCandidate({
          name: typeof input.name === 'string' && input.name.trim() !== '' ? input.name : existing?.frontmatter?.name,
          type: existing?.frontmatter?.type,
          description:
            description === undefined ? existing?.frontmatter?.description : description,
          content: newBody === undefined ? existing?.body : newBody,
        });
        if (exec?.extractionEvidence && !batch) {
          const problem = extractionCorrectionProblem(existing, input, cited);
          if (problem) return { ok: false, error: 'CORRECTION_EVIDENCE', message: problem, existingFile: existing.file };
        }
        const claimCheck = cited.userHeld && typeof newBody === 'string'
          ? analyzeClaimSupport({ before: existing.body, after: newBody, quotes: cited.userQuotes })
          : { unsupportedClaims: [] };
        if (claimCheck.unsupportedClaims.length > 0) return quoteMismatch(cited, claimCheck.unsupportedClaims, existing.file);
        // v21: a whole-body replace on the user's own words keeps the previous
        // current value as one `Superseded: ... (until ...)` history line.
        const correction =
          cited.userHeld && !edited && typeof input.content === 'string'
            ? composeCorrection({ existingBody: existing.body, content: input.content, source })
            : null;
        const composed = edited ? edited.body
          : (correction?.changed ? correction.content : carriedHistory(existing.body, input.content));
        const writeContent = composed;
        // The user's own words put the new value in force, whatever the page was before.
        let lifecycle = cited.userHeld && typeof composed === 'string' ? {} : undefined;
        // The user says another note replaces this one: this one stays readable, marked superseded.
        const replacedBy = typeof input.superseded_by === 'string' ? input.superseded_by.trim() : '';
        if (replacedBy) {
          const successor = cited.userHeld && replacedBy !== existing.file
            ? await projectContext.store.readEntry(replacedBy, scope).catch(() => null) : null;
          if (!successor || !isCurrentPage(successor) || !await allowEntry(successor)) {
            return { ok: false, error: 'CORRECTION_EVIDENCE', file: existing.file,
              message: 'superseded_by needs the user\'s own words in citations and another current note of the same layer.' };
          }
          lifecycle = { status: 'superseded', superseded_by: successor.file };
        }
        const advisory = await writeAdvisory(projectContext.store, scope, candidate, config, allowEntry, existing.file);
        // A cited new summary or name changes the page fingerprint without
        // restating the body: keep the page's record only if it already had one.
        const keepsVerification = cited.userHeld && typeof input.content !== 'string'
          && (await wasVerified(projectContext.store, scope, existing));
        let result;
        let renameResult = null;
        const wantsRename =
          typeof input.name === 'string' &&
          normalizeName(input.name) !== '' &&
          normalizeName(input.name) !== normalizeName(existing?.frontmatter?.name);
        let sourceVersions = await captureSourceVersions(projectRoot, sources, existing.frontmatter);
        if (input.recheckSources === true) {
          // The model says it verified the note against the files: record what they are now.
          // Checked before any write, so a missing source leaves the note untouched.
          const current = sources ?? existing.frontmatter?.sources ?? [];
          if (current.length === 0) {
            return { ok: false, error: 'NO_SOURCES', message: 'This note has no sources to recheck.', file: existing.file };
          }
          const check = await checkSources(projectRoot, current);
          const issues = sourcesNeedingReview(check);
          if (issues.length > 0) {
            return {
              ok: false,
              error: 'SOURCE_UNAVAILABLE',
              message: 'Every source must be available to confirm its current version: '
                + issues.map((item) => `${item.source} (${item.status})`).join(', '),
              file: existing.file,
            };
          }
          sourceVersions = encodeSourceVersions(check.items);
        }
        if (wantsRename) {
          // Rename + body/description are one store operation: validation runs
          // before any file is touched, so a rejected update cannot leave a
          // renamed file with stale content.
          renameResult = await projectContext.store.renameEntry(existing.file, input.name, {
            scope,
            source,
            expectedHash: memoryHash(existing.raw),
            content: writeContent,
            description,
            sources,
            sourceVersions,
            use: input.use,
            lifecycle,
            beforeRelink: label === 'project' ? (oldFile, newFile) => projectContext.state?.carryWikiCorrection?.(oldFile, newFile) : undefined,
          });
          if (renameResult.oldFile) {
            await removeVerification(projectContext.store, scope, renameResult.oldFile).catch(() => {});
            runtime.invalidateAllInjections?.('memory-rename');
          }
          result = renameResult;
        } else {
          result = await projectContext.store.updateEntry(existing.file, {
            scope,
            content: writeContent,
            description,
            source,
            sources,
            sourceVersions,
            use: input.use,
            lifecycle,
            expectedHash: memoryHash(existing.raw),
          });
        }
        // Other open sessions may carry this exact version as a pinned fact.
        if (runtime.invalidateAllInjections) runtime.invalidateAllInjections('memory-update');
        else invalidate(runtime, resolved.agent);
        let verification = 'not-applicable';
        if (typeof result?.file === 'string' && result.file !== '') {
          if (cited.userHeld && (typeof newBody === 'string' || keepsVerification)) {
            verification = await recordExplicitVerification({
              store: projectContext.store,
              scope,
              file: result.file,
              entry: result,
            });
          }
        }
        if (typeof result?.file === 'string' && result.file !== '' && exec?.internal !== true) {
          runtime.noteMemoryWrite?.(sessionIdOf(exec), Date.now(), {
            file: result.file, scope: label, seqs: cited.userQuotes.map(({ seq }) => seq),
          });
        }
        // The user's own correction is in force now; `/memory undo` puts it back.
        let correctionNotice = '';
        if (cited.userHeld && label === 'project' && typeof result?.file === 'string' && result.file !== ''
          && (replacedBy || (typeof writeContent === 'string' && currentBody(writeContent) !== currentBody(existing.body)))) {
          try {
            const after = await projectContext.store.readEntry(result.file, scope);
            await projectContext.state?.noteUserCorrection?.([{ file: result.file, hash: memoryHash(after.raw) }]);
            correctionNotice = `Updated ${result.file} per your correction${replacedBy ? ` (superseded by ${replacedBy})` : ''}; /memory undo reverts it.`;
          } catch (error) {
            warn('noteUserCorrection', error);
          }
        }
        // A changed body in a live session is a correction the next Dream should look at.
        if (label === 'project' && typeof result?.file === 'string' && result.file !== '' && !isDelegated(exec?.agent)
          && typeof writeContent === 'string' && currentBody(writeContent) !== currentBody(existing.body)) {
          try {
            await projectContext.state?.noteCorrected?.(result.file, { confirmed: cited.userHeld });
            if (cited.userHeld) runtime.invalidateAllInjections?.('memory-correction');
          } catch (error) {
            warn('noteCorrected', error);
          }
        }
        return {
          ...(await withSourceWarnings({ ...(renameResult ?? {}), ...result }, projectRoot, sources ?? existing.frontmatter?.sources, droppedSources)),
          ...advisory,
          written: true,
          ...(correctionNotice ? { notice: correctionNotice } : {}),
          ...(batch ? { appliedEdits, heldEdits } : {}),
          ...scopeNoticeFields(label, projectContext),
          verification,
          ...cited.fields,
          ...(correction?.changed
            ? {
                correction: {
                  superseded: correction.superseded,
                  until: correction.until,
                  source: correction.source,
                },
              }
            : {}),
        };
      } catch (error) {
        return toolError(error);
      }
    },
  });

  // ------------------------------------------------------- eval-only dream --
  // Registers only for the offline evaluation profile (config.evalMode). It is
  // NOT part of the four model-facing tools and is absent in normal profiles.
  if (runtime?.config?.evalMode === true) {
    register({
      name: 'memory_eval_dream',
      description:
        'Evaluation harness only: run one Dream consolidation pass now (force, manual). Returns the run summary.',
      parameters: {
        type: 'object',
        properties: {
          dryRun: { type: 'boolean', description: 'Only produce the plan; do not apply.' },
          apply: { type: 'boolean', description: 'Apply the proposed batch in an evaluation workspace.' },
          sessions: { type: 'boolean', description: 'Read recent session transcripts (default false = pure consolidation).' },
          focus: { type: 'string', description: 'Optional topic to prioritize in this run.' },
        },
        additionalProperties: false,
      },
      output: { schema: OUTPUT_SCHEMA, render: renderValue },
      async execute(args, exec) {
        const input = argsOf(args);
        const agent = exec?.agent;
        const projectContext = agent ? await runtime.forAgent(agent) : undefined;
        if (!projectContext) return { ok: false, error: 'no-project' };
        try {
          const result = await runtime.dream({
            agent,
            pctx: projectContext,
            force: true,
            dryRun: input?.dryRun === true,
            trigger: 'manual',
            reason: 'eval',
            focus: typeof input?.focus === 'string' ? input.focus.slice(0, 2_000) : '',
            // C group defaults to pure consolidation; transcript scenarios opt in
            // so the gather/watermark path is evaluated too.
            noSessions: input?.sessions !== true,
          });
          const switched = input?.apply === true && input?.dryRun !== true && result?.ok !== false && result?.ready === true
            ? await runtime.switchDream({ agent, pctx: projectContext, runId: result.runId })
            : null;
          const applied = result?.applied === true || (switched?.ok === true && switched.discarded !== true);
          const error = result?.error || (switched && !applied ? switched.error || 'switch-failed' : '');
          // Keep the result JSON-lossless and small: the tool layer rejects
          // nested plans/signals it cannot serialize losslessly.
          return {
            ok: result?.ok !== false && !error,
            ran: result?.ran === true,
            ready: result?.ready === true,
            runId: result?.runId ?? '',
            ...(error ? { error } : {}),
            applied,
            skipped: result?.skipped === true,
            skipReason: typeof result?.skipReason === 'string' ? result.skipReason : '',
            ops: Number(result?.ops ?? 0) || 0,
            filesTouched: result?.files?.length ?? 0,
            counts: result?.counts ?? { added: 0, changed: 0, removed: 0 },
            summary: typeof result?.summary === 'string' ? result.summary : '',
            path: typeof result?.path === 'string' ? result.path : '',
            dryRun: input?.dryRun === true,
            sessionsOffered: Number(result?.sessionsOffered) || 0,
            sessionsRead: Number(result?.sessionsRead) || 0,
            sessionsPartial: Number(result?.sessionsPartial) || 0,
            sessionsReviewed: Number(result?.sessionsReviewed ?? 0) || 0,
          };
        } catch (error) {
          return { ok: false, error: String(error?.code ?? 'dream-failed'), message: String(error?.message ?? error) };
        }
      },
    });
  }

  // ------------------------------------------------------------------ read --
  register({
    name: 'memory_read',
    description:
      'Read a note or event. Respect scope and source warnings.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Note.md or session#seq.' },
        nearby: { type: 'boolean' },
        context: { type: 'string', description: 'Target environment from the task only.' },
      },
      required: ['file'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderRead },
    async execute(args, exec) {
      const input = argsOf(args);
      if (config.enabled === false) return autoMemoryDisabled(config);
      if (typeof input.file !== 'string' || input.file.trim() === '') {
        return { ok: false, error: 'INVALID_NAME', message: 'file must be a memory file name' };
      }
      const resolved = await projectFor(runtime, exec);
      if (resolved.error) return resolved.error;
      const isolated = await sessionIsolated(runtime, resolved.projectContext, exec);
      if (isolated) return isolated;
      try {
        if (input.file.includes('#')) {
          const evidence = await lookupToolEvidence({ ctx: runtime.ctx, pctx: resolved.projectContext, config: runtime.config,
            sessionId: sessionIdOf(exec), text: '', force: true, reference: input.file, nearby: input.nearby === true, maxChars: 6000,
            readFlags: () => runtime.readEvidenceFlags?.(resolved.projectContext) });
          if (!evidence) return { ok: false, error: 'EVIDENCE_UNAVAILABLE' };
          const nowIsolated = await sessionIsolated(runtime, resolved.projectContext, exec);
          return nowIsolated ?? { ok: true, evidence };
        }
        // Project store first, then the user store.
        const { ctx: layer, label, entry } = await locate(runtime, resolved.projectContext, input.file);
        const allowEntry = await memorySourcePolicy(runtime, resolved.projectContext);
        if (!await allowEntry(entry)) return { ok: false, error: 'SOURCE_WITHDRAWN', message: 'The note has a withdrawn or unavailable source.' };
        const hashes = readsFor(exec);
        const key = readHashKey(exec, layer, entry.file);
        hashes.delete(key);
        hashes.set(key, memoryHash(entry.raw));
        if (hashes.size > 4096) hashes.delete(hashes.keys().next().value);
        // v23: one read is one read. The counters share a single best-effort
        // block and never hold the reply: the model already has the body.
        if (!(exec?.internal && exec.prefetch)) {
          Promise.resolve()
            .then(async () => {
              await recordRead(layer.paths, entry.file, sessionIdOf(exec));
            })
            .catch((error) => warn('read metrics', error));
        }
        // `raw` is the whole file, History included; returning it would hand the
        // model the superseded values that `body` leaves out.
        const { raw, ...visible } = entry;
        const snapshot = visibleFeedback(layer.state?.snapshot?.());
        const corrections = snapshot.wikiCorrections;
        const corrected = wikiCorrectionSources(entry.frontmatter.cited, corrections);
        const modifiedCited = entry.frontmatter.cited_versions
          ? await layer.store.wikiModifiedSources(entry.frontmatter.cited, entry.frontmatter.cited_versions, undefined, entry.frontmatter.cited_quotes)
          : [];
        const { files: check, wiki: held, needsReview } = await layer.store.checkEntrySources(entry.frontmatter, {
          sourceRoot: resolved.projectContext.paths?.workspaceRoot || resolved.projectContext.paths?.projectRoot,
          wikiCorrections: corrections ?? {},
        });
        const sourcesNote = brokenNote(check);
        const versions = parseSourceVersions(entry.frontmatter.source_versions);
        const sourcesCheck = check.items.map(item => item.status !== 'ok' ? item : {
          ...item, basis: item.fingerprint && versions[item.source] === item.fingerprint ? 'matches-recorded-version' : 'present-only',
        });
        const record = (await readLedger(layer.store)).entries[entry.file];
        const evidence = textEvidence(entry, record);
        const citedNotes = wikiNoteSources(entry.frontmatter.cited);
        const revisions = new Map();
        const citedRules = new Map();
        for (const file of citedNotes) {
          const source = await layer.store.readEntry(file).catch(() => null);
          if (!source || !isCurrentPage(source) || !await allowEntry(source)) continue;
          revisions.set(file, source.revision);
          citedRules.set(file, memoryUseRules(source.body, source.frontmatter));
        }
        const observedEnvironment = declaredEnvironments(typeof input.context === 'string' ? input.context.slice(0, 4000) : '');
        const applicability = evaluateRecallUse(memoryUseRules(entry.body, entry.frontmatter), {
          observedEnvironment, current: isCurrentPage(entry), sourceChanged: needsReview,
        }, { scope: label, file: entry.file, revision: entry.revision, citedNotes }, snapshot, revisions, citedRules);
        // A reference may contain both independent facts and a scoped example.
        // Preserve the scope on commands. Never relax a known mismatch, a
        // disputed claim, stale evidence, or a recorded confirmation.
        if (!observedEnvironment && entry.frontmatter.type === 'reference' && applicability.verdict === 'verify-first'
          && !applicability.disputed && isolatedProcedureScope(entry) && !record) {
          applicability.verdict = 'reference-only';
          applicability.reason = `Use independently supported facts directly when applicable. The ${entry.frontmatter.env.join('/')} tag appears only in procedure metadata. Replaying that procedure requires a scope match. Treat past lookups as examples and follow the current task's steps and checks.`;
        }
        const outcomes = label === 'project' ? outcomeTotals(snapshot.recallOutcomes?.[entry.file], entry.revision, { observedEnvironment }) : null;
        return {
          ok: true,
          ...visible,
          scope: label,
          applicability,
          ...(evidence ? { textEvidence: evidence } : {}),
          ...(outcomes ? { outcomes } : {}),
          ...(sourcesCheck.length > 0 ? { sourcesCheck, ...(sourcesNote ? { sourcesNote } : {}) } : {}),
          hash: memoryHash(raw),
          // A read answers "what holds now". Old values stay in the file, the
          // changelog and `/memory history` rather than coming back as current.
          body: currentBody(entry.body),
          ...(corrected.length ? { wikiCorrectedSources: corrected } : {}),
          ...(modifiedCited.length ? { wikiModifiedSources: modifiedCited } : {}),
          ...(held ? { wikiNeedsReview: true, wikiReviewNote: 'A cited note or its sources need review. Verify the page against current sources before using it.' } : {}),
          status: memoryStatusOf(entry),
          ...ageOf(entry),
        };
      } catch (error) {
        return toolError(error);
      }
    },
  });

  // ---------------------------------------------------------------- search --
  register({
    name: 'memory_search',
    description:
      'Search ranked hits; memory_read for details.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords.' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference', 'wiki'] },
        history: { type: 'boolean', description: 'User turns and runs.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render: renderValue },
    async execute(args, exec) {
      const input = argsOf(args);
      if (config.enabled === false) return autoMemoryDisabled(config);
      if (typeof input.query !== 'string' || input.query.trim() === '') {
        return { ok: false, error: 'INVALID_ARGUMENT', message: 'query must be a non-empty string' };
      }
      const resolved = await projectFor(runtime, exec);
      if (resolved.error) return resolved.error;
      const isolated = await sessionIsolated(runtime, resolved.projectContext, exec);
      if (isolated) return isolated;
      if (input.history === true) {
        try {
          const found = await lookupToolEvidence({ ctx: runtime.ctx, pctx: resolved.projectContext, config: runtime.config,
            sessionId: sessionIdOf(exec), text: input.query, maxChars: 3600, force: true,
            limit: Number.isInteger(input.limit) && input.limit > 0 ? input.limit : 5,
            readFlags: () => runtime.readEvidenceFlags?.(resolved.projectContext) });
          const nowIsolated = await sessionIsolated(runtime, resolved.projectContext, exec);
          if (nowIsolated) return nowIsolated;
          return found
            ? { ok: true, query: input.query, history: found.text.replace(/<\/?system-reminder>\n?/gu, '').trim() }
            : { ok: true, query: input.query, history: '', hint: 'No match in the checked history. Try another term, command or identifier.' };
        } catch (error) {
          return toolError(error);
        }
      }
      try {
        // Project hits and user-layer hits, merged by score and labelled with their scope.
        const user = await userLayer(runtime, resolved.projectContext);
        const hits = [];
        const allowEntry = await memorySourcePolicy(runtime, resolved.projectContext);
        const sourceRoot = resolved.projectContext.paths?.workspaceRoot || resolved.projectContext.paths?.projectRoot;
        for (const [scope, layer] of [['project', resolved.projectContext], ...(user ? [['user', user]] : [])]) {
          const found = await layer.store.search(input.query, {
            aliases: config.recallMode === 'agent' ? 'cross' : true,
            limit: input.limit, type: input.type, currentOnly: true, wikiCorrections: layer.state?.snapshot?.().wikiCorrections ?? {},
            allowEntry, sourceRoot,
          });
          for (const hit of found) hits.push({ ...hit, scope });
        }
        hits.sort((a, b) => b.score - a.score);
        const compact = config.recallMode === 'agent' && !exec?.internal;
        hits.length = Math.min(hits.length, Number.isInteger(input.limit) && input.limit > 0 ? input.limit : compact ? 5 : 20);
        const items = hits.map((hit) => ({
          file: hit.file,
          ...(user ? { scope: hit.scope } : {}),
          name: hit.name,
          description: hit.description,
          type: hit.type,
          score: hit.score,
          via: hit.via ?? '',
          snippets: compact ? hit.snippets?.slice(0, 1) : hit.snippets,
          ...(hit.sourceCheck ? { sourcesNote: brokenNote(hit.sourceCheck) } : {}),
        }));
        return {
          ok: true,
          query: input.query,
          count: items.length,
          items,
          hint: 'Snippets can omit conditions. Read the source for missing context or conflicting claims.',
        };
      } catch (error) {
        return toolError(error);
      }
    },
  });

  return function dispose() {
    for (const disposeTool of disposers.splice(0)) {
      try {
        disposeTool();
      } catch (error) {
        warn('dispose tool', error);
      }
    }
    if (runtime && runtime.memoryTools === definitions) runtime.memoryTools = undefined;
    definitions.clear();
    foregroundReads.clear();
  };
}

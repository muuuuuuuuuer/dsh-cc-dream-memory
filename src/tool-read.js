import { memorySourcePolicy } from './memory-source-policy.js';
import { currentBody, isCurrentPage, memoryStatusOf, procedureObservations, stripObservedEvidence } from './memory-body.js';
import { recordRead } from './metrics.js';
import { lookupToolEvidence } from './tool-evidence.js';
import { evaluateRecallUse, outcomeTotals, visibleFeedback } from './recall-outcomes.js';
import { wikiCorrectionSources, wikiNoteSources } from './wiki-citations.js';
import { brokenNote, parseSourceVersions } from './sources.js';
import { declaredEnvironments, isolatedProcedureScope, memoryUseRules } from './memory-applicability.js';
import { matchesRecord, readLedger } from './verification-ledger.js';
import { memoryHash } from './memory-version.js';
import { warn } from './log.js';
import {
  OUTPUT_SCHEMA, autoMemoryDisabled, argsOf, toolError, sessionIdOf, renderValue, projectFor,
  userLayer, sessionIsolated, locate,
} from './tool-common.js';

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
  const { sourceSession, evidenceSessions, frontmatter, body, pastObservations, ...summary } = value;
  return renderValue(args, { ...summary, body, frontmatter, pastObservations });
}

export function createReadTool(runtime, config, rememberVersion) {
  return {
    name: 'memory_read',
    description:
      'Read a note or event. Respect scope and source warnings.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Exact Note.md or session#seq. nearby adds context.' },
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
          if (!evidence) return { ok: false, error: 'EVIDENCE_UNAVAILABLE', hint: 'Search history and copy a returned file. Never guess event numbers.' };
          const nowIsolated = await sessionIsolated(runtime, resolved.projectContext, exec);
          return nowIsolated ?? { ok: true, evidence };
        }
        // Project store first, then the user store.
        const file = input.file.trim();
        const { ctx: layer, label, entry } = await locate(runtime, resolved.projectContext, file.endsWith('.md') ? file : file + '.md');
        const allowEntry = await memorySourcePolicy(runtime, resolved.projectContext);
        if (!await allowEntry(entry)) return { ok: false, error: 'SOURCE_WITHDRAWN', message: 'The note has a withdrawn or unavailable source.' };
        rememberVersion(exec, layer, entry.file, memoryHash(entry.raw));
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
        const { files: check, wiki: held, needsReview, modifiedCited } = await layer.store.checkEntrySources(entry.frontmatter, {
          page: entry,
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
        const pastObservations = procedureObservations(entry);
        const body = currentBody(entry.body);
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
          body: pastObservations ? stripObservedEvidence(body) : body,
          ...(pastObservations ? { pastObservations } : {}),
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
  };
}

export function createSearchTool(runtime, config) {
  return {
    name: 'memory_search',
    description:
      'Search ranked hits; memory_read for details.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference', 'wiki'] },
        history: { type: 'boolean', description: 'User turns and runs.' },
        command: { type: 'string' },
        exitCode: { type: 'integer' },
        failed: { type: 'boolean' },
        order: { type: 'string', enum: ['oldest', 'newest'] },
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
      const { command, exitCode, failed, order } = input;
      if ((input.history !== true && [command, exitCode, failed, order].some(v => v !== undefined))
        || (command !== undefined && (typeof command !== 'string' || !command.trim()))
        || (exitCode !== undefined && !Number.isSafeInteger(exitCode))
        || (failed !== undefined && typeof failed !== 'boolean')
        || (order !== undefined && !['oldest', 'newest'].includes(order))) {
        return { ok: false, error: 'INVALID_ARGUMENT', message: 'Invalid history filters. Use history: true.' };
      }
      if (input.history === true) {
        try {
          const found = await lookupToolEvidence({ ctx: runtime.ctx, pctx: resolved.projectContext, config: runtime.config,
            sessionId: sessionIdOf(exec), text: input.query, maxChars: 3600, force: true, filters: { command, exitCode, failed, order },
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
  };
}

import { resolveEffectiveTrust } from './trust.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { workspaceNotes } from './workspace-notes.js';
import { currentBody, isCurrentPage, memoryStatusOf, procedureObservations, stripObservedEvidence } from './memory-body.js';
import { recordRead } from './metrics.js';
import { latestRunFailureForNote, lookupToolEvidence } from './tool-evidence.js';
import { compareSearchHits, validConcepts } from './search-evidence.js';
import {
  REVIEW_LIMIT, needsCatalogCall, needsReviewCall,
  reviewCandidates, reviewCatalog, reviewRoute,
} from './search-review.js';
import { selectCatalog } from './search-passages.js';
import { wikiCorrectionSources, wikiNoteSources } from './wiki-citations.js';
import { evaluateApplicability, declaredEnvironments, isolatedProcedureScope, memoryUseRules } from './memory-applicability.js';
import { brokenNote, parseSourceVersions } from './sources.js';
import { memoryHash } from './memory-version.js';
import { warn } from './log.js';
import {
  OUTPUT_SCHEMA, autoMemoryDisabled, argsOf, toolError, sessionIdOf, renderValue, projectFor,
  userLayer, sessionIsolated, locate,
} from './tool-common.js';

const STALE_AFTER_DAYS = 30;

function ageOf(entry) {
  const modified = Date.parse(entry?.frontmatter?.modified ?? entry?.modified ?? '');
  if (!Number.isFinite(modified)) return {};
  const ageDays = Math.max(0, Math.floor((Date.now() - modified) / (24 * 60 * 60 * 1000)));
  return ageDays >= STALE_AFTER_DAYS
    ? { ageDays, staleness: `Last updated ${ageDays} days ago. Recheck time-sensitive details.` }
    : { ageDays };
}

// The store also returns camelCase copies of the session IDs in frontmatter.
// Keep provenance once, after the decision and text, without changing execute().
function renderRead(args, value) {
  if (!value?.ok || !value.frontmatter) return renderValue(args, value);
  const { sourceSession, evidenceSessions, name, description, frontmatter: meta, body, pastObservations, ...summary } = value;
  // Wiki content versions include scope rules and are incomparable with the
  // whole-file hash used for optimistic edits. Expose the actual review result.
  const { cited_versions, ...frontmatter } = meta;
  if (cited_versions?.length) summary.wikiNeedsReview = !!value.wikiNeedsReview;
  return renderValue(args, { frontmatter, body, ...summary, pastObservations });
}

export function createReadTool(runtime, config, rememberVersion, hasReadVersion) {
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
            sessionId: sessionIdOf(exec), text: '', reference: input.file, nearby: input.nearby === true, maxChars: 6000,
            readFlags: () => runtime.readEvidenceFlags?.(resolved.projectContext) });
          if (!evidence) return { ok: false, error: 'EVIDENCE_UNAVAILABLE', hint: 'This record is unavailable. Use an independent source if known, otherwise report the gap. Never guess event numbers.' };
          const nowIsolated = await sessionIsolated(runtime, resolved.projectContext, exec);
          return nowIsolated ?? { ok: true, evidence };
        }
        // Project store first, then the user store.
        const file = input.file.trim();
        const workspace = file.startsWith('workspace/') ? await workspaceNotes(runtime, resolved.projectContext) : null;
        if (file.startsWith('workspace/') && !workspace) return { ok: false, error: 'NOT_FOUND' };
        const allowEntry = workspace?.allowEntry ?? await memorySourcePolicy(runtime, resolved.projectContext);
        const name = file.endsWith('.md') ? file : file + '.md';
        const { ctx: layer, label, entry } = workspace
          ? { ctx: workspace, label: 'workspace', entry: await workspace.store.readEntry(name.slice(10), 'project', { allowEntry }) }
          : await locate(runtime, resolved.projectContext, name, allowEntry);
        if (!await allowEntry(entry)) return { ok: false, error: 'SOURCE_WITHDRAWN', message: 'The note has a withdrawn or unavailable source.' };
        const hash = memoryHash(entry.raw);
        const alreadyRead = hasReadVersion?.(exec, layer, entry.file, hash) === true;
        rememberVersion(exec, layer, entry.file, hash);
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
        const corrections = layer.state?.snapshot?.()?.wikiCorrections ?? {};
        const corrected = wikiCorrectionSources(entry.frontmatter.cited, corrections);
        const { files: check, wiki: held, needsReview, modifiedCited } = await layer.store.checkEntrySources(entry.frontmatter, {
          page: entry,
          sourceRoot: resolved.projectContext.paths?.sourceRoot || resolved.projectContext.paths?.workspaceRoot || resolved.projectContext.paths?.projectRoot,
          wikiCorrections: corrections ?? {},
        });
        const sourcesNote = brokenNote(check);
        const versions = parseSourceVersions(entry.frontmatter.source_versions);
        const sourcesCheck = check.items.map(item => item.status !== 'ok' ? item : {
          ...item, basis: item.fingerprint && versions[item.source] === item.fingerprint ? 'matches-recorded-version' : 'present-only',
        });
        const observedEnvironment = declaredEnvironments(typeof input.context === 'string' ? input.context.slice(0, 4000) : '');
        const useRules = memoryUseRules(entry.body, entry.frontmatter);
        const applicability = evaluateApplicability(useRules, {
          observedEnvironment, current: isCurrentPage(entry), sourceChanged: needsReview,
        });
        let recentRunFailure = null;
        const modifiedMs = Date.parse(entry.frontmatter.modified ?? '');
        if (label === 'project' && isCurrentPage(entry) && useRules.run?.length && Number.isFinite(modifiedMs)) {
          const flags = await runtime.readEvidenceFlags?.(resolved.projectContext).catch(() => ({})) ?? {};
          recentRunFailure = await latestRunFailureForNote({
            pctx: resolved.projectContext,
            commands: useRules.run,
            sinceMs: modifiedMs,
            env: useRules.env,
            notEnv: useRules.notEnv,
            flags,
          });
          if (recentRunFailure && applicability.verdict === 'usable') {
            applicability.verdict = 'verify-first';
            applicability.reason = `Command \`${recentRunFailure.command}\` failed at ${recentRunFailure.reference} after this note was last updated. Check that run before reusing.`;
          }
        }
        if (!observedEnvironment && entry.frontmatter.type === 'reference' && applicability.verdict === 'verify-first'
          && isolatedProcedureScope(entry)) {
          applicability.verdict = 'reference-only';
          applicability.reason = `Use independently supported facts directly when applicable. The ${entry.frontmatter.env.join('/')} tag appears only in procedure metadata. Replaying that procedure requires a scope match. Treat past lookups as examples and follow the current task's steps and checks.`;
        }
        const sourceConditions = [];
        for (const file of wikiNoteSources(entry.frontmatter.cited)) {
          const source = await layer.store.readEntry(file).catch(() => null);
          if (!source || !await allowEntry(source)) continue;
          const check = evaluateApplicability(memoryUseRules(source.body, source.frontmatter), { observedEnvironment });
          if (check.verdict === 'scope-mismatch') sourceConditions.push(file + ' scope-mismatch: ' + check.reason + ' ' + (source.frontmatter.env ?? []).join('/'));
        }
        if (sourceConditions.length) Object.assign(applicability, { verdict: 'verify-first', sourceConditions });
        const pastObservations = procedureObservations(entry);
        const body = currentBody(entry.body);
        if (workspace && !workspace.current()) return { ok: false, error: 'project-changed' };
        return {
          ok: true,
          ...visible,
          name: entry.frontmatter.name,
          description: entry.frontmatter.description,
          scope: label,
          effectiveTrust: resolveEffectiveTrust({ current: isCurrentPage(entry), needsReview }),
          applicability,
          ...(sourcesCheck.length > 0 ? { sourcesCheck, ...(sourcesNote ? { sourcesNote } : {}) } : {}),
          hash,
          ...(alreadyRead ? { alreadyRead: true } : {}),
          // A read answers "what holds now". Old values stay in the file, the
          // changelog and `/memory history` rather than coming back as current.
          body: pastObservations ? stripObservedEvidence(body) : body,
          ...(pastObservations ? { pastObservations } : {}),
          ...(corrected.length ? { wikiCorrectedSources: corrected } : {}),
          ...(modifiedCited.length ? { wikiModifiedSources: modifiedCited } : {}),
          ...(recentRunFailure ? { recentRunFailure } : {}),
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

async function searchLayers(runtime, project, input, forReview, exec, hasReadVersion, { includeCatalog = false } = {}) {
  const user = await userLayer(runtime, project);
  const workspace = await workspaceNotes(runtime, project);
  const hits = [];
  const catalog = [];
  let insufficient = false;
  let directTotal = 0;
  let searchedNotes = 0;
  let catalogTotal = 0;
  const allowEntry = await memorySourcePolicy(runtime, project);
  const sourceRoot = project.paths?.sourceRoot || project.paths?.workspaceRoot || project.paths?.projectRoot;
  for (const [scope, layer] of [['project', project], ['workspace', workspace], ['user', user]]) {
    if (!layer) continue;
    const found = await layer.store.searchPage(input.query, {
      aliases: runtime.config.recallMode === 'agent' ? 'cross' : true,
      limit: forReview ? Math.max(REVIEW_LIMIT, input.limit ?? 5) : input.limit,
      concepts: input.concepts, type: input.type, currentOnly: true, forReview, includeRelated: true,
      includeCatalog,
      trackRevision: Boolean(hasReadVersion),
      navigation: runtime.config.recallMode === 'agent',
      wikiCorrections: layer.state?.snapshot?.().wikiCorrections ?? {}, allowEntry: layer.allowEntry ?? allowEntry, sourceRoot,
    });
    if (found.insufficient) insufficient = true;
    directTotal += found.directTotal ?? found.total ?? found.items.length;
    searchedNotes += found.searched ?? 0;
    catalogTotal += found.catalogTotal ?? 0;
    for (const hit of found.items) {
      const alreadyRead = hasReadVersion?.(exec, layer, hit.file, hit.revision) === true;
      const followUps = hit.followUps?.map(({ _revision, ...link }) => ({
        ...link,
        ...(hasReadVersion?.(exec, layer, link.file, _revision) ? { alreadyRead: true } : {}),
      }));
      hits.push({
        ...hit,
        scope,
        ...(alreadyRead ? { alreadyRead: true } : {}),
        ...(followUps ? { followUps } : {}),
      });
    }
    for (const entry of found.catalog ?? []) {
      const alreadyRead = hasReadVersion?.(exec, layer, entry.file, entry.revision) === true;
      catalog.push({ ...entry, scope, ...(alreadyRead ? { alreadyRead: true } : {}) });
    }
  }
  if (workspace && !workspace.current()) throw Error('workspace-changed');
  return {
    hits: hits.sort(compareSearchHits),
    catalog: selectCatalog(catalog),
    catalogTotal,
    directTotal,
    searchedNotes,
    insufficient,
    multipleLayers: !!(user || workspace),
  };
}

export function createSearchTool(runtime, config, hasReadVersion, recordSearchSignature) {
  // Parallel searches from one DSH model step share a single review slot.
  const reviewedStep = new WeakMap();
  return {
    name: 'memory_search',
    description:
      'Search notes, Wiki or past runs; read unread via memory_read.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', description: '1-100.' },
        concepts: { type: 'array', items: { type: 'array', items: { type: 'string' } },
          description: 'Notes only. Require ALL groups, ANY literal synonym in each.' },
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
      // DSH PTC renders unsupported JSON Schema keywords as unknown. Enforce
      // budgets here, before resolving any project or opening any store.
      const { limit, concepts } = input;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
        return { ok: false, error: 'INVALID_ARGUMENT', message: 'limit must be an integer from 1 to 100' };
      }
      if (concepts !== undefined && (input.history === true || !validConcepts(concepts))) {
        return { ok: false, error: 'INVALID_ARGUMENT', message: 'For notes, use 1–6 groups of 1–5 alternate phrases, up to 120 characters each.' };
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
            sessionId: sessionIdOf(exec), text: input.query, maxChars: 3600, filters: { command, exitCode, failed, order },
            limit: limit ?? 5,
            readFlags: () => runtime.readEvidenceFlags?.(resolved.projectContext) });
          const nowIsolated = await sessionIsolated(runtime, resolved.projectContext, exec);
          if (nowIsolated) return nowIsolated;
          const history = found ? found.text.replace(/<\/?system-reminder>\n?/gu, '').trim() : '';
          const queryKey = JSON.stringify(['h', input.query.trim().toLowerCase(), command ?? '', exitCode ?? '', failed ?? '', order ?? '', limit ?? '']);
          const repeatedQuery = recordSearchSignature?.(exec, resolved.projectContext, queryKey, memoryHash(history)) === true;
          return {
            ok: true,
            query: input.query,
            history,
            ...(repeatedQuery ? { repeatedQuery: true } : {}),
          };
        } catch (error) {
          return toolError(error);
        }
      }
      try {
        const project = resolved.projectContext;
        const eligible = !!reviewRoute(runtime, project, exec, input.query);
        let { hits, catalog, catalogTotal, directTotal, searchedNotes, insufficient, multipleLayers } =
          await searchLayers(runtime, project, input, eligible, exec, hasReadVersion);
        let review;
        let catalogTruncated = false;
        const passageReview = eligible && needsReviewCall(hits);
        const catalogReview = eligible && !passageReview && needsCatalogCall(hits, catalog);
        const route = (passageReview || catalogReview) && reviewRoute(runtime, project, exec, input.query);
        if (route && (exec.toolStep == null || reviewedStep.get(exec.agent) !== exec.toolStep)) {
          if (exec.toolStep != null) reviewedStep.set(exec.agent, exec.toolStep);
          const weakOnly = passageReview && hits.every(hit => hit.weak || !hit.passage || hit.sourceCheck);
          const extraCatalog = weakOnly ? catalog : [];
          const result = passageReview
            ? await reviewCandidates(route, input.query, hits, [exec.signal, runtime.disposeSignal], extraCatalog)
            : await reviewCatalog(route, input.query, catalog, [exec.signal, runtime.disposeSignal]);
          // A model call may outlive an edit, a project move or a withdrawal.
          // Recompute permissions and rankings, then bind quotes to unchanged bytes.
          if (config.enabled === false) return autoMemoryDisabled(config);
          const current = await projectFor(runtime, exec);
          if (current.error) return current.error;
          if (current.projectContext.store !== project.store) return { ok: false, error: 'project-changed' };
          const blocked = await sessionIsolated(runtime, project, exec);
          if (blocked) return blocked;
          const fresh = await searchLayers(runtime, project, input, true, exec, hasReadVersion, {
            includeCatalog: catalogReview || extraCatalog.length > 0,
          });
          multipleLayers = fresh.multipleLayers;
          searchedNotes = fresh.searchedNotes;
          directTotal = fresh.directTotal;
          insufficient = passageReview || fresh.insufficient;
          if (result && config.semanticReview) {
            if (catalogReview || extraCatalog.length) {
              catalogTruncated = result.truncated || catalogTotal > catalog.length || fresh.catalogTotal > catalog.length;
            }
            hits = result.matches.flatMap(({ hit, quote }) => {
              // A short body can yield identical text in the two channels.
              // Never promote a compact catalog choice to reviewed evidence.
              const pool = hit.compact ? fresh.catalog : fresh.hits;
              const same = pool.find(row => row.scope === hit.scope && row.file === hit.file
                && row.revision === hit.revision && !row.sourceCheck && row.passage === hit.passage);
              return same ? [{ ...same, snippets: [quote] }] : [];
            });
            review = catalogReview || hits.some(hit => hit.compact) ? 'catalog' : 'model';
            directTotal = hits.length;
          } else {
            review = 'unavailable';
            hits = fresh.hits;
          }
        }
        const compact = config.recallMode === 'agent' && !exec?.internal;
        const fileOf = hit => hit.scope === 'project' ? hit.file : hit.scope + '/' + hit.file;
        // Retain pointers to potential paraphrases only for a foreground
        // lookup with no better evidence. A valid model abstention is final.
        let related;
        if (review !== 'model' && review !== 'catalog') {
          const leads = hits;
          hits = leads.filter(hit => !hit.weak);
          if (!hits.length && leads.length) {
            insufficient = true;
            if (compact) related = leads.filter(hit => !hit.sourceCheck).slice(0, Math.min(3, limit ?? 3))
              .map(hit => ({ file: fileOf(hit), name: hit.name }));
          }
        }
        const total = Math.max(hits.length, directTotal);
        hits.length = Math.min(hits.length, limit ?? (compact ? 5 : 20));
        const items = hits.map((hit) => ({
          file: fileOf(hit),
          ...(multipleLayers ? { scope: hit.scope } : {}),
          name: hit.name,
          description: hit.description,
          type: hit.type,
          ...(hit.conditions && { conditions: hit.conditions }),
          ...(hit.followUps && { followUps: hit.followUps.map(link => ({
            ...link, file: fileOf({ scope: hit.scope, file: link.file }),
          })) }),
          score: hit.score,
          via: hit.via ?? '',
          ...(hit.citedBy ? { citedBy: fileOf({ ...hit, file: hit.citedBy }) } : {}),
          ...(hit.alreadyRead ? { alreadyRead: true } : {}),
          snippets: compact ? hit.snippets?.slice(0, 1) : hit.snippets,
          ...(hit.sourceCheck ? { sourcesNote: brokenNote(hit.sourceCheck) } : {}),
        }));
        const allHitsRead = items.length > 0 && items.length === total
          && items.every(item => item.alreadyRead && !item.followUps?.some(link => !link.alreadyRead));
        const status = items.length ? (review === 'model' ? 'supported' : 'candidates')
          : insufficient ? 'insufficient' : 'no_match';
        const queryKey = JSON.stringify(['n', input.query.trim().toLowerCase(), input.type ?? '', input.concepts ?? '', limit ?? '']);
        const resultKey = JSON.stringify([status, review ?? '', total, searchedNotes,
          hits.map(hit => [fileOf(hit), hit.revision ?? hit.modified ?? '']), related?.map(row => row.file) ?? []]);
        const repeatedQuery = recordSearchSignature?.(exec, project, queryKey, resultKey) === true;
        return {
          ok: true,
          query: input.query,
          ...(review ? { review } : {}),
          ...(catalogTruncated ? { catalogTruncated: true } : {}),
          status,
          ...(related?.length ? { related } : {}),
          count: items.length,
          total,
          searchedNotes,
          ...(allHitsRead ? { allHitsRead: true } : {}),
          ...(repeatedQuery ? { repeatedQuery: true } : {}),
          items,
        };
      } catch (error) {
        return toolError(error);
      }
    },
  };
}

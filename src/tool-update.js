import { memorySourcePolicy } from './memory-source-policy.js';
import { currentBody, isCurrentPage, memoryStatusOf, withProcedureObservations, stripObservedEvidence } from './memory-body.js';
import { retrievalTokens } from './retrieval-terms.js';
import { policyCandidate } from './write-policy.js';
import { WIKI_READONLY_MESSAGE, WIKI_TYPE, normalizeName } from './store-format.js';
import { assertWikiDeletes } from './wiki.js';
import {
  captureSourceVersions, checkSources, dropUnresolvedSources, encodeSourceVersions,
  normalizeSources, sourcesNeedingReview,
} from './sources.js';
import { isDelegated } from './session-kind.js';
import { analyzeClaimSupport } from './claim-support.js';
import { removeVerification } from './verification-ledger.js';
import { composeCorrection, replacePassage, splitMemoryBody } from './write-review.js';
import { memoryHash } from './memory-version.js';
import { warn } from './log.js';
import {
  OUTPUT_SCHEMA, autoMemoryOn, autoMemoryDisabled, argsOf, toolError, sessionIdOf, renderValue,
  projectFor, sessionIsolated, locate,
} from './tool-common.js';
import {
  durationError, DURATION, recordExplicitVerification, wasVerified, USE_SCHEMA, CITATIONS_SCHEMA, sourceOf, writeAdvisory,
  citedBy, quoteMismatch, extractionCorrectionProblem, extractionUseProblem, learningOff, scopeNoticeFields,
  withSourceWarnings, sourcesSchema, subagentReadonly,
} from './tool-write.js';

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

// A pure insertion preserves the original prefix and suffix at any offset.
function isInsertion(before, after) {
  if (!before || after.length <= before.length) return false;
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  return after.endsWith(before.slice(i));
}

// Without an explicit, fully applied summary, refresh only the index terms
// actually displaced by a committed edit. Never promote an unrelated excerpt.
function batchDescription(existing, body, applied) {
  const previous = existing.frontmatter.description;
  const indexed = retrievalTokens(previous);
  const active = stripObservedEvidence(currentBody(body));
  const replacements = [];
  let stale = false;
  for (const { old_text: old, content } of applied) {
    const text = stripObservedEvidence(currentBody(content)).trim();
    const next = retrievalTokens(text);
    if (![...retrievalTokens(old)].some(term => indexed.has(term) && !next.has(term))) continue;
    stale = true;
    if (text && active.includes(text)) replacements.push(text);
  }
  if (!stale || active.trim() === stripObservedEvidence(currentBody(existing.body)).trim()) return undefined;
  return replacements.join(' ').replace(/\s+/gu, ' ').trim().slice(0, 240) || existing.frontmatter.name;
}

export function createUpdateTool(runtime, config, { readsFor, readHashKey, rememberVersion }) {
  return {
    name: 'memory_update',
    description:
      'Edit lasting facts or delete (recoverable). Read before replacing. Skip logs, date rolls and one-offs.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        name: { type: 'string', description: 'Renames file and index.' },
        content: { type: 'string', description: 'Body or old_text replacement.' },
        old_text: { type: 'string', description: 'Exact passage to replace; kept in History.' },
        why: { type: 'string', description: 'Reason for procedure addition.' },
        description: { type: 'string', description: 'New index summary.' },
        sources: sourcesSchema('Replaces sources; same rules.'),
        duration: DURATION,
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
      const input = { ...argsOf(args) };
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
      const invalid = durationError(input.duration);
      if (invalid) return invalid;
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
        if (input.duration === 'historical' && memoryStatusOf(existing) !== 'historical') {
          return { ok: false, error: 'HISTORICAL_NOTE', message: 'Save history separately. Never replace a current rule with a past case.' };
        }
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
            readsFor(exec).delete(readHashKey(exec, projectContext, existing.file));
            if (label === 'project') {
              await projectContext.state?.clearWikiCorrection?.(existing.file, { cited: cited.has(existing.file) }).catch(() => {});
            }
          });
          await removeVerification(projectContext.store, scope, existing.file).catch(() => {});
          await runtime.invalidateMemory?.(resolved.projectContext, 'memory-delete', label);
          if (exec?.internal !== true) runtime.noteMemoryWrite?.(sessionIdOf(exec), Date.now());
          return { ok: true, deleted: true, file: input.file, scope: label };
        }
        if (typeof input.content === 'string' && !input.old_text && !batch) {
          input.content = withProcedureObservations(existing, input.content);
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
          const problem = extractionUseProblem(input, cited);
          if (problem) return { ok: false, error: 'CORRECTION_EVIDENCE', message: problem, existingFile: existing.file };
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
        // A new paragraph anywhere in an otherwise unchanged procedure can
        // be a run log. Let the writer identify the durable change. Compare the
        // resulting page so whole-body and old_text edits behave the same.
        if (existing.frontmatter.kind === 'procedure' && typeof newBody === 'string'
          && !exec?.internal && !exec?.extractionEvidence && !cited.userHeld && input.use === undefined
          && !(typeof input.why === 'string' && input.why.trim())) {
          const before = stripObservedEvidence(currentBody(existing.body));
          const after = stripObservedEvidence(currentBody(newBody));
          if (input.duration !== 'lasting' && isInsertion(before, after)) {
            return { ok: false, written: false, error: 'PROCEDURE_APPEND', file: existing.file,
              message: 'Leave routine runs in session history. Only retry for a lasting change or requested record. Explain the change in "why" or cite the user instruction.' };
          }
        }
        const description = batch && (heldEdits.length || !input.description)
          ? batchDescription(existing, newBody, appliedEdits) : input.description;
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
        let lifecycle = input.duration === 'historical' ? { status: 'historical' } : cited.userHeld && typeof composed === 'string' ? {} : undefined;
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
        // Advance only a based edit, using the bytes committed under the write lock.
        if (wantedHash && result.hash) {
          if (existing.file !== result.file) readsFor(exec).delete(readHashKey(exec, projectContext, existing.file));
          rememberVersion(exec, projectContext, result.file, result.hash);
        }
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
          } catch (error) {
            warn('noteCorrected', error);
          }
        }
        await runtime.invalidateMemory?.(resolved.projectContext, 'memory-update', label);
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
  };
}

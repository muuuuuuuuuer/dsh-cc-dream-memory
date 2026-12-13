import { analyzeClaimSupport } from './claim-support.js';
import { isWikiFile } from './store-format.js';
import { affectsWikiLinks, duplicateWikiBody, wikiBatchProblems, wikiUsage, wikiUsageLine } from './wiki.js';
import { collectToolObservations, formatToolObs, toolCoverageGaps } from './dream-coverage.js';
import { scanSecrets } from './secrets.js';
import { captureShadowDraft, restoreShadowDraft } from './dream-shadow.js';
import { isUserLayerFile } from './user-layer.js';
import { pendingCounterexamples } from './recall-outcomes.js';
import { oneLine } from './frontmatter.js';
import { textOf, canonicalNoteName } from './dream-workspace.js';

/** Serialize the child's writes. A rejected submission restores the draft and its evidence together. */
export function createSubmission({ review, draft, reader, config, loopSignal, state, policy, automatic, writeDiagnostics, store, refreshUsage }) {
  const { scope, scopeInstruction, reviewingOutcomes, allowWiki } = policy;
  const { sessions, work } = review;
  const { screen, settleReady } = reader;
  const {
    noteFiles, shadowStore, allowNote, onWrite, links, onEvidence, origins, rationales,
    failures, shadowBase, checkpointNow, writes, evidence,
  } = draft;
  const { checkCitations, plannedBody, applyChange } = draft.workspace;
  let submissions = 0;
  const toolObservations = collectToolObservations(sessions);
  const MAX_DREAM_SUBMITS = 24;
  const MAX_CONSECUTIVE_SUBMIT_ERRORS = 6;
  let submitAttempts = 0;
  let consecutiveSubmitErrors = 0;
  let ended = false;
  let claimReviewSuggested = false;
  let toolCoverageSuggested = false;
  let rollbackFailure;
  let queue = Promise.resolve();
  const submit = (args, exec) => {
    const run = queue.then(async () => {
      if (rollbackFailure) throw rollbackFailure;
      loopSignal.throwIfAborted();
      exec?.signal?.throwIfAborted();
      // Until structured_output, allow a final screening receipt, never another write.
      if (ended && !(args.done === true && Array.isArray(args.changes) && args.changes.length === 0
          && Array.isArray(args.skipped_sessions) && args.skipped_sessions.length)) {
        return 'ERROR: the run is already finished. Call structured_output with {"finished":true}.';
      }
      submitAttempts += 1;
      if (submitAttempts > MAX_DREAM_SUBMITS || consecutiveSubmitErrors >= MAX_CONSECUTIVE_SUBMIT_ERRORS) {
        ended = true;
        return 'ERROR: submission limit reached for this Dream run. Call structured_output with {"finished":true}.';
      }
      const requested = Array.isArray(args.changes) ? args.changes : [];
      const plans = [];
      const problems = [];
      const outOfScope = [];
      const requestedFiles = new Set();
      const citationIds = (valid) => [...new Set(valid.flatMap((item) => item.sessionId ? [item.sessionId] : []))];
      const normalizeTargetFile = async (rawName) => {
        const rawTarget = textOf(rawName).trim();
        if (!rawTarget) return '';
        const withExt = rawTarget.endsWith('.md') ? rawTarget : `${rawTarget}.md`;
        return noteFiles.has(withExt) ? withExt : await canonicalNoteName(shadowStore, withExt);
      };
      const stagedTargets = new Set();
      const normalizedRequested = [];
      for (const change of requested) {
        const requestedName = textOf(change?.file).trim();
        if (requestedName === '' || !['write', 'add', 'edit', 'delete'].includes(change?.op)) {
          problems.push(`${requestedName || '(no file)'}: a change needs file and op (write, add, edit or delete)`);
          continue;
        }
        const file = noteFiles.has(requestedName) ? requestedName : await canonicalNoteName(shadowStore, requestedName);
        if (scope && isWikiFile(file) !== (scope === 'wiki')) {
          outOfScope.push(file);
          continue;
        }
        if (noteFiles.has(file)) {
          const existing = await shadowStore.readEntry(file).catch(() => null);
          if (!existing || !await allowNote(existing)) {
            problems.push(`${file}: source withdrawn or unavailable`);
            continue;
          }
        }
        requestedFiles.add(file);
        if (change.op !== 'delete') stagedTargets.add(file);
        const movedTo = change.op === 'delete' && textOf(change.moved_to).trim()
          ? await normalizeTargetFile(change.moved_to) : textOf(change.moved_to).trim();
        const merges = change.op !== 'delete' && Array.isArray(change.merges)
          ? await Promise.all(change.merges.map((item) => normalizeTargetFile(item)))
          : change.merges;
        const normalizedChange = {
          ...change,
          file,
          ...(movedTo !== '' ? { moved_to: movedTo } : {}),
          ...(Array.isArray(merges) ? { merges: merges.filter(Boolean) } : {}),
        };
        if ([file, normalizedChange.moved_to, ...(normalizedChange.merges ?? [])].some(isUserLayerFile)) {
          problems.push(`${file}: shared user notes are read-only for Dream; put a correction in a project note`);
          continue;
        }
        const { evidence: valid, problems: invalid } = await checkCitations(change.citations);
        if (valid.length === 0) {
          problems.push(`${file}: no valid citation. ${invalid.length ? invalid.join('; ') : 'add {session_id, seq, quote} or {memory_file, quote}'}`);
        } else if (isWikiFile(file) && change.op !== 'delete') {
          const userCited = valid.find((item) => item.source === 'memory' && isUserLayerFile(item.memoryFile));
          if (userCited) {
            problems.push(`${file}: wiki pages cannot cite shared user-layer notes (${userCited.memoryFile}); cite project notes or session events instead`);
          }
          // A guide does not rest on a note whose recalled step failed until Dream has reviewed that failure.
          const outcomes = state.snapshot().recallOutcomes ?? {};
          const disputed = [...new Set(valid.filter((item) => item.source === 'memory' && !isUserLayerFile(item.memoryFile))
            .map(({ memoryFile }) => memoryFile))].filter((name) => !reviewingOutcomes.has(name)
            && pendingCounterexamples(outcomes[name], outcomes[name]?.revision).some(({ sessionId }) => state.flagsOf(sessionId).learn !== false));
          if (disputed.length) {
            problems.push(`${file}: ${disputed.join(', ')} failed when its recalled step was run, and that failure is not reviewed yet; cite other evidence, or leave this guide until a Dream review of that note`);
          }
        }
        normalizedRequested.push({ change: normalizedChange, valid, invalid });
      }
      for (const { change, valid, invalid } of normalizedRequested) {
        plans.push({ change, valid, invalid });
      }
      if (outOfScope.length > 0) {
        consecutiveSubmitErrors += 1;
        return oneLine('ERROR: no change in this call was applied. ' + scopeInstruction
          + ' Remove out-of-scope files: ' + outOfScope.join(', '), 500);
      }
      if (problems.length > 0) {
        consecutiveSubmitErrors += 1;
        writeDiagnostics.add('citation-rejected');
        return 'ERROR: no change in this call was applied.\n' + problems.map((line) => '- ' + oneLine(line, 400)).join('\n').slice(0, 3200)
          + '\nFix the citations and submit the whole batch again.';
      }
      const wikiError = async (problems) => {
        consecutiveSubmitErrors += 1;
        writeDiagnostics.add('wiki-rejected');
        return 'ERROR: no change in this call was applied.\n' + problems.map((line) => '- ' + oneLine(line, 400)).join('\n').slice(0, 3200)
          + '\n' + wikiUsageLine(await wikiUsage(shadowStore, noteFiles), config);
      };
      const changes = plans.map(({ change }) => change);
      const guardWiki = affectsWikiLinks(noteFiles, changes);
      let before;
      if (guardWiki) {
        if (requestedFiles.size !== changes.length) return wikiError(['Submit only one change per file when changing wiki links.']);
        try {
          const wikiChanges = await Promise.all(changes.map(async (change) => {
            if (change.op === 'delete' || !isWikiFile(change.file)) return change;
            const body = await plannedBody(change, textOf(change.body));
            return body === null ? change : { ...change, op: 'write', body };
          }));
          const wikiTargetFiles = new Set([...noteFiles].filter((file) => !isUserLayerFile(file)));
          const problems = await wikiBatchProblems({ store: shadowStore, files: wikiTargetFiles, changes: wikiChanges });
          if (problems.length > 0) return wikiError(problems);
          for (const { change } of plans) {
            if (change.op === 'delete' && change.moved_to
              && (change.moved_to === change.file || (!noteFiles.has(change.moved_to) && !stagedTargets.has(change.moved_to)))) {
              problems.push(`${change.file}: moved_to target ${change.moved_to} does not exist`);
            }
          }
          if (problems.length > 0) return wikiError(problems);
          const newGuides = wikiChanges.filter(({ file, op }) => isWikiFile(file) && op === 'write' && !noteFiles.has(file));
          if (newGuides.length > 0) {
            const usage = await wikiUsage(shadowStore, noteFiles);
            for (const { file, body, rationale } of newGuides) {
              if (automatic) {
                const { valid } = plans.find(({ change }) => change.file === file);
                const sources = new Set(valid.filter(({ verified }) => verified).flatMap(({ sessionId, source, memoryFile }) =>
                  sessionId ? [`session:${sessionId}`] : source === 'memory' && memoryFile ? [`note:${memoryFile}`] : []));
                if (!textOf(rationale).trim() || scanSecrets(textOf(rationale)).matches.length || sources.size < 2) {
                  problems.push(`${file}: a new automatic guide needs a recurring task in rationale and verified citations from at least two distinct sessions or notes. Skip isolated facts.`);
                  continue;
                }
              }
              const duplicate = duplicateWikiBody(body, usage);
              if (duplicate) problems.push(`${file}: reuse ${duplicate}. Create a guide when it adds a decision or procedure supported by multiple sources.`);
              else usage.bodies.set(file, body);
            }
            if (problems.length > 0) return wikiError(problems);
          }
          before = await captureShadowDraft(shadowStore, requestedFiles);
        } catch (error) {
          return wikiError([error?.message ?? String(error)]);
        }
      }
      const oldUnchecked = draft.changes.unchecked;
      const rollback = async () => {
        try {
          await restoreShadowDraft(shadowStore, before, { exactIndex: true });
          draft.changes.unchecked = oldUnchecked;
        } catch (error) {
          rollbackFailure = error;
          throw error;
        }
      };
      const replies = [];
      const recordChange = ({ change, valid, invalid }, result) => {
        const ids = citationIds(valid);
        if (result.startsWith('WROTE ') || result.startsWith('DELETED ')) {
          const op = change.op === 'delete' ? 'delete' : 'write';
          onWrite(change.file, op);
          const into = textOf(change.moved_to);
          if (op === 'delete' && into !== '' && into !== change.file) links[change.file] = into;
          for (const source of op === 'write' && Array.isArray(change.merges) ? change.merges : []) {
            const from = textOf(source);
            if (from !== '' && from !== change.file) links[from] = change.file;
          }
          for (const item of valid) onEvidence({ ...item, file: change.file });
          origins[change.file] = [...new Set([...(origins[change.file] ?? []), ...ids])];
          const rawRationale = textOf(change.rationale).trim();
          if (rawRationale && scanSecrets(rawRationale).matches.length === 0) rationales[change.file] = oneLine(rawRationale, 240);
          else delete rationales[change.file];
        }
        if (result.startsWith('ERROR:')) {
          writeDiagnostics.add('write-error');
          failures.set(change.file, ids);
        } else {
          failures.delete(change.file);
        }
        replies.push(oneLine(result + (invalid.length ? ` (citation not accepted: ${invalid.join('; ')})` : ''), 500));
      };
      const draftFiles = guardWiki ? new Set(noteFiles) : noteFiles;
      const staged = [];
      let applyError;
      try {
        for (const plan of plans) {
          const { change } = plan;
          loopSignal.throwIfAborted();
          exec?.signal?.throwIfAborted();
          const result = await applyChange(change, draftFiles, plan.valid);
          if (!guardWiki) {
            recordChange(plan, result);
            continue;
          }
          if (result.startsWith('ERROR:')) {
            applyError = result.startsWith(`ERROR: ${change.file}:`) ? result : `ERROR: ${change.file}: ${result.slice(7)}`;
            break;
          }
          if (result.startsWith('WROTE ')) draftFiles.add(change.file);
          if (result.startsWith('DELETED ')) draftFiles.delete(change.file);
          staged.push([plan, result]);
        }
      } catch (error) {
        if (before) await rollback();
        throw error;
      }
      if (applyError) {
        await rollback();
        writeDiagnostics.add('write-error');
        for (const { change, valid } of plans) failures.set(change.file, citationIds(valid));
        return oneLine(applyError, 500) + '\nNo change in this call was applied. Fix the error and submit the whole batch again.\n'
          + wikiUsageLine(await wikiUsage(shadowStore, noteFiles), config);
      }
      for (const [plan, result] of staged) recordChange(plan, result);
      if (allowWiki) {
        const wikiNow = await wikiUsage(shadowStore, noteFiles);
        if (wikiNow.pages > 0 || plans.some(({ change }) => isWikiFile(change.file))) replies.push(wikiUsageLine(wikiNow, config));
      }
      const feedbackPlans = plans.filter(({ change }) => change.op !== 'delete' && !failures.has(change.file)
        && (scope || isWikiFile(change.file))).slice(0, 8);
      const claimFeedback = (await Promise.all(feedbackPlans.map(async ({ change }) => {
        const [previous, draft] = await Promise.all([
          Object.hasOwn(shadowBase, change.file) ? store.readEntry(change.file).catch(() => null) : null,
          shadowStore.readEntry(change.file).catch(() => null),
        ]);
        if (!draft) return '';
        // Compare the cumulative draft with the same file-scoped evidence as final review.
        const quotes = evidence.filter(item => item.file === change.file && item.verified === true);
        const { unsupportedClaims } = analyzeClaimSupport({ before: previous?.body, after: draft.body, quotes,
          beforeUse: previous?.frontmatter, afterUse: draft.frontmatter });
        return unsupportedClaims.length ? oneLine(`${change.file} needs claim review: ${unsupportedClaims.join('; ')}`, 500) : '';
      }))).filter(Boolean);
      replies.push(...claimFeedback.slice(0, 5));
      const unknown = [];
      for (const id of Array.isArray(args.skipped_sessions) ? args.skipped_sessions : []) {
        if (!sessions.some(item => item.id === id)) unknown.push(String(id));
        else if (!work.has(id) && !screen(id)) replies.push('Not screened: read session ' + id + ' first.');
      }
      if (unknown.length) replies.push('Not in the offered sessions, ignored: ' + unknown.join(', '));
      await refreshUsage();
      exec?.signal?.throwIfAborted();
      const settledNow = settleReady();
      await checkpointNow();
      submissions += 1;
      consecutiveSubmitErrors = problems.length > 0 || failures.size > 0 ? consecutiveSubmitErrors + 1 : 0;
      if (settledNow.length) replies.push('Reviewed: ' + settledNow.join(', '));
      const waiting = sessions.filter(({ id }) => !work.has(id)).map(({ id }) => id);
      if (args.done === true && failures.size > 0) {
        // A failed write in the finishing call must stay fixable, not end the run.
        replies.push('Not finished: fix the failed change(s) to ' + [...failures.keys()].join(', ') + ' and call dream_submit again with done: true.');
      } else if (args.done === true && scope && claimFeedback.length > 0 && !claimReviewSuggested) {
        claimReviewSuggested = true;
        replies.push('Before finishing, add supporting quotes or narrow the flagged claims. Submit done: true again when the draft is ready for review.');
      } else if (args.done === true && !toolCoverageSuggested && writes.some(({ file, op }) => op !== 'delete' && !isWikiFile(file))) {
        const gaps = toolCoverageGaps(toolObservations, evidence);
        if (gaps.uncitedNonzero.length > 0 || gaps.newerSuccess.length > 0) {
          toolCoverageSuggested = true;
          const meter = ['Coverage meter before finishing. Cite results that change a lesson or correct a claim. If these are routine confirmations, send done: true again without editing.'];
          if (gaps.uncitedNonzero.length > 0) {
            meter.push('Uncited non-zero tool results:\n' + gaps.uncitedNonzero.map(formatToolObs).join('\n'));
          }
          if (gaps.newerSuccess.length > 0) {
            meter.push('Newer successful runs for commands you cited:\n' + gaps.newerSuccess.map(formatToolObs).join('\n'));
          }
          replies.push(meter.join('\n'));
        } else {
          ended = true;
          replies.push((waiting.length ? 'Left for the next run: ' + waiting.join(', ') + '. ' : '') + 'Call structured_output with {"finished":true}.');
        }
      } else if (args.done === true) {
        ended = true;
        replies.push((waiting.length ? 'Left for the next run: ' + waiting.join(', ') + '. ' : '') + 'Call structured_output with {"finished":true}.');
      } else if (waiting.length) {
        replies.push('Not yet reviewed: ' + waiting.join(', '));
      }
      return replies.join('\n');
    });
    queue = run.catch(() => {});
    return run;
  };
  return {
    submit, toolObservations,
    get submissions() { return submissions; },
    get rollbackFailure() { return rollbackFailure; },
  };
}

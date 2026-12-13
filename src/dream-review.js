import { analyzeClaimSupport, bodyLineChanges, supportedParagraphEdits } from './claim-support.js';
import { citationProofs } from './dream-evidence.js';
import { memoryHash } from './memory-version.js';
import { currentBody, currentFactLines, memoryStatusOf, statusHidingPage, stripObservedEvidence } from './memory-body.js';
import { isWikiFile } from './store-format.js';
import { wikiUsage } from './wiki.js';
import { diffShadow, shadowConflicts, clearShadow, sealDreamDraft } from './dream-shadow.js';
import { buildDreamGroups, pendingDreams } from './dream-proposals.js';
import { parseSourceVersions } from './sources.js';
import { IMMEDIATE_DREAM } from './dream-trigger.js';
import { sameWikiConditions, linkedNotes, wikiCitations, wikiNoteSources } from './wiki-citations.js';
import { oneLine, parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';

const MAX_REJECTED_PROMPT = 4;
/** How much of a rejected change is kept: enough to tell two edits of one page apart. */
const REJECTED_DIFF_LINES = 3;
const REJECTED_LINE_CHARS = 120;
const REJECTED_ENTRY_CHARS = 700;

/**
 * A wiki page records the live version of each note it quotes. When the same
 * draft also changes that note, record the new version only if the scope
 * and quoted evidence survived. A version that was already old stays.
 * Returns whether any page changed.
 */
async function refreshDraftedCitations({ store, shadowStore, pages, notes }) {
  let refreshed = false;
  for (const file of pages) {
    await shadowStore.withWriteTransaction(async () => {
      const entry = await shadowStore.readEntry(file).catch(error => {
        if (error.code !== 'NOT_FOUND') throw error;
      });
      if (!entry) return;
      const parsed = parseFrontmatter(entry.raw);
      const versions = parseSourceVersions(parsed.data.cited_versions);
      let touched = false;
      for (const [note, version] of Object.entries(versions)) {
        if (!notes.has(note) || version !== await store.entryBodyHash(note).catch(() => '')) continue;
        const drafted = await shadowStore.entryBodyHash(note).catch(() => '');
        if (!drafted || drafted === version || !sameWikiConditions(version, drafted)) continue;
        if (await shadowStore.wikiMissingQuotes(note, parsed.data.cited_quotes) !== 0) continue;
        versions[note] = drafted;
        touched = true;
      }
      // Only links to notes drafted together add dependencies here. An
      // ordinary navigation link does not attest to the contents of a note.
      const prior = parsed.data.cited ?? [];
      const added = [];
      for (const target of linkedNotes(entry)) {
        if (!notes.has(target) || versions[target]) continue;
        const version = await shadowStore.entryBodyHash(target);
        if (version) {
          versions[target] = version;
          added.push(target);
        }
      }
      if (!touched && !added.length) return;
      const cited = wikiCitations([...prior, ...added]);
      const citedVersions = Object.entries(versions).map(([note, version]) => `${note}=${version}`);
      await shadowStore.restoreNoteBytes(file, stringifyFrontmatter({ ...parsed.data, cited, cited_versions: citedVersions }, parsed.body));
      refreshed = true;
    });
  }
  return refreshed;
}

/**
 * One readable line per changed file. These are what a reject/discard stores
 * in `dreamRejected`, and what the next run is shown so it does not propose
 * the same change again. Each line names the page version it was made
 * against and the lines it removed and added, so two different edits of one
 * page ("Thursday -> Monday", "Chinese -> English") stay distinguishable.
 */
async function proposalLines(diff, shadowStore, store) {
  const read = (from, file) => from.readEntry(file).catch(() => null);
  const quoteLines = (items) => items.slice(0, REJECTED_DIFF_LINES)
    .map((item) => `"${oneLine(item.text, REJECTED_LINE_CHARS)}"`).join(', ');
  const out = {};
  for (const { file, action } of diff.files) {
    const before = action === 'added' ? null : await read(store, file);
    const after = action === 'removed' ? null : await read(shadowStore, file);
    const version = before ? ` (page ${memoryHash(before.raw).slice(0, 8)})` : '';
    const description = after?.frontmatter?.description || before?.frontmatter?.description || '';
    const { addedLines, removedLines } = bodyLineChanges(currentBody(before?.body ?? ''), currentBody(after?.body ?? ''));
    const parts = [`${action} ${file}${version}${description ? `: ${description}` : ''}`];
    if (removedLines.length > 0) parts.push(`removed ${quoteLines(removedLines)}`);
    if (addedLines.length > 0) parts.push(`added ${quoteLines(addedLines)}`);
    out[file] = [oneLine(parts.join('; '), REJECTED_ENTRY_CHARS)];
  }
  return out;
}

/** The page a `dreamRejected` line is about ("changed a.md (page …): …" -> "a.md"). */
function rejectedFileOf(line) {
  return /^(?:added|changed|removed) (\S+?)(?::|;|\s|$)/u.exec(String(line ?? ''))?.[1] ?? '';
}

export async function previousRejections(state, shadowStore) {
  // Rejections of pages that still exist come last (nearest the cut):
  // those are the ones this run could propose again.
  const allRejected = (state.snapshot?.().dreamRejected ?? [])
    .filter((item) => typeof item === 'string' && item !== '');
  let rejected = [];
  if (allRejected.length) {
    const pageFiles = new Set((await shadowStore.listEntries('project')).map((entry) => entry.file));
    rejected = [
      ...allRejected.filter((item) => !pageFiles.has(rejectedFileOf(item))),
      ...allRejected.filter((item) => pageFiles.has(rejectedFileOf(item))),
    ].slice(-MAX_REJECTED_PROMPT);
  }
  return { allRejected, rejected };
}

/** Compare only touched versions and queue a proposal. This stage never edits live notes. */
export async function reviewDreamDraft(run, review, draft, progress, {
  loop, maintenanceTargets, correctedAtStart, allRejected, finish, failConflict, finishNoChanges,
}) {
  const { store, pctx, loopSignal, runId, stateAtStart, automatic, warn } = run;
  const { paths, state } = pctx;
  const { save, clearCheckpoint, checkpoint, manifest, usage } = progress;
  const { work, candidates, capturedAt, emptySessions, activeReviewable } = review;
  const {
    shadowStore, shadowBase, readFiles, failures, seenSessions, readMaintenanceVersion,
    links, evidence, origins, rationales, batchIds, writes,
  } = draft;
  // Diff against the snapshot: only what the agent changed counts. A note
  // saved live meanwhile is not a removal, and conflicts only matter for
  // pages the agent touched.
  const diff = await diffShadow({ store, shadowStore, base: shadowBase });
  loopSignal.throwIfAborted();
  const changed = new Set(diff.files.map((item) => item.file));
  if (work.size > 0) {
    for (const file of readFiles) changed.add(file);
  }
  const conflicts = await shadowConflicts({ store, base: shadowBase, files: changed });
  if (conflicts.length > 0) {
    if (checkpoint) return failConflict(conflicts);
    // Nothing is left to review, and nothing can reach this copy: no
    // pending record is written for a conflicted run.
    await clearShadow(paths, runId).catch(() => {});
    await save({ status: 'failed', stage: 'agent', error: 'conflict', finishedAt: Date.now() });
    await clearCheckpoint();
    await state.markDreamFailed?.('notes changed while Dream ran');
    return finish({ ok: false, error: 'conflict', conflicts, runId });
  }
  const blockedSessions = new Set([...failures.values()].flat());
  const reviewedSessions = [...work.values()].map(({ id, seq }) => {
    const { bounds, hasNewEvents } = candidates.find((item) => item.id === id);
    const complete = bounds.required.every((event) => event <= seq);
    return { id, seq: complete ? bounds.lastSeq : seq, complete, capturedAt, hasNewEvents };
  });
  const records = [...reviewedSessions, ...emptySessions].filter(({ id }) => !blockedSessions.has(id));
  const settledReads = records.map(({ hasNewEvents, ...record }) => hasNewEvents ? { ...record, complete: false } : record);
  const coverage = {
    sessionsOffered: activeReviewable.length,
    sessionsRead: activeReviewable.filter(({ id }) => seenSessions.has(id)).length,
    sessionsScreened: records.filter(item => item.complete && work.get(item.id)?.screened).length,
    sessionsReviewed: records.filter((item) => item.complete).length,
    sessionsPartial: activeReviewable.filter((item) => seenSessions.has(item.id) && !records.some((record) => record.id === item.id && record.complete)).length,
  };
  // Only a completed run that received a target's full original note can
  // suppress another attempt on the same note and source versions.
  const complete = failures.size === 0 && coverage.sessionsReviewed === coverage.sessionsOffered && loop.turns > 0;
  const checked = complete ? maintenanceTargets.filter(readMaintenanceVersion) : [];
  if (diff.files.length === 0) {
    await clearShadow(paths, runId);
    if (failures.size > 0) {
      await state.completeDreamRun({ runId, status: 'failed', skipReason: '', error: 'unfinished-writes', finishedAt: Date.now() }, settledReads);
      await state.markDreamFailed?.('unfinished-writes').catch((error) => warn('record run failure', error));
      await save({ status: 'failed', stage: 'done', error: 'unfinished-writes', ...coverage, finishedAt: Date.now() });
      await clearCheckpoint();
      return finish({ ...coverage, ok: false, error: 'unfinished-writes', usage });
    }
    return await finishNoChanges(coverage, settledReads, checked);
  }
  let proofs = await citationProofs({ diff, shadowStore, baseStore: store, links, evidence });
  const heldClaims = new Map();
  const linked = new Set([...Object.keys(links), ...Object.values(links)]);
  for (const proof of proofs) {
    const { file, action, unsupportedClaims, claimReviews } = proof;
    if (action !== 'changed' || isWikiFile(file) || linked.has(file) || unsupportedClaims.length === 0) continue;
    const [before, after] = await Promise.all([store.readEntry(file), shadowStore.readEntry(file)]);
    if (!currentBody(before.body).trim() || statusHidingPage(before, memoryStatusOf(after))) continue;
    const body = supportedParagraphEdits({ before: before.body, after: after.body, claimReviews });
    if (body === null) continue;
    const quotes = evidence.filter((item) => item.file === file && item.verified === true);
    if (analyzeClaimSupport({ before: before.body, after: body, quotes }).unsupportedClaims.length > 0) continue;
    // Neither the proposed description (it describes the held claim) nor the live one (the old body) fits,
    // so describe what is kept: the first current line of the kept body, never the held paragraph.
    const keptLine = currentFactLines(stripObservedEvidence(body)).find((fact) => !fact.heading && !fact.fenced && fact.text.trim() !== '');
    const description = (keptLine?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
      || String(before.frontmatter.name ?? '').trim() || file.replace(/\.md$/u, '');
    await shadowStore.writeRawEntry(file, {
      body, description, name: before.frontmatter.name, type: before.frontmatter.type,
      sources: before.frontmatter.sources ?? [], sourceVersions: before.frontmatter.source_versions ?? [],
      // The shadow page already carries the evidence sessions writeNote recorded; the store merges them.
      expectedHash: proof.revision, source: { via: 'dream-agent' },
    });
    heldClaims.set(file, unsupportedClaims);
  }
  const refreshed = await refreshDraftedCitations({
    store,
    shadowStore,
    pages: [...diff.added, ...diff.changed].filter(isWikiFile),
    notes: new Set([...diff.added, ...diff.changed].filter((file) => !isWikiFile(file))),
  });
  if (heldClaims.size > 0 || refreshed) {
    proofs = (await citationProofs({ diff, shadowStore, baseStore: store, links, evidence }))
      .map((proof) => heldClaims.has(proof.file) ? { ...proof, heldClaims: heldClaims.get(proof.file) } : proof);
  }
  // The user must see that adoption would leave a guide on hold. Changed
  // conditions never inherit the old proof just because its words survived.
  for (const proof of proofs) {
    if (proof.action === 'removed' || !isWikiFile(proof.file)) continue;
    const guide = await shadowStore.readEntry(proof.file);
    const page = guide.frontmatter;
    const stale = await shadowStore.wikiModifiedSources(page.cited, page.cited_versions, undefined, page.cited_quotes, guide);
    for (const name of wikiNoteSources(page.cited)) {
      if (diff.removed.includes(name) && !stale.includes(name)) stale.push(name);
    }
    if (!stale.length) continue;
    proof.unsupportedClaims.push(`Wiki will need review after adoption. Changed sources: ${stale.join(', ')}`);
    proof.requiresExplicitReview = true;
  }
  const seenProposals = new Set(pendingDreams(stateAtStart)
    .flatMap((batch) => (batch.groups ?? []).map(({ fingerprint }) => fingerprint)));
  const groups = (await buildDreamGroups({ runId, files: diff.files, links, proofs, evidence, store, shadowStore, base: shadowBase }))
    .filter(({ fingerprint }) => !seenProposals.has(fingerprint));
  const changedFiles = new Set(groups.flatMap(({ files }) => files));
  const omittedFiles = diff.files.filter(({ file }) => !changedFiles.has(file));
  const omittedSessions = new Set(omittedFiles.flatMap(({ file }) => origins[file] ?? []));
  const reviewRecords = settledReads.filter(({ id }) => !omittedSessions.has(id));
  if (groups.length === 0) {
    await clearShadow(paths, runId);
    return finishNoChanges(coverage, reviewRecords, checked.filter(({ file }) => !omittedFiles.some((item) => item.file === file)));
  }
  diff.files = diff.files.filter(({ file }) => changedFiles.has(file));
  proofs = proofs.filter(({ file }) => changedFiles.has(file));
  const counts = Object.fromEntries(['added', 'changed', 'removed'].map((action) => [action, diff.files.filter((item) => item.action === action).length]));
  const summary = `Dream agent: proposed changes to ${diff.files.length} page(s)`;
  const [wikiBefore, wikiAfter] = await Promise.all([wikiUsage(store), wikiUsage(shadowStore)]);
  loopSignal.throwIfAborted();
  const revisions = new Map(proofs.map((item) => [item.file, item.revision]));
  const incompleteReview = coverage.sessionsReviewed < coverage.sessionsOffered;
  const outcome = { runId, status: 'ready', skipReason: failures.size > 0 ? 'unfinished-writes' : incompleteReview ? 'incomplete-review' : '',
    error: '', finishedAt: Date.now(), counts: diff.files.length, ...coverage };
  const reviewedCorrections = new Set(checked.filter(({ file }) => changedFiles.has(file)).map(({ file }) => file));
  const pendingRationales = Object.fromEntries(
    Object.entries(rationales).filter(([file, value]) => changedFiles.has(file) && typeof value === 'string' && value !== ''),
  );
  const draftDir = await sealDreamDraft(paths, runId, shadowStore, changedFiles);
  const baseFiles = new Set([...changedFiles, ...groups.flatMap(({ dependencies }) => dependencies), ...readFiles]);
  const pendingBase = Object.fromEntries(Object.entries(shadowBase).filter(([file]) => baseFiles.has(file)));
  await state.enqueueDreamPending({
    dir: draftDir,
    createdAt: Date.now(),
    runId,
    corrected: correctedAtStart.filter(({ file }) => !heldClaims.has(file) && (!automatic || reviewedCorrections.has(file))),
    summary,
    // Wiki size before -> after, shown beside the diff.
    wiki: { pages: [wikiBefore.pages, wikiAfter.pages], chars: [wikiBefore.chars, wikiAfter.chars] },
    base: pendingBase,
    files: diff.files,
    groups,
    counts,
    sessions: batchIds,
    reviewRecords,
    analysisFiles: work.size > 0 ? [...readFiles] : [],
    maintenance: maintenanceTargets.filter(({ file }) => changedFiles.has(file)),
    proposals: await proposalLines(diff, shadowStore, store),
    // Shown beside a change so the reviewer sees what they turned down before.
    rejectedBefore: Object.fromEntries(diff.files
      .map(({ file }) => [file, allRejected.filter((item) => rejectedFileOf(item) === file).slice(-3)])
      .filter(([, items]) => items.length > 0)),
    links,
    origins,
    ...(Object.keys(pendingRationales).length > 0 ? { rationales: pendingRationales } : {}),
    ...(usage ? { usage } : {}),
    proofs,
    evidence: evidence.filter((item) => revisions.has(item.file)).map((item) => ({ ...item, revision: revisions.get(item.file) })),
  }, outcome, checked.filter(({ file }) => !changedFiles.has(file)));
  await state.markRecallOutcomesReviewed?.(checked).catch((error) => warn('mark recall outcomes reviewed', error));
  await clearShadow(paths, runId).catch((error) => warn('remove working shadow', error));
  await state.markDreamDone?.({
    sessions: coverage.sessionsReviewed,
    ops: writes.length,
    summary,
    dialogue: !['targeted-maintenance', IMMEDIATE_DREAM].includes(manifest.reason),
  }).catch((error) => warn('record run statistics', error));
  await save({ ...outcome, stage: 'done' });
  await clearCheckpoint();
  return finish({
    ok: true,
    ready: true,
    summary,
    counts,
    files: diff.files,
    ops: writes.length,
    ...coverage,
    runId,
    usage,
    turns: loop.turns,
    ...(failures.size > 0 ? { warnings: ['unfinished-writes'] } : {}),
  });
}

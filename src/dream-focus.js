/**
 * The host-built focus list for automatic Dream maintenance.
 *
 * Corrected notes and broken source anchors qualify. Recall helps rank those
 * targets. Session review has its own scheduling path.
 */
import { checkSources } from './sources.js';
import { readMetrics } from './metrics.js';
import { isWikiFile, mapNoteFiles } from './store.js';
import { isCurrentPage } from './memory-body.js';
import { wikiCorrectionSources, wikiNoteSources } from './wiki-citations.js';
import { memoryHash, splitMemoryBody } from './write-review.js';
import { scanSecrets } from './secrets.js';
import { committedCorrectionEvidence, correctionCovered, usesSupersededValue } from './correction-coverage.js';
import { eventRole, eventText, isInjectedEvent } from './citation.js';
import { pendingDreams, pendingDreamSessions } from './dream-proposals.js';
import { describeRecallConcern, describeVerifiedProcedure, pendingCounterexamples, recallOutcomeEvidence, recallOutcomeSuspects,
  verifiedEnvironments } from './recall-outcomes.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const LIMITS = { corrected: 8, broken: 5, 'wiki-correction': 8, 'execution-feedback': 3, 'verified-procedure': 3 };
/** Notes whose sources are checked per focus build. */
const MAX_SOURCE_CHECKS = 50;

/**
 * Notes neither read nor recalled for `days`, and not written for `days` either.
 * Nothing is deleted; the list only hints at what could be archived.
 * @param {Array<{file:string, modified?:string}>} entries
 * @param {object} metrics normalized metrics
 * @returns {Array<{file:string, idleDays:number}>} longest idle first.
 */
export function archiveCandidates(entries, metrics, days, now = Date.now()) {
  const limit = Math.max(1, Number(days) || 60) * DAY_MS;
  const rows = metrics?.entries ?? {};
  const candidates = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const row = rows[entry.file] ?? {};
    const written = Date.parse(entry.modified ?? '');
    const last = Math.max(Number(row.lastReadAt) || 0, Number(row.lastRecallAt) || 0, Number.isFinite(written) ? written : 0);
    // A note with no timestamp at all has no age to judge.
    if (last > 0 && now - last > limit) candidates.push({ file: entry.file, idleDays: Math.floor((now - last) / DAY_MS) });
  }
  return candidates.sort((a, b) => b.idleDays - a.idleDays || a.file.localeCompare(b.file));
}

/** Select maintenance targets whose current inputs have not been reviewed. */
export async function buildFocus(pctx, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const wikiOnly = opts.wikiOnly === true;
  const [entries, metrics] = await Promise.all([pctx.store.listEntries('project'), readMetrics(pctx.paths)]);
  return focusFrom(pctx, entries, metrics, pctx.state.snapshot(), wikiOnly, opts.onUse === true, opts.sessionQuery);
}

async function focusFrom(pctx, entries, metrics, snapshot, wikiOnly = false, onUse = false, sessionQuery) {
  const awaiting = onUse ? pendingDreamSessions(snapshot) : new Set();
  const pendingMaintenance = new Set(onUse ? pendingDreams(snapshot).flatMap((batch) =>
    (batch.maintenance ?? []).filter(({ file }) => batch.files?.some((item) => item.file === file)).map(({ key }) => key)) : []);
  const corrected = new Set(snapshot.correctedFiles);
  const recentRecalls = ({ file }) => {
    const row = metrics.entries[file];
    return row?.lastRecallAt > snapshot.lastDreamAt ? row.recalls : 0;
  };
  const byRecall = (a, b) => recentRecalls(b) - recentRecalls(a);
  const active = !wikiOnly && corrected.size > 0 ? await pctx.store.listEntries('project', { currentOnly: true }) : [];
  const correctedTargets = await mapNoteFiles(wikiOnly ? [] : entries.filter(({ file }) => corrected.has(file)).sort(byRecall), async (entry) => {
    const currentVersion = snapshot.correctionVersions?.[entry.file];
    const confirmedCurrent = Boolean(currentVersion && snapshot.wikiCorrections?.[entry.file] === currentVersion);
    if (!confirmedCurrent) return { entry, reason: 'corrected' };
    const note = await pctx.store.readEntry(entry.file).catch(() => null);
    if (!note || !isCurrentPage(note.body)) return undefined;
    const before = splitMemoryBody(note.body).history.flatMap((line) => {
      const match = /^[-*]\s+Superseded:\s*(.+?)(?:\s+\(until \d{4}-\d{2}-\d{2}\).*)?$/iu.exec(line);
      return match ? [match[1]] : [];
    });
    if (before.length === 0) return undefined;
    const siblings = active.filter((other) => other.file !== entry.file && !isWikiFile(other.file))
      .filter((other) => usesSupersededValue(before, note.body, other.facts.map(({ text }) => text).join('\n')))
      .map(({ file }) => file);
    return siblings.length ? { entry, reason: 'corrected', siblings } : undefined;
  });
  const usedWithExpiredSource = (entry) => snapshot.recallSourceChecks?.[entry.file] === entry.revision;
  const cited = entries.filter((entry) => entry.sources?.length && (!onUse || usedWithExpiredSource(entry))).sort(byRecall);
  const broken = await mapNoteFiles(wikiOnly ? [] : cited.slice(0, MAX_SOURCE_CHECKS), async (entry) => {
    const check = await checkSources(pctx.paths.workspaceRoot || pctx.paths.projectRoot, entry.sources, { withRevision: true, expectedVersions: entry.sourceVersions });
    return check.broken.length ? { entry, check, reason: 'broken' } : undefined;
  });
  const knownFiles = new Set(entries.map(({ file }) => file));
  const revisions = new Map(entries.map(({ file, revision }) => [file, revision]));
  // Unreviewed failures of a cited note, as "file (session S, seq N)".
  const failedUse = (name) => pendingCounterexamples(snapshot.recallOutcomes?.[name], revisions.get(name))
    .filter(({ sessionId }) => !awaiting.has(sessionId) && pctx.state.flagsOf(sessionId).learn !== false)
    .map(({ sessionId, seq }) => `${name} (session ${sessionId}, seq ${seq})`);
  const wiki = (await mapNoteFiles(entries, async (entry) => {
    if (!isWikiFile(entry.file)) return undefined;
    const disputed = wikiNoteSources(entry.cited).filter((file) => knownFiles.has(file)).flatMap(failedUse);
    if (onUse && !usedWithExpiredSource(entry) && !disputed.length) return undefined;
    const correctedCited = wikiCorrectionSources(entry.cited, snapshot.wikiCorrections).filter((file) => knownFiles.has(file));
    const modifiedCited = entry.citedVersions
      ? (await pctx.store.wikiModifiedSources(entry.cited, entry.citedVersions)).filter((file) => knownFiles.has(file))
      : [];
    const related = [...new Set([...correctedCited, ...modifiedCited])];
    const missing = wikiNoteSources(entry.cited).filter((file) => !knownFiles.has(file));
    const unchecked = (await pctx.store.wikiUncheckedSources(entry.cited, knownFiles)).filter((file) => knownFiles.has(file));
    return related.length || missing.length || unchecked.length || disputed.length
      ? { entry, related, modifiedCited, missing, unchecked, disputed, reason: 'wiki-correction' } : undefined;
  })).sort((a, b) => byRecall(a.entry, b.entry));
  const brokenByFile = new Map(broken.map(({ entry, check }) => [entry.file, check]));
  const correctedFiles = new Set(correctedTargets.map(({ entry }) => entry.file));
  const alreadyTargeted = new Set([...wiki, ...correctedTargets, ...broken].map(({ entry }) => entry.file));
  const executionTargets = recapExecutionTargets(entries, snapshot, pctx, awaiting, alreadyTargeted);
  const verifiedTargets = wikiOnly ? [] : verifiedProcedureTargets(entries, snapshot, pctx, awaiting,
    new Set([...alreadyTargeted, ...executionTargets.map(({ entry }) => entry.file)]));
  const targets = wikiOnly ? wiki : [
    ...wiki,
    ...correctedTargets.map((target) => ({ ...target, check: brokenByFile.get(target.entry.file) })),
    ...broken.filter(({ entry }) => !correctedFiles.has(entry.file)),
    ...executionTargets,
    ...verifiedTargets,
  ];
  const counts = Object.fromEntries(Object.keys(LIMITS).map((reason) => [reason, 0]));
  const selected = [];
  for (const { entry, reason, check, related, modifiedCited, missing, unchecked, disputed, siblings, observations, verified } of targets) {
    if (counts[reason] >= LIMITS[reason]) continue;
    const { file } = entry;
    const note = await pctx.store.readEntry(file).catch(() => null);
    if (!note || note.revision !== entry.revision || (related && !isCurrentPage(note.body))) continue;
    const sources = check ?? ((!onUse || usedWithExpiredSource(entry))
      ? await checkSources(pctx.paths.workspaceRoot || pctx.paths.projectRoot, entry.sources, { withRevision: true, expectedVersions: entry.sourceVersions })
      : { items: [], broken: [] });
    const version = memoryHash(note.raw);
    const inputs = [version, snapshot.correctionVersions?.[file], sources.items];
    if (related) {
      const citedHashes = await Promise.all(related.map(async (name) => [
        name,
        snapshot.wikiCorrections?.[name] ?? (await pctx.store.entryBodyHash?.(name).catch(() => '')),
      ]));
      inputs.push(citedHashes);
    }
    if (missing?.length) inputs.push(missing);
    if (disputed?.length) inputs.push(disputed);
    if (unchecked?.length) inputs.push(await Promise.all(unchecked.map(async (name) => {
      const cited = entries.find(({ file }) => file === name);
      return [name, cited.revision, (await checkSources(pctx.paths.workspaceRoot || pctx.paths.projectRoot, cited.sources,
        { withRevision: true, expectedVersions: cited.sourceVersions })).items];
    })));
    if (siblings?.length) inputs.push(siblings.map((name) => [name, active.find(({ file }) => file === name)?.revision]));
    if (observations) inputs.push(observations);
    const key = memoryHash(JSON.stringify(inputs));
    if (!wikiOnly && (snapshot.dreamMaintenance?.[file] === key || pendingMaintenance.has(key))) continue;
    selected.push({ file, reason, version, key, brokenSources: sources.broken, related, modifiedCited, missing, unchecked, disputed, siblings, observations,
      ...(observations ? { recall: { revision: entry.revision, observations: observations.map(({ kind, sessionId, seq }) => ({ kind, sessionId, seq })),
        ...(verified ? { verified } : {}) } } : {}) });
    counts[reason] += 1;
  }
  const files = selected.map(({ file, reason }) => ({ file, reason }));
  const parts = selected.map(({ file, reason, brokenSources, related, modifiedCited, missing, unchecked, disputed, siblings, observations }) => {
    if (reason === 'verified-procedure') return `- ${file}: ${describeVerifiedProcedure(observations)}`;
    if (observations) return `- ${file}: ${describeRecallConcern(observations)}`;
    if (related) {
      const modifiedSet = new Set(modifiedCited ?? []);
      const userUpdated = related.filter((name) => !modifiedSet.has(name) || snapshot.wikiCorrections?.[name]);
      const diskEdited = related.filter((name) => modifiedSet.has(name) && !snapshot.wikiCorrections?.[name]);
      const updated = userUpdated.length ? `user corrected ${userUpdated.join(', ')}. Read and cite the corrected notes when updating the page.` : '';
      const edited = diskEdited.length ? `cited notes modified on disk: ${diskEdited.join(', ')}. Re-check and update the page.` : '';
      const lost = missing?.length ? `cited notes missing: ${missing.join(', ')}. Recheck affected claims against surviving evidence, then update or retire the page.` : '';
      const anchors = unchecked?.length ? `repository anchors need review for ${unchecked.join(', ')}. Recheck those notes before treating the guide as current.` : '';
      const failed = disputed?.length ? `cited notes failed when their recalled step was run, not reviewed yet: ${disputed.join(', ')}. Read those events; if this guide repeats the failed step, narrow it to the conditions that still work.` : '';
      return `- ${file}: ${[updated, edited, lost, anchors, failed].filter(Boolean).join(' ')}`;
    }
    const [first] = brokenSources;
    const correction = reason === 'corrected'
      ? (siblings?.length
        ? `user confirmed a correction here; current notes still using a superseded value: ${siblings.join(', ')}`
        : 'user correction')
      : '';
    const anchor = first && (scanSecrets(first.source).matches.length ? '[redacted anchor]' : JSON.stringify(first.source.slice(0, 120)));
    const failed = first ? `source anchor ${anchor} reported ${first.status}` + (brokenSources.length > 1 ? `, plus ${brokenSources.length - 1} more` : '') : '';
    return `- ${file}: ${[correction, failed].filter(Boolean).join('. ')}`;
  });
  const queue = wikiOnly ? [] : (snapshot.correctionQueue ?? [])
    .filter(({ sessionId }) => pctx.state.flagsOf(sessionId).learn !== false);
  // Older builds could record a committed write and still enqueue its correction.
  const sessions = new Map();
  const settledCorrections = await mapNoteFiles(queue, async (item) => {
    const saved = snapshot.extractWrittenSessions?.[item.sessionId];
    if (!saved || saved.lastSeq < item.seq || !item.snippet) return undefined;
    let request = item.snippet;
    if (request.length >= 180) {
      if (typeof sessionQuery?.readSession !== 'function') return undefined;
      if (!sessions.has(item.sessionId)) {
        sessions.set(item.sessionId, Promise.resolve().then(() => sessionQuery.readSession(item.sessionId)).catch(() => null));
      }
      const session = await sessions.get(item.sessionId);
      const event = session?.events?.find(({ seq }) => seq === item.seq);
      if (event?.type !== 'user/message' || isInjectedEvent(event) || eventRole(event) !== 'user') return undefined;
      request = eventText(event);
      if (scanSecrets(request).matches.length) return undefined;
    }
    const projectFiles = saved.files.map((file) => file.replace(/^project\//u, '')).filter((file) => knownFiles.has(file));
    const written = await committedCorrectionEvidence(pctx.store, projectFiles, request);
    return correctionCovered(request, written) ? item : undefined;
  });
  const settledIds = new Set(settledCorrections.map(({ id }) => id));
  const pendingCorrections = queue.filter(({ id, sessionId }) => !settledIds.has(id) && !awaiting.has(sessionId)).slice(-5);
  const queueLines = pendingCorrections.map((item) =>
    `- session ${item.sessionId} (seq ${item.seq}, topic ${item.topic}): explicit correction missed by auto-extract — ${JSON.stringify(item.snippet)}`);
  const text = (files.length === 0 && queueLines.length === 0) ? ''
    : `For maintenance, check these items in priority order. Anchor failures are lookup results. Verify the fact and its scope before changing or retiring it.${queueLines.length ? ' For missed corrections, read the offered source session and cite the original user event.' : ''}\n${[...parts, ...queueLines].join('\n')}`;
  // A failed use of a cited note waits for the same Dream as the note's own review.
  const bypassMinSessions = selected.some(({ reason, siblings, brokenSources, related, missing, unchecked }) =>
    (reason === 'wiki-correction' && (related.length || missing.length || unchecked.length))
    || brokenSources.length > 0
    || (reason === 'corrected' && Array.isArray(siblings) && siblings.length > 0))
    || queueLines.length > 0;
  return {
    files,
    text,
    bypassMinSessions,
    settledCorrections,
    correctionSessions: [...new Set([...pendingCorrections.map(({ sessionId }) => sessionId),
      ...selected.flatMap(({ observations }) => observations?.map(({ sessionId }) => sessionId) ?? [])])],
    maintenance: selected.map(({ file, version, key, related, recall }) => ({ file, version, key, ...(related ? { related } : {}), ...(recall ? { recall } : {}) })),
  };
}

function recapExecutionTargets(entries, snapshot, pctx, awaiting, alreadyTargeted) {
  const usable = ({ sessionId }) => !awaiting.has(sessionId) && pctx.state.flagsOf(sessionId).learn !== false;
  const plain = ({ reviewed: _reviewed, ...item }) => item;
  return recallOutcomeSuspects(entries, snapshot).flatMap(({ entry, outcome }) => {
    if (alreadyTargeted.has(entry.file)) return [];
    const counterexamples = pendingCounterexamples(outcome, entry.revision).filter(usable).slice(-2);
    if (!counterexamples.length) return [];
    const successes = outcome.revision === entry.revision
      ? recallOutcomeEvidence(outcome).filter((item) => item.kind === 'helped' && usable(item)).slice(-2) : [];
    return [{ entry, observations: [...counterexamples, ...successes].map(plain), reason: 'execution-feedback' }];
  });
}

/** Procedures verified in two sessions that Dream has not yet considered for the Wiki. */
function verifiedProcedureTargets(entries, snapshot, pctx, awaiting, alreadyTargeted) {
  return entries.flatMap((entry) => {
    if (alreadyTargeted.has(entry.file) || isWikiFile(entry.file) || entry.historical || entry.snapshot) return [];
    const outcome = snapshot.recallOutcomes?.[entry.file];
    const verified = verifiedEnvironments(outcome, entry.revision).filter((name) => !outcome.verifiedReviewed?.includes(name));
    const observations = (outcome?.observations ?? []).filter((item) => item.kind === 'helped' && item.revision === entry.revision
      && verified.includes(item.environment) && !awaiting.has(item.sessionId) && pctx.state.flagsOf(item.sessionId).learn !== false)
      .map(({ reviewed: _reviewed, ...item }) => item);
    return observations.length >= 2 ? [{ entry, observations, verified, reason: 'verified-procedure' }] : [];
  }).sort((a, b) => snapshot.recallOutcomes[b.entry.file].lastAt - snapshot.recallOutcomes[a.entry.file].lastAt
    || a.entry.file.localeCompare(b.entry.file));
}

const SUSPECT_LIMITS = { dismissed: 8 };

/**
 * The notes Dream is told to look at first, from signals the host has: a user
 * correction since the last Dream, a source anchor that no longer resolves, a
 * dismissal in recall ("Not relevant").
 * The host does not judge whether a note is wrong; each entry says why it is
 * listed and which session the note came from, if it names one.
 * @returns {Promise<Array<{file:string, reasons:string[], sourceSession:string}>>}
 */
export async function buildSuspects(pctx, { onUse = false } = {}) {
  const [entries, metrics] = await Promise.all([pctx.store.listEntries('project'), readMetrics(pctx.paths)]);
  const snapshot = pctx.state.snapshot();
  const focus = await focusFrom(pctx, entries, metrics, snapshot, false, onUse);
  const byFile = new Map(entries.map((entry) => [entry.file, entry]));
  const suspects = new Map();
  const reviewedSources = new Map();
  const add = (file, reason) => {
    if (!byFile.has(file)) return;
    suspects.set(file, [...(suspects.get(file) ?? []), reason]);
  };
  for (const { file, reason } of focus.files) {
    if (reason === 'corrected' || reason === 'broken') {
      add(file, reason === 'corrected' ? 'the user corrected it since the last Dream' : 'a source anchor in its frontmatter no longer resolves');
    }
  }
  for (const { entry, observations } of recapExecutionTargets(entries, snapshot, pctx, pendingDreamSessions(snapshot), new Set()).slice(0, SUSPECT_LIMITS.dismissed)) {
    add(entry.file, describeRecallConcern(observations));
    reviewedSources.set(entry.file, observations.map(({ sessionId }) => sessionId));
  }
  const dismissed = new Set(Object.values(snapshot.recallDismissals ?? {}).flat()
    .filter((ref) => typeof ref === 'string' && ref.startsWith('project/')).map((ref) => ref.slice('project/'.length)));
  [...dismissed].slice(-SUSPECT_LIMITS.dismissed).forEach((file) => add(file, 'the user dismissed it in recall as not relevant'));
  return [...suspects].map(([file, reasons]) => ({ file, reasons, sourceSession: byFile.get(file).sourceSession || '',
    ...(reviewedSources.has(file) ? { reviewSessions: reviewedSources.get(file) } : {}) }));
}

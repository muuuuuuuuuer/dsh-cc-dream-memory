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
import { memoryHash } from './write-review.js';
import { scanSecrets } from './secrets.js';
import { similarEntries } from './policy.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const LIMITS = { corrected: 8, broken: 5, 'wiki-correction': 8 };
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
  const config = opts.config && typeof opts.config === 'object' ? opts.config : opts;
  const [entries, metrics] = await Promise.all([pctx.store.listEntries('project'), readMetrics(pctx.paths)]);
  return focusFrom(pctx, entries, metrics, pctx.state.snapshot(), wikiOnly, config);
}

async function focusFrom(pctx, entries, metrics, snapshot, wikiOnly = false, config = {}) {
  const corrected = new Set(snapshot.correctedFiles);
  const recentRecalls = ({ file }) => {
    const row = metrics.entries[file];
    return row?.lastRecallAt > snapshot.lastDreamAt ? row.recalls : 0;
  };
  const byRecall = (a, b) => recentRecalls(b) - recentRecalls(a);
  const correctedTargets = wikiOnly ? [] : entries.filter(({ file }) => corrected.has(file)).sort(byRecall).flatMap((entry) => {
    const currentVersion = snapshot.correctionVersions?.[entry.file];
    const confirmedCurrent = Boolean(currentVersion && snapshot.wikiCorrections?.[entry.file] === currentVersion);
    if (!confirmedCurrent) return [{ entry, reason: 'corrected' }];
    const nonWikiOthers = entries.filter((other) => other.file !== entry.file && !isWikiFile(other.file));
    const similar = similarEntries({ candidate: entry, entries: nonWikiOthers, config });
    if (similar.action !== 'duplicate' && similar.advisory !== true) return [];
    const siblings = similar.action === 'duplicate'
      ? [similar.existingFile]
      : (similar.candidates ?? []).map((item) => item.file);
    return [{ entry, reason: 'corrected', siblings }];
  });
  const cited = entries.filter((entry) => entry.sources?.length).sort(byRecall);
  const broken = await mapNoteFiles(wikiOnly ? [] : cited.slice(0, MAX_SOURCE_CHECKS), async (entry) => {
    const check = await checkSources(pctx.paths.projectRoot, entry.sources, { withRevision: true, expectedVersions: entry.sourceVersions });
    return check.broken.length ? { entry, check, reason: 'broken' } : undefined;
  });
  const knownFiles = new Set(entries.map(({ file }) => file));
  const wiki = (await mapNoteFiles(entries, async (entry) => {
    if (!isWikiFile(entry.file)) return undefined;
    const correctedCited = wikiCorrectionSources(entry.cited, snapshot.wikiCorrections).filter((file) => knownFiles.has(file));
    const modifiedCited = entry.citedVersions
      ? (await pctx.store.wikiModifiedSources(entry.cited, entry.citedVersions)).filter((file) => knownFiles.has(file))
      : [];
    const related = [...new Set([...correctedCited, ...modifiedCited])];
    const missing = wikiNoteSources(entry.cited).filter((file) => !knownFiles.has(file));
    return related.length || missing.length ? { entry, related, modifiedCited, missing, reason: 'wiki-correction' } : undefined;
  })).sort((a, b) => byRecall(a.entry, b.entry));
  const brokenByFile = new Map(broken.map(({ entry, check }) => [entry.file, check]));
  const correctedFiles = new Set(correctedTargets.map(({ entry }) => entry.file));
  const targets = wikiOnly ? wiki : [
    ...wiki,
    ...correctedTargets.map((target) => ({ ...target, check: brokenByFile.get(target.entry.file) })),
    ...broken.filter(({ entry }) => !correctedFiles.has(entry.file)),
  ];
  const counts = { corrected: 0, broken: 0, 'wiki-correction': 0 };
  const selected = [];
  for (const { entry, reason, check, related, modifiedCited, missing, siblings } of targets) {
    if (counts[reason] >= LIMITS[reason]) continue;
    const { file } = entry;
    const note = await pctx.store.readEntry(file).catch(() => null);
    if (!note || note.revision !== entry.revision || (related && !isCurrentPage(note.body))) continue;
    const sources = check ?? await checkSources(pctx.paths.projectRoot, entry.sources, { withRevision: true, expectedVersions: entry.sourceVersions });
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
    if (siblings?.length) inputs.push(siblings);
    const key = memoryHash(JSON.stringify(inputs));
    if (!wikiOnly && snapshot.dreamMaintenance?.[file] === key) continue;
    selected.push({ file, reason, version, key, brokenSources: sources.broken, related, modifiedCited, missing, siblings });
    counts[reason] += 1;
  }
  const files = selected.map(({ file, reason }) => ({ file, reason }));
  const parts = selected.map(({ file, reason, brokenSources, related, modifiedCited, missing, siblings }) => {
    if (related) {
      const modifiedSet = new Set(modifiedCited ?? []);
      const userUpdated = related.filter((name) => !modifiedSet.has(name) || snapshot.wikiCorrections?.[name]);
      const diskEdited = related.filter((name) => modifiedSet.has(name) && !snapshot.wikiCorrections?.[name]);
      const updated = userUpdated.length ? `user corrected ${userUpdated.join(', ')}. Read and cite the corrected notes when updating the page.` : '';
      const edited = diskEdited.length ? `cited notes modified on disk: ${diskEdited.join(', ')}. Re-check and update the page.` : '';
      const lost = missing?.length ? `cited notes missing: ${missing.join(', ')}. Recheck affected claims against surviving evidence, then update or retire the page.` : '';
      return `- ${file}: ${[updated, edited, lost].filter(Boolean).join(' ')}`;
    }
    const [first] = brokenSources;
    const correction = reason === 'corrected'
      ? (siblings?.length
        ? `user confirmed a correction here; check similar note(s) (${siblings.join(', ')}) for stale copies`
        : 'user correction')
      : '';
    const anchor = first && (scanSecrets(first.source).matches.length ? '[redacted anchor]' : JSON.stringify(first.source.slice(0, 120)));
    const failed = first ? `source anchor ${anchor} reported ${first.status}` + (brokenSources.length > 1 ? `, plus ${brokenSources.length - 1} more` : '') : '';
    return `- ${file}: ${[correction, failed].filter(Boolean).join('. ')}`;
  });
  const queue = Array.isArray(snapshot.correctionQueue) ? snapshot.correctionQueue : [];
  const queueLines = queue.slice(-5).map((item) =>
    `- session ${item.sessionId} (seq ${item.seq}, topic ${item.topic}): explicit correction missed by auto-extract — ${JSON.stringify(item.snippet)}`);
  const text = (files.length === 0 && queueLines.length === 0) ? ''
    : `For maintenance, check these notes in priority order. Anchor failures are lookup results. Verify the fact and its scope before changing or retiring it.\n${[...parts, ...queueLines].join('\n')}`;
  const bypassMinSessions = selected.some(({ reason, siblings, brokenSources }) => reason === 'wiki-correction'
    || brokenSources.length > 0
    || (reason === 'corrected' && Array.isArray(siblings) && siblings.length > 0))
    || queueLines.length > 0;
  return {
    files,
    text,
    bypassMinSessions,
    maintenance: selected.map(({ file, version, key, related }) => ({ file, version, key, ...(related ? { related } : {}) })),
  };
}

const SUSPECT_LIMITS = { dismissed: 8, archive: 8 };

/**
 * The notes Dream is told to look at first, from signals the host has: a user
 * correction since the last Dream, a source anchor that no longer resolves, a
 * dismissal in recall ("Not relevant"), or no read or recall for a long time.
 * The host does not judge whether a note is wrong; each entry says why it is
 * listed and which session the note came from, if it names one.
 * @returns {Promise<Array<{file:string, reasons:string[], sourceSession:string}>>}
 */
export async function buildSuspects(pctx, config = {}) {
  const [entries, metrics] = await Promise.all([pctx.store.listEntries('project'), readMetrics(pctx.paths)]);
  const snapshot = pctx.state.snapshot();
  const focus = await focusFrom(pctx, entries, metrics, snapshot, false, config);
  const byFile = new Map(entries.map((entry) => [entry.file, entry]));
  const suspects = new Map();
  const add = (file, reason) => {
    if (!byFile.has(file)) return;
    suspects.set(file, [...(suspects.get(file) ?? []), reason]);
  };
  for (const { file, reason } of focus.files) {
    if (reason !== 'wiki-correction') add(file, reason === 'corrected' ? 'the user corrected it since the last Dream' : 'a source anchor in its frontmatter no longer resolves');
  }
  const dismissed = new Set(Object.values(snapshot.recallDismissals ?? {}).flat()
    .filter((ref) => typeof ref === 'string' && ref.startsWith('project/')).map((ref) => ref.slice('project/'.length)));
  [...dismissed].slice(-SUSPECT_LIMITS.dismissed).forEach((file) => add(file, 'the user dismissed it in recall as not relevant'));
  const days = config.archiveHintDays;
  archiveCandidates(entries, metrics, days).slice(0, SUSPECT_LIMITS.archive)
    .forEach(({ file, idleDays }) => add(file, `not read or recalled for ${idleDays} days`));
  return [...suspects].map(([file, reasons]) => ({ file, reasons, sourceSession: byFile.get(file).sourceSession || '' }));
}

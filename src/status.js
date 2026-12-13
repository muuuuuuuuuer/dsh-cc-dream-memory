/** Status summaries and composition of the independent command and panel services. */

import fs from 'node:fs/promises';
import { VERSION, buildHealth } from './meta.js';
import { buildIdentity } from './build-id.js';
import { dreamRunOutcome, listRunManifests, summarizeRun } from './dream-run.js';
import { openingDirectories } from './opening.js';
import { checkSources } from './sources.js';
import { pendingProposalViews } from './dream-proposals.js';
import { emptyWikiSummary, wikiOverview } from './wiki.js';
import { isWikiFile } from './store-format.js';
import { mapNoteFiles } from './async-io.js';
import { isCurrentPage, memoryStatusOf } from './memory-body.js';
import { matchesRecord, readLedger } from './verification-ledger.js';
import { resolveEffectiveTrust } from './trust.js';
import { outcomeTotals, pendingCounterexamples, verifiedEnvironments, visibleFeedback } from './recall-outcomes.js';
import { readMetrics } from './metrics.js';
import { pick, requireStore } from './status-common.js';
import { createSettingsService } from './status-settings.js';
import { createNoteService } from './status-notes.js';
import { createBackupService } from './status-backups.js';
import { createDreamService } from './status-dream.js';

/**
 * Version of the data contract between this backend and client.js. The page
 * compares it with its own and says so when the running backend is older
 * (the host keeps imported modules until it restarts).
 */
export const UI_API = 5;

/** Changelog tail length used by the UI. */
export const DEFAULT_LOG_LINES = 40;

/** Config fields the UI needs (no secrets, no paths beyond the memory root). */
export const CONFIG_FIELDS = Object.freeze([
  'enabled',
  'autoMemoryEnabled',
  'autoDreamEnabled',
  'dreamAnalyzerProvider',
  'dreamAnalyzerModel',
  'indexMaxLines',
  'indexMaxBytes',
  'autoRecallMaxFiles',
  'autoRecallMaxChars',
  'recallMode',
  'recallModel',
  'autoExtract',
  'autoExtractEveryTurns',
  'autoExtractIdleMs',
  'autoExtractMaxItems',
  'subagentMemory',
  'userMemory',
  'autoExtractSkipExternal',
  'dreamAllowDelete',
  'dreamMaxSessions',
  'wikiPageMaxChars',
  'wikiTotalMaxChars',
  'dreamYieldToSubagents',
  'rulesMaxChars',
  'policyDuplicateThreshold',
  'policySuggestThreshold',
  'projectId',
  'keepHistory',
  'historyMaxPerFile',
]);

/** State fields the UI needs. */
export const STATE_FIELDS = Object.freeze([
  'lastDreamAt',
  'lastDreamAttemptAt',
  'lastDreamSummary',
  'lastDreamSessions',
  'lastDreamOps',
  'lastDreamDecision',
  'lastError',
  'consecutiveFailures',
  'lastExtractAt',
  'lastExtractReason',
  'lastExtractWritten',
  'lastExtractIncomplete',
  'extractDaily',
  'lastDreamSkipReason',
  'correctedFiles',
  'counters',
  'sessionsSince',
]);

/** Error codes that are caller mistakes (HTTP maps them to 400). */
export const BAD_REQUEST_CODES = Object.freeze([
  'invalid-dream-model',
  'invalid-kind',
  'wiki-readonly',
  'WIKI_LINKS',
  'invalid-id',
  'invalid-file',
  'invalid-files',
  'invalid-indexes',
  'invalid-scope',
  'invalid-query',
  'invalid-name',
  'invalid-path',
  'unknown-action',
  'no-toggle-field',
  'INVALID_ID',
]);

/**
 * A wiki page's own fields for the panel. `verified` is the day Dream last
 * checked the page, a string; the ledger's `verified` object belongs to notes.
 */
function withWikiFields(entry) {
  if (!isWikiFile(entry.file)) return entry;
  const { wikiVerified, ...rest } = entry;
  return { ...rest, category: entry.category ?? '', hub: entry.hub === true, verified: wikiVerified ?? '', cited: entry.cited ?? [] };
}

/**
 * Every project note's body, read once: file -> body, or null when it cannot be read.
 * @returns {Promise<Map<string, string|null>>}
 */
export async function readNoteBodies(store, entries, scope = 'project') {
  const pairs = await mapNoteFiles(Array.isArray(entries) ? entries : [], async ({ file }) => {
    try {
      const read = await store.readEntry(file, scope);
      return [file, typeof read?.body === 'string' ? read.body : ''];
    } catch {
      return [file, null];
    }
  });
  return new Map(pairs);
}

/**
 * Trust facts for the UI, per entry: whether the
 * page is current, whether the host ledger verified exactly this content (or
 * verified an older version). Read-only; an unreadable page reports as
 * unverified.
 * @returns {Promise<object[]>}
 */
/**
 * The six counts `/memory status` shows, all from data already kept: repeated corrections, the
 * outcomes of enforced rules, the two positive counts (kept apart), the recall funnel, Dream's
 * run results with their raw error codes, and Wiki health.
 */
export function statusMeasures({ snapshot = {}, metrics = { entries: {} }, dreamRuns = [], wiki = {} } = {}) {
  const rows = Object.values(snapshot.recallOutcomes ?? {});
  const sum = (key) => rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
  const counters = snapshot.counters ?? {};
  const finished = dreamRuns.filter((run) => ['done', 'failed'].includes(run?.status));
  const errors = {};
  for (const run of finished.filter((item) => item.status === 'failed')) {
    const code = run.errorDetail?.code || run.error || 'unknown';
    errors[code] = (errors[code] ?? 0) + 1;
  }
  const chars = Number(wiki.chars) || 0;
  return {
    repeatedCorrections: rows.filter((row) => (Number(row.contradicted) || 0) >= 2).length,
    blocks: { denied: counters.blockDenied ?? 0, rerouted: counters.blockRerouted ?? 0, recovered: counters.blockRecovered ?? 0,
      stillFailing: counters.blockStillFailing ?? 0, wrong: counters.blockWrong ?? 0, held: counters.blockHeld ?? 0 },
    positive: { followedAndPassed: sum('followed'), followedAfterEarlierFailure: sum('followedAfterFailure'), originalCheckRecovered: sum('recovered') },
    funnel: { recalled: Object.values(metrics.entries ?? {}).reduce((total, row) => total + (Number(row.recalls) || 0), 0),
      acted: sum('executed') + sum('helped') + sum('failed') + sum('followed'), passed: sum('helped') + sum('followed'), failed: sum('failed') },
    dream: { runs: finished.length, succeeded: finished.length - Object.values(errors).reduce((total, count) => total + count, 0), errors },
    wiki: { pages: Number(wiki.pages) || 0, charsPerNoteChars: Number(wiki.notesChars) > 0 ? Number((chars / wiki.notesChars).toFixed(2)) : null,
      invalidFacts: (wiki.health ?? []).filter(({ kind }) => ['needs-review', 'broken-link', 'stale'].includes(kind)).length },
  };
}

export async function annotateTrust(store, entries, { scope = 'project', bodies, projectRoot = '', recallOutcomes } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const ledger = await readLedger(store, scope);
  return mapNoteFiles(list, async (entry) => {
    let body = null;
    if (bodies?.has(entry.file)) {
      body = bodies.get(entry.file);
    } else {
      try {
        const read = await store.readEntry(entry.file, scope);
        body = typeof read?.body === 'string' ? read.body : '';
      } catch {
        body = null;
      }
    }
    const record = ledger.entries[entry.file];
    const trusted = body !== null
      && matchesRecord(record, { name: entry.name, description: entry.description, body });
    const verificationKind = trusted
      ? (record.source === 'user-explicit' ? 'user-confirmed' : 'quote-found')
      : 'none';
    let sourcesStatus = '';
    if (projectRoot && Array.isArray(entry.sources) && entry.sources.length > 0) {
      const expectedVersions = entry.sourceVersions ?? {};
      const check = await checkSources(projectRoot, entry.sources, { expectedVersions }).catch(() => null);
      if (check?.items?.length) {
        if (check.broken.some((item) => item.status === 'changed')) sourcesStatus = 'changed';
        else if (check.broken.length > 0) sourcesStatus = 'broken';
        else if (check.items.every((item) => item.status === 'ok' && item.fingerprint && Object.hasOwn(expectedVersions, item.source))) {
          sourcesStatus = 'checked';
        }
        else sourcesStatus = 'unknown';
      }
    }
    const outcomeRow = recallOutcomes?.[entry.file];
    const totals = outcomeTotals(outcomeRow, entry.revision);
    // Keep unresolved earlier failures visible to reviewers, separate from current counts.
    const pendingReview = pendingCounterexamples(outcomeRow, entry.revision).length > 0;
    const outcomes = totals || pendingReview ? {
      ...(totals ?? { helped: 0, executed: 0, failed: 0, contradicted: 0 }),
      verified: verifiedEnvironments(outcomeRow, entry.revision).length > 0,
      pendingReview,
    } : null;
    const annotated = {
      ...entry,
      status: memoryStatusOf(entry),
      current: body === null ? true : isCurrentPage(entry),
      verified: trusted ? { date: String(record.date ?? ''), source: String(record.source ?? '') } : null,
      verifiedOutdated: Boolean(record) && !trusted,
      verificationKind,
      ...(sourcesStatus ? { sourcesStatus } : {}),
      ...(outcomes ? { outcomes } : {}),
    };
    return {
      ...annotated,
      effectiveTrust: resolveEffectiveTrust(annotated),
    };
  });
}

/** Last `count` non-empty lines of a text file ('' when the file is absent). */
export async function readTail(file, count) {
  try {
    const text = await fs.readFile(file, 'utf8');
    const lines = text.split(/\r?\n/).filter((line) => line !== '');
    return lines.slice(-Math.max(1, Math.trunc(count))).join('\n');
  } catch {
    return '';
  }
}

export { lossless } from './status-common.js';
export { recordUserConfirmedSave } from './verification-ledger.js';
export { listBatches } from './status-backups.js';
export { TOGGLE_FIELDS } from './status-settings.js';

/** The same interface serves the command line and HTTP. */
export function createStatusService(rt) {
  const settings = createSettingsService(rt);
  function overridesOf() {
    return { ...rt.overrides() };
  }

  async function recentDreamRuns(pctx) {
    try {
      const manifests = await listRunManifests(pctx?.paths, 5);
      const live = new Set(await rt.liveDreamRunIds());
      return manifests.map((entry) => summarizeRun(entry.manifest, {
        running: live.has(entry.runId), checkpoint: entry.checkpoint, outcome: dreamRunOutcome(pctx.state, entry.runId),
      }));
    } catch {
      return [];
    }
  }

  /**
   * The canonical `/status` payload.
   * @param {object} pctx project context
   * @param {{sessionId?:string,includeDreamCoverage?:boolean}} [options]
   */
  async function status(pctx, options = {}) {
    const config = rt.config;
    const store = requireStore(pctx);
    const rulesValue = settings.rules(pctx);
    const [index, entries, trashCount, changelogTail, user, dreamRuns, dreamTasks] = await Promise.all([
      store.injectedIndex('project'),
      store.listEntries('project'),
      store.countTrash().catch(() => 0),
      readTail(pctx?.paths?.changelogFile, DEFAULT_LOG_LINES),
      rt.userContext?.(pctx),
      recentDreamRuns(pctx),
      options.includeDreamCoverage === false ? undefined
        : Promise.resolve().then(() => rt.dreamCoverage(pctx)).catch(() => ({ total: 0, counts: {}, sessions: [] })),
    ]);
    // Every note body is read once here and shared by the trust marks and the wiki overview.
    const bodies = await readNoteBodies(store, entries);
    const snapshot = visibleFeedback(pctx?.state?.snapshot());
    const [trustedEntries, health, userEntries] = await Promise.all([
      annotateTrust(store, entries, { bodies, projectRoot: pctx?.paths?.workspaceRoot || pctx?.paths?.projectRoot, recallOutcomes: snapshot.recallOutcomes }).catch(() => entries),
      buildHealth({ runtime: rt, projectContext: pctx, rules: rulesValue, entries }),
      user ? annotateTrust(user.store, await user.store.listEntries('project')) : [],
    ]);
    const stateView = pick(snapshot, STATE_FIELDS);
    stateView.dreamProposals = pendingProposalViews(snapshot);
    stateView.settledCorrectionCount = snapshot.settledCorrections?.length ?? 0;
    stateView.openCorrectionCount = snapshot.correctionQueue?.length ?? 0;
    const wiki = (await wikiOverview({ store, entries, bodies, config, corrections: snapshot.wikiCorrections }).catch(() => null))?.summary ?? emptyWikiSummary(config);
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';

    return {
      ok: true,
      version: VERSION,
      uiApi: UI_API,
      build: buildIdentity(),
      project: {
        projectRoot: String(pctx?.paths?.projectRoot ?? ''),
        memoryDir: String(pctx?.paths?.memoryDir ?? ''),
        projectId: String(pctx?.paths?.projectId ?? pctx?.identity?.projectId ?? ''),
      },
      config: { ...pick(config, CONFIG_FIELDS), recallSettings: true },
      overrides: overridesOf(),
      index: {
        text: index.text,
        lines: index.lines,
        bytes: index.bytes,
        truncated: index.truncated,
        overflow: index.overflow,
        maxLines: index.maxLines,
        maxBytes: index.maxBytes,
      },
      injection: {
        recallMode: typeof config.recallMode === 'string' ? config.recallMode : 'agent',
        autoExtract: config.autoExtract === true,
        subagentMemory: config.subagentMemory === 'shared' ? 'shared' : 'off',
      },
      entries: trustedEntries.map(withWikiFields),
      wiki,
      userMemory: {
        mode: config.userMemory === 'project' ? 'project' : 'global',
        memoryDir: user ? String(user.paths.memoryDir) : '',
        entries: userEntries,
      },
      ...(sessionId === '' ? {} : (() => {
        const lastRecall = rt.getLastRecall?.(sessionId);
        return { session: { id: sessionId, ...rt.sessionFlags(pctx, sessionId), ...(lastRecall ? { lastRecall } : {}) } };
      })()),
      state: stateView,
      measures: statusMeasures({ snapshot, metrics: await readMetrics(pctx?.paths).catch(() => ({ entries: {} })), dreamRuns, wiki }),
      dreamRuns,
      ...(dreamTasks === undefined ? {} : { dreamTasks }),
      changelogTail,
      trashCount,
      rules: rulesValue,
      subagentPolicy: {
        mode: config.subagentMemory === 'shared' ? 'shared' : 'off',
      },
      health,
    };
  }

  async function openingPreview(pctx, sessionId) {
    const config = rt.config;
    if (!config.enabled || !config.autoMemoryEnabled) return null;
    await pctx.state?.read?.();
    if (pctx.state?.flagsUnavailable || (sessionId && rt.sessionFlags(pctx, sessionId).isolate)) return null;
    return openingDirectories(rt, pctx, config.recallMode);
  }

  async function chipStatus(pctx, sessionId) {
    const config = pick(rt.config, ['enabled', 'autoMemoryEnabled', 'indexMaxLines', 'recallMode']);
    const store = requireStore(pctx);
    const [index, entries] = await Promise.all([store.injectedIndex('project'), store.listEntries('project')]);
    return {
      ok: true,
      config,
      index: pick(index, ['lines', 'overflow']),
      ...(sessionId ? { session: { id: sessionId, isolate: !!rt.sessionFlags(pctx, sessionId).isolate } } : {}),
      entryCount: entries.length,
      needsReview: Boolean(pctx.state?.snapshot()?.dreamPending?.length),
    };
  }

  /**
   * Session-independent plugin settings snapshot for the DSH Settings ->
   * Built-in plugins -> Memory tab (works with 0, 1, or many open projects).
   */
  function globalStatus() {
    return {
      ok: true,
      version: VERSION,
      uiApi: UI_API,
      build: buildIdentity(),
      config: { ...pick(rt.config, CONFIG_FIELDS), recallSettings: true },
      overrides: overridesOf(),
      effectiveEnabled: rt.effectiveEnabled(),
      projectCount: typeof rt.projects === 'function' ? rt.projects().length : 0,
    };
  }

  return {
    status, chipStatus, openingPreview, globalStatus,
    ...settings,
    ...createNoteService(rt),
    ...createBackupService(rt),
    ...createDreamService(rt),
  };
}

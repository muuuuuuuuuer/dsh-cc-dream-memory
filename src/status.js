import { memorySourcePolicy } from './memory-source-policy.js';
import { sidebarMarkers } from './status-sidebar.js';
import { openingPins } from './opening-pins.js';

import fs from 'node:fs/promises';
import { VERSION, buildHealth } from './meta.js';
import { buildIdentity } from './build-id.js';
import { dreamRunOutcome, listRunManifests, summarizeRun } from './dream-run.js';
import { openingDirectories } from './opening.js';
import { checkSources } from './sources.js';
import { pendingProposalViews } from './dream-run.js';
import { withDraftOrigins } from './dream-shadow.js';
import { emptyWikiSummary, wikiOverview } from './wiki.js';
import { isWikiFile } from './store-format.js';
import { mapNoteFiles } from './async-io.js';
import { isCurrentPage, memoryStatusOf } from './memory-body.js';
import { resolveEffectiveTrust } from './trust.js';
import { pick, requireStore } from './status-common.js';
import { createSettingsService } from './status-settings.js';
import { createNoteService } from './status-notes.js';
import { createBackupService } from './status-backups.js';
import { scheduleStatus } from './dream-schedule.js';
import { createDreamService } from './status-dream.js';

// Version of the data contract between this backend and client.js.
export const UI_API = 6;

// Changelog tail length used by the UI.
export const DEFAULT_LOG_LINES = 40;

// Config fields the UI needs (no secrets, no paths beyond the memory root).
export const CONFIG_FIELDS = Object.freeze([
  'enabled',
  'autoMemoryEnabled',
  'semanticReview',
  'dreamScheduleEnabled',
  'dreamAutoApplyLowRisk',
  'dreamAnalyzerProvider',
  'dreamAnalyzerModel',
  'dreamSubagentProvider',
  'indexMaxLines',
  'indexMaxBytes',
  'recallMode',
  'subagentMemory',
  'userMemory',
  'dreamAllowDelete',
  'dreamMaxSessions',
  'wikiPageMaxChars',
  'wikiTotalMaxChars',
  'rulesMaxChars',
  'policyDuplicateThreshold',
  'policySuggestThreshold',
  'projectId',
  'keepHistory',
  'historyMaxPerFile',
]);

export const STATE_FIELDS = Object.freeze([
  'lastDreamAt',
  'lastDreamSummary',
  'lastDreamSessions',
  'lastDreamOps',
  'lastDreamDecision',
  'lastError',
  'correctedFiles',
]);

// Error codes that are caller mistakes (HTTP maps them to 400).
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

function withWikiFields(entry) {
  if (!isWikiFile(entry.file)) return entry;
  const { wikiVerified, ...rest } = entry;
  return { ...rest, category: entry.category ?? '', hub: entry.hub === true, verified: wikiVerified ?? '', cited: entry.cited ?? [] };
}

// Every project note's body, read once: file -> body, or null when it cannot be read.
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

export async function annotateTrust(store, entries, { projectRoot = '', wikiCorrections = {} } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  return mapNoteFiles(list, async (entry) => {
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
    const needsReview = entry.type === 'wiki' && await store.readEntry(entry.file).then(async page =>
      (await store.checkEntrySources(page.frontmatter, { page, sourceRoot: projectRoot, wikiCorrections })).needsReview
    ).catch(() => true);
    const annotated = {
      needsReview,
      ...entry,
      status: memoryStatusOf(entry),
      current: isCurrentPage(entry),
      ...(sourcesStatus ? { sourcesStatus } : {}),
    };
    return {
      ...annotated,
      effectiveTrust: resolveEffectiveTrust(annotated),
    };
  });
}

// Last `count` non-empty lines of a text file ('' when the file is absent).
export async function readTail(file, count) {
  try {
    const text = await fs.readFile(file, 'utf8');
    const lines = text.split(/\r?\n/).filter((line) => line !== '');
    return lines.slice(-Math.max(1, Math.trunc(count))).join('\n');
  } catch {
    return '';
  }
}

// Ask the public refresh path whether an optional context survives this scope.
// Older hosts expose only config or no suppression signal at all.
function runtimeContext(rt, pctx) {
  try {
    // DSH 0.3 assembleContextFor(agent) uses the agent itself as the scope key.
    const scope = pctx?.agent;
    const prompt = scope?.ctx?.get?.('systemPrompt') ?? rt.ctx?.get?.('systemPrompt');
    if (prompt?.config?.includeRuntimeContext === false) return false;
    if (typeof prompt?.refreshContext === 'function') {
      const name = 'cc-memory-optional-probe';
      return prompt.refreshContext({ contexts: [{ name, text: '' }] }, { scope, agent: scope, session: scope?.session }).contexts.some(item => item.name === name);
    }
    return prompt?.config?.includeRuntimeContext ?? null;
  } catch { return null; }
}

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
        running: live.has(entry.runId), outcome: dreamRunOutcome(pctx.state, entry.runId),
      }));
    } catch {
      return [];
    }
  }

  // The canonical `/status` payload.
  async function status(pctx, options = {}) {
    const config = rt.config;
    const store = requireStore(pctx);
    await pctx.state?.read?.();
    const rulesValue = settings.rules(pctx);
    const [index, entries, trashCount, changelogTail, user, dreamRuns] = await Promise.all([
      store.injectedIndex('project'),
      store.listEntries('project'),
      store.countTrash().catch(() => 0),
      readTail(pctx?.paths?.changelogFile, DEFAULT_LOG_LINES),
      rt.userContext?.(pctx),
      recentDreamRuns(pctx),
    ]);
    // Every note body is read once here and shared by the trust marks and the wiki overview.
    const bodies = await readNoteBodies(store, entries);
    const snapshot = pctx?.state?.snapshot() ?? {};
    const [trustedEntries, health, userEntries] = await Promise.all([
      annotateTrust(store, entries, { projectRoot: pctx?.paths?.sourceRoot || pctx?.paths?.workspaceRoot || pctx?.paths?.projectRoot, wikiCorrections: snapshot.wikiCorrections }),
      buildHealth({ runtime: rt, projectContext: pctx, rules: rulesValue, entries }),
      user ? annotateTrust(user.store, await user.store.listEntries('project')) : [],
    ]);
    const includeRuntimeContext = runtimeContext(rt, pctx);
    if (includeRuntimeContext === false) {
      health.ok = false;
      health.warnings.push('DSH suppresses optional runtime context (includeRuntimeContext). Memory directories, pins and rules are hidden.');
    }
    const stateView = pick(snapshot, STATE_FIELDS);
    let flags;
    if (snapshot.dreamPending?.length) {
      snapshot.dreamPending = await mapNoteFiles(snapshot.dreamPending, batch => withDraftOrigins(batch, rt, pctx));
      try { flags = await rt.readEvidenceFlags?.(pctx); } catch { /* Hide withdrawn or unavailable sources. */ }
    }
    stateView.dreamProposals = pendingProposalViews(snapshot, flags);
    const wiki = (await wikiOverview({ store, entries, bodies, config, corrections: snapshot.wikiCorrections }).catch(() => null))?.summary ?? emptyWikiSummary(config);
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
    const sessionFlags = sessionId === '' ? null : await rt.sessionFlags(pctx, sessionId);

    return {
      ok: true,
      version: VERSION,
      uiApi: UI_API,
      build: buildIdentity(),
      project: {
        projectRoot: String(pctx?.paths?.projectRoot || pctx.hostKey || ''),
        memoryDir: String(pctx?.paths?.memoryDir ?? ''),
        projectId: String(pctx?.paths?.projectId ?? pctx?.identity?.projectId ?? ''),
      },
      config: { ...pick(config, CONFIG_FIELDS), ...(pctx.hostKey ? { userMemory: 'project' } : {}), recallSettings: true },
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
        includeRuntimeContext,
        recallMode: typeof config.recallMode === 'string' ? config.recallMode : 'agent',
        subagentMemory: config.subagentMemory ?? 'off',
      },
      entries: trustedEntries.map(withWikiFields),
      pins: sessionFlags?.isolate ? [] : await memorySourcePolicy(rt, pctx)
        .then(allow => openingPins(pctx, user, allow))
        .then(pins => pins.map(({ file, hash }) => ({ file, hash }))).catch(() => []),
      wiki,
      userMemory: {
        mode: pctx.hostKey || config.userMemory === 'project' ? 'project' : 'global',
        memoryDir: user ? String(user.paths.memoryDir) : '',
        entries: userEntries,
      },
      ...(sessionFlags === null ? {} : { session: { id: sessionId, ...sessionFlags } }),
      schedule: await scheduleStatus(rt, pctx),
      state: stateView,
      dreamRuns,
      changelogTail,
      trashCount,
      rules: rulesValue,
      subagentPolicy: {
        mode: config.subagentMemory ?? 'off',
      },
      health,
    };
  }

  async function openingPreview(pctx, sessionId) {
    const config = rt.config;
    if (!config.enabled || !config.autoMemoryEnabled || config.recallMode === 'off' || runtimeContext(rt, pctx) === false) return null;
    await pctx.state?.read?.();
    if (pctx.state?.flagsUnavailable || (sessionId && (await rt.sessionFlags(pctx, sessionId)).isolate)) return null;
    return openingDirectories(rt, pctx, config.recallMode);
  }

  async function chipStatus(pctx, sessionId) {
    const config = pick(rt.config, ['enabled', 'autoMemoryEnabled', 'indexMaxLines', 'recallMode']);
    const store = requireStore(pctx);
    const [index, entries] = await Promise.all([store.injectedIndex('project'), store.listEntries('project')]);
    const sessionFlags = sessionId ? await rt.sessionFlags(pctx, sessionId) : null;
    return {
      ok: true,
      config,
      index: pick(index, ['lines', 'overflow']),
      ...(sessionFlags ? { session: { id: sessionId, isolate: !!sessionFlags.isolate } } : {}),
      entryCount: entries.length,
      needsReview: Boolean(pctx.state?.snapshot()?.dreamPending?.length),
    };
  }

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
    sidebar: ids => sidebarMarkers(rt, ids),
    ...settings,
    ...createNoteService(rt),
    ...createBackupService(rt),
    ...createDreamService(rt),
  };
}

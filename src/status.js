/**
 * Shared status service: the single source of truth for the Host's two status
 * surfaces (`src/http.js` for the Web UI and `src/commands.js` for slash
 * commands).
 *
 * Before this module both surfaces assembled their own payloads, which drifted
 * apart. Everything project-facing now goes through `createStatusService`:
 * status/file/rules/toggle/dream/delete plus the v7 backup/trash/restore
 * operations. The service is stateless: each method receives the resolved
 * project context, and every method validates its input defensively so a caller
 * can never be tricked into reading or restoring outside the project directory.
 *
 * `status()` returns exactly the payload the HTTP `/status` endpoint has always
 * returned (plus the provenance fields v7 adds to `entries`).
 *
 * @module dsh-cc-dream-memory/status
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { VERSION, buildHealth } from './meta.js';
import { buildIdentity } from './build-id.js';
import { evidenceSessionReader, memorySourceStatus } from './memory-source-policy.js';
import { detectImportFormat, exportClaudeMemory, exportFullBackup, importClaudeMemory, importFullBackup, importLegacyProject } from './import-export.js';
import { RUN_DIR_RE, dreamRunOutcome, listRunManifests, summarizeRun } from './dream-run.js';
import { listSwitches } from './dream.js';
import { bodyLineChanges } from './dream-evidence.js';
import { memoryInstructions } from './inject.js';
import { checkSources, encodeSourceVersions, normalizeSources, parseSourceVersions } from './sources.js';
import { mergeIndexText, recoverDreamSwitch, shadowPathsOf, startRestoreJournal } from './dream-shadow.js';
import { pendingDreamTarget, pendingProposalViews } from './dream-proposals.js';
import { isUserLayerFile, userLayerNote } from './user-layer.js';
import { metricsSummary, readMetrics, recordDismissal, recordWrite } from './metrics.js';
import { archiveCandidates } from './dream-focus.js';
import { assertWikiDeletes, emptyWikiSummary, wikiOverview } from './wiki.js';
import {
  SECRET_DETECTED,
  scanSecrets,
  secretScanDecision,
  secretScanMode,
  secretWarnings,
} from './secrets.js';
import { NOTE_TYPES, WIKI_INDEX_FILE, WIKI_READONLY_MESSAGE, WIKI_TYPE, isWikiFile, isWikiName, MemoryStore, entryVersion, isMemoryNoteFile, mapNoteFiles, normalizeScope } from './store.js';
import { memoryHash } from './write-review.js';
import { currentBody, HISTORY_HEADING_RE, isCurrentPage, memoryBodyLines, stripVerification, SUPERSEDED_LINE_RE } from './memory-body.js';
import { matchesRecord, readLedger, recordVerifiedEntry, removeVerification } from './verification-ledger.js';
import { resolveEffectiveTrust } from './trust.js';
import { pendingCounterexamples, verifiedEnvironments } from './recall-outcomes.js';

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
  'dreamReasoningEffort',
  'indexMaxLines',
  'indexMaxBytes',
  'autoRecallMaxFiles',
  'autoRecallMaxChars',
  'autoRecallWholeStore',
  'inlineSmallStore',
  'dreamAutoApplySafe',
  'recallAfterToolFailure',
  'recallMode',
  'recallModel',
  'autoExtract',
  'autoExtractEveryTurns',
  'autoExtractIdleMs',
  'autoExtractMaxItems',
  'subagentMemory',
  'agentMemoryPresets',
  'userMemory',
  'archiveHintDays',
  'autoExtractSkipExternal',
  'dreamAllowDelete',
  'dreamMaxTasks',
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
  'shadowPending',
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

/** Boolean runtime overrides a caller may toggle. */
export const TOGGLE_FIELDS = Object.freeze([
  'enabled',
  'autoMemoryEnabled',
  'autoDreamEnabled',
  'autoExtract',
  'recallAfterToolFailure',
  'autoRecallWholeStore',
  'inlineSmallStore',
  'dreamAutoApplySafe',
]);

/** Error codes that are caller mistakes (HTTP maps them to 400). */
export const BAD_REQUEST_CODES = Object.freeze([
  'invalid-dream-model',
  'invalid-dream-effort',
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

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function evidenceForFile(evidence, file) {
  return (Array.isArray(evidence) ? evidence : [])
    .filter((item) => item?.file === file && (typeof item.sessionId === 'string' || typeof item.memoryFile === 'string'))
    .slice(0, 100)
    .map(({ memoryFile, sessionId, seq, quote, source, verified, claims, eventType, role }) => ({
      ...(typeof memoryFile === 'string' ? { memoryFile } : { sessionId, seq, eventType, role }),
      file, quote, source, verified: verified === true,
      claims: Array.isArray(claims) ? claims.filter((claim) => typeof claim === 'string') : [],
    }));
}

function pick(source, fields) {
  const out = {};
  for (const field of fields) out[field] = source?.[field];
  return out;
}

/** Convert any result into lossless JSON. */
function lossless(value) {
  try {
    const text = JSON.stringify(value ?? null);
    return text === undefined ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Shape the v8 metrics summary for the status/web surfaces.
 * The canonical summary keys are kept (the v8 tests read `metrics.injections`),
 * and `inject` is added as the short alias the contract lists for `/status`.
 * @param {object} summary `metricsSummary()` result
 */
function buildMetricsView(summary) {
  const value = summary && typeof summary === 'object' ? summary : {};
  const injections = value.injections ?? { count: 0, lastAt: 0 };
  const dreams = value.dreams && typeof value.dreams === 'object' ? value.dreams : {};
  return {
    since: Number(value.since) || 0,
    updatedAt: Number(value.updatedAt) || 0,
    // Never alias the same object twice: the payload must stay lossless JSON
    // (a shared reference would make status JSON.stringify throw on cycles).
    injections: { ...injections },
    inject: { ...injections },
    reads: value.reads ?? { total: 0, top: [] },
    writes: value.writes ?? { total: 0 },
    searches: value.searches ?? { count: 0, hits: 0 },
    recalls: value.recalls ?? { count: 0, files: 0, lastAt: 0 },
    dreams: {
      proposed: Number(dreams.proposed) || 0,
      applied: Number(dreams.applied) || 0,
      rejected: Number(dreams.rejected) || 0,
      failed: Number(dreams.failed) || 0,
      acceptanceRate: Number(dreams.acceptanceRate) || 0,
      appliedOps: Number(dreams.appliedOps) || 0,
    },
  };
}

/**
 * Record a save the user made deliberately: a `/remember` command, a panel
 * save, or an `/memory edit`. All three mean "the user looked at these exact
 * bytes and committed them", so they share one post-save step — count the write
 * and mark the bytes verified (the trust badge in the Memory panel). Both
 * records are best-effort: a note that is written but not recorded is still
 * saved.
 * @param {{store:object, paths?:object, scope?:string, file?:string,
 *   entry?:{name?:string, description?:string, bodyHash?:string}}} [options]
 * @returns {Promise<'recorded'|'pending'>} whether this exact version is in the
 *   ledger now; `pending` means the bytes are on disk but not recorded
 */
export async function recordUserConfirmedSave({ store, paths, scope = 'project', file, entry } = {}) {
  if (typeof file !== 'string' || file === '') return 'pending';
  try {
    await recordWrite(paths, file);
  } catch {
    /* metrics are best-effort */
  }
  if (!entry || typeof entry.bodyHash !== 'string' || entry.bodyHash === '') return 'pending';
  try {
    const record = await recordVerifiedEntry({
      store,
      scope,
      file,
      name: entry.name ?? '',
      description: entry.description ?? '',
      bodyHash: entry.bodyHash,
    });
    return record ? 'recorded' : 'pending';
  } catch {
    /* a note that is written but not recorded is still saved */
    return 'pending';
  }
}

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
 * Trust facts for the UI, per entry: the explicit `STATUS:` marker, whether the
 * page is current, whether the host ledger verified exactly this content (or
 * verified an older version). Read-only; an unreadable page reports as
 * unverified.
 * @returns {Promise<object[]>}
 */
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
    let status = '';
    for (const { line, fenced } of memoryBodyLines(body ?? '')) {
      if (fenced) continue;
      const marker = /^\s*STATUS:\s*([a-z-]+)/iu.exec(line);
      if (marker) {
        status = marker[1].toLowerCase();
        break;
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
    const sameRevision = Boolean(outcomeRow?.revision) && outcomeRow.revision === entry.revision;
    // Failures Dream has not reviewed still count after an edit to the note.
    const pendingReview = pendingCounterexamples(outcomeRow, entry.revision).length > 0;
    const outcomes = (sameRevision
      && (outcomeRow.helped > 0 || outcomeRow.executed > 0 || outcomeRow.failed > 0 || outcomeRow.contradicted > 0)) || pendingReview
      ? {
        helped: sameRevision ? Number(outcomeRow.helped) || 0 : 0,
        executed: sameRevision ? Number(outcomeRow.executed) || 0 : 0,
        failed: sameRevision ? Number(outcomeRow.failed) || 0 : 0,
        contradicted: sameRevision ? Number(outcomeRow.contradicted) || 0 : 0,
        // The same bar as the recall ranking bonus: two sessions, one environment, no failure there.
        verified: verifiedEnvironments(outcomeRow, entry.revision).length > 0,
        pendingReview,
      }
      : null;
    const annotated = {
      ...entry,
      status,
      current: body === null ? true : isCurrentPage(body),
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

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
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

/**
 * Normalize one `rulesFor()` result into the stable rules payload.
 * @param {unknown} value
 * @param {object} pctx
 */
function normalizeRules(value, pctx) {
  const projectPath = String(pctx?.paths?.projectRulesFile ?? '');
  const globalPath = String(pctx?.paths?.globalRulesFile ?? '');
  if (!value || typeof value !== 'object') {
    return { text: '', source: 'unavailable', projectPath, globalPath, maxChars: 0, truncated: false };
  }
  return {
    text: typeof value.text === 'string' ? value.text : '',
    source: typeof value.source === 'string' ? value.source : 'default',
    projectPath: typeof value.projectPath === 'string' ? value.projectPath : projectPath,
    globalPath: typeof value.globalPath === 'string' ? value.globalPath : globalPath,
    maxChars: Number(value.maxChars) || 0,
    truncated: value.truncated === true,
  };
}

/**
 * Validate one single path component (a backup/trash batch id or a file name).
 * @param {unknown} value
 * @param {string} label
 * @returns {string}
 */
function safeComponent(value, label) {
  if (typeof value !== 'string') throw coded('invalid-id', `${label} is required`);
  const name = value.trim();
  if (
    name === '' ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    path.isAbsolute(name)
  ) {
    throw coded('invalid-id', `invalid ${label}: ${String(value)}`);
  }
  return name;
}

/** Parse a batch directory name (`YYYY-MM-DDTHH-MM-SS[-MMMZ]`) into a millisecond timestamp. */
function timestampOf(name, fallback) {
  const iso = name.replace(
    /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-(\d{3})Z)?/,
    (_match, date, hour, minute, second, ms) => (ms !== undefined ? `${date}T${hour}:${minute}:${second}.${ms}Z` : `${date}T${hour}:${minute}:${second}`),
  );
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function readJsonSafe(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function listDirFiles(dir, { notesOnly = false } = {}) {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((file) => notesOnly ? isMemoryNoteFile(file) : !file.endsWith('.reason.txt'))
      .sort();
  } catch {
    return [];
  }
}

async function readRestoreBytes(file, { optional = false } = {}) {
  let info;
  try {
    info = await fs.lstat(file);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!info.isFile()) throw coded('invalid-file', `not a regular memory file: ${path.basename(file)}`);
  return fs.readFile(file);
}

/**
 * Resolve one backup batch under `<projectDir>/.dreams/`:
 * - current Dream switch batches store notes inside `<stamp>/memory/` with `meta.json` (`kind: 'dream-switch'`);
 * - legacy v7 flat backup directories store notes directly inside `<id>/`;
 * - `shadow/` and Dream run directories (`manifest.json` / `checkpoint.json` / `<runId>`) are never backups.
 */
async function resolveBackupBatch(baseDir, id, dirInfo) {
  if (typeof baseDir !== 'string' || baseDir === '' || typeof id !== 'string' || id === '' || id === 'shadow') {
    return null;
  }
  const dir = path.resolve(baseDir, id);
  if (!isInside(baseDir, dir)) return null;
  let info = dirInfo;
  if (!info) {
    try {
      info = await fs.lstat(dir);
    } catch {
      return null;
    }
  }
  if (!info.isDirectory()) return null;
  const meta = await readJsonSafe(path.join(dir, 'meta.json'));
  if (meta) {
    if (meta.kind !== 'dream-switch') return null;
    const sourceDir = path.join(dir, 'memory');
    const memInfo = await fs.lstat(sourceDir).catch(() => null);
    if (!memInfo?.isDirectory()) return null;
    const appliedAt = Number(meta.appliedAt);
    return {
      id,
      at: Number.isFinite(appliedAt) && appliedAt > 0 ? appliedAt : timestampOf(id, info.mtimeMs),
      sourceDir,
      files: await listDirFiles(sourceDir, { notesOnly: true }),
    };
  }
  if (RUN_DIR_RE.test(id)) return null;
  const [hasManifest, hasCheckpoint] = await Promise.all([
    fs.stat(path.join(dir, 'manifest.json')).then(() => true, () => false),
    fs.stat(path.join(dir, 'checkpoint.json')).then(() => true, () => false),
  ]);
  if (hasManifest || hasCheckpoint) return null;
  return {
    id,
    at: timestampOf(id, info.mtimeMs),
    sourceDir: dir,
    files: await listDirFiles(dir, { notesOnly: true }),
  };
}

/**
 * List timestamped batches (dream backups or trash batches) newest first.
 * @param {string} baseDir
 * @returns {Promise<Array<{id:string, at:number, files:string[]}>>}
 */
export async function listBatches(baseDir) {
  if (typeof baseDir !== 'string' || baseDir === '') return [];
  let names;
  try {
    names = await fs.readdir(baseDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const items = [];
  for (const name of names) {
    const dir = path.join(baseDir, name);
    let info;
    try {
      info = await fs.stat(dir);
    } catch {
      continue;
    }
    if (!info.isDirectory()) continue;
    items.push({ id: name, at: timestampOf(name, info.mtimeMs), files: await listDirFiles(dir) });
  }
  items.sort((left, right) => right.at - left.at || right.id.localeCompare(left.id));
  return items;
}

/** List restorable Dream backups under `<projectDir>/.dreams/`, newest first. */
async function listBackupBatches(baseDir) {
  if (typeof baseDir !== 'string' || baseDir === '') return [];
  let names;
  try {
    names = await fs.readdir(baseDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const items = [];
  for (const name of names) {
    const batch = await resolveBackupBatch(baseDir, name);
    if (!batch || batch.files.length === 0) continue;
    items.push({ id: batch.id, at: batch.at, files: batch.files });
  }
  items.sort((left, right) => right.at - left.at || right.id.localeCompare(left.id));
  return items;
}


/**
 * Build the status service for one runtime.
 * @param {object} runtime `MemoryRuntime`.
 * @returns {{status:Function, file:Function, rules:Function, saveRules:Function,
 *   toggle:Function, dream:Function, deleteFile:Function,
 *   backups:Function, trash:Function, restore:Function}}
 */
export function createStatusService(runtime) {
  const rt = runtime;

  const configOf = () => rt.config;

  function requireStore(pctx) {
    const store = pctx?.store;
    if (!store || typeof store !== 'object') {
      throw coded('no-project', 'the memory store is unavailable for this project');
    }
    return store;
  }

  async function panelFile(pctx, ref = '') {
    if (!ref.startsWith('user/')) return { target: pctx, file: ref, prefix: '' };
    const user = await rt.userContext?.(pctx);
    if (!user) throw coded('invalid-scope', 'the global user memory layer is unavailable');
    const file = ref.slice('user/'.length);
    if (!file) throw coded('invalid-file', 'a memory file name is required');
    return { target: user, file, prefix: 'user/' };
  }

  function overridesOf() {
    return { ...rt.overrides() };
  }

  function invalidateAll(reason) {
    return rt.invalidateAllInjections(reason);
  }

  /** Scan rules text and enforce the v11 secret-severity policy. */
  function scanRulesText(text) {
    const config = configOf();
    const mode = secretScanMode(config);
    if (mode === 'off') return [];
    const scan = scanSecrets(text);
    const decision = secretScanDecision(scan, config);
    const warnings = secretWarnings(scan.matches);
    if (decision.block) {
      const error = coded(SECRET_DETECTED, `refusing to save rules: possible secret detected (${warnings.join('; ')})`);
      error.matches = scan.matches;
      throw error;
    }
    return warnings;
  }

  /**
   * Effect metrics for one project: injections, reads (with top), writes,
   * searches, recalls and dream acceptance.
   * @param {object} pctx project context
   */
  async function metrics(pctx) {
    requireStore(pctx);
    return buildMetricsView(metricsSummary(await readMetrics(pctx?.paths), { topLimit: 5 }));
  }

  /**
   * Metrics report: the canonical summary plus the status/web view of it.
   * @param {object} pctx
   */
  async function metricsReport(pctx) {
    requireStore(pctx);
    const summary = metricsSummary(await readMetrics(pctx?.paths), { topLimit: 5 });
    return { summary, metrics: buildMetricsView(summary) };
  }

  /**
   * Ranked search with pagination. The store computes the ranked hits; `total`
   * is the number of matches before the offset/limit window.
   * @param {object} pctx
   * @param {{query:string,limit?:number,offset?:number,type?:string,scope?:string}} [options]
   */
  async function search(pctx, options = {}) {
    const requestedScope = typeof options.scope === 'string' ? options.scope.trim().toLowerCase() : '';
    const query = typeof options.query === 'string' ? options.query : '';
    if (query.trim() === '') throw coded('invalid-query', 'a search query is required');
    const limitValue = Number(options.limit);
    const limit = Number.isFinite(limitValue) && limitValue > 0 ? Math.min(200, Math.trunc(limitValue)) : 20;
    const offsetValue = Number(options.offset);
    const offset = Number.isFinite(offsetValue) && offsetValue > 0 ? Math.trunc(offsetValue) : 0;
    const currentOnly = options.history !== true;
    if (requestedScope === 'all') {
      const projectStore = requireStore(pctx);
      const user = await rt.userContext?.(pctx).catch(() => undefined);
      const windowSize = Math.min(200, offset + limit);
      const [projectPage, userPage] = await Promise.all([
        projectStore.searchPage(query, { scope: 'project', type: options.type, limit: windowSize, offset: 0, currentOnly }),
        user?.store
          ? user.store.searchPage(query, { scope: 'project', type: options.type, limit: windowSize, offset: 0, currentOnly })
          : Promise.resolve({ items: [], total: 0 }),
      ]);
      const merged = [
        ...projectPage.items,
        ...userPage.items.map((item) => ({ ...item, file: `user/${item.file}` })),
      ].sort((left, right) => right.score - left.score || left.file.localeCompare(right.file));
      return {
        items: merged.slice(offset, offset + limit),
        total: projectPage.total + userPage.total,
        limit,
        offset,
      };
    }
    const user = requestedScope === 'user' ? await rt.userContext?.(pctx) : undefined;
    if (requestedScope === 'user' && !user) throw coded('invalid-scope', 'the global user memory layer is unavailable');
    const store = requireStore(user ?? pctx);
    const page = await store.searchPage(query, {
      scope: user ? 'project' : normalizeScope(options.scope),
      type: options.type,
      limit,
      offset,
      // Browsing the current value is the default; `history: true` is the
      // explicit way to look at what a page used to say.
      currentOnly,
    });
    const items = user ? page.items.map((item) => ({ ...item, file: `user/${item.file}` })) : page.items;
    return { items, total: page.total, limit, offset };
  }

  /**
   * Create or update one memory file from the editor (v10).
   * Updates keep the original `created`/provenance and record `via:'api:edit'`;
   * creation names the file exactly like a tool save. Secret scanning and size
   * limits are enforced by the store.
   * @param {object} pctx
   * @param {{file?:string,scope?:string,name?:string,type?:string,
   *   description?:string,content?:string,expectedHash?:string,recheckSources?:boolean}} [input]
   */
  async function writeFile(pctx, input = {}) {
    const scope = normalizeScope(input.scope);
    const ref = typeof input.file === 'string' ? input.file.trim() : '';
    const newType = NOTE_TYPES.includes(input.type) ? input.type : 'user';
    const user = ref === '' && newType === 'user' ? await rt.userContext?.(pctx) : undefined;
    const { target, file, prefix } = user ? { target: user, file: '', prefix: 'user/' } : await panelFile(pctx, ref);
    const store = requireStore(target);
    const expectedHash = typeof input.expectedHash === 'string' ? input.expectedHash.trim() : '';
    const source = { via: 'api:edit', sessionId: typeof pctx?.sessionId === 'string' ? pctx.sessionId : '' };
    if (file === '') {
      // A client that submits a baseline is editing a page that existed when it
      // opened the editor. Recreating it here would undo the delete or rename.
      if (expectedHash !== '') {
        throw coded('stale-write', 'the memory file no longer exists; reload the list before creating it');
      }
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (name === '') throw coded('invalid-name', 'a memory name is required to create a file');
      const result = await store.saveEntry({
        scope,
        name,
        type: newType,
        createOnly: true,
        description: typeof input.description === 'string' ? input.description : '',
        content: typeof input.content === 'string' ? input.content : '',
        source,
      });
      const entry = await store.readEntry(result.file, scope);
      const verification = await recordUserConfirmedSave({
        store,
        paths: target.paths,
        scope,
        file: result.file,
        entry: result,
      });
      await invalidateAll('edit');
      return {
        ok: true,
        file: prefix + result.file,
        scope: prefix ? 'user' : 'project',
        sharedAcrossProjects: Boolean(prefix),
        scopeDir: String(target.paths?.memoryDir ?? ''),
        entry: { ...entry, file: prefix + entry.file },
        created: result.created === true,
        version: result.version,
        expectedHash: memoryHash(entry.raw),
        verification,
      };
    }
    let existing = null;
    try {
      existing = await store.readEntry(file, scope);
    } catch (error) {
      if (error?.code !== 'NOT_FOUND') throw error;
      existing = null;
    }
    if (existing === null) {
      throw coded('stale-write', `memory file not found: ${file}; reload the list before saving`);
    }
    if (existing.frontmatter?.type === WIKI_TYPE) throw coded('wiki-readonly', WIKI_READONLY_MESSAGE);
    if (expectedHash === '') {
      throw coded('stale-write', `re-read ${file} before saving; an edit baseline is required`);
    }
    const name =
      typeof input.name === 'string' && input.name.trim() !== ''
        ? input.name.trim()
        : existing?.frontmatter?.name;
    if (typeof name !== 'string' || name === '') {
      throw coded('not-found', `memory file not found: ${file}`);
    }
    const type = NOTE_TYPES.includes(input.type) ? input.type : existing?.frontmatter?.type ?? 'user';
    if (prefix && type !== 'user') throw coded('invalid-type', 'global notes must use the user type');
    const description =
      typeof input.description === 'string'
        ? input.description
        : typeof existing?.frontmatter?.description === 'string'
          ? existing.frontmatter.description
          : '';
    const content = typeof input.content === 'string' ? input.content : existing?.body ?? '';
    let sourceVersions;
    if (input.recheckSources === true && existing.frontmatter?.sources?.length > 0) {
      const sources = existing.frontmatter.sources;
      const check = await checkSources(pctx.paths?.workspaceRoot || pctx.paths?.projectRoot, sources);
      if (check.broken.length > 0) {
        throw coded('source-unavailable', 'Every source must be available to confirm its current version.');
      }
      sourceVersions = encodeSourceVersions(check.items);
    }
    const result = await store.writeRawEntry(file, {
      scope,
      type,
      name,
      description,
      body: content,
      source,
      sourceVersions,
      // The store compares this under its write lock, so a page changed in
      // another window fails here instead of overwriting the newer text.
      expectedHash,
    });
    const entry = await store.readEntry(result.file, scope);
    if (currentBody(entry.body) !== currentBody(existing.body)) {
      // The note is already saved. A failed bookkeeping write must not make the
      // editor report the save as failed; Dream just misses one correction hint.
      try {
        await target.state?.noteCorrected?.(result.file, { confirmed: true });
      } catch (error) {
        console.warn(`[cc-memory] noteCorrected after save: ${error?.message ?? error}`);
      }
    }
    const verification = await recordUserConfirmedSave({
      store,
      paths: target.paths,
      scope,
      file: result.file,
      entry: result,
    });
    await invalidateAll('edit');
    return {
      ok: true,
      file: prefix + result.file,
      scope: prefix ? 'user' : 'project',
      sharedAcrossProjects: Boolean(prefix),
      scopeDir: String(target.paths?.memoryDir ?? ''),
      entry: { ...entry, file: prefix + entry.file },
      created: result.created === true,
      version: result.version,
      expectedHash: memoryHash(entry.raw),
      verification,
    };
  }

  /**
   * Merge two or more memory files into one: each source body becomes a
   * `## <name>` section of the new file, the sources move to the trash and the
   * index is reconciled.
   * @param {object} pctx
   * @param {{files:string[],scope?:string,name?:string,type?:string,description?:string}} [input]
   */
  async function mergeFiles(pctx, input = {}) {
    const store = requireStore(pctx);
    const scope = normalizeScope(input.scope);
    const requested = Array.isArray(input.files) ? input.files : [];
    const files = [...new Set(requested.map((file) => (typeof file === 'string' ? file.trim() : '')).filter(Boolean))];
    if (files.length < 2) throw coded('invalid-files', 'at least two memory files are required to merge');
    const name =
      typeof input.name === 'string' && input.name.trim() !== ''
        ? input.name.trim()
        : files.map((file) => file.replace(/\.md$/i, '')).join(' + ').slice(0, 200);
    if (files.some(isWikiName)) throw coded('wiki-readonly', WIKI_READONLY_MESSAGE);
    const type = NOTE_TYPES.includes(input.type) ? input.type : 'user';
    const description =
      typeof input.description === 'string' && input.description !== ''
        ? input.description
        : `Merged from ${files.length} memories`;
    const { result, trashed, audit } = await store.withWriteTransaction(async () => {
      const sources = [];
      for (const file of files) {
        try {
          sources.push(await store.readEntry(file, scope));
        } catch (error) {
          if (error?.code !== 'NOT_FOUND') throw error;
          throw coded('not-found', 'memory file not found: ' + file);
        }
      }
      const cited = await assertWikiDeletes(store, sources.map(({ file }) => file));
      const sections = [];
      const history = [];
      const evidenceOf = evidenceSessionReader(pctx.paths);
      const evidenceSessions = new Set();
      const anchors = normalizeSources(sources.flatMap(({ frontmatter }) => frontmatter.sources ?? []));
      const sourceVersions = new Map();
      for (const entry of sources) {
        if (entry.frontmatter.source_session) evidenceSessions.add(entry.frontmatter.source_session);
        for (const id of await evidenceOf(entry)) evidenceSessions.add(id);
        for (const [source, version] of Object.entries(parseSourceVersions(entry.frontmatter.source_versions))) {
          const [anchor] = normalizeSources([source]);
          if (!anchors.includes(anchor)) continue;
          if (sourceVersions.has(anchor) && sourceVersions.get(anchor) !== version) {
            throw coded('source-version-conflict', `Check ${anchor} in both notes before merging. Their recorded versions differ.`);
          }
          sourceVersions.set(anchor, version);
        }
        const heading = `## Source: ${entry.frontmatter.name}`;
        const text = stripVerification(entry.body);
        if (isCurrentPage(text)) {
          sections.push(`${heading}\n\n${currentBody(text).trim()}`);
          const lines = [...memoryBodyLines(text)];
          const index = lines.findIndex(({ line, fenced }) => !fenced && HISTORY_HEADING_RE.test(line.trim()));
          const older = index < 0 ? [] : lines.splice(index + 1);
          const historyText = [...lines.filter(({ line, fenced }) => !fenced && SUPERSEDED_LINE_RE.test(line)), ...older]
            .map(({ line }) => line).join('\n').trim();
          if (historyText) history.push(`### ${entry.frontmatter.name}\n\n${historyText}`);
        } else {
          history.push(`### ${entry.frontmatter.name}\n\n${text}`);
        }
      }
      if (history.length > 0) sections.push(`## History\n\n${history.join('\n\n')}`);
      const result = await store.saveEntry({
        scope, name, type, description, createOnly: true, content: sections.join('\n\n'),
        sources: anchors, sourceVersions: [...sourceVersions].map(([source, version]) => `${source}=${version}`),
        source: { via: 'api:merge', evidenceSessions: [...evidenceSessions], sessionId: typeof pctx?.sessionId === 'string' ? pctx.sessionId : '' },
      });
      const merged = await store.readEntry(result.file, scope);
      const touched = [];
      const trashed = [];
      try {
        for (const entry of sources) {
          touched.push(entry);
          const removed = await store.trashEntry(entry.file, {
            scope, reason: 'merged into ' + result.file, expectedHash: memoryHash(entry.raw),
          });
          trashed.push(removed.file);
        }
        const audit = await store.reconcileIndex(scope);
        for (const file of trashed) {
          await pctx.state?.clearWikiCorrection?.(file, { cited: cited.has(file) }).catch(() => {});
        }
        return { result, trashed, audit };
      } catch (error) {
        const failures = [];
        for (const entry of touched) {
          try {
            const target = path.join(pctx.paths.memoryDir, entry.file);
            if (!(await store._exists(target))) await store._atomicWrite(target, entry.raw);
          } catch (rollbackError) {
            failures.push(entry.file + ': ' + rollbackError.message);
          }
        }
        try {
          await store.trashEntry(result.file, { scope, reason: 'merge rolled back', expectedHash: memoryHash(merged.raw) });
          await store.reconcileIndex(scope);
        } catch (rollbackError) {
          failures.push(result.file + ': ' + rollbackError.message);
        }
        if (failures.length > 0) throw coded('merge-partial', error.message + '; restore failed: ' + failures.join(', '));
        throw error;
      }
    });
    const reconciled = {
      missing: Array.isArray(audit?.appended) ? audit.appended : [],
      dangling: Array.isArray(audit?.removed) ? audit.removed : [],
    };
    try {
      await recordWrite(pctx?.paths, result.file);
    } catch {
      /* metrics are best-effort */
    }
    await invalidateAll('merge');
    const entry = await store.readEntry(result.file, scope);
    return { ok: true, file: result.file, entry, trashed, reconciled };
  }

  /**
   * Audit one memory file: provenance, changelog lines that mention it and the
   * dream/pending plan references that include it.
   * @param {object} pctx
   * @param {string} file
   */
  async function fileHistory(pctx, file) {
    const { target: layer, file: target, prefix } = await panelFile(pctx, typeof file === 'string' ? file.trim() : '');
    const store = requireStore(layer);
    if (target === '') throw coded('invalid-file', 'a memory file name is required');
    let entry;
    try {
      entry = await store.readEntry(target, 'project');
    } catch (error) {
      throw coded('not-found', `memory file not found: ${target}`);
    }
    const provenance = {
      created: entry.frontmatter?.created ?? '',
      sourceSession: entry.frontmatter?.source_session ?? '',
      via: entry.frontmatter?.via ?? '',
    };
    const changelog = [];
    try {
      const text = await fs.readFile(layer.paths.changelogFile, 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed !== '' && trimmed.includes(target)) changelog.push(trimmed);
      }
    } catch {
      /* no changelog yet */
    }
    const planRefs = (await listSwitches(layer.paths))
      .filter((meta) => Array.isArray(meta.files) && meta.files.includes(target))
      .map((meta) => ({
        type: 'dream', id: meta.batch, appliedAt: Number(meta.appliedAt) || 0, ops: meta.files.length,
        evidence: evidenceForFile(meta.evidence, target),
        confirmedWithoutSource: Array.isArray(meta.confirmedWithoutSource) && meta.confirmedWithoutSource.includes(target),
      }));
    return { ok: true, file: prefix + target, provenance, changelog: changelog.slice(-20), planRefs };
  }

  async function dreamDiff(pctx, runId, file) {
    const store = requireStore(pctx);
    await pctx.state.read?.();
    const target = runId && pendingDreamTarget(pctx.state.snapshot(), runId);
    if (!target) {
      throw coded('stale-dream', 'The pending Dream changed. Refresh the Memory page.');
    }
    const { batch: pending, group } = target;
    const change = pending.files?.find((item) => item.file === file);
    if (file !== 'MEMORY.md' && (!change || (group && !group.files.includes(file)))) {
      throw coded('no-file', 'This file is not part of the pending Dream.');
    }
    const copy = new MemoryStore({ paths: shadowPathsOf(pctx.paths, pending.dir), getConfig: configOf });
    const raw = async (from) => (await from.readEntry(file, 'project')).raw;
    // A shared user note's current text is in the user store, not the project's.
    const liveRaw = async () => {
      if (!isUserLayerFile(file)) return raw(store);
      const user = await rt.userContext?.(pctx);
      if (!user) throw coded('invalid-scope', 'the global user memory layer is unavailable');
      return (await user.store.readEntry(userLayerNote(file), 'project')).raw;
    };
    const [before, draft] = await Promise.all(file === 'MEMORY.md'
      ? [store.indexText('project'), copy.indexText('project')]
      : [change.action === 'added' ? '' : liveRaw().catch((error) => {
        if (error?.code !== 'NOT_FOUND') throw error;
        return '';
      }), change.action === 'removed' ? '' : raw(copy)]);
    const after = file === 'MEMORY.md' && pending.groups?.length
      ? mergeIndexText(before, draft, new Set((group?.files ?? pending.files.map(({ file }) => file)).filter((name) => !isUserLayerFile(name))))
      : draft;
    const proof = (pending.proofs ?? []).find((item) => item.file === file);
    if (pending.groups?.length && change?.action !== 'removed' && file !== 'MEMORY.md' && proof?.revision !== memoryHash(after)) {
      throw coded('stale-dream', 'The reviewed draft changed. Refresh the Memory page.');
    }
    await pctx.state.read?.();
    if (!pendingDreamTarget(pctx.state.snapshot(), runId)) {
      throw coded('stale-dream', 'The pending Dream changed. Refresh the Memory page.');
    }
    return {
      before,
      after,
      ...(pending.rationales?.[file] ? { rationale: pending.rationales[file] } : {}),
      evidence: evidenceForFile(pending.evidence, file),
      unsupportedClaims: proof?.unsupportedClaims ?? [],
      heldClaims: proof?.heldClaims ?? [],
      claimReviews: proof?.claimReviews ?? [],
      highImpact: proof?.highImpact === true,
      impactKinds: proof?.impactKinds ?? [],
      ...bodyLineChanges(before, after),
    };
  }

  /**
   * Dream switches (newest first). Only the newest one not undone yet can be
   * undone, because undo always reverts that one.
   * @param {object} pctx
   */
  async function dreamHistory(pctx) {
    const switches = await listSwitches(pctx.paths);
    const target = switches.find((meta) => meta.undone !== true);
    const items = switches.map((meta) => {
      const projectFiles = Array.isArray(meta.files) ? meta.files : [];
      const userFiles = Array.isArray(meta.userLayer)
        ? meta.userLayer.map((item) => (typeof item?.name === 'string' && item.name ? `user-layer--${item.name}` : '')).filter(Boolean)
        : [];
      const allFiles = [...projectFiles, ...userFiles];
      return {
        ts: meta.batch,
        appliedAt: Number(meta.appliedAt) || 0,
        summary: typeof meta.summary === 'string' ? meta.summary : '',
        files: allFiles,
        ops: allFiles.length,
        undoable: meta === target,
        undone: meta.undone === true,
      };
    });
    return { ok: true, items };
  }

  /**
   * Import a Claude Code memory directory or full plugin backup through `src/import-export.js`.
   * @param {object} pctx
   * @param {{sourceDir?:string,path?:string,format?:'auto'|'claude'|'full',overwrite?:boolean}} [request]
   */
  async function importMemory(pctx, request = {}) {
    const store = requireStore(pctx);
    const sourceDir = String(request?.sourceDir ?? request?.path ?? '').trim();
    if (sourceDir === '') throw coded('invalid-path', 'a source directory path is required');
    const requestedFormat = String(request?.format ?? 'auto').toLowerCase();
    if (!['auto', 'claude', 'full', 'legacy'].includes(requestedFormat)) {
      throw coded('invalid-format', 'format must be "auto", "claude", "full", or "legacy"');
    }
    const format = requestedFormat === 'auto' ? await detectImportFormat(sourceDir) : requestedFormat;
    const user = format === 'full' ? await rt.userContext?.(pctx) : null;
    const result = format === 'legacy'
      ? await importLegacyProject({ ...pctx, sourceDir, overwrite: request?.overwrite === true })
      : format === 'full'
      ? await importFullBackup({
        paths: pctx.paths,
        sourceDir,
        store,
        userStore: user?.store,
        state: pctx.state,
        overwrite: request?.overwrite === true,
      })
      : await importClaudeMemory({ paths: pctx.paths, sourceDir, store });
    if (result && result.ok === false) {
      throw coded(
        typeof result.error === 'string' ? result.error : 'import-failed',
        `import failed: ${result.error ?? 'unknown error'}`,
      );
    }
    const imported = Array.isArray(result?.imported) ? result.imported : [];
    const userImported = Array.isArray(result?.userImported) ? result.userImported : [];
    const sourceAvailability = { available: 0, unavailable: [] };
    if (format !== 'claude') {
      const inspect = await memorySourceStatus(rt, pctx).catch(() => null);
      const inspectUser = userImported.length ? await memorySourceStatus(rt, { ...pctx, paths: user.paths }).catch(() => null) : null;
      const checkImported = (files, layerStore, sourceStatus, prefix = '') => mapNoteFiles(files, async (file) => {
        if (!sourceStatus) return { file, reason: 'source-check-unavailable' };
        try {
          const status = await sourceStatus(await layerStore.readEntry(file.slice(prefix.length)));
          return status.reason ? { file, ...status } : undefined;
        } catch {
          return { file, reason: 'source-check-unavailable' };
        }
      });
      sourceAvailability.unavailable = await checkImported(imported, store, inspect);
      if (userImported.length) sourceAvailability.unavailable.push(...await checkImported(userImported, user.store, inspectUser, 'user/'));
      sourceAvailability.available = imported.length + userImported.length - sourceAvailability.unavailable.length;
    }
    for (const file of imported) {
      try {
        await recordWrite(pctx.paths, file);
      } catch {
        /* metrics are best-effort */
      }
    }
    await invalidateAll('import');
    return {
      ok: true,
      format,
      imported,
      ...(Array.isArray(result?.wikiImported) ? { wikiImported: result.wikiImported } : {}),
      ...(Array.isArray(result?.userImported) ? { userImported: result.userImported } : {}),
      ...(result?.rulesRestored !== undefined ? { rulesRestored: result.rulesRestored } : {}),
      ...(format !== 'claude' ? { sourceAvailability } : {}),
      skipped: Array.isArray(result?.skipped) ? result.skipped : [],
      errors: Array.isArray(result?.errors) ? result.errors : [],
      sourceDir: typeof result?.sourceDir === 'string' ? result.sourceDir : sourceDir,
    };
  }

  /**
   * Export this project's memory into a Claude Code layout or full plugin backup through
   * `src/import-export.js`.
   * @param {object} pctx
   * @param {{targetDir?:string,path?:string,format?:'claude'|'full'}} [request]
   */
  async function exportMemory(pctx, request = {}) {
    const store = requireStore(pctx);
    const targetDir = String(request?.targetDir ?? request?.path ?? '').trim();
    if (targetDir === '') throw coded('invalid-path', 'a target directory path is required');
    const format = String(request?.format ?? 'claude').toLowerCase();
    if (!['claude', 'full'].includes(format)) {
      throw coded('invalid-format', 'format must be "claude" or "full"');
    }
    const user = format === 'full' ? await rt.userContext?.(pctx) : null;
    let allowClaudeEntry;
    if (format === 'claude') {
      const statusOf = await memorySourceStatus(rt, pctx).catch(() => null);
      allowClaudeEntry = statusOf ? async (entry) => !(await statusOf(entry)).reason : () => false;
    }
    const result = format === 'full'
      ? await exportFullBackup({
        paths: pctx.paths,
        targetDir,
        store,
        userStore: user?.store,
        state: pctx.state,
      })
      : await exportClaudeMemory({ paths: pctx.paths, targetDir, store, allowEntry: allowClaudeEntry });
    if (result && result.ok === false) {
      throw coded(
        typeof result.error === 'string' ? result.error : 'export-failed',
        `export failed: ${result.error ?? 'unknown error'}`,
      );
    }
    const exportedFiles = Array.isArray(result?.exported) ? result.exported : [];
    return {
      ok: true,
      format,
      // The HTTP contract reports a count; the file list rides along for the UI.
      exported: exportedFiles.length,
      exportedFiles,
      ...(Array.isArray(result?.wikiExported) ? { wikiExported: result.wikiExported } : {}),
      ...(Array.isArray(result?.userExported) ? { userExported: result.userExported } : {}),
      ...(result?.conflicts?.length ? { conflicts: result.conflicts } : {}),
      targetDir: format === 'full' && typeof result?.targetDir === 'string' && result.targetDir !== '' ? result.targetDir : targetDir,
      rules: result?.rules === true,
    };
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
    const config = configOf();
    const store = requireStore(pctx);
    const rulesValue = rules(pctx);
    const [index, entries, trashCount, changelogTail, rawMetrics, user, dreamRuns, dreamTasks] = await Promise.all([
      store.injectedIndex('project'),
      store.listEntries('project'),
      store.countTrash().catch(() => 0),
      readTail(pctx?.paths?.changelogFile, DEFAULT_LOG_LINES),
      readMetrics(pctx?.paths),
      rt.userContext?.(pctx),
      recentDreamRuns(pctx),
      options.includeDreamCoverage === false ? undefined
        : Promise.resolve().then(() => rt.dreamCoverage(pctx)).catch(() => ({ total: 0, counts: {}, sessions: [] })),
    ]);
    // Every note body is read once here and shared by the trust marks and the wiki overview.
    const bodies = await readNoteBodies(store, entries);
    const snapshot = pctx?.state?.snapshot() ?? {};
    const [trustedEntries, health, userEntries] = await Promise.all([
      annotateTrust(store, entries, { bodies, projectRoot: pctx?.paths?.workspaceRoot || pctx?.paths?.projectRoot, recallOutcomes: snapshot.recallOutcomes }).catch(() => entries),
      buildHealth({ runtime: rt, projectContext: pctx, rules: rulesValue, entries }),
      user ? annotateTrust(user.store, await user.store.listEntries('project')) : [],
    ]);
    const stateView = pick(snapshot, STATE_FIELDS);
    stateView.dreamProposals = pendingProposalViews(snapshot);
    stateView.settledCorrectionCount = snapshot.settledCorrections?.length ?? 0;
    stateView.openCorrectionCount = snapshot.correctionQueue?.length ?? 0;
    const metricsView = buildMetricsView(metricsSummary(rawMetrics, { topLimit: 5 }));
    const archive = archiveCandidates(entries, rawMetrics, config.archiveHintDays);
    const wiki = (await wikiOverview({ store, entries, bodies, metrics: rawMetrics, config, corrections: snapshot.wikiCorrections }).catch(() => null))?.summary ?? emptyWikiSummary(config);
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';

    return {
      ok: true,
      version: VERSION,
      uiApi: UI_API,
      build: buildIdentity(),
      capabilities: {
        dreamPipeline: 'v2',
        dreamRuns: true,
        explicitSaveLedger: true,
      },
      project: {
        projectRoot: String(pctx?.paths?.projectRoot ?? ''),
        memoryDir: String(pctx?.paths?.memoryDir ?? ''),
        projectId: String(pctx?.paths?.projectId ?? pctx?.identity?.projectId ?? ''),
      },
      config: pick(config, CONFIG_FIELDS),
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
        recallMode: typeof config.recallMode === 'string' ? config.recallMode : 'model',
        autoExtract: config.autoExtract === true,
        subagentMemory: config.subagentMemory === 'shared' || config.subagentMemory === 'own' ? config.subagentMemory : 'off',
      },
      entries: trustedEntries.map(withWikiFields),
      wiki,
      userMemory: {
        mode: config.userMemory === 'project' ? 'project' : 'global',
        memoryDir: user ? String(user.paths.memoryDir) : '',
        entries: userEntries,
      },
      archive: { days: Number(config.archiveHintDays) || 60, candidates: archive },
      ...(sessionId === '' ? {} : (() => {
        const lastRecall = rt.getLastRecall?.(sessionId);
        return { session: { id: sessionId, ...rt.sessionFlags(pctx, sessionId), ...(lastRecall ? { lastRecall } : {}) } };
      })()),
      state: stateView,
      dreamRuns,
      ...(dreamTasks === undefined ? {} : { dreamTasks }),
      changelogTail,
      trashCount,
      rules: rulesValue,
      metrics: metricsView,
      subagentPolicy: {
        mode: config.subagentMemory === 'shared' || config.subagentMemory === 'own' ? config.subagentMemory : 'off',
        agentMemoryPresets: Array.isArray(config.agentMemoryPresets) ? config.agentMemoryPresets : [],
      },
      health,
    };
  }

  async function chipStatus(pctx) {
    const config = pick(configOf(), ['enabled', 'autoMemoryEnabled', 'indexMaxLines']);
    const store = requireStore(pctx);
    const [index, entries] = await Promise.all([store.injectedIndex('project'), store.listEntries('project')]);
    return {
      ok: true,
      config,
      index: pick(index, ['lines', 'overflow']),
      entryCount: entries.length,
      needsReview: Boolean(pctx.state?.snapshot()?.shadowPending?.dir),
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
      config: pick(configOf(), CONFIG_FIELDS),
      overrides: overridesOf(),
      effectiveEnabled: rt.effectiveEnabled(),
      projectCount: typeof rt.projects === 'function' ? rt.projects().length : 0,
    };
  }

  /**
   * The user marked a recalled note not relevant: recall never attaches it again
   * in that session, and the dismissal is counted.
   */
  async function dismissRecall(pctx, request = {}) {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
    if (sessionId === '') throw coded('invalid-id', 'a session id is required');
    const file = typeof request.file === 'string' ? request.file.trim() : '';
    if (!/^[^/\\]+\.md$/u.test(file)) throw coded('invalid-file', 'a memory file name is required');
    const scope = request.scope === undefined || request.scope === '' ? 'project' : request.scope;
    if (scope !== 'project' && scope !== 'user') throw coded('invalid-scope', 'scope must be project or user');
    const target = scope === 'user' ? await rt.userContext?.(pctx) : pctx;
    if (!target) throw coded('invalid-scope', 'the user memory layer is off');
    if (await pctx.state.dismissRecall(sessionId, `${scope}/${file}`)) {
      await rt.invalidateInjection?.(sessionId, 'recall-dismissed');
      await recordDismissal(target.paths, file);
    }
    return { ok: true, dismissed: true, file, scope, sessionId };
  }

  /** Switch one per-session flag: `use` (auto load/recall), `learn` (auto extract/Dream), or `isolate` (also blocks tools). */
  async function setSessionFlag(pctx, request = {}) {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : '';
    if (sessionId === '') throw coded('invalid-id', 'a session id is required');
    if (!['use', 'learn', 'isolate', 'revoke'].includes(request.key)) throw coded('invalid-name', 'flag must be use, learn, isolate, or revoke');
    if (typeof request.value !== 'boolean') throw coded('invalid-kind', 'value must be true or false');
    if (request.key === 'revoke') await rt.sourceState?.().setSessionFlag(sessionId, 'revoke', request.value);
    await pctx.state.setSessionFlag(sessionId, request.key, request.value);
    // A frozen snapshot only rebuilds on an explicit user action: this is one.
    if (request.key === 'use' || request.key === 'isolate') await rt.invalidateInjection(sessionId, 'manual');
    if (request.key === 'revoke') await rt.invalidateAllInjections?.('source-revocation');
    return { ok: true, sessionId, ...rt.sessionFlags(pctx, sessionId) };
  }

  /** Full contents of one memory file (provenance included in `frontmatter`). */
  async function file(pctx, file, scope) {
    if (typeof file !== 'string' || file.trim() === '') {
      throw coded('invalid-file', 'a memory file name is required');
    }
    const { target, file: name, prefix } = await panelFile(pctx, file.trim());
    const entry = await requireStore(target).readEntry(name, normalizeScope(scope));
    return {
      ...entry,
      file: prefix + entry.file,
      // `version` labels the content in receipts; `expectedHash` is the token an
      // editor sends back so the store can refuse a stale overwrite.
      version: entryVersion({
        name: entry.frontmatter?.name ?? '',
        description: entry.frontmatter?.description ?? '',
        body: entry.body ?? '',
      }),
      expectedHash: memoryHash(entry.raw),
    };
  }

  /** The rules actually injected for this project, plus the built-in block sent with them. */
  function rules(pctx) {
    const builtin = memoryInstructions({ userMemory: configOf()?.userMemory, agentMemory: pctx?.agentMemory === true });
    return { ...normalizeRules(rt.rulesFor(pctx), pctx), builtin };
  }

  /**
   * Persist one rules override; empty text removes it. `deny` secret scanning
   * refuses the write with code `SECRET_DETECTED`; `warn` returns the rules plus a
   * `warnings` array.
   */
  async function saveRules(pctx, scope, text, options = {}) {
    const targetScope = scope === undefined || scope === null ? 'project' : String(scope).toLowerCase();
    if (targetScope !== 'project' && targetScope !== 'global') {
      throw coded('invalid-scope', `rules scope must be "project" or "global": ${String(scope)}`);
    }
    const value = typeof text === 'string' ? text : '';
    const warnings = scanRulesText(value);
    const updated = await rt.saveRules(pctx, targetScope, value, { source: options?.source || 'api' });
    const normalized = normalizeRules(updated, pctx);
    if (warnings.length > 0) normalized.warnings = warnings;
    return normalized;
  }

  /**
   * Merge boolean runtime overrides and report the effective config.
   * @param {object} targetRuntime runtime to mutate (defaults to the service's).
   * @param {{enabled?:boolean,autoMemoryEnabled?:boolean,autoDreamEnabled?:boolean}} patch
   */
  async function toggle(targetRuntime, patch) {
    const target = targetRuntime && typeof targetRuntime === 'object' ? targetRuntime : rt;
    const clean = {};
    for (const key of TOGGLE_FIELDS) {
      if (patch && typeof patch[key] === 'boolean') clean[key] = patch[key];
    }
    if (Object.keys(clean).length === 0) {
      throw coded('no-toggle-field', `patch must set one of ${TOGGLE_FIELDS.join(', ')}`);
    }
    const overrides = await target.setOverrides(clean);
    return { overrides, config: pick(target.config, TOGGLE_FIELDS) };
  }

  async function dreamModels() {
    const llm = rt.ctx?.get?.('llm');
    if (!llm?.listProviders || !llm?.listModels) return [];
    const routes = await llm.listProviders();
    const listings = await Promise.allSettled(routes.map(async ({ id, name }) =>
      (await llm.listModels(id)).map((model) => ({ provider: id, providerName: name, model: model.id, name: model.name }))));
    return listings.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
  }

  async function dreamEfforts(provider, model) {
    if (!provider || !model) throw coded('invalid-dream-model', 'Choose a Dream model and its provider.');
    const llm = rt.ctx?.get?.('llm');
    if (!llm?.resolveModelInfo) {
      if ((await dreamModels()).some((item) => item.provider === provider && item.model === model)) return [];
      throw coded('invalid-dream-model', 'This model is unavailable in the host.');
    }
    let info;
    try {
      info = await llm.resolveModelInfo(provider, model);
    } catch (error) {
      throw coded('invalid-dream-model', error?.message || 'This model is unavailable in the host.');
    }
    return (info?.reasoning?.efforts ?? []).map(({ id, name }) => ({ id, name }));
  }

  async function saveDreamModel(patch) {
    const { provider, model, reasoningEffort } = patch ?? {};
    if (typeof provider !== 'string' || typeof model !== 'string' || Boolean(provider.trim()) !== Boolean(model.trim())) {
      throw coded('invalid-dream-model', 'Choose a Dream model and its provider, or use the conversation model.');
    }
    if (typeof reasoningEffort !== 'string') throw coded('invalid-dream-effort', 'Choose a listed reasoning effort or use the default.');
    const route = { dreamAnalyzerProvider: provider.trim(), dreamAnalyzerModel: model.trim(), dreamReasoningEffort: reasoningEffort.trim() };
    const efforts = route.dreamAnalyzerProvider ? await dreamEfforts(route.dreamAnalyzerProvider, route.dreamAnalyzerModel) : [];
    if (route.dreamReasoningEffort && !efforts.some(({ id }) => id === route.dreamReasoningEffort)) {
      throw coded('invalid-dream-effort', 'The selected model does not offer this reasoning effort.');
    }
    await rt.setOverrides(route);
    return route;
  }

  /**
   * Dispatch one dream action. `start` launches a background run and returns
   * its id; `run` launches the same way and waits for the result.
   * @param {object} pctx
   * @param {{agent?:object,sessionId?:string,action?:string,runId?:string,
   *   trigger?:string,reason?:string,focus?:string,noSessions?:boolean,
   *   reject?:string[]}} [options]
   */
  async function dream(pctx, options = {}) {
    const action = String(options.action ?? 'start').toLowerCase();
    const agent = options.agent ?? pctx?.agent;
    const runId = String(options.runId ?? '');
    const launch = {
      agent,
      sessionId: options.sessionId,
      force: true,
      trigger: options.trigger || 'manual',
      reason: options.reason || '',
      focus: typeof options.focus === 'string' ? options.focus : '',
      noSessions: options.noSessions === true,
    };
    /** A started run's `done` promise stays in-process. */
    const launched = ({ done, ...info }) => ({ ok: true, result: lossless(info) });
    switch (action) {
      case 'estimate':
        return { ok: true, result: lossless(await rt.estimateDream(pctx, { noSessions: launch.noSessions })) };
      case 'start':
      case 'run': {
        const started = await rt.startDream(pctx, launch);
        if (action === 'run' && started.done) return { ok: true, result: lossless(await started.done) };
        return launched(started);
      }
      case 'resume': {
        const started = await rt.startDream(pctx, { agent, runId, resume: true, force: true });
        if (options.wait === true && started.done) return { ok: true, result: lossless(await started.done) };
        return launched(started);
      }
      case 'status':
        return { ok: true, result: lossless(await rt.dreamRun(pctx, runId)) };
      case 'cancel':
        return { ok: true, result: lossless(await rt.cancelDreamRun(pctx, runId)) };
      case 'switch': {
        const files = (value) => (Array.isArray(value) ? value.filter((file) => typeof file === 'string') : []);
        const reject = files(options.reject);
        const result = await rt.switchDream({ pctx, agent, reject, defer: files(options.defer), confirm: files(options.confirm), runId });
        if (result?.ok === true) invalidateAll('dream-switch');
        return { ok: true, result: lossless(result) };
      }
      case 'discard':
        return { ok: true, result: lossless(await rt.discardDream({ pctx, agent, runId })) };
      case 'undo': {
        const result = await rt.undoLastDream(pctx, { agent });
        invalidateAll('dream-undo');
        return { ok: true, result: lossless(result) };
      }
      default:
        throw coded('unknown-action', `unknown dream action: ${action}`);
    }
  }

  /** Soft-delete one memory file (still gated by `dreamAllowDelete`). */
  async function deleteFile(pctx, file, scope) {
    if (typeof file !== 'string' || file.trim() === '') {
      throw coded('invalid-file', 'a memory file name is required');
    }
    if (configOf().dreamAllowDelete !== true) {
      throw coded('delete-disabled', 'set dreamAllowDelete: true to delete memories (moves them to trash)');
    }
    const { target, file: name, prefix } = await panelFile(pctx, file.trim());
    const store = requireStore(target);
    const result = await store.withWriteTransaction(async () => {
      const entry = await store.readEntry(name, normalizeScope(scope));
      const cited = await assertWikiDeletes(store, [entry.file]);
      const result = await store.trashEntry(entry.file, { scope: normalizeScope(scope), reason: 'delete' });
      await target.state?.clearWikiCorrection?.(result.file, { cited: cited.has(result.file) }).catch(() => {});
      return result;
    });
    await removeVerification(store, normalizeScope(scope), result.file).catch(() => {});
    await invalidateAll('delete');
    return {
      file: prefix + result.file,
      trashed: result.trashed === true,
      trashPath: result.trashPath,
    };
  }

  /** Dream backups under `<projectDir>/.dreams/`, newest first. */
  async function backups(pctx) {
    return { items: await listBackupBatches(pctx?.paths?.dreamsDir) };
  }

  /** Trash batches under `<projectDir>/.trash/`, newest first. */
  async function trash(pctx) {
    const user = await rt.userContext?.(pctx);
    const [projectItems, userItems] = await Promise.all([listBatches(pctx?.paths?.trashRoot), listBatches(user?.paths.trashRoot)]);
    return { items: [...projectItems, ...userItems.map((item) => ({ ...item, id: `user/${item.id}` }))].sort((a, b) => b.at - a.at) };
  }

  /**
   * Restore one dream backup or trashed file back into the memory directory and
   * repair the index. Writes a changelog audit line.
   * @param {object} pctx
   * @param {{kind?:'backup'|'trash',id?:string,file?:string}} [request]
   * @returns {Promise<{restored:string[], reconciled:{missing:string[],dangling:string[]}}>}
   */
  async function restore(pctx, request = {}) {
    const kind = String(request?.kind ?? '').toLowerCase();
    if (kind !== 'backup' && kind !== 'trash') {
      throw coded('invalid-kind', 'restore kind must be "backup" or "trash"');
    }
    const requestedId = typeof request.id === 'string' ? request.id : '';
    const { target, file: rawId, prefix } = await panelFile(pctx, kind === 'trash' ? requestedId : '');
    const id = safeComponent(kind === 'trash' ? rawId : requestedId, 'restore id');
    const store = requireStore(target);
    const paths = target?.paths ?? {};
    const baseDir = kind === 'backup' ? paths.dreamsDir : paths.trashRoot;
    if (typeof baseDir !== 'string' || baseDir === '') {
      throw coded('unavailable', `the ${kind} directory is unavailable`);
    }
    const batchDir = path.resolve(baseDir, id);
    if (!isInside(baseDir, batchDir)) throw coded('invalid-id', `unknown ${kind}: ${id}`);
    let info;
    try {
      info = await fs.lstat(batchDir);
    } catch {
      throw coded('not-found', `unknown ${kind}: ${id}`);
    }
    if (!info.isDirectory()) throw coded('not-found', `unknown ${kind}: ${id}`);
    const requestedFile =
      request?.file === undefined || request?.file === null || request?.file === ''
        ? ''
        : safeComponent(request.file, 'restore file');
    let sourceDir = batchDir;
    let available;
    if (kind === 'backup') {
      const batch = await resolveBackupBatch(baseDir, id, info);
      if (!batch) throw coded('not-found', `unknown ${kind}: ${id}`);
      sourceDir = batch.sourceDir;
      available = batch.files;
    } else {
      const names = await fs.readdir(sourceDir, { withFileTypes: true });
      available = names
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter(isMemoryNoteFile);
    }
    const selected = requestedFile === '' ? available : available.filter((name) => name === requestedFile);
    if (selected.length === 0) {
      throw coded('not-found', `the ${kind} batch ${id} has no matching files`);
    }
    const memoryDir = typeof paths.memoryDir === 'string' ? paths.memoryDir : '';
    if (memoryDir === '') throw coded('no-project', 'the memory directory is unavailable');
    const { restored, audit } = await store.withWriteTransaction(async () => {
      // Read the full batch before touching live files. Retention may have removed
      // a source since listing, and trash must stay recoverable until this commits.
      const plan = [];
      for (const file of selected) {
        const source = path.join(sourceDir, file);
        const { name, target } = await store._canonicalTarget(file, 'project');
        plan.push({ name, source, target,
          next: await readRestoreBytes(source),
          previous: await readRestoreBytes(target, { optional: true }),
        });
      }
      const commit = await startRestoreJournal(store, plan);
      let audit;
      try {
        for (const item of plan) await store._atomicWrite(item.target, item.next);
        audit = await store.reconcileIndex('project');
        await commit();
      } catch (error) {
        try {
          await recoverDreamSwitch(store);
        } catch (rollbackError) {
          invalidateAll('restore');
          throw coded('restore-partial', rollbackError.message);
        }
        throw error;
      }
      for (const { name, source, previous } of plan) {
        await store._recordHistory(name, previous?.toString('utf8'));
        if (kind === 'trash' && await fs.unlink(source).then(() => true, () => false)) {
          await fs.unlink(`${source}.reason.txt`).catch(() => {});
        }
      }
      return { restored: plan.map(({ name }) => name), audit };
    });
    const reconciled = {
      missing: Array.isArray(audit?.appended) ? audit.appended : [],
      dangling: Array.isArray(audit?.removed) ? audit.removed : [],
    };
    const changelog = [
      `## ${new Date().toISOString()}`,
      `- restore: kind=${kind} id=${id} files=${restored.length}${requestedFile === '' ? '' : ` file=${requestedFile}`}`,
    ].join('\n');
    try {
      await store.writeChangelog(changelog);
    } catch {
      /* the restore already happened; the audit line is best-effort */
    }
    await invalidateAll('restore');
    return { restored: restored.map((file) => prefix + file), reconciled };
  }

  return {
    status,
    chipStatus,
    globalStatus,
    dismissRecall,
    setSessionFlag,
    file,
    rules,
    saveRules,
    toggle,
    dreamModels,
    dreamEfforts,
    saveDreamModel,
    dream,
    deleteFile,
    backups,
    trash,
    restore,
    metrics,
    metricsReport,
    search,
    writeFile,
    mergeFiles,
    fileHistory,
    dreamHistory,
    dreamDiff,
    importMemory,
    exportMemory,
  };
}

/**
 * Claude Code memory interoperability (v10).
 *
 * Import: read a Claude Code style memory directory (`memory/MEMORY.md` plus
 * topic `.md` files; a bare directory with `.md` files also works) and write
 * the entries into this project's memory store. Export: create the same layout
 * from this project's memory plus a `.claude/rules` copy of the rules file.
 *
 * Everything goes through the normal store write path, so provenance, secret
 * scanning, index maintenance and size limits still apply.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectState } from './state.js';
import { buildUserPaths, projectLayout } from './paths.js';
import { evidenceSessionReader } from './memory-source-policy.js';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';
import { dreamSwitchJournalPath, recoverDreamSwitch } from './dream-shadow.js';
import { withFileLock } from './lock.js';
import { MemoryStore, isMemoryNoteFile, isWikiFile, renameWithRetry, sourceVersionsOf, WIKI_INDEX_FILE, wikiFieldsOf } from './store.js';
import { saveRulesFile } from './rules.js';
import { scanSecrets, secretScanDecision } from './secrets.js';
import { matchesRecord, readLedger, restoreVerificationRecord } from './verification-ledger.js';

export const BACKUP_MANIFEST = 'dsh-memory-backup.json';
export const BACKUP_FORMAT = 'dsh-cc-dream-memory-backup';
const SNAPSHOT_ID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'];
const INDEX_LINE = /^-\s*\[([^\]]+)\]\(([^)]+)\)\s*[—–-]?\s*(.*)$/;
const CLAUDE_EXPORT_MANIFEST = '.dsh-memory-export.json';

const exportHash = (raw) => createHash('sha256').update(raw).digest('hex');

async function readOptionalFile(file) {
  return fs.readFile(file).catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
}

async function writeExportFile(file, raw) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, raw, { flag: 'wx' });
    await renameWithRetry(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function exportTargetHash(file) {
  const info = await fs.lstat(file).catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (info && !info.isFile()) return 'external';
  const raw = info && await readOptionalFile(file);
  return raw ? exportHash(raw) : '';
}

/** Slash commands get the raw text, so no shell has expanded `~` by now. */
function expandHome(value) {
  return /^~(?=$|[/\\])/.test(value) ? path.join(os.homedir(), value.slice(1)) : value;
}

function normalizeType(value) {
  return MEMORY_TYPES.includes(value) ? value : 'reference';
}

function firstLine(text, max = 120) {
  const line = String(text ?? '')
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry !== '');
  return line ? line.slice(0, max) : '';
}

function parseIndex(text) {
  const entries = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = INDEX_LINE.exec(line.trim());
    if (!match) continue;
    entries.set(match[2], { name: match[1], description: (match[3] ?? '').trim() });
  }
  return entries;
}

async function listMarkdown(dir) {
  try {
    const names = await fs.readdir(dir);
    return names.filter((name) => name.toLowerCase().endsWith('.md') && name.toLowerCase() !== 'memory.md').sort();
  } catch {
    return [];
  }
}

async function sourceLayout(sourceDir) {
  const nested = path.join(sourceDir, 'memory');
  try {
    const stat = await fs.stat(nested);
    if (stat.isDirectory()) return { memoryDir: nested, indexFile: path.join(nested, 'MEMORY.md') };
  } catch {
    /* no nested memory dir */
  }
  return { memoryDir: sourceDir, indexFile: path.join(sourceDir, 'MEMORY.md') };
}

/**
 * @param {{paths:object, sourceDir:string, store:object}} input
 * @returns {Promise<{ok:boolean, imported:Array, skipped:Array, errors:Array}>}
 */
export async function importClaudeMemory({ paths, sourceDir, store } = {}) {
  const dir = typeof sourceDir === 'string' ? expandHome(sourceDir.trim()) : '';
  if (dir === '') return { ok: false, error: 'invalid-source', imported: [], skipped: [], errors: [] };
  let layout;
  try {
    layout = await sourceLayout(dir);
    await fs.access(layout.memoryDir);
  } catch {
    return { ok: false, error: 'source-not-found', imported: [], skipped: [], errors: [] };
  }
  let index = new Map();
  try {
    index = parseIndex(await fs.readFile(layout.indexFile, 'utf8'));
  } catch {
    /* no index: fall back to filenames */
  }
  const imported = [];
  const skipped = [];
  const errors = [];
  for (const file of await listMarkdown(layout.memoryDir)) {
    // The wiki index is generated here from the pages; an imported copy would only go stale.
    if (file.toLowerCase() === WIKI_INDEX_FILE) {
      skipped.push({ file, reason: 'generated by the host' });
      continue;
    }
    if (isWikiFile(file)) {
      skipped.push({ file, reason: 'wiki pages are managed by Dream' });
      continue;
    }
    try {
      const raw = await fs.readFile(path.join(layout.memoryDir, file), 'utf8');
      const parsed = parseFrontmatter(raw);
      const front = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
      const hint = index.get(file) ?? { name: '', description: '' };
      const name = (typeof front.name === 'string' && front.name.trim()) || hint.name || file.replace(/\.md$/i, '');
      const body = String(parsed.body ?? '').trim();
      const description =
        (typeof front.description === 'string' && front.description.trim()) || hint.description || firstLine(body);
      const type = normalizeType(front.type);
      await store.writeRawEntry(file, {
        scope: 'project',
        createOnly: true,
        type,
        name,
        description,
        body: body === '' ? name : body,
        source: { via: 'import:claude' },
      });
      imported.push(file);
    } catch (error) {
      if (error?.code === 'ALREADY_EXISTS') skipped.push({ file, reason: 'already exists' });
      else errors.push({ file, message: error?.message ?? String(error) });
    }
  }
  return { ok: true, imported, skipped, errors, sourceDir: layout.memoryDir };
}

/**
 * @param {{paths:object, targetDir:string, store:object}} input
 * @returns {Promise<{ok:boolean, exported:Array, targetDir:string, rules:boolean}>}
 */
export async function exportClaudeMemory({ paths, targetDir, store, allowEntry } = {}) {
  const dir = typeof targetDir === 'string' ? expandHome(targetDir.trim()) : '';
  if (dir === '') return { ok: false, error: 'invalid-target', exported: [], targetDir: '', rules: false };
  const memoryDir = path.join(dir, 'memory');
  await fs.mkdir(memoryDir, { recursive: true });
  const manifestFile = path.join(memoryDir, CLAUDE_EXPORT_MANIFEST);
  const { exported, conflicts } = await withFileLock(
    `${manifestFile}.lock`,
    () => exportClaudeNotes(store, memoryDir, manifestFile, { allowEntry }),
    { strict: true, reclaimDeadOwner: true },
  );
  let rules = false;
  const candidates = [paths?.projectRulesFile, paths?.globalRulesFile].filter((value) => typeof value === 'string');
  const ruleTexts = [];
  for (const candidate of candidates) {
    try {
      const text = (await fs.readFile(candidate, 'utf8')).trim();
      if (text !== '') ruleTexts.push(text);
    } catch {
      /* optional rule file */
    }
  }
  if (ruleTexts.length > 0) {
    const rulesDir = path.join(dir, '.claude', 'rules');
    await fs.mkdir(rulesDir, { recursive: true });
    await fs.writeFile(path.join(rulesDir, 'dsh-memory.md'), `${ruleTexts.join('\n\n')}\n`, 'utf8');
    rules = true;
  }
  return { ok: true, exported, conflicts, targetDir: memoryDir, rules };
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const targetKey = (name) => (CASE_INSENSITIVE_FS ? String(name).toLowerCase() : String(name));

async function exportClaudeNotes(store, memoryDir, manifestFile, { allowEntry } = {}) {
  const rawManifest = await readOptionalFile(manifestFile);
  const manifest = rawManifest ? JSON.parse(rawManifest) : { version: 1, files: {} };
  if (manifest?.version !== 1 || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw new Error('Invalid Claude export manifest');
  }
  const previous = new Map(Object.entries(manifest.files).filter(([file, record]) => isMemoryNoteFile(file)
    && /^[a-f0-9]{64}$/u.test(record?.hash) && typeof record.line === 'string'));
  const previousByKey = new Map();
  for (const [file, record] of previous) previousByKey.set(targetKey(file), { file, record });
  const next = new Map(previous);
  const listed = await store.listEntries('project');
  const entries = [];
  for (const entry of listed) {
    if (allowEntry && !(await allowEntry(entry))) continue;
    entries.push(entry);
  }
  const active = new Set(entries.map(({ file }) => targetKey(file)));
  const exported = [];
  const conflicts = [];
  for (const entry of entries) {
    const parsed = await store.readEntry(entry.file, 'project').catch((error) => {
      if (error.code === 'NOT_FOUND') return null;
      throw error;
    });
    if (!parsed) continue;
    if (allowEntry && !(await allowEntry(parsed))) continue;
    const { frontmatter: front } = parsed;
    const name = front.name || entry.name;
    const description = front.description || entry.description;
    const raw = stringifyFrontmatter(
      { name, description, type: normalizeType(front.type ?? entry.type), modified: front.modified ?? '' },
      parsed.body.trim() || description,
    );
    const target = path.join(memoryDir, entry.file);
    const hash = exportHash(raw);
    const existingHash = await exportTargetHash(target);
    const key = targetKey(entry.file);
    const prev = previousByKey.get(key);
    if (existingHash && existingHash !== hash && existingHash !== prev?.record?.hash) {
      conflicts.push(entry.file);
      continue;
    }
    if (prev && prev.file !== entry.file) next.delete(prev.file);
    if (existingHash !== hash) await writeExportFile(target, raw);
    const label = name.replace(/\[/gu, '(').replace(/\]/gu, ')');
    next.set(entry.file, { hash, line: `- [${label}](${entry.file}) — ${description}` });
    exported.push(entry.file);
  }
  for (const [file, record] of previous) {
    if (active.has(targetKey(file))) continue;
    const target = path.join(memoryDir, file);
    const existingHash = await exportTargetHash(target);
    if (existingHash && existingHash !== record.hash) {
      conflicts.push(file);
      continue;
    }
    if (existingHash) await fs.unlink(target).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    next.delete(file);
  }
  const nextByKey = new Map();
  for (const [file, record] of next) nextByKey.set(targetKey(file), { file, record });
  const indexFile = path.join(memoryDir, 'MEMORY.md');
  const index = (await readOptionalFile(indexFile))?.toString('utf8') ?? '';
  const lines = index ? index.split(/\r?\n/u) : [];
  if (lines.at(-1) === '') lines.pop();
  const indexed = new Set();
  const updated = lines.flatMap((line) => {
    const file = INDEX_LINE.exec(line.trim())?.[2];
    if (!file) return [line];
    const key = targetKey(file);
    if (indexed.has(key)) return [];
    indexed.add(key);
    const prev = previousByKey.get(key);
    if (prev?.record?.line !== line) return [line];
    const nextMatch = nextByKey.get(key);
    return nextMatch ? [nextMatch.record.line] : [];
  });
  for (const file of exported) {
    const key = targetKey(file);
    if (!indexed.has(key)) {
      indexed.add(key);
      updated.push(next.get(file).line);
    }
  }
  await writeExportFile(indexFile, updated.length ? `${updated.join('\n')}\n` : '');
  await writeExportFile(manifestFile, `${JSON.stringify({ version: 1, files: Object.fromEntries(next) }, null, 2)}\n`);
  return { exported, conflicts };
}

/** Detect whether `sourceDir` holds a full plugin backup or a Claude Code layout. */
export async function detectImportFormat(sourceDir) {
  const dir = typeof sourceDir === 'string' ? expandHome(sourceDir.trim()) : '';
  if (dir === '') return 'claude';
  try {
    const stat = await fs.stat(path.join(dir, BACKUP_MANIFEST));
    if (stat.isFile()) return 'full';
  } catch {
    /* not a full backup */
  }
  return 'claude';
}

async function copyScopeToBackup(store, memoryOutDir, ledgerOutFile) {
  await fs.mkdir(memoryOutDir, { recursive: true });
  const entries = await store.listEntries('project');
  const exported = [];
  const wikiExported = [];
  const sourceIds = new Set();
  const evidenceOf = evidenceSessionReader(store.paths);
  for (const entry of entries) {
    const parsed = await store.readEntry(entry.file, 'project');
    const evidence = await evidenceOf(parsed);
    if (parsed.frontmatter.source_session) sourceIds.add(parsed.frontmatter.source_session);
    for (const id of evidence) sourceIds.add(id);
    let raw = parsed.raw;
    if (evidence.length && !parsed.frontmatter.evidence_sessions?.length) {
      const page = parseFrontmatter(raw);
      raw = stringifyFrontmatter({ ...page.data, evidence_sessions: evidence }, page.body);
    }
    await fs.writeFile(path.join(memoryOutDir, entry.file), raw, 'utf8');
    exported.push(entry.file);
    if (isWikiFile(entry.file)) wikiExported.push(entry.file);
  }
  const indexText = await store.indexText('project');
  await fs.writeFile(path.join(memoryOutDir, 'MEMORY.md'), String(indexText ?? ''), 'utf8');
  const ledger = await readLedger(store, 'project');
  await fs.writeFile(ledgerOutFile, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  return { exported, wikiExported, sourceIds };
}

/**
 * Export complete plugin state (project notes with sources/source_versions,
 * Wiki pages, verification ledger, rules, and optional global user layer).
 */
export async function exportFullBackup({ paths, targetDir, store, userStore, state } = {}) {
  const dir = typeof targetDir === 'string' ? expandHome(targetDir.trim()) : '';
  if (dir === '') return { ok: false, error: 'invalid-target', exported: [], targetDir: '', rules: false };
  const snapshot = randomUUID();
  const snapshotDir = path.join(dir, 'snapshots', snapshot);
  const projectDir = path.join(snapshotDir, 'project');
  const projectMemoryDir = path.join(projectDir, 'memory');
  const { exported, wikiExported, sourceIds } = await copyScopeToBackup(
    store,
    projectMemoryDir,
    path.join(projectDir, '.verification.json'),
  );
  const snap = state?.snapshot?.();
  if (snap) {
    await fs.writeFile(path.join(projectDir, 'state-meta.json'), `${JSON.stringify({
      wikiCorrections: snap.wikiCorrections ?? {},
      correctedFiles: snap.correctedFiles ?? [],
      correctionVersions: snap.correctionVersions ?? {},
    }, null, 2)}\n`, 'utf8');
  }
  let rulesCount = 0;
  const rulesDir = path.join(snapshotDir, 'rules');
  for (const [key, candidate] of [['project.md', paths?.projectRulesFile], ['global.md', paths?.globalRulesFile]]) {
    if (typeof candidate !== 'string' || candidate === '') continue;
    try {
      const text = (await fs.readFile(candidate, 'utf8')).trim();
      if (text !== '') {
        await fs.mkdir(rulesDir, { recursive: true });
        await fs.writeFile(path.join(rulesDir, key), `${text}\n`, 'utf8');
        rulesCount += 1;
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  let userExported = [];
  if (userStore) {
    const userDir = path.join(snapshotDir, 'user');
    const copied = await copyScopeToBackup(userStore, path.join(userDir, 'memory'), path.join(userDir, '.verification.json'));
    userExported = copied.exported;
    for (const id of copied.sourceIds) sourceIds.add(id);
  }
  const localFlags = await (state?.readSessionFlags ? state : new ProjectState(paths)).readSessionFlags();
  const profileFlags = await new ProjectState(buildUserPaths({ memoryRoot: paths.root })).readSessionFlags();
  const manifest = {
    format: BACKUP_FORMAT,
    version: 3,
    revokedSessions: [...sourceIds].filter((id) => localFlags[id]?.learn === false || profileFlags[id]?.learn === false),
    snapshot,
    files: { project: exported, user: userExported },
    exportedAt: new Date().toISOString(),
    counts: {
      project: exported.length,
      wiki: wikiExported.length,
      user: userExported.length,
      rules: rulesCount,
    },
  };
  // Publish the pointer only after all parts of this snapshot have been written.
  const nextManifest = path.join(dir, `${BACKUP_MANIFEST}.${snapshot}.tmp`);
  try {
    await fs.writeFile(nextManifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await renameWithRetry(nextManifest, path.join(dir, BACKUP_MANIFEST));
  } catch (error) {
    await fs.rm(nextManifest, { force: true }).catch(() => {});
    throw error;
  }
  // Retain the latest 5 snapshots so repeated backups to one directory stay bounded.
  try {
    const snapshotsRoot = path.join(dir, 'snapshots');
    const dirs = (await fs.readdir(snapshotsRoot)).filter((name) => SNAPSHOT_ID_RE.test(name));
    if (dirs.length > 5) {
      const stats = await Promise.all(dirs.map(async (name) => {
        const full = path.join(snapshotsRoot, name);
        const st = await fs.stat(full).catch(() => null);
        return { name, full, mtime: st?.mtimeMs ?? 0 };
      }));
      stats.sort((a, b) => b.mtime - a.mtime);
      for (const stale of stats.slice(5)) {
        if (stale.name === snapshot) continue;
        await fs.rm(stale.full, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    /* best-effort snapshot retention */
  }
  return {
    ok: true,
    format: 'full',
    exported,
    wikiExported,
    userExported,
    targetDir: dir,
    rules: rulesCount > 0,
  };
}

async function importBackupScope(options) {
  return options.targetStore.withWriteTransaction(() => importBackupScopeLocked(options));
}

async function importBackupScopeLocked({ srcMemoryDir, ledgerFile, targetStore, files, overwrite = false, prefix = '' }) {
  const imported = [];
  const wikiImported = [];
  const skipped = [];
  const errors = [];
  const emptyIndex = !(await targetStore.indexText()).trim();
  const names = (files ?? await listMarkdown(srcMemoryDir))
    .filter((file) => file !== WIKI_INDEX_FILE)
    // Import regular notes before Wiki pages so cited_versions and wiki links resolve cleanly.
    .sort((a, b) => (isWikiFile(a) === isWikiFile(b) ? a.localeCompare(b) : (isWikiFile(a) ? 1 : -1)));
  for (const file of names) {
    try {
      const raw = await fs.readFile(path.join(srcMemoryDir, file), 'utf8');
      const parsed = parseFrontmatter(raw);
      const front = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
      const name = (typeof front.name === 'string' && front.name.trim()) || file.replace(/\.md$/i, '');
      const body = String(parsed.body ?? '').trim();
      const description = (typeof front.description === 'string' && front.description.trim()) || firstLine(body);
      const isWiki = isWikiFile(file);
      const type = isWiki ? 'wiki' : normalizeType(front.type);
      const sources = Array.isArray(front.sources) ? front.sources.filter((item) => typeof item === 'string' && item !== '') : [];
      const sourceVersions = sourceVersionsOf(front);
      const wiki = isWiki ? { citedVersions: [], ...wikiFieldsOf(front) } : undefined;
      await targetStore.writeRawEntry(file, {
        scope: 'project',
        createOnly: !overwrite,
        replaceMetadata: overwrite === true,
        type,
        name,
        description,
        body: body === '' ? name : body,
        sources,
        sourceVersions,
        ...(typeof front.created === 'string' && front.created.trim() !== '' ? { created: front.created.trim() } : {}),
        ...(typeof front.modified === 'string' && Number.isFinite(Date.parse(front.modified)) ? { modified: front.modified.trim() } : {}),
        ...(typeof front.origin_project === 'string' && front.origin_project !== '' ? { originProject: front.origin_project } : {}),
        ...(wiki ? { wiki } : {}),
        source: {
          via: typeof front.via === 'string' && front.via !== '' ? front.via : 'import:backup',
          ...(typeof front.source_session === 'string' && front.source_session !== '' ? { sessionId: front.source_session } : {}),
          ...(Array.isArray(front.evidence_sessions) && front.evidence_sessions.length > 0 ? { evidenceSessions: front.evidence_sessions } : {}),
        },
      });
      imported.push(prefix + file);
      if (isWiki) wikiImported.push(prefix + file);
    } catch (error) {
      if (error?.code === 'ALREADY_EXISTS') skipped.push({ file: prefix + file, reason: 'already exists' });
      else errors.push({ file: prefix + file, message: error?.message ?? String(error) });
    }
  }
  if (imported.length || emptyIndex) {
    const savedIndex = await fs.readFile(path.join(srcMemoryDir, 'MEMORY.md'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const accepted = new Set(imported.map((name) => name.slice(prefix.length)));
    const restoredLines = [];
    const restored = new Set();
    for (const line of savedIndex.split(/\r?\n/u)) {
      const file = INDEX_LINE.exec(line)?.[2];
      if (!accepted.delete(file)) continue;
      restored.add(file);
      restoredLines.push(line);
    }
    if (emptyIndex && !skipped.length && !errors.length && savedIndex.trim()) {
      await targetStore.writeIndex(savedIndex);
    } else if (restoredLines.length) {
      const current = await targetStore.indexText();
      const keep = current.split(/\r?\n/u).filter((line) => !restored.has(INDEX_LINE.exec(line)?.[2]));
      await targetStore.writeIndex([keep.join('\n').trimEnd(), ...restoredLines].filter(Boolean).join('\n'));
    }
  }
  await targetStore.refreshIndex('project');
  let ledger = null;
  try {
    ledger = JSON.parse(await fs.readFile(ledgerFile, 'utf8'));
  } catch {
    ledger = null;
  }
  if (ledger?.entries && typeof ledger.entries === 'object') {
    for (const fullName of imported) {
      const file = prefix ? fullName.slice(prefix.length) : fullName;
      const record = ledger.entries[file];
      if (!record) continue;
      try {
        const entry = await targetStore.readEntry(file, 'project');
        if (matchesRecord(record, { name: entry.frontmatter.name, description: entry.frontmatter.description, body: entry.body })) {
          await restoreVerificationRecord({ store: targetStore, scope: 'project', file, record });
        }
      } catch {
        /* ignore unverifiable record */
      }
    }
  }
  return { imported, wikiImported, skipped, errors };
}

// Reuse the portable backup path so merging old notes preserves provenance, hooks and withdrawals.
export async function importLegacyProject({ paths, sourceDir, store, state, overwrite }) {
  const resolvedSource = typeof sourceDir === 'string' ? expandHome(sourceDir.trim()) : '';
  const expected = paths.legacyProjectDirName && path.join(paths.root, 'projects', paths.legacyProjectDirName);
  if (!expected || resolvedSource === '' || path.relative(expected, path.resolve(resolvedSource)) !== '' || path.relative(paths.projectDir, expected) === '') {
    throw new Error('Choose the legacy directory of this project');
  }
  const owner = (await fs.readFile(path.join(expected, '.project-root'), 'utf8')).trim();
  const sameRoot = owner && path.isAbsolute(owner)
    && targetKey(path.resolve(owner)) === targetKey(path.resolve(paths.canonicalRoot));
  if (!sameRoot) throw new Error('Legacy project ownership must be confirmed first');
  const legacy = { ...paths, ...projectLayout(expected), globalRulesFile: undefined };
  const oldStore = new MemoryStore({ paths: legacy, getConfig: () => store.config,
    writeRecovery: { file: dreamSwitchJournalPath(legacy), recover: recoverDreamSwitch } });
  const oldState = new ProjectState(legacy);
  await oldState.read().catch(() => {});
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-legacy-'));
  try {
    await oldStore.withWriteTransaction(() => exportFullBackup({ paths: legacy, targetDir: temp, store: oldStore, state: oldState }));
    const result = await importFullBackup({ paths, sourceDir: temp, store, state, overwrite });
    return { ...result, format: 'legacy', sourceDir: expected };
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/**
 * Restore a full plugin backup written by {@link exportFullBackup}.
 */
export async function importFullBackup({ paths, sourceDir, store, userStore, state, overwrite = false } = {}) {
  const dir = typeof sourceDir === 'string' ? expandHome(sourceDir.trim()) : '';
  if (dir === '') return { ok: false, error: 'invalid-source', imported: [], skipped: [], errors: [] };
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(dir, BACKUP_MANIFEST), 'utf8'));
  } catch {
    return { ok: false, error: 'backup-manifest-missing', imported: [], skipped: [], errors: [] };
  }
  if (manifest?.format !== BACKUP_FORMAT || ![1, 2, 3].includes(manifest.version)) {
    return { ok: false, error: 'invalid-backup-format', imported: [], skipped: [], errors: [] };
  }
  const files = manifest.version >= 2 ? manifest.files : undefined;
  let snapshotDir = dir;
  if (manifest.version >= 2) {
    const validFiles = (value) => Array.isArray(value) && value.every(isMemoryNoteFile) && new Set(value).size === value.length;
    if (!SNAPSHOT_ID_RE.test(manifest.snapshot ?? '') || !validFiles(files?.project) || !validFiles(files?.user)) {
      return { ok: false, error: 'invalid-backup-format', imported: [], skipped: [], errors: [] };
    }
    snapshotDir = path.join(dir, 'snapshots', manifest.snapshot);
    if (!(await fs.stat(path.join(snapshotDir, 'project', 'memory')).then((stat) => stat.isDirectory(), () => false))) {
      return { ok: false, error: 'backup-snapshot-missing', imported: [], skipped: [], errors: [] };
    }
  }
  if (manifest.version === 3) {
    const ids = manifest.revokedSessions;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id.trim())) {
      return { ok: false, error: 'invalid-backup-format', imported: [], skipped: [], errors: [] };
    }
    if (ids.length) {
      await new ProjectState(buildUserPaths({ memoryRoot: paths.root })).restoreRevocations(ids);
      await (state?.restoreRevocations ? state : new ProjectState(paths)).restoreRevocations(ids);
    }
  }
  const projectRes = await importBackupScope({
    srcMemoryDir: path.join(snapshotDir, 'project', 'memory'),
    ledgerFile: path.join(snapshotDir, 'project', '.verification.json'),
    targetStore: store,
    files: files?.project,
    overwrite,
  });
  let userRes = { imported: [], wikiImported: [], skipped: [], errors: [] };
  if (userStore) {
    const userMemDir = path.join(snapshotDir, 'user', 'memory');
    const hasUser = files ? files.user.length > 0 : await fs.stat(userMemDir).then((s) => s.isDirectory(), () => false);
    if (hasUser) {
      userRes = await importBackupScope({
        srcMemoryDir: userMemDir,
        ledgerFile: path.join(snapshotDir, 'user', '.verification.json'),
        targetStore: userStore,
        files: files?.user,
        overwrite,
        prefix: 'user/',
      });
    }
  }
  let rulesRestored = false;
  const rulesConfig = store?.config ?? {};
  for (const [key, dest] of [['project.md', paths?.projectRulesFile], ['global.md', paths?.globalRulesFile]]) {
    if (typeof dest !== 'string' || dest === '') continue;
    try {
      const incoming = await fs.readFile(path.join(snapshotDir, 'rules', key), 'utf8');
      if (incoming.trim() === '') continue;
      const existing = await fs.readFile(dest, 'utf8').catch(() => '');
      if (existing.trim() !== '' && !overwrite) continue;
      const scan = scanSecrets(incoming);
      if (secretScanDecision(scan, rulesConfig).block) continue;
      const maxChars = Number(rulesConfig?.rulesMaxChars) > 0 ? Number(rulesConfig.rulesMaxChars) : undefined;
      await saveRulesFile(dest, incoming, maxChars ? { maxChars } : {});
      rulesRestored = true;
    } catch {
      /* optional rule file */
    }
  }
  if (projectRes.imported.length > 0) {
    try {
      const meta = JSON.parse(await fs.readFile(path.join(snapshotDir, 'project', 'state-meta.json'), 'utf8'));
      await state?.restoreBackupState?.(meta, new Set(projectRes.imported));
    } catch {
      /* optional state meta */
    }
  }
  return {
    ok: true,
    format: 'full',
    imported: projectRes.imported,
    wikiImported: projectRes.wikiImported,
    userImported: userRes.imported,
    skipped: [...projectRes.skipped, ...userRes.skipped],
    errors: [...projectRes.errors, ...userRes.errors],
    sourceDir: dir,
    rulesRestored,
  };
}

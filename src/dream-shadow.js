// Dream works on a copy of the memory directory.

import fs from 'node:fs/promises';
import path from 'node:path';
import { checkSources, parseSourceVersions } from './sources.js';
import { MemoryStore } from './store.js';
import { WIKI_INDEX_FILE, isMemoryNoteFile, isWikiFile } from './store-format.js';
import { mapNoteFiles } from './async-io.js';
import { affectsWikiLinks, wikiBatchProblems } from './wiki.js';
import { validRunId } from './dream-run.js';
import { USER_LAYER_PREFIX, isUserLayerFile, withUserLayer } from './user-layer.js';
import { parseWikiCitation } from './wiki-reference.js';
import { hashText, mergeIndexText, publishStagedPages } from './store-publication.js';

export { dreamSwitchJournalPath, startRestoreJournal } from './store-publication.js';

export function shadowDirOf(paths, runId) {
  if (!validRunId(runId)) throw new Error('Invalid Dream run ID');
  return path.join(paths.dreamsDir, runId, 'shadow');
}

// A paths object whose memory directory is the shadow copy.
export function shadowPathsOf(paths, dir) {
  return {
    ...paths,
    memoryDir: dir,
    indexFile: path.join(dir, 'MEMORY.md'),
    trashRoot: path.join(dir, '.trash'),
  };
}

export async function clearShadow(paths, runId) {
  await fs.rm(shadowDirOf(paths, runId), { recursive: true, force: true });
}

export async function clearPendingDraft(paths, pending) {
  if (!pending || !validRunId(pending.runId)) return;
  const dir = path.join(paths.dreamsDir, pending.runId, 'pending');
  if (path.resolve(pending.dir) !== path.resolve(dir)) return;
  await fs.rm(dir, { recursive: true, force: true });
}

export async function prepareShadow({ store, paths, config, runId, userStore }) {
  await clearShadow(paths, runId);
  const shadowPaths = shadowPathsOf(paths, shadowDirOf(paths, runId));
  await fs.mkdir(shadowPaths.memoryDir, { recursive: true });
  const copyFrom = (from, prefix) => async ({ file }) => {
    try {
      const live = await from.readEntry(file, 'project');
      await fs.writeFile(path.join(shadowPaths.memoryDir, prefix + file), live.raw, 'utf8');
      return { file: prefix + file, hash: hashText(live.raw) };
    } catch (error) {
      // Wait for the other copy workers before a caller can clean up the shadow.
      return { error };
    }
  };
  const snapshots = [
    ...await mapNoteFiles(await store.listEntries('project'), copyFrom(store, '')),
    // Shared user notes, under a prefix: Dream reads and cites them but cannot change them (user-layer.js).
    ...(userStore ? await mapNoteFiles(await userStore.listEntries('project'), copyFrom(userStore, USER_LAYER_PREFIX)) : []),
  ];
  const failed = snapshots.find(({ error }) => error);
  if (failed) throw failed.error;
  const base = Object.fromEntries(snapshots.map(({ file, hash }) => [file, hash]));
  // Not a page, so not in the list above: Dream reads it like the live one.
  const catalog = await store.readEntry(WIKI_INDEX_FILE, 'project').catch(() => null);
  if (catalog) await fs.writeFile(path.join(shadowPaths.memoryDir, WIKI_INDEX_FILE), catalog.raw, 'utf8');
  const indexText = await store.indexText('project');
  if (typeof indexText === 'string' && indexText !== '') {
    await fs.writeFile(shadowPaths.indexFile, indexText, 'utf8');
  }
  // `.history` is keyed off the live project dir; the copy needs none (the
  // switch backs up the live notes), so its rewrites must not fill it.
  const shadowStore = new MemoryStore({ paths: shadowPaths, getConfig: () => ({ ...config, keepHistory: false }) });
  return { shadowStore, base };
}

// A diff also exposes the old page, including for deletions. Bind the review
// to both versions and to the original notes behind memory and Wiki citations.
export async function draftOrigins(page, action, evidence, original) {
  const ids = new Set(evidence.map(item => item.sessionId));
  const notes = new Set(evidence.map(item => item.memoryFile).filter(Boolean));
  function include(entry) {
    ids.add(entry.sourceSession);
    for (const id of entry.evidenceSessions ?? []) ids.add(id);
    for (const ref of entry.cited ?? entry.frontmatter?.cited ?? []) {
      const source = parseWikiCitation(ref);
      if (source.kind === 'session') ids.add(source.id);
      if (source.kind === 'note') notes.add(source.file);
    }
  }
  include(page);
  if (action === 'changed') notes.add(page.file);
  // Set iteration follows newly discovered dependencies and skips repeats.
  for (const file of notes) {
    const entry = await original(file);
    if (entry) include(entry);
  }
  return [...ids].filter(Boolean);
}

// Older drafts only recorded direct session quotes. Reconstruct their
// provenance in memory from the affected files, without opening session logs.
export async function withDraftOrigins(batch, runtime, pctx) {
  if (batch.originsVersion === 2 && batch.files?.every(({ file }) => Array.isArray(batch.origins?.[file]))) return batch;
  const copy = new MemoryStore({ paths: shadowPathsOf(pctx.paths, batch.dir), getConfig: () => runtime.config });
  const originals = new Map();
  let user;
  const readOriginal = async file => {
    let store = pctx.store;
    if (isUserLayerFile(file)) {
      user ??= runtime.userContext(pctx);
      const shared = await user;
      if (!shared?.store) throw Error('user store unavailable');
      store = withUserLayer(store, shared.store);
    }
    const entry = await store.readEntry(file);
    if (batch.base?.[file] && hashText(entry.raw) !== batch.base[file]) throw Error('source changed');
    return entry;
  };
  const original = file => {
    if (!originals.has(file)) originals.set(file, readOriginal(file));
    return originals.get(file);
  };
  const origins = { ...batch.origins };
  await mapNoteFiles(batch.files ?? [], async ({ file, action }) => {
    try {
      const page = await (action === 'removed' ? original(file) : copy.readEntry(file));
      const expected = batch.proofs?.find(item => item.file === file)?.revision;
      if (action !== 'removed' && expected && hashText(page.raw) !== expected) throw Error('draft changed');
      const evidence = (batch.evidence ?? []).filter(item => item.file === file);
      const ids = await draftOrigins(page, action, evidence, original);
      origins[file] = [...new Set([...(origins[file] ?? []), ...ids])];
    } catch {
      origins[file] = null;
    }
  });
  return { ...batch, origins };
}

// Seal only changed pages and their index lines for later human review.
export async function sealDreamDraft(paths, runId, shadowStore, files, validate) {
  if (!validRunId(runId)) throw new Error('Invalid Dream run ID');
  const dir = path.join(paths.dreamsDir, runId, 'pending');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  try {
    const draft = await captureShadowDraft(shadowStore, files);
    for (const { file, raw } of draft.pages) {
      if (raw !== null) await fs.writeFile(path.join(dir, file), raw, 'utf8');
    }
    await fs.writeFile(path.join(dir, 'MEMORY.md'), mergeIndexText('', draft.index, new Set(files)), 'utf8');
    await validate?.();
    return dir;
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

// Save only pages Dream touched.
export async function captureShadowDraft(shadowStore, files) {
  const pages = [];
  for (const file of new Set(files)) {
    const entry = await shadowStore.readEntry(file, 'project').catch((error) => {
      if (error?.code !== 'NOT_FOUND') throw error;
      return null;
    });
    pages.push({ file, raw: entry?.raw ?? null });
  }
  return { pages, index: await shadowStore.indexText('project') };
}

export async function restoreShadowDraft(shadowStore, draft, { exactIndex = false } = {}) {
  for (const { file, raw } of draft.pages) {
    if (raw === null) {
      await shadowStore.trashEntry(file, { scope: 'project', reason: 'roll back Dream edits' }).catch((error) => {
        if (error?.code !== 'NOT_FOUND') throw error;
      });
    } else {
      await shadowStore.restoreNoteBytes(file, raw);
    }
  }
  const index = exactIndex ? draft.index : mergeIndexText(await shadowStore.indexText('project'), draft.index,
    new Set(draft.pages.map(({ file }) => file)));
  await shadowStore.writeIndex(index, 'project');
  await shadowStore.syncWikiIndexFile?.();
}

// File-level difference between the live notes and the pending copy.
export async function diffShadow({ store, shadowStore, base }) {
  const copy = new Map((await shadowStore.listEntries('project')).map((entry) => [entry.file, entry]));
  const added = [];
  const changed = [];
  const removed = [];
  if (base && typeof base === 'object') {
    const has = (file) => Object.prototype.hasOwnProperty.call(base, file);
    const existing = [];
    for (const file of copy.keys()) (has(file) ? existing : added).push(file);
    const edited = await mapNoteFiles(existing, async (file) => {
      const there = await shadowStore.readEntry(file, 'project').then((item) => item.raw).catch(() => null);
      return hashText(there) !== base[file] ? file : undefined;
    });
    changed.push(...edited);
    for (const file of Object.keys(base)) {
      if (!copy.has(file)) removed.push(file);
    }
    return {
      added,
      changed,
      removed,
      files: [
        ...added.map((file) => ({ file, action: 'added' })),
        ...changed.map((file) => ({ file, action: 'changed' })),
        ...removed.map((file) => ({ file, action: 'removed' })),
      ],
    };
  }
  const live = new Map((await store.listEntries('project')).map((entry) => [entry.file, entry]));
  for (const [file, entry] of copy) {
    const before = live.get(file);
    if (!before) {
      added.push(file);
      continue;
    }
    // \`listEntries\` carries metadata only, so the body comparison reads both
    // sides in full (each store caches what it read for this operation).
    const [here, there] = await Promise.all([
      store.readEntry(file, 'project').then((item) => item.raw).catch(() => null),
      shadowStore.readEntry(file, 'project').then((item) => item.raw).catch(() => null),
    ]);
    if (
      before.name !== entry.name
      || before.description !== entry.description
      || hashText(here) !== hashText(there)
    ) changed.push(file);
  }
  for (const file of live.keys()) {
    if (!copy.has(file)) removed.push(file);
  }
  const files = [
    ...added.map((file) => ({ file, action: 'added' })),
    ...changed.map((file) => ({ file, action: 'changed' })),
    ...removed.map((file) => ({ file, action: 'removed' })),
  ];
  return { added, changed, removed, files };
}

export async function shadowConflicts({ store, base, files }) {
  if (files) {
    // MEMORY.md and wiki_index.md are generated, not pages: Dream may read them, but they never conflict.
    return mapNoteFiles([...files].filter(isMemoryNoteFile), async (file) => {
      const live = await store.readEntry(file, 'project').catch((error) => {
        if (error?.code !== 'NOT_FOUND') throw error;
        return null;
      });
      if (!Object.hasOwn(base ?? {}, file)) return live ? { file, reason: 'created while the dream ran' } : undefined;
      if (!live) return { file, reason: 'deleted while the dream ran' };
      if (hashText(live.raw) !== base[file]) return { file, reason: 'edited while the dream ran' };
      return undefined;
    });
  }
  const conflicts = [];
  if (base && typeof base === 'object') {
    // A note created after the snapshot is not in `base`; switchShadow would
    // otherwise treat it as "removed" and trash it. Treat it as a conflict.
    for (const entry of await store.listEntries('project')) {
      if (!Object.prototype.hasOwnProperty.call(base, entry.file)) {
        conflicts.push({ file: entry.file, reason: 'created while the dream ran' });
      }
    }
  }
  for (const [file, hash] of Object.entries(base ?? {})) {
    let live = null;
    try {
      live = await store.readEntry(file, 'project');
    } catch {
      live = null;
    }
    if (!live) {
      conflicts.push({ file, reason: 'deleted while the dream ran' });
      continue;
    }
    if (hashText(live.raw) !== hash) conflicts.push({ file, reason: 'edited while the dream ran' });
  }
  return conflicts;
}

// Apply the passed changes of the pending copy to the live notes.
// Compare with the files as they were during review. A previously stale anchor stays stale.
export async function sourceReview(paths, page) {
  const sources = page?.frontmatter.sources;
  if (!sources?.length) return {};
  const { items } = await checkSources(paths.sourceRoot || paths.workspaceRoot || paths.projectRoot, sources);
  const versions = parseSourceVersions(page.frontmatter.source_versions);
  // Bind the decision and the publication guard to the very same read.
  const anchorsVerified = items.length === sources.length && items.every(item =>
    item.status === 'ok' && item.fingerprint && versions[item.source] === item.fingerprint);
  const sourceHash = hashText(JSON.stringify(items.map(({ source, status, fingerprint }) => [source, status, fingerprint])));
  return { sourceHash, anchorsVerified };
}

export async function sourceSnapshot(paths, page) {
  return (await sourceReview(paths, page)).sourceHash;
}

export async function switchShadow({ store, readStore, shadowStore, paths, base, stamp = '', files, revisions, sourceHashes, dependencies = [], beforePublish, recordSwitch }) {
  const passed = new Set(files);
  return store.withWriteTransaction(async () => {
    // Only a passed file can be overwritten, so only its live edits conflict.
    const required = new Set([...passed, ...dependencies]);
    const conflicts = await shadowConflicts({ store: readStore ?? store, base, files: required });
    if (conflicts.length > 0) return { ok: false, error: 'conflict', conflicts };
    const live = new Map((await store.listEntries('project')).map((entry) => [entry.file, entry]));
    const copy = new Map((await shadowStore.listEntries('project')).map((entry) => [entry.file, entry]));
    const liveFiles = new Set(live.keys());
    const changes = [...passed].map((file) => ({ file, op: copy.has(file) ? 'write' : 'delete' }));
    const staged = new Map();
    for (const change of changes) {
      let page;
      try {
        page = change.op === 'write' ? await shadowStore.readEntry(change.file, 'project') : null;
      } catch (error) {
        return { ok: false, error: 'switch-failed', cause: error?.message ?? String(error) };
      }
      const fingerprint = page ? hashText(page.raw) : 'removed';
      if (revisions && revisions.get(change.file) !== fingerprint) {
        return { ok: false, error: 'stale-dream', cause: 'The reviewed copy changed: ' + change.file };
      }
      const expected = sourceHashes?.get(change.file);
      if (expected && await sourceSnapshot(paths, page ?? await store.readEntry(change.file)) !== expected) {
        return { ok: false, error: 'conflict', conflicts: [{ file: change.file, reason: 'repository source changed during review' }] };
      }
      staged.set(change.file, page);
      if (page && isWikiFile(change.file)) change.body = page.body;
    }
    if (affectsWikiLinks(liveFiles, changes)) {
      const problems = await wikiBatchProblems({ store, files: liveFiles, changes });
      if (problems.length > 0) return { ok: false, error: 'wiki-links', message: problems.join('\n') };
    }
    const revoked = await beforePublish?.() ?? [];
    if (revoked.length > 0) return { ok: false, error: 'evidence-required', files: revoked,
      message: 'A cited session was changed, withdrawn, or could not be read. Rebuild this proposal from available sources.' };
    return publishStagedPages({ store, shadowStore, paths, stamp, staged, live, passed, base, recordSwitch });
  });
}

/**
 * Durable memory store: a `MEMORY.md` index plus one Markdown topic file per
 * memory, each with a small YAML frontmatter (`name`, `description`, `type`,
 * `modified`).
 *
 * Layout is owned by `src/paths.js`; this module only ever uses the resolved
 * absolute `paths.*` fields, so the store serves the project scope
 * (`paths.memoryDir`) only — Claude Code keeps one memory per project.
 *
 * Invariants:
 * - every write is atomic (temp file + rename) and refuses to follow a
 *   symbolic link, so a memory file cannot be redirected outside the memory
 *   directory;
 * - the index is rebuilt/patched after each write, so `MEMORY.md` and the
 *   topic files never drift;
 * - the index budget (200 lines / 25 KB by default) never blocks a write: the
 *   write succeeds and the result carries a warning, matching Claude Code's
 *   behaviour;
 * - errors carry a stable `code` (`INVALID_NAME`, `INVALID_TYPE`, `NOT_FOUND`,
 *   `PATH_ESCAPE`, `SCOPE_DISABLED`, `CONTENT_TOO_LARGE`) so tools and commands
 *   can turn them into structured results.
 *
 * @module dsh-cc-dream-memory/store
 */

import path from 'node:path';
import { bodyHashOf, memoryHash, ruleHashOf } from './memory-version.js';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';
import { lifecycleOf, normalizeLifecycle } from './memory-body.js';
import { normalizeUse, useOf } from './memory-applicability.js';
import { parseWikiCitation } from './wiki-reference.js';
import { wikiNoteSources, wikiSourceVersion } from './wiki-citations.js';
import { warn } from './log.js';
import {
  MAX_CHANGELOG_BYTES, isReservedName, assertExpectedHash, WIKI_TYPE, WIKI_PREFIX, WIKI_INDEX_FILE,
  WIKI_CATEGORY_MAX, isWikiFile, isMemoryNoteFile, DEFAULT_TYPE, trashStamp, TRASH_KEEP_DAYS,
  trashBatchTime, memoryError, wikiReadonlyError, isMissing, byteLength, cleanInline, slugify,
  normalizeDescription, normalizeName, normalizeBody, noteTypeOf, sourcesOf, useText,
  sourceVersionsOf, wikiFieldsOf, stripExtension, entryVersion, normalizeScope, normalizeType,
} from './store-format.js';
import { StorageBackend } from './store-files.js';
import { NoteRepository } from './store-notes.js';
import { IndexCatalog } from './store-catalog.js';

export { WIKI_INDEX_FILE, WIKI_INDEX_PAGES, isWikiFile, slugify } from './store-format.js';

/**
 * One project's memory files and index.
 *
 * @example
 * const store = new MemoryStore({ paths, getConfig: () => config });
 * await store.ensure();
 * await store.saveEntry({ name: 'user_role', type: 'user', description: 'Backend engineer', content: '...' });
 */
export class MemoryStore {
  constructor({ writeRecovery, ...options } = {}) {
    this.backend = new StorageBackend({ ...options, writeRecovery: writeRecovery && {
      file: writeRecovery.file, recover: () => writeRecovery.recover(this),
    } });
    this.notes = new NoteRepository(this.backend);
    this.catalog = new IndexCatalog(this.backend, this.notes);
  }

  get contentReads() { return this.backend.contentReads; }
  set contentReads(value) { this.backend.contentReads = value; }
  get paths() { return this.backend.paths; }
  get config() { return this.backend.config; }
  get indexMaxLines() { return this.backend.indexMaxLines; }
  get indexMaxBytes() { return this.backend.indexMaxBytes; }
  get maxContentBytes() { return this.backend.maxContentBytes; }
  get keepHistoryEnabled() { return this.backend.keepHistoryEnabled; }
  get historyMaxPerFile() { return this.backend.historyMaxPerFile; }
  get historyRoot() { return this.backend.historyRoot; }
  get trashRoot() { return this.backend.trashRoot; }
  canonicalNoteName(...args) { return this.backend.canonicalNoteName(...args); }
  restoreNoteBytes(...args) { return this.backend.restoreNoteBytes(...args); }
  withWriteTransaction(...args) { return this.backend.withWriteTransaction(...args); }

  entryBodyHash(...args) { return this.notes.entryBodyHash(...args); }
  listEntries(...args) { return this.notes.listEntries(...args); }
  readEntry(...args) { return this.notes.readEntry(...args); }

  syncWikiIndexFile(...args) { return this.catalog.syncWikiIndexFile(...args); }
  ensure(...args) { return this.catalog.ensure(...args); }
  indexText(...args) { return this.catalog.indexText(...args); }
  injectedIndex(...args) { return this.catalog.injectedIndex(...args); }
  wikiModifiedSources(...args) { return this.catalog.wikiModifiedSources(...args); }
  wikiMissingQuotes(...args) { return this.catalog.wikiMissingQuotes(...args); }
  wikiNeedsReview(...args) { return this.catalog.wikiNeedsReview(...args); }
  wikiUncheckedSources(...args) { return this.catalog.wikiUncheckedSources(...args); }
  checkEntrySources(...args) { return this.catalog.checkEntrySources(...args); }
  writeIndex(...args) { return this.catalog.writeIndex(...args); }
  auditIndex(...args) { return this.catalog.auditIndex(...args); }
  refreshIndex(...args) { return this.catalog.refreshIndex(...args); }
  reconcileIndex(...args) { return this.catalog.reconcileIndex(...args); }
  search(...args) { return this.catalog.search(...args); }
  searchPage(...args) { return this.catalog.searchPage(...args); }
  status(...args) { return this.catalog.status(...args); }
  countTrash(...args) { return this.catalog.countTrash(...args); }

  /**
   * Put a note back to the newest snapshot in its history, when its bytes are still the ones `expectedHash`
   * names (the result of the write being undone). Returns whether it was restored.
   */
  async restoreFromHistory(file, { scope = 'project', expectedHash } = {}) {
    const dir = path.join(this.backend.historyRoot, file);
    const names = (await this.backend.readdir(dir).catch(() => [])).filter((name) => name.endsWith('.md')).sort();
    const raw = names.length > 0 ? await this.backend.readFile(path.join(dir, names.at(-1)), 'utf8').catch(() => undefined) : undefined;
    if (raw === undefined) return false;
    const { data, body } = parseFrontmatter(raw);
    await this.writeRawEntry(file, {
      scope, replaceMetadata: true, name: data.name, type: data.type, description: data.description, body,
      created: data.created, modified: data.modified, sources: sourcesOf(data), sourceVersions: sourceVersionsOf(data),
      use: useOf(data), lifecycle: lifecycleOf(data), expectedHash,
    });
    return true;
  }

  // ---------------------------------------------------------------------------
  // Writes
  // ---------------------------------------------------------------------------

  /**
   * Create or update one memory from a name/type/description/content.
   *
   * The base file name is `${type}_${slug(name)}.md`. When that file already
   * belongs to a *different* memory name (two names normalizing to the same
   * slug), a `-<sha1(name)[0..6]>` suffix is appended, then `-2`…`-5`; an
   * existing file whose frontmatter name matches is updated in place. This is
   * the P0-2 guarantee: two Chinese memory names must not collapse onto the
   * same `user_memory.md`.
   *
   * @param {{scope?:'project',name:string,type?:string,description?:string,
   *   content?:string}} input
   * @returns {Promise<object>} SaveResult
   */
  saveEntry(input = {}) {
    return this.backend.run(async () => {
      const scope = normalizeScope(input.scope);
      const name = normalizeName(input.name);
      if (name === '') {
        throw memoryError('INVALID_NAME', 'memory name must be a non-empty string');
      }
      const type = normalizeType(input.type ?? DEFAULT_TYPE);
      const description = normalizeDescription(input.description);
      const body = normalizeBody(input.content);
      if (byteLength(body) > this.backend.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.backend.maxContentBytes} bytes`,
        );
      }
      const use = normalizeUse(input.use);
      const lifecycle = normalizeLifecycle(input.lifecycle);
      const scan = this.notes.scanContent(`${name}\n${description}\n${body}${useText(use)}`);
      const { file: chosenFile, created, existing } = await this.notes.chooseSaveFile(scope, type, name);
      if (!created && input.createOnly === true) {
        const err = memoryError('ALREADY_EXISTS', `Read ${chosenFile} and use memory_update to change it.`);
        err.existingFile = chosenFile;
        throw err;
      }
      const { name: file, target } = created
        ? this.backend.entryTarget(chosenFile, scope)
        : await this.backend.canonicalTarget(chosenFile, scope);
      const modified = new Date().toISOString();
      const raw = this.notes.composeFrontmatter({
        name,
        description,
        type,
        modified,
        created: input.created,
        body,
        existing,
        source: input.source,
        sources: input.sources,
        sourceVersions: input.sourceVersions,
        use,
        lifecycle,
        originProject: input.originProject,
      });
      // v12: keep the replaced version before overwriting an existing memory.
      await this.notes.writeNote(target, raw, file, created ? undefined : await this.backend.readSafeText(target, file));
      const index = await this.catalog.upsertIndexLine(scope, { file, name, description });
      return {
        ok: true,
        file,
        name,
        type,
        created,
        description,
        bodyHash: bodyHashOf(body),
        rulesHash: ruleHashOf(parseFrontmatter(raw).data),
        version: entryVersion({ name, description, body }),
        index,
        ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
        ...(index.warning === undefined ? {} : { warning: index.warning }),
      };
    });
  }

  /**
   * Update the body and/or description of an existing memory in place.
   * @param {string} file topic file name.
   * @param {{scope?:'project',content?:string,description?:string}} [changes]
   * @returns {Promise<object>} SaveResult
   */
  updateEntry(file, changes = {}) {
    return this.backend.run(async () => {
      const scope = normalizeScope(changes.scope);
      const { name, target } = await this.backend.canonicalTarget(file, scope);
      if (name.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      if (isReservedName(name)) {
        throw memoryError('RESERVED_NAME', `${name} is managed by the host; update or delete topic notes instead`);
      }
      const raw = await this.backend.readSafeText(target, name);
      if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${name}`);
      assertExpectedHash(raw, changes.expectedHash, name);
      const parsed = parseFrontmatter(raw);
      const existing = this.notes.frontmatterOf(parsed.data, name);
      if (existing.type === WIKI_TYPE) throw wikiReadonlyError();
      const body = changes.content === undefined ? parsed.body : normalizeBody(changes.content);
      if (byteLength(body) > this.backend.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.backend.maxContentBytes} bytes`,
        );
      }
      const description =
        changes.description === undefined ? existing.description : normalizeDescription(changes.description);
      const use = normalizeUse(changes.use);
      const lifecycle = normalizeLifecycle(changes.lifecycle);
      const scan = this.notes.scanContent(`${existing.name}\n${description}\n${body}${useText(use)}`);
      const modified = new Date().toISOString();
      const next = this.notes.composeFrontmatter({
        name: existing.name,
        description,
        type: existing.type,
        modified,
        body,
        existing: parsed.data,
        source: changes.source,
        sources: changes.sources,
        sourceVersions: changes.sourceVersions,
        use,
        lifecycle,
      });
      // v12: keep the previous version before it is replaced.
      await this.notes.writeNote(target, next, name, raw);
      const index = await this.catalog.upsertIndexLine(scope, {
        file: name,
        name: existing.name,
        description,
      });
      return {
        ok: true,
        file: name,
        name: existing.name,
        type: existing.type,
        created: false,
        description,
        bodyHash: bodyHashOf(body),
        hash: memoryHash(next),
        rulesHash: ruleHashOf(parseFrontmatter(next).data),
        version: entryVersion({ name: existing.name, description, body }),
        index,
        ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
        ...(index.warning === undefined ? {} : { warning: index.warning }),
      };
    });
  }

  /**
   * Rename one memory: write a new slug file with the same body, trash the old
   * file (recoverable) and move its index line. Used by memory_update's `name`.
   * @param {string} file old topic file.
   * @param {string} newName new human name; file slug is derived from it.
   * @param {{scope?:'project',source?:string}} [options]
   */
  renameEntry(file, newName, options = {}) {
    return this.backend.run(async () => {
      const scope = normalizeScope(options.scope);
      const { name: oldFile, target } = await this.backend.canonicalTarget(file, scope);
      if (oldFile.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      if (isReservedName(oldFile)) {
        throw memoryError('INVALID_NAME', `refusing to rename reserved memory file: ${oldFile}`);
      }
      const raw = await this.backend.readSafeText(target, oldFile);
      if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${oldFile}`);
      assertExpectedHash(raw, options.expectedHash, oldFile);
      const parsed = parseFrontmatter(raw);
      const existing = this.notes.frontmatterOf(parsed.data, oldFile);
      if (existing.type === WIKI_TYPE) throw wikiReadonlyError();
      const cleanName = normalizeName(newName);
      if (cleanName === '') throw memoryError('INVALID_NAME', 'new name must be a non-empty string');
      const hasBodyChange = options.content !== undefined || options.description !== undefined
        || options.sources !== undefined || options.sourceVersions !== undefined;
      if (cleanName === existing.name && !hasBodyChange) {
        return {
          ok: true,
          file: oldFile,
          name: existing.name,
          type: existing.type,
          description: existing.description,
          body: parsed.body,
          version: entryVersion({
            name: existing.name,
            description: existing.description,
            body: parsed.body,
          }),
          renamed: false,
        };
      }
      const slug = slugify(cleanName);
      const newFile = slug.startsWith(`${existing.type}_`) ? `${slug}.md` : `${existing.type}_${slug}.md`;
      // A case-only rename points at the same file on Windows; rewrite it in
      // place instead of reporting a spurious conflict.
      const sameFile = newFile.toLowerCase() === oldFile.toLowerCase();
      const newTarget = sameFile ? target : this.backend.entryTarget(newFile, scope).target;
      if (!sameFile && (isReservedName(newFile) || newFile.toLowerCase() === WIKI_INDEX_FILE || (await this.backend.exists(newTarget)))) {
        throw memoryError('CONFLICT', `a memory file already exists for name: ${cleanName}`);
      }
      // Validate body/description BEFORE touching disk so a rejected rename
      // cannot leave a renamed file with stale content.
      const body = options.content === undefined ? parsed.body : normalizeBody(options.content);
      if (byteLength(body) > this.backend.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.backend.maxContentBytes} bytes`,
        );
      }
      const description =
        options.description === undefined ? existing.description : normalizeDescription(options.description);
      const use = normalizeUse(options.use);
      const lifecycle = normalizeLifecycle(options.lifecycle);
      const scan = this.notes.scanContent(`${cleanName}\n${description}\n${body}${useText(use)}`);
      const next = this.notes.composeFrontmatter({
        name: cleanName,
        description,
        type: existing.type,
        modified: new Date().toISOString(),
        body,
        existing: parsed.data,
        source: options.source,
        sources: options.sources,
        sourceVersions: options.sourceVersions,
        use,
        lifecycle,
      });
      if (!sameFile) await options.beforeRelink?.(oldFile, newFile);
      await this.notes.writeNote(newTarget, next, oldFile, raw);
      if (!sameFile) {
        // Inline the trash move: calling trashEntry() would re-enter this.backend.run()
        // and deadlock on the store's write lock.
        const trashDir = path.join(this.backend.trashRoot, trashStamp());
        await this.backend.mkdir(trashDir, { recursive: true });
        const trashPath = await this._uniqueTrashPath(trashDir, oldFile);
        try {
          await this.backend.rename(target, trashPath);
        } catch {
          await this.backend.copyFile(target, trashPath);
          await this.backend.unlink(target);
        }
        await this.catalog.removeIndexLine(scope, oldFile);
        await this._pruneTrash(trashDir);
      }
      const finalFile = sameFile ? oldFile : newFile;
      const index = await this.catalog.upsertIndexLine(scope, {
        file: finalFile,
        name: cleanName,
        description,
      });
      // `[[file]]` links point at file names, so a rename would silently break
      // every page that referenced this one. Rewrite them here, inside the same
      // write lock, so a link never dangles.
      const relinked = sameFile
        ? []
        : await this._rewriteLinks(scope, stripExtension(oldFile), stripExtension(finalFile));
      return {
        ok: true,
        file: finalFile,
        ...(sameFile ? {} : { oldFile }),
        name: cleanName,
        type: existing.type,
        description,
        bodyHash: bodyHashOf(body),
        hash: memoryHash(next),
        rulesHash: ruleHashOf(parseFrontmatter(next).data),
        version: entryVersion({ name: cleanName, description, body }),
        renamed: true,
        index,
        ...(relinked.length > 0 ? { relinked } : {}),
        ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
      };
    });
  }

  /**
   * Rewrite links and Wiki citations to a note that changed its file name.
   * Called while the store write lock is held; returns the changed file names.
   * @param {'project'} scope
   * @param {string} oldSlug file name without `.md`
   * @param {string} newSlug file name without `.md`
   * @returns {Promise<string[]>}
   */
  async _rewriteLinks(scope, oldSlug, newSlug) {
    if (oldSlug === '' || newSlug === '' || oldSlug === newSlug) return [];
    const dir = this.backend.scopeDir(scope);
    let names;
    try {
      names = await this.backend.readdir(dir);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const escaped = oldSlug.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const token = new RegExp(`\\[\\[${escaped}(\\.md)?(\\|[^\\]\\n]*)?\\]\\]`, 'gu');
    const oldFile = `${oldSlug}.md`;
    const newFile = `${newSlug}.md`;
    const changed = [];
    for (const name of names.sort()) {
      if (!isMemoryNoteFile(name)) continue;
      const target = path.join(dir, name);
      let raw;
      try {
        raw = await this.backend.readSafeText(target, name);
      } catch (error) {
        if (isMissing(error) || error?.code === 'PATH_ESCAPE') continue;
        throw error;
      }
      if (raw === undefined) continue;
      let next = raw.replace(token, (_match, ext = '', alias = '') => `[[${newSlug}${ext}${alias}]]`);
      if (isWikiFile(name) && next.includes(oldFile)) {
        const parsed = parseFrontmatter(next);
        const cited = parsed.data.cited?.map((value) => {
          const source = parseWikiCitation(value);
          return source.kind === 'note' && source.file === oldFile
            ? `${newFile}${source.correction ? `#${source.correction}` : ''}`
            : value;
        });
        const citedVersions = Array.isArray(parsed.data.cited_versions)
          ? parsed.data.cited_versions.map((item) => {
            const eq = typeof item === 'string' ? item.lastIndexOf('=') : -1;
            if (eq > 0 && item.slice(0, eq).trim() === oldFile) return `${newFile}=${item.slice(eq + 1).trim()}`;
            return item;
          })
          : undefined;
        const citedQuotes = Array.isArray(parsed.data.cited_quotes)
          ? parsed.data.cited_quotes.map((item) => String(item).startsWith(`${oldFile}=`) ? `${newFile}=${item.slice(oldFile.length + 1)}` : item)
          : undefined;
        if (cited?.some((value, i) => value !== parsed.data.cited[i])) {
          next = stringifyFrontmatter({
            ...parsed.data,
            cited: [...new Set(cited)],
            ...(citedVersions ? { cited_versions: citedVersions } : {}),
            ...(citedQuotes ? { cited_quotes: citedQuotes } : {}),
          }, parsed.body);
        }
      }
      if (next === raw) continue;
      await this.backend.atomicWrite(target, next);
      changed.push(name);
    }
    return changed;
  }

  /**
   * Write a memory file with explicit name/type/description/body.
   * Used by the dream engine applying a whole-file plan; the canonical
   * `MEMORY.md` index line is maintained like any other write.
   * @param {string} file topic file name.
   * @param {{scope?:'project',type?:string,name?:string,description?:string,
   *   body?:string,content?:string,createOnly?:boolean}} [input]
   * @param {{preview?:boolean,onMutate?:(raw:string)=>void|Promise<void>}} [options] The callback receives the final bytes before the first mutation.
   * @returns {Promise<object>} SaveResult
   */
  writeRawEntry(file, input = {}, { preview = false, onMutate } = {}) {
    return this.backend.run(async () => {
      const scope = normalizeScope(input.scope);
      const { name: fileName, target } = await this.backend.canonicalTarget(file, scope);
      if (isReservedName(fileName)) {
        throw memoryError('INVALID_NAME', `reserved memory file: ${fileName}`);
      }
      if (fileName.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      const existingRaw = await this.backend.readSafeText(target, fileName);
      if (input.createOnly === true && existingRaw !== undefined) {
        const err = memoryError('ALREADY_EXISTS', `memory already exists: ${fileName}`);
        err.existingFile = fileName;
        throw err;
      }
      // Editor baselines: compare under the store's write lock so a page changed
      // in another window fails here instead of being overwritten.
      assertExpectedHash(existingRaw, input.expectedHash, fileName);
      const existingData = existingRaw === undefined || input.replaceMetadata === true
        ? undefined
        : parseFrontmatter(existingRaw).data;
      const existing = this.notes.frontmatterOf(existingData ?? {}, fileName, {
        fallbackName: stripExtension(fileName),
      });
      const name = normalizeName(input.name) || existing.name;
      // The file name decides: `wiki_*` is always a wiki page, and nothing else may be one.
      let type = normalizeType(input.type, existing.type, { allowWiki: true });
      if (isWikiFile(fileName)) type = WIKI_TYPE;
      else if (type === WIKI_TYPE) throw memoryError('INVALID_TYPE', `a wiki page must be named ${WIKI_PREFIX}<slug>.md: ${fileName}`);
      const description =
        input.description === undefined ? existing.description : normalizeDescription(input.description);
      const body = normalizeBody(input.body !== undefined ? input.body : input.content);
      if (byteLength(body) > this.backend.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.backend.maxContentBytes} bytes`,
        );
      }
      const created = existingRaw === undefined;
      const use = normalizeUse(input.use);
      const lifecycle = normalizeLifecycle(input.lifecycle);
      const scan = this.notes.scanContent(`${name}\n${description}\n${body}${useText(use)}`);
      const restoredModified = cleanInline(input.modified);
      const modified = Number.isFinite(Date.parse(restoredModified)) ? restoredModified : new Date().toISOString();
      let wikiInput = input.wiki;
      if (type === WIKI_TYPE && wikiInput?.citedVersions === undefined) {
        const effectiveCited = wikiInput?.cited ?? wikiFieldsOf(existingData ?? {}).cited;
        const noteSources = wikiNoteSources(effectiveCited);
        if (noteSources.length > 0) {
          const pairs = await Promise.all(noteSources.map(async (noteFile) => {
            const noteTarget = path.join(this.backend.scopeDir(scope), noteFile);
            const noteRaw = await this.backend.readText(noteTarget);
            if (noteRaw === undefined) return '';
            const parsed = parseFrontmatter(noteRaw);
            const hash = wikiSourceVersion(parsed.body, parsed.data);
            return hash ? `${noteFile}=${hash}` : '';
          }));
          const citedVersions = pairs.filter(Boolean);
          if (citedVersions.length > 0) wikiInput = { ...(wikiInput ?? {}), citedVersions };
        }
      }
      const raw = this.notes.composeFrontmatter({
        name,
        description,
        type,
        modified,
        created: input.created,
        body,
        existing: existingData,
        source: input.source,
        sources: input.sources,
        sourceVersions: input.sourceVersions,
        use,
        lifecycle,
        wiki: wikiInput,
        originProject: input.originProject,
      });
      if (preview) return { file: fileName, raw, body, frontmatter: { name, type, description } };
      await onMutate?.(raw);
      // v12: raw dream/apply writes also keep the overwritten version.
      await this.notes.writeNote(target, raw, fileName, existingRaw);
      const index = await this.catalog.upsertIndexLine(scope, { file: fileName, name, description });
      return {
        ok: true,
        file: fileName,
        name,
        type,
        created,
        description,
        bodyHash: bodyHashOf(body),
        rulesHash: ruleHashOf(parseFrontmatter(raw).data),
        version: entryVersion({ name, description, body }),
        index,
        ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
        ...(index.warning === undefined ? {} : { warning: index.warning }),
      };
    });
  }

  /**
   * Soft-delete one memory: move the file into `paths.trashRoot/<timestamp>/`
   * and remove its index line. The file stays recoverable.
   * @param {string} file topic file name.
   * @param {{scope?:'project',reason?:string,onMutate?:()=>void}} [options]
   * @returns {Promise<{trashed:true,file:string,trashPath:string,trashDir:string,reason:string}>}
   */
  trashEntry(file, options = {}) {
    return this.backend.run(async () => {
      const normalized = normalizeScope(options.scope);
      const { name, target } = await this.backend.canonicalTarget(file, normalized);
      if (isReservedName(name)) {
        throw memoryError('INVALID_NAME', `refusing to trash reserved memory file: ${name}`);
      }
      if (name.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      await this.backend.assertReadableFile(target, name);
      if (options.expectedHash !== undefined) assertExpectedHash(await this.backend.readText(target), options.expectedHash, name);
      const trashDir = path.join(this.backend.trashRoot, trashStamp());
      await this.backend.mkdir(trashDir, { recursive: true });
      const trashPath = await this._uniqueTrashPath(trashDir, name);
      options.onMutate?.();
      try {
        await this.backend.rename(target, trashPath);
      } catch {
        // Cross-device move or a locked file: copy then unlink.
        await this.backend.copyFile(target, trashPath);
        await this.backend.unlink(target);
      }
      const reason = typeof options.reason === 'string' ? options.reason.trim().slice(0, 500) : '';
      if (reason !== '') {
        try {
          await this.backend.writeFile(`${trashPath}.reason.txt`, `${reason}\n`, 'utf8');
        } catch {
          // The audit sidecar is best-effort; the file is already safe in trash.
        }
      }
      await this.catalog.removeIndexLine(normalized, name);
      await this._pruneTrash(trashDir);
      return { trashed: true, file: name, trashPath, trashDir, reason };
    });
  }

  /**
   * Delete trash batches older than `TRASH_KEEP_DAYS`, never the batch just
   * written. Age comes from the batch name, or the folder's mtime when the name
   * carries no time. Best-effort: a failure warns and the trash call still succeeds.
   */
  async _pruneTrash(keepDir) {
    try {
      const cutoff = Date.now() - TRASH_KEEP_DAYS * 24 * 60 * 60 * 1000;
      for (const entry of await this.backend.readdir(this.backend.trashRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(this.backend.trashRoot, entry.name);
        if (path.resolve(dir) === path.resolve(keepDir)) continue;
        let time = trashBatchTime(entry.name);
        if (!Number.isFinite(time)) time = (await this.backend.stat(dir)).mtimeMs;
        if (time < cutoff) await this.backend.rm(dir, { recursive: true, force: true });
      }
    } catch (error) {
      warn('trash cleanup', error);
    }
  }

  /** First free path for one trashed file inside a trash batch directory. */
  async _uniqueTrashPath(dir, file) {
    const stem = stripExtension(file);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = path.join(dir, attempt === 0 ? file : `${stem}-${attempt}.md`);
      if (!(await this.backend.exists(candidate))) return candidate;
    }
    return path.join(dir, `${stem}-${Date.now()}.md`);
  }

  // ---------------------------------------------------------------------------
  // Dream audit trail
  // ---------------------------------------------------------------------------

  /**
   * Append one section to the dream changelog (`paths.changelogFile`).
   * @param {string} text
   * @returns {Promise<void>}
   */
  writeChangelog(text) {
    return this.backend.run(async () => {
      const payload = typeof text === 'string' ? text : String(text ?? '');
      if (payload === '') return;
      const file = this.backend.paths.changelogFile;
      await this.backend.mkdir(path.dirname(file), { recursive: true });
      const chunk = payload.endsWith('\n') ? payload : `${payload}\n`;
      await this.backend.appendFile(file, chunk, 'utf8');
      try {
        const info = await this.backend.stat(file);
        if (info.size > MAX_CHANGELOG_BYTES) {
          const all = await this.backend.readFile(file, 'utf8');
          const tail = all.slice(-Math.floor(MAX_CHANGELOG_BYTES * 0.75));
          const cut = tail.indexOf('\n');
          await this.backend.atomicWrite(file, cut >= 0 ? tail.slice(cut + 1) : tail);
        }
      } catch {
        /* best-effort log rotation */
      }
    });
  }
}

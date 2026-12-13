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

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { bodyHashOf, memoryHash, ruleHashOf } from './memory-version.js';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';
import { lifecycleOf, normalizeLifecycle } from './memory-body.js';
import { normalizeUse, useOf } from './memory-applicability.js';
import { parseWikiCitation, wikiNoteSources, wikiSourceVersion } from './wiki-citations.js';
import { SECRET_DETECTED, scanSecrets, secretScanDecision, secretScanMode, secretWarnings } from './secrets.js';
import { warn } from './log.js';
import {
  MAX_CHANGELOG_BYTES, isReservedName, assertExpectedHash, WIKI_TYPE, WIKI_PREFIX, WIKI_INDEX_FILE,
  WIKI_CATEGORY_MAX, isWikiFile, isMemoryNoteFile, DEFAULT_TYPE, CONFLICT_HASH_CHARS,
  CONFLICT_ATTEMPTS, trashStamp, TRASH_KEEP_DAYS, trashBatchTime, memoryError, wikiReadonlyError,
  isMissing, byteLength, cleanInline, slugify, normalizeDescription, normalizeName, normalizeBody,
  noteTypeOf, normalizeSource, provenanceOf, sourcesOf, useText, sourceVersionsOf, wikiFieldsOf,
  stripExtension, entryVersion, normalizeScope, normalizeType,
} from './store-format.js';
import { StoreCatalog } from './store-catalog.js';

export { NOTE_TYPES, WIKI_TYPE, WIKI_PREFIX, MEMORY_TYPES, WIKI_INDEX_FILE, WIKI_INDEX_PAGES, WIKI_CATEGORY_MAX, isWikiFile, isMemoryNoteFile, isWikiName, WIKI_READONLY_MESSAGE, slugify, normalizeName, noteTypeOf, sourceFieldsOf, sourceVersionsOf, wikiFieldsOf, entryVersion, normalizeScope, normalizeType } from './store-format.js';
export { wikiCategoryGroups, wikiListedPages, INDEX_TRUNCATION_MARKER } from './store-index.js';
export { mapNoteFiles } from './async-io.js';
export { renameWithRetry } from './atomic-file.js';


/**
 * One project's memory files and index.
 *
 * @example
 * const store = new MemoryStore({ paths, getConfig: () => config });
 * await store.ensure();
 * await store.saveEntry({ name: 'user_role', type: 'user', description: 'Backend engineer', content: '...' });
 */
export class MemoryStore extends StoreCatalog {
  /** Frontmatter fields normalized for safe reuse by update/write paths. */
  _frontmatterOf(data, file, { fallbackName } = {}) {
    const type = noteTypeOf(data.type, file);
    const provenance = provenanceOf(data);
    return {
      name: normalizeName(data.name) || fallbackName || stripExtension(file),
      description: normalizeDescription(data.description),
      type,
      modified: cleanInline(data.modified),
      created: provenance.created,
      sourceSession: provenance.sourceSession,
      via: provenance.via,
    };
  }

  /**
   * Compose one memory file's text, attributing the write when provenance is
   * available.
   *
   * Provenance fields are only written when the caller supplies a `source` or
   * the file already carries them. `created` is the first-write timestamp and
   * survives every later update.
   * @param {{name:string,description:string,type:string,modified:string,
   *   body:string,existing?:Record<string,string>,source?:object}} input
   * @returns {string} memory file text
   */
  _composeFrontmatter({ name, description, type, modified, created: explicitCreated, body, existing, source, sources, sourceVersions, use, lifecycle, wiki, originProject }) {
    const src = normalizeSource(source);
    const prior = existing && typeof existing === 'object' ? existing : {};
    const hadProvenance =
      cleanInline(prior.created) !== '' ||
      cleanInline(prior.via) !== '' ||
      cleanInline(prior.source_session) !== '';
    const wantsProvenance = hadProvenance || src.via !== '' || src.sessionId !== '';
    const fields = { name, description, type, modified };
    // `sources` survives edits that do not name it; an empty list clears it.
    const keptSources = sources === undefined ? sourcesOf(prior) : sources;
    if (keptSources.length > 0) {
      fields.sources = keptSources;
      const keptVersions = sourceVersions === undefined ? sourceVersionsOf(prior) : sourceVersions;
      if (Array.isArray(keptVersions) && keptVersions.length > 0) fields.source_versions = keptVersions;
    }
    // How the note is used: `use` replaces all of these fields, leaving it out keeps them. Wiki pages have none.
    if (type !== WIKI_TYPE) Object.assign(fields, use === undefined ? useOf(prior) : use);
    // Page status and validity: `lifecycle` replaces all of them, leaving it out keeps them.
    Object.assign(fields, lifecycle === undefined ? lifecycleOf(prior) : lifecycle);
    const previousWriter = cleanInline(prior.source_session);
    const evidenceSessions = [...new Set([
      ...provenanceOf(prior).evidenceSessions, ...(src.evidenceSessions ?? []),
      ...(src.sessionId && previousWriter && src.sessionId !== previousWriter ? [previousWriter] : []),
    ])]
      .filter((id) => typeof id === 'string' && id.trim() !== '');
    if (evidenceSessions.length > 0) fields.evidence_sessions = evidenceSessions;
    // Where a shared (user layer) note came from; an update that does not name it keeps the old value.
    const origin = originProject === undefined ? cleanInline(prior.origin_project) : cleanInline(originProject);
    if (origin !== '') fields.origin_project = origin;
    if (type === WIKI_TYPE) {
      // A page keeps its category, hub flag and provenance across rewrites; `wiki` replaces what it names.
      const kept = { ...wikiFieldsOf(prior), ...(wiki ?? {}) };
      const category = cleanInline(kept.category).slice(0, WIKI_CATEGORY_MAX);
      if (category !== '') fields.category = category;
      if (kept.hub === true) fields.hub = 'true';
      if (kept.verified) fields.verified = kept.verified;
      if (Array.isArray(kept.cited) && kept.cited.length > 0) fields.cited = kept.cited;
      if (Array.isArray(kept.citedVersions) && kept.citedVersions.length > 0) fields.cited_versions = kept.citedVersions;
      if (Array.isArray(kept.citedQuotes) && kept.citedQuotes.length > 0) fields.cited_quotes = kept.citedQuotes;
    }
    if (wantsProvenance) {
      // `created` is the first-write timestamp and survives every later update.
      const priorCreated = cleanInline(prior.created);
      const requestedCreated = cleanInline(explicitCreated);
      fields.created = priorCreated || requestedCreated || modified;
      const via = src.via || cleanInline(prior.via);
      if (via !== '') fields.via = via;
      const sessionId = src.sessionId || cleanInline(prior.source_session);
      if (sessionId !== '') fields.source_session = sessionId;
    }
    return stringifyFrontmatter(fields, body);
  }

  /**
   * Scan text for credentials and enforce the v11 severity policy.
   *
   * - `secretScan:'off'` disables the scan entirely;
   * - a deny-severity match (unambiguous credential format) always refuses the
   *   write, even in the default `warn` mode;
   * - warn-severity heuristics (generic assignments, high-entropy blobs) only
   *   add warnings, except in the strict `deny` mode where they refuse too.
   *
   * @param {string} text
   * @returns {{warnings:string[]}} secret warnings to surface on the result.
   * @throws {Error} code `SECRET_DETECTED` when a match must block the write.
   */
  _scanContent(text) {
    const mode = secretScanMode(this.config);
    if (mode === 'off') return { warnings: [] };
    const scan = scanSecrets(typeof text === 'string' ? text : '');
    const decision = secretScanDecision(scan, this.config);
    const warnings = secretWarnings(scan.matches);
    if (decision.block) {
      const error = memoryError(
        SECRET_DETECTED,
        `refusing to write memory: possible secret detected (${warnings.join('; ')})`,
      );
      error.matches = scan.matches;
      error.warnings = warnings;
      throw error;
    }
    return { warnings };
  }

  // ---------------------------------------------------------------------------
  // Overwrite history (v12 design 1)
  // ---------------------------------------------------------------------------

  /**
   * Keep one copy of a memory file's previous content before it is overwritten:
   * `<projectDir>/.history/<file>/<ts>-<hash8>.md`. Enabled by default
   * (`config.keepHistory !== false`); only the newest `historyMaxPerFile`
   * snapshots are retained. Strictly best-effort: a history failure must never
   * block or fail the memory write itself.
   * @param {string} file validated topic file name
   * @param {string|undefined} raw the content that is about to be replaced
   */
  async _recordHistory(file, raw) {
    if (typeof raw !== 'string' || raw === '') return;
    if (!this.keepHistoryEnabled || this.historyMaxPerFile <= 0) return;
    try {
      const dir = path.join(this.historyRoot, file);
      await fs.mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
      const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
      await fs.writeFile(path.join(dir, `${stamp}-${digest}.md`), raw, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await this._pruneHistory(dir);
    } catch (error) {
      warn('memory history', error);
    }
  }

  /**
   * Put a note back to the newest snapshot in its history, when its bytes are still the ones `expectedHash`
   * names (the result of the write being undone). Returns whether it was restored.
   */
  async restoreFromHistory(file, { scope = 'project', expectedHash } = {}) {
    const dir = path.join(this.historyRoot, file);
    const names = (await fs.readdir(dir).catch(() => [])).filter((name) => name.endsWith('.md')).sort();
    const raw = names.length > 0 ? await fs.readFile(path.join(dir, names.at(-1)), 'utf8').catch(() => undefined) : undefined;
    if (raw === undefined) return false;
    const { data, body } = parseFrontmatter(raw);
    await this.writeRawEntry(file, {
      scope, replaceMetadata: true, name: data.name, type: data.type, description: data.description, body,
      created: data.created, modified: data.modified, sources: sourcesOf(data), sourceVersions: sourceVersionsOf(data),
      use: useOf(data), lifecycle: lifecycleOf(data), expectedHash,
    });
    return true;
  }

  /**
   * Delete the oldest snapshots of one history directory down to the configured
   * maximum. Snapshot names start with a timestamp, so lexical order is age
   * order. Best-effort.
   * @param {string} dir history directory for one memory file
   */
  async _pruneHistory(dir) {
    const max = this.historyMaxPerFile;
    let names;
    try {
      names = await fs.readdir(dir);
    } catch {
      return;
    }
    const snapshots = names.filter((name) => name.endsWith('.md')).sort();
    const excess = snapshots.length - max;
    for (const name of snapshots.slice(0, Math.max(0, excess))) {
      try {
        await fs.unlink(path.join(dir, name));
      } catch {
        /* best-effort pruning */
      }
    }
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
    return this._run(async () => {
      const scope = normalizeScope(input.scope);
      const name = normalizeName(input.name);
      if (name === '') {
        throw memoryError('INVALID_NAME', 'memory name must be a non-empty string');
      }
      const type = normalizeType(input.type ?? DEFAULT_TYPE);
      const description = normalizeDescription(input.description);
      const body = normalizeBody(input.content);
      if (byteLength(body) > this.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.maxContentBytes} bytes`,
        );
      }
      const use = normalizeUse(input.use);
      const lifecycle = normalizeLifecycle(input.lifecycle);
      const scan = this._scanContent(`${name}\n${description}\n${body}${useText(use)}`);
      const { file: chosenFile, created, existing } = await this._chooseSaveFile(scope, type, name);
      if (!created && input.createOnly === true) {
        const err = memoryError('ALREADY_EXISTS', `Read ${chosenFile} and use memory_update to change it.`);
        err.existingFile = chosenFile;
        throw err;
      }
      const { name: file, target } = created
        ? this._entryTarget(chosenFile, scope)
        : await this._canonicalTarget(chosenFile, scope);
      const modified = new Date().toISOString();
      const raw = this._composeFrontmatter({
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
      if (!created) await this._recordHistory(file, await this._readSafeText(target, file));
      await this._atomicWrite(target, raw);
      const index = await this._upsertIndexLine(scope, { file, name, description });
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
   * Pick the topic file for one save, keeping colliding names apart.
   * @returns {Promise<{file:string, created:boolean, existing:Record<string,string>|undefined}>}
   */
  async _chooseSaveFile(scope, type, name) {
    const dir = this._scopeDir(scope);
    // A name that already carries the type (`feedback_handover`) keeps a single prefix.
    const slug = slugify(name);
    const base = slug.startsWith(`${type}_`) ? slug : `${type}_${slug}`;
    const digest = createHash('sha1').update(name, 'utf8').digest('hex').slice(0, CONFLICT_HASH_CHARS);
    const candidates = [`${base}.md`, `${base}-${digest}.md`];
    for (let attempt = 2; attempt <= CONFLICT_ATTEMPTS; attempt += 1) {
      candidates.push(`${base}-${digest}-${attempt}.md`);
    }
    for (const candidate of candidates) {
      const target = path.join(dir, candidate);
      if (!(await this._exists(target))) return { file: candidate, created: true, existing: undefined };
      const existing = await this._readEntryData(target);
      if (normalizeName(existing?.name) === name) return { file: candidate, created: false, existing };
    }
    // Five hash/counter collisions: mint a fresh name instead of overwriting.
    const fallback = createHash('sha1')
      .update(`${name}\u0000${Date.now()}\u0000${Math.random()}`)
      .digest('hex')
      .slice(0, 10);
    return { file: `${base}-${fallback}.md`, created: true, existing: undefined };
  }

  /** Parsed frontmatter of a topic file, or `undefined` when unreadable. */
  async _readEntryData(target) {
    try {
      const info = await fs.lstat(target);
      if (info.isSymbolicLink()) {
        throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${path.basename(target)}`);
      }
      if (!info.isFile()) return undefined;
      const raw = await fs.readFile(target, 'utf8');
      return parseFrontmatter(raw).data;
    } catch (error) {
      if (error?.code === 'PATH_ESCAPE') throw error;
      return undefined;
    }
  }

  /**
   * Update the body and/or description of an existing memory in place.
   * @param {string} file topic file name.
   * @param {{scope?:'project',content?:string,description?:string}} [changes]
   * @returns {Promise<object>} SaveResult
   */
  updateEntry(file, changes = {}) {
    return this._run(async () => {
      const scope = normalizeScope(changes.scope);
      const { name, target } = await this._canonicalTarget(file, scope);
      if (name.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      if (isReservedName(name)) {
        throw memoryError('RESERVED_NAME', `${name} is managed by the host; update or delete topic notes instead`);
      }
      const raw = await this._readSafeText(target, name);
      if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${name}`);
      assertExpectedHash(raw, changes.expectedHash, name);
      const parsed = parseFrontmatter(raw);
      const existing = this._frontmatterOf(parsed.data, name);
      if (existing.type === WIKI_TYPE) throw wikiReadonlyError();
      const body = changes.content === undefined ? parsed.body : normalizeBody(changes.content);
      if (byteLength(body) > this.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.maxContentBytes} bytes`,
        );
      }
      const description =
        changes.description === undefined ? existing.description : normalizeDescription(changes.description);
      const use = normalizeUse(changes.use);
      const lifecycle = normalizeLifecycle(changes.lifecycle);
      const scan = this._scanContent(`${existing.name}\n${description}\n${body}${useText(use)}`);
      const modified = new Date().toISOString();
      const next = this._composeFrontmatter({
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
      await this._recordHistory(name, raw);
      await this._atomicWrite(target, next);
      const index = await this._upsertIndexLine(scope, {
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
    return this._run(async () => {
      const scope = normalizeScope(options.scope);
      const { name: oldFile, target } = await this._canonicalTarget(file, scope);
      if (oldFile.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      if (isReservedName(oldFile)) {
        throw memoryError('INVALID_NAME', `refusing to rename reserved memory file: ${oldFile}`);
      }
      const raw = await this._readSafeText(target, oldFile);
      if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${oldFile}`);
      assertExpectedHash(raw, options.expectedHash, oldFile);
      const parsed = parseFrontmatter(raw);
      const existing = this._frontmatterOf(parsed.data, oldFile);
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
      const newTarget = sameFile ? target : this._entryTarget(newFile, scope).target;
      if (!sameFile && (isReservedName(newFile) || newFile.toLowerCase() === WIKI_INDEX_FILE || (await this._exists(newTarget)))) {
        throw memoryError('CONFLICT', `a memory file already exists for name: ${cleanName}`);
      }
      // Validate body/description BEFORE touching disk so a rejected rename
      // cannot leave a renamed file with stale content.
      const body = options.content === undefined ? parsed.body : normalizeBody(options.content);
      if (byteLength(body) > this.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.maxContentBytes} bytes`,
        );
      }
      const description =
        options.description === undefined ? existing.description : normalizeDescription(options.description);
      const use = normalizeUse(options.use);
      const lifecycle = normalizeLifecycle(options.lifecycle);
      const scan = this._scanContent(`${cleanName}\n${description}\n${body}${useText(use)}`);
      const next = this._composeFrontmatter({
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
      await this._recordHistory(oldFile, raw);
      await this._atomicWrite(newTarget, next);
      if (!sameFile) {
        // Inline the trash move: calling trashEntry() would re-enter this._run()
        // and deadlock on the store's write lock.
        const trashDir = path.join(this.trashRoot, trashStamp());
        await fs.mkdir(trashDir, { recursive: true });
        const trashPath = await this._uniqueTrashPath(trashDir, oldFile);
        try {
          await fs.rename(target, trashPath);
        } catch {
          await fs.copyFile(target, trashPath);
          await fs.unlink(target);
        }
        await this._removeIndexLine(scope, oldFile);
        await this._pruneTrash(trashDir);
      }
      const finalFile = sameFile ? oldFile : newFile;
      const index = await this._upsertIndexLine(scope, {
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
    const dir = this._scopeDir(scope);
    let names;
    try {
      names = await fs.readdir(dir);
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
        raw = await this._readSafeText(target, name);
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
      await this._atomicWrite(target, next);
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
    return this._run(async () => {
      const scope = normalizeScope(input.scope);
      const { name: fileName, target } = await this._canonicalTarget(file, scope);
      if (isReservedName(fileName)) {
        throw memoryError('INVALID_NAME', `reserved memory file: ${fileName}`);
      }
      if (fileName.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      const existingRaw = await this._readSafeText(target, fileName);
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
      const existing = this._frontmatterOf(existingData ?? {}, fileName, {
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
      if (byteLength(body) > this.maxContentBytes) {
        throw memoryError(
          'CONTENT_TOO_LARGE',
          `memory content is ${byteLength(body)} bytes, limit is ${this.maxContentBytes} bytes`,
        );
      }
      const created = existingRaw === undefined;
      const use = normalizeUse(input.use);
      const lifecycle = normalizeLifecycle(input.lifecycle);
      const scan = this._scanContent(`${name}\n${description}\n${body}${useText(use)}`);
      const restoredModified = cleanInline(input.modified);
      const modified = Number.isFinite(Date.parse(restoredModified)) ? restoredModified : new Date().toISOString();
      let wikiInput = input.wiki;
      if (type === WIKI_TYPE && wikiInput?.citedVersions === undefined) {
        const effectiveCited = wikiInput?.cited ?? wikiFieldsOf(existingData ?? {}).cited;
        const noteSources = wikiNoteSources(effectiveCited);
        if (noteSources.length > 0) {
          const pairs = await Promise.all(noteSources.map(async (noteFile) => {
            const noteTarget = path.join(this._scopeDir(scope), noteFile);
            const noteRaw = await this._readText(noteTarget);
            if (noteRaw === undefined) return '';
            const parsed = parseFrontmatter(noteRaw);
            const hash = wikiSourceVersion(parsed.body, parsed.data);
            return hash ? `${noteFile}=${hash}` : '';
          }));
          const citedVersions = pairs.filter(Boolean);
          if (citedVersions.length > 0) wikiInput = { ...(wikiInput ?? {}), citedVersions };
        }
      }
      const raw = this._composeFrontmatter({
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
      if (existingRaw !== undefined) await this._recordHistory(fileName, existingRaw);
      await this._atomicWrite(target, raw);
      const index = await this._upsertIndexLine(scope, { file: fileName, name, description });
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
    return this._run(async () => {
      const normalized = normalizeScope(options.scope);
      const { name, target } = await this._canonicalTarget(file, normalized);
      if (isReservedName(name)) {
        throw memoryError('INVALID_NAME', `refusing to trash reserved memory file: ${name}`);
      }
      if (name.toLowerCase() === WIKI_INDEX_FILE) throw wikiReadonlyError();
      await this._assertReadableFile(target, name);
      if (options.expectedHash !== undefined) assertExpectedHash(await this._readText(target), options.expectedHash, name);
      const trashDir = path.join(this.trashRoot, trashStamp());
      await fs.mkdir(trashDir, { recursive: true });
      const trashPath = await this._uniqueTrashPath(trashDir, name);
      options.onMutate?.();
      try {
        await fs.rename(target, trashPath);
      } catch {
        // Cross-device move or a locked file: copy then unlink.
        await fs.copyFile(target, trashPath);
        await fs.unlink(target);
      }
      const reason = typeof options.reason === 'string' ? options.reason.trim().slice(0, 500) : '';
      if (reason !== '') {
        try {
          await fs.writeFile(`${trashPath}.reason.txt`, `${reason}\n`, 'utf8');
        } catch {
          // The audit sidecar is best-effort; the file is already safe in trash.
        }
      }
      await this._removeIndexLine(normalized, name);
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
      for (const entry of await fs.readdir(this.trashRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(this.trashRoot, entry.name);
        if (path.resolve(dir) === path.resolve(keepDir)) continue;
        let time = trashBatchTime(entry.name);
        if (!Number.isFinite(time)) time = (await fs.stat(dir)).mtimeMs;
        if (time < cutoff) await fs.rm(dir, { recursive: true, force: true });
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
      if (!(await this._exists(candidate))) return candidate;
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
    return this._run(async () => {
      const payload = typeof text === 'string' ? text : String(text ?? '');
      if (payload === '') return;
      const file = this._paths.changelogFile;
      await fs.mkdir(path.dirname(file), { recursive: true });
      const chunk = payload.endsWith('\n') ? payload : `${payload}\n`;
      await fs.appendFile(file, chunk, 'utf8');
      try {
        const info = await fs.stat(file);
        if (info.size > MAX_CHANGELOG_BYTES) {
          const all = await fs.readFile(file, 'utf8');
          const tail = all.slice(-Math.floor(MAX_CHANGELOG_BYTES * 0.75));
          const cut = tail.indexOf('\n');
          await this._atomicWrite(file, cut >= 0 ? tail.slice(cut + 1) : tail);
        }
      } catch {
        /* best-effort log rotation */
      }
    });
  }
}

/** Owns directory and Wiki indexes, read paths, search and consistency checks. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeNewlines, parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';
import { currentBody, currentFactLines, isCurrentPage, lifecycleOf, memoryStatusOf, normalizeForMatch, stripObservedEvidence } from './memory-body.js';
import { isMemorySnapshot, memoryUseRules, useOf } from './memory-applicability.js';
import { retrievalTokens } from './retrieval-terms.js';
import { buildSearchIdf, buildSearchSnippets, prepareSearchQuery, scoreSearchEntry, searchSnippets, searchTokens } from './store-search.js';
import { readMetrics } from './metrics.js';
import { linkedNotes, wikiLinks, sameWikiConditions, wikiCorrectionSources, wikiNoteSources, wikiSourceVersion } from './wiki-citations.js';
import { checkSources, parseSourceVersions, sourcesNeedingReview } from './sources.js';
import { scanSecrets } from './secrets.js';
import {
  CASE_INSENSITIVE_FS, MEMORY_FILE_RE, WIKI_TYPE, MEMORY_TYPES, WIKI_INDEX_FILE, isWikiFile,
  isMemoryNoteFile, isWikiName, MAX_DESCRIPTION, memoryError, isMissing, byteLength, splitLines,
  countLines, cleanInline, normalizeDescription, normalizeName, noteTypeOf, provenanceOf,
  sourcesOf, sourceFieldsOf, sourceVersionsOf, wikiFieldsOf, stripExtension, normalizeScope,
} from './store-format.js';
import {
  INDEX_LINE_MAX_CHARS, indexTags, indexLine, MOVED_TO_RE, referencedFile, INDEX_MARKERS,
  wikiIndexBody, wikiListedPages, isIndexEntryReference, orderByUsage, buildIndexHead,
} from './store-index.js';
import { retryFile } from './atomic-file.js';
import { fileRevision, StoreFiles } from './store-files.js';
import { mapNoteFiles } from './async-io.js';

export class StoreCatalog extends StoreFiles {
  /**
   * Metadata for one topic file, validated by stat. Applicability may occur anywhere in the body. Recall listings cache searchable facts for that revision.
   * @param {string} name topic file name.
   * @param {string} target absolute path.
   * @param {boolean} currentOnly exclude empty or inactive pages.
   * @returns {Promise<ReturnType<MemoryStore['_entryMeta']>|undefined>}
   */
  async _loadMeta(name, target, currentOnly) {
    let info;
    try {
      info = await retryFile(() => fs.lstat(target));
    } catch (error) {
      if (isMissing(error)) {
        this._metaCache.delete(name);
        return undefined;
      }
      throw error;
    }
    if (!info.isFile()) return undefined;
    const revision = fileRevision(info);
    const cached = this._metaCache.get(name);
    if (cached?.revision === revision && (!currentOnly || cached.recall !== undefined)) {
      return currentOnly ? cached.recall : cached.meta;
    }
    const raw = await this._readContent(target);
    if (raw === undefined) {
      this._metaCache.delete(name);
      return undefined;
    }
    const parsed = parseFrontmatter(raw);
    const meta = this._entryMeta(name, parsed, raw);
    meta.bytes = info.size;
    meta.revision = revision;
    if (memoryStatusOf(parsed.data) === 'historical') meta.historical = true;
    const rules = memoryUseRules(parsed.body, parsed.data);
    const useRules = Object.keys(rules).length > 0 ? rules : undefined;
    if (rules.appliesWhen) meta.appliesWhen = rules.appliesWhen;
    if (isMemorySnapshot(useRules)) meta.snapshot = true;
    let recall;
    if (currentOnly) {
      recall = null;
      const secretCheck = scanSecrets(`${meta.description ?? ''}\n${currentBody(parsed.body)}`);
      if (parsed.body.trim() !== '' && isCurrentPage(parsed.data)
        && secretCheck.matches.length === 0) {
        const facts = currentFactLines(parsed.body);
        const wikiLinkTargets = meta.type === WIKI_TYPE ? wikiLinks(parsed.body) : [];
        recall = {
          ...meta,
          facts,
          useRules,
          ...(wikiLinkTargets.length > 0 ? { wikiLinks: wikiLinkTargets } : {}),
          bodyTerms: retrievalTokens(facts.map(({ text }) => text).join('\n')),
        };
      }
    }
    this._metaCache.set(name, { revision, meta, recall });
    return currentOnly ? recall : meta;
  }

  // ---------------------------------------------------------------------------
  // Index helpers
  // ---------------------------------------------------------------------------

  /**
   * Measure index text against the configured index budget.
   */
  _budget(text) {
    const lines = countLines(text);
    const bytes = byteLength(text);
    const maxLines = this.indexMaxLines;
    const maxBytes = this.indexMaxBytes;
    const overflow = lines > maxLines || bytes > maxBytes;
    const budget = { lines, bytes, maxLines, maxBytes, overflow };
    const nearLimit = !overflow && maxLines > 0 && maxBytes > 0
      && (lines / maxLines >= 0.8 || bytes / maxBytes >= 0.8);
    if (nearLimit) budget.nearLimit = true;
    if (overflow) {
      // Claude Code parity: the write still succeeds, but the model is told the
      // index is past its read limit and that everything past it is dropped.
      budget.error =
        `MEMORY.md is over its read limit (${lines} lines / ${bytes} bytes; limit ${maxLines} lines / ${maxBytes} bytes). ` +
        'Everything past the limit is dropped when the index is read. MEMORY.md is host-managed: ' +
        'shorten descriptions, or merge or drop stale entries with memory_update (delete: true) rather than editing MEMORY.md directly.';
      budget.warning = budget.error;
    } else if (nearLimit) {
      budget.warning =
        `index is nearing budget (${lines}/${maxLines} lines, ${bytes}/${maxBytes} bytes), ` +
        'merge related notes with memory_update (delete: true removes one) before adding more';
    }
    return budget;
  }

  /** Write one index file (caller already holds the write lock). */
  async _writeIndexLocked(scope, text) {
    const indexFile = this._indexFile(scope);
    await this._atomicWrite(indexFile, text);
    return this._budget(text, scope);
  }

  /** Reads + recalls per file: the use that ranks wiki pages in MEMORY.md. Best effort. */
  async _usageByFile() {
    try {
      const { entries } = await readMetrics(this._paths);
      return Object.fromEntries(Object.entries(entries).map(([file, row]) => [file, (row.reads ?? 0) + (row.recalls ?? 0)]));
    } catch {
      return {};
    }
  }

  /**
   * Regenerate `wiki_index.md` from the current pages on disk, or remove it when
   * there are none, and return the MEMORY.md lines of the wiki: the listed pages,
   * then the index line. The caller holds the write lock.
   * @returns {Promise<string[]>}
   */
  async _syncWikiIndexFile() {
    const pages = [];
    for (const meta of (await this.listEntries('project')).filter(({ file }) => isWikiFile(file))) {
      // A retired page is neither indexed nor advertised, like a retired note.
      const entry = await this.readEntry(meta.file, 'project').catch(() => null);
      if (entry !== null && isCurrentPage(entry)) pages.push(meta);
    }
    const target = path.join(this._paths.memoryDir, WIKI_INDEX_FILE);
    if (pages.length === 0) {
      await fs.rm(target, { force: true });
      return [];
    }
    const body = wikiIndexBody(pages);
    const existing = await this._readText(target);
    // Same text keeps the file, and its `modified`, as it is.
    if (existing === undefined || parseFrontmatter(existing).body !== body) {
      await this._atomicWrite(target, stringifyFrontmatter({
        name: 'Wiki index',
        description: 'Wiki pages by category. Generated by the host; read it, then open the page.',
        type: WIKI_TYPE,
        modified: new Date().toISOString(),
      }, body));
    }
    const listed = wikiListedPages(pages, await this._usageByFile());
    return [...listed.map((meta) => indexLine(meta)), `- [Wiki index](${WIKI_INDEX_FILE}) — ${pages.length} pages by topic`];
  }

  /** Rewrite `wiki_index.md` and the wiki lines of MEMORY.md; every other line stays where it is. */
  async _syncWiki(scope) {
    const wikiLines = await this._syncWikiIndexFile();
    const rest = splitLines((await this._readText(this._indexFile(scope))) ?? '')
      .filter((line) => MOVED_TO_RE.test(line) || !isWikiName(referencedFile(line)));
    const lines = [...wikiLines, ...rest];
    return this._writeIndexLocked(scope, lines.length > 0 ? `${lines.join('\n')}\n` : '');
  }

  /**
   * Bring `wiki_index.md` in line with the pages on disk without touching MEMORY.md
   * (a switch that rolled back restores MEMORY.md byte for byte).
   */
  syncWikiIndexFile() {
    return this._run(async () => { await this._syncWikiIndexFile(); });
  }

  /** Insert or replace the index line of one entry (caller holds the lock). */
  async _upsertIndexLine(scope, meta) {
    // Wiki lines are host-managed: MEMORY.md lists a few pages, not every one.
    if (isWikiFile(meta.file)) return this._syncWiki(scope);
    const indexFile = this._indexFile(scope);
    const existing = (await this._readText(indexFile)) ?? '';
    const lines = splitLines(existing);
    // The tags come from the frontmatter the write just saved.
    const saved = parseFrontmatter((await this._readText(path.join(this._scopeDir(scope), meta.file))) ?? '').data;
    const line = indexLine({ ...meta, ...useOf(saved) });
    const next = [];
    let replaced = false;
    for (const candidate of lines) {
      // Match the line's own link target, not a `](file)` substring: a
      // description that links another page must not take that page's line.
      if (referencedFile(candidate) === meta.file) {
        if (!replaced) {
          next.push(line);
          replaced = true;
        }
        continue;
      }
      next.push(candidate);
    }
    if (!replaced) next.push(line);
    const text = next.length > 0 ? `${next.join('\n')}\n` : '';
    return this._writeIndexLocked(scope, text);
  }

  /** Remove the index line of one entry (caller holds the lock). */
  async _removeIndexLine(scope, file) {
    if (isWikiFile(file)) return this._syncWiki(scope);
    const indexFile = this._indexFile(scope);
    const existing = (await this._readText(indexFile)) ?? '';
    const lines = splitLines(existing).filter((line) => referencedFile(line) !== file);
    const text = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    return this._writeIndexLocked(scope, text);
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Create the memory directory and an empty `MEMORY.md` when needed.
   * Idempotent; the runtime calls this whenever it resolves a project.
   * @returns {Promise<void>}
   */
  ensure() {
    if (this._ensured === null) {
      this._ensured = this._run(async () => {
        await fs.mkdir(this._paths.memoryDir, { recursive: true });
        if (!(await this._exists(this._paths.indexFile))) {
          await this._atomicWrite(this._paths.indexFile, '');
        }
      }).catch((error) => {
        this._ensured = null;
        throw error;
      });
    }
    return this._ensured;
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /**
   * Raw index text of one scope (`''` when the file or scope is absent).
   * @param {'project'} [scope]
   * @returns {Promise<string>}
   */
  async indexText(scope = 'project') {
    await this._recoverBeforeRead();
    normalizeScope(scope);
    return (await this._readText(this._indexFile())) ?? '';
  }

  /**
   * The index head that the prompt receives: the first `maxLines` lines and the
   * first `maxBytes` bytes, whichever is smaller.
   *
   * The optional second argument overrides the index budget. `usage` (file name
   * -> use count) keeps the most used entries first when the index overflows.
   * @param {'project'} [scope]
   * @param {{maxLines?:number, maxBytes?:number, compact?:boolean}} [budget]
   * @returns {Promise<{text:string,lines:number,bytes:number,truncated:boolean,
   *   overflow:boolean,maxLines:number,maxBytes:number}>}
   */
  async injectedIndex(scope = 'project', budget = {}) {
    const normalized = normalizeScope(scope);
    const limits = budget && typeof budget === 'object' && !Array.isArray(budget) ? budget : {};
    const maxLinesValue = Number(limits.maxLines);
    const maxBytesValue = Number(limits.maxBytes);
    const fallbackLines = this.indexMaxLines;
    const fallbackBytes = this.indexMaxBytes;
    const maxLines =
      Number.isFinite(maxLinesValue) && maxLinesValue > 0 ? Math.trunc(maxLinesValue) : fallbackLines;
    const maxBytes =
      Number.isFinite(maxBytesValue) && maxBytesValue > 0 ? Math.trunc(maxBytesValue) : fallbackBytes;
    let text = await this.indexText(normalized);
    const lines = splitLines(text);
    const files = [...new Set(lines.map(referencedFile).filter(isMemoryNoteFile))];
    const modified = new Map();
    const preferences = new Set();
    const replacements = new Map(await mapNoteFiles(files, async (file) => {
      if (limits.compact && limits.pinned?.has(file)) return [file, ''];
      const entry = await this._loadMeta(file, this._entryTarget(file, normalized).target, false).catch(() => null);
      if (!entry) return undefined;
      modified.set(file, entry.modified);
      if (!isCurrentPage(entry) || (limits.allowEntry && !await limits.allowEntry(entry))) return [file, ''];
      if (limits.compact && ['feedback', 'user'].includes(entry.type)) preferences.add(file);
      if (isWikiFile(file)
        && await this.wikiNeedsReview(entry.cited, limits.wikiCorrections, undefined, entry.citedVersions, { sourceRoot: limits.sourceRoot, citedQuotes: entry.citedQuotes, page: entry })) return [file, ''];
      // The note keeps its own index line (name and description are what the
      // agent and the recall selector rely on); a short marker is appended.
      // The prompt index is cached for the session, while source files can
      // change independently, so memory_read does the actual check.
      if (entry.snapshot) return [file, { suffix: INDEX_MARKERS.snapshot }];
      if (entry.sources?.length) return [file, { suffix: INDEX_MARKERS.sources }];
      return entry.evidenceSessions?.length ? [file, { suffix: INDEX_MARKERS.evidence }] : undefined;
    }));
    if (replacements.size > 0) {
      text = lines.flatMap((line) => {
        const replacement = replacements.get(referencedFile(line));
        if (replacement === '') return [];
        return [replacement ? line.trimEnd() + replacement.suffix : line];
      }).join('\n') + '\n';
    }
    if (limits.compact) {
      // Keep cue lines, never copy bodies or rewrite the on-disk directory.
      // Rank only after withdrawal and stale Wiki checks have removed entries.
      const ranked = orderByUsage(splitLines(text), limits.usage ?? {}, modified);
      // Reserve room for Wiki links even in projects with years of feedback.
      // Leave the user's free-form headings and prose in place.
      const isEntryLine = line => isIndexEntryReference(referencedFile(line));
      const links = ranked.filter(isEntryLine);
      const first = new Set(links.filter(line => preferences.has(referencedFile(line))).slice(0, 4));
      const ordered = [...first, ...links.filter(line => !first.has(line))];
      let next = 0;
      const directory = ranked.map(line => {
        if (!isEntryLine(line)) return line;
        const cue = ordered[next++];
        if (!cue.startsWith('- [')) return cue;
        const end = cue.indexOf(')', cue.indexOf(']('));
        return '- ' + (limits.prefix ?? '') + referencedFile(cue) + cue.slice(end + 1);
      });
      return buildIndexHead(directory.join('\n'), Math.min(16, maxLines), Math.min(3072, maxBytes));
    }
    return buildIndexHead(text, maxLines, maxBytes, limits.usage, modified);
  }

  async entryBodyHash(file, scope = 'project') {
    const normalized = normalizeScope(scope);
    const { target } = await this._canonicalTarget(file, normalized);
    const raw = await this._readContent(target);
    if (raw === undefined) return '';
    const { body, data } = parseFrontmatter(raw);
    return wikiSourceVersion(body, data);
  }

  /**
   * A changed source needs review unless the conditions still match and every
   * quoted sentence remains in the current text. History does not count.
   */
  async wikiModifiedSources(cited, citedVersions, knownHashes, citedQuotes, page) {
    const expected = Array.isArray(citedVersions) ? parseSourceVersions(citedVersions) : (citedVersions ?? {});
    const entries = Object.entries(expected);
    const wanted = new Set(wikiNoteSources(cited));
    const modified = [];
    // Legacy Dream pages lack version baselines. Compare explicit targets
    // against the last file write, including notes that no longer share any text.
    if (isWikiFile(page?.file) && (page.frontmatter ?? page).via === 'dream-agent') {
      const guide = page.frontmatter ? page : await this.readEntry(page.file);
      const links = new Set([...linkedNotes(guide), ...wanted]);
      for (const name of links) {
        if (expected[name]) continue;
        const target = await this.readEntry(name).catch(error => {
          if (error.code !== 'NOT_FOUND') throw error;
        });
        if (target && expected[target.file]) continue;
        const baseline = guide.modifiedMs ?? Date.parse(guide.frontmatter.modified);
        const updated = target?.modifiedMs ?? Date.parse(target?.frontmatter.modified);
        if (!target || !isCurrentPage(target) || !(updated <= baseline)) modified.push(target?.file ?? name);
      }
    }
    for (const [file, version] of entries) {
      if (!wanted.has(file) || !version) continue;
      const currentHash = knownHashes?.has(file)
        ? knownHashes.get(file)
        : await this.entryBodyHash(file, 'project').catch(() => '');
      if (!currentHash) {
        modified.push(file);
        continue;
      }
      if (currentHash === version) continue;
      if (sameWikiConditions(version, currentHash) && await this.wikiMissingQuotes(file, citedQuotes) === 0) continue;
      modified.push(file);
    }
    return modified;
  }

  /** How many of the page's quotes from `file` the note no longer contains; -1 when the page stores none for it. */
  async wikiMissingQuotes(file, citedQuotes) {
    const quotes = (citedQuotes ?? []).flatMap((item) => {
      const eq = String(item).indexOf('=');
      return eq > 0 && item.slice(0, eq).trim() === file ? [item.slice(eq + 1)] : [];
    });
    if (quotes.length === 0) return -1;
    const entry = await this.readEntry(file, 'project').catch(() => null);
    if (!entry) return -1;
    const text = normalizeForMatch(stripObservedEvidence(currentBody(entry.body)));
    return quotes.filter((quote) => !text.includes(normalizeForMatch(quote))).length;
  }

  async wikiNeedsReview(cited, corrections, knownSources, citedVersions, { sourceRoot, citedQuotes, page } = {}) {
    if (wikiCorrectionSources(cited, corrections).length > 0) return true;
    if ((await this.wikiUncheckedSources(cited, knownSources, { sourceRoot })).length > 0) return true;
    if (!citedVersions && !page) return false;
    return (await this.wikiModifiedSources(cited, citedVersions, undefined, citedQuotes, page)).length > 0;
  }

  async wikiUncheckedSources(cited, knownSources, { sourceRoot } = {}) {
    return mapNoteFiles(wikiNoteSources(cited), async (file) => {
      if (knownSources && !knownSources.has(file)) return file;
      try {
        const { name, target } = await this._canonicalTarget(file, 'project');
        const note = await this._loadMeta(name, target, false);
        if (!note || !isCurrentPage(note)) return file;
        return (await this.checkEntrySources(sourceFieldsOf(note), { sourceRoot })).needsReview ? file : undefined;
      } catch {
        return file;
      }
    });
  }

  /** `frontmatter` is a note's parsed frontmatter; use `sourceFieldsOf` for a list item. */
  async checkEntrySources(frontmatter, { sourceRoot = this.paths.workspaceRoot || this.paths.projectRoot, wikiCorrections, page } = {}) {
    const data = frontmatter;
    const files = await checkSources(sourceRoot, data.sources, { expectedVersions: data.source_versions });
    // A guide can cite ordinary notes. Those notes in turn depend on repository files.
    const modifiedCited = isWikiFile(page?.file) || data.cited?.length
      ? await this.wikiModifiedSources(data.cited, data.cited_versions, undefined, data.cited_quotes, page) : [];
    const wiki = modifiedCited.length > 0 || Boolean(wikiCorrections && data.cited?.length
      && await this.wikiNeedsReview(data.cited, wikiCorrections, undefined, undefined, { sourceRoot }));
    return { files, wiki, modifiedCited, needsReview: wiki || sourcesNeedingReview(files).length > 0 };
  }

  /**
   * Every topic file in one scope, sorted by file name.
   * @param {'project'} [scope]
   * @param {{currentOnly?:boolean}} [options] list active pages with recall facts and terms.
   * @returns {Promise<Array<{file:string,name:string,description:string,type:string,
   *   modified:string,bytes:number,lines:number}>>}
   */
  async listEntries(scope = 'project', { currentOnly = false } = {}) {
    await this._recoverBeforeRead();
    normalizeScope(scope);
    const dir = this._scopeDir();
    let names;
    try {
      names = await retryFile(() => fs.readdir(dir));
    } catch (error) {
      if (isMissing(error)) {
        this._metaCache.clear();
        return [];
      }
      throw error;
    }
    const indexName = this._indexName();
    const noteNames = names.filter((name) => isMemoryNoteFile(name) && (CASE_INSENSITIVE_FS ? name.toLowerCase() !== indexName.toLowerCase() : name !== indexName)).sort();
    const present = new Set(noteNames);
    // Each remaining entry is checked against its own file revision below.
    for (const name of this._metaCache.keys()) {
      if (!present.has(name)) this._metaCache.delete(name);
    }
    return mapNoteFiles(noteNames, name => this._loadMeta(name, path.join(dir, name), currentOnly));
  }

  /** Build one `EntryMeta` from a parsed file. */
  _entryMeta(file, parsed, raw) {
    const data = parsed.data;
    const type = noteTypeOf(data.type, file);
    // `wikiVerified`, not `verified`: the status payload already uses that name for the user-confirmed ledger.
    const wiki = type === WIKI_TYPE ? wikiFieldsOf(data) : undefined;
    const sourceVersions = sourceVersionsOf(data);
    return {
      file,
      name: normalizeName(data.name) || stripExtension(file),
      description: normalizeDescription(data.description),
      type,
      modified: cleanInline(data.modified),
      created: cleanInline(data.created),
      sourceSession: cleanInline(data.source_session),
      evidenceSessions: provenanceOf(data).evidenceSessions,
      via: cleanInline(data.via),
      ...(cleanInline(data.origin_project) !== '' ? { originProject: cleanInline(data.origin_project) } : {}),
      ...(wiki ? {
        category: wiki.category,
        hub: wiki.hub,
        wikiVerified: wiki.verified,
        cited: wiki.cited,
        ...(wiki.citedVersions ? { citedVersions: parseSourceVersions(wiki.citedVersions) } : {}),
        ...(wiki.citedQuotes ? { citedQuotes: wiki.citedQuotes } : {}),
      } : {}),
      ...(sourcesOf(data).length > 0 ? { sources: sourcesOf(data) } : {}),
      ...(sourceVersions.length > 0 ? { sourceVersions: parseSourceVersions(sourceVersions) } : {}),
      ...lifecycleOf(data),
      ...(type !== WIKI_TYPE ? useOf(data) : {}),
      bytes: byteLength(raw),
      lines: countLines(raw),
    };
  }

  /**
   * Read one memory file in full.
   * @param {string} file topic file name.
   * @param {'project'} [scope]
   * @returns {Promise<{file:string,scope:string,frontmatter:{name:string,
   *   description:string,type:string,modified:string},body:string,raw:string,bytes:number}>}
   */
  async readEntry(file, scope = 'project') {
    await this._recoverBeforeRead();
    const normalized = normalizeScope(scope);
    const { name, target } = await this._canonicalTarget(file, normalized);
    await this._assertReadableFile(target, name);
    const raw = await this._readContent(target);
    if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${name}`);
    const parsed = parseFrontmatter(raw);
    const meta = this._entryMeta(name, parsed, raw);
    return {
      file: name,
      scope: normalized,
      sourceSession: meta.sourceSession,
      evidenceSessions: meta.evidenceSessions,
      frontmatter: {
        name: meta.name,
        description: meta.description,
        type: meta.type,
        modified: meta.modified,
        created: meta.created,
        source_session: meta.sourceSession,
        ...(meta.evidenceSessions?.length ? { evidence_sessions: meta.evidenceSessions } : {}),
        via: meta.via,
        ...(meta.originProject ? { origin_project: meta.originProject } : {}),
        ...(meta.sources ? { sources: meta.sources } : {}),
        ...(sourceVersionsOf(parsed.data).length > 0 ? { source_versions: sourceVersionsOf(parsed.data) } : {}),
        ...lifecycleOf(parsed.data),
        ...(meta.type !== WIKI_TYPE ? useOf(parsed.data) : {}),
        ...(meta.type === WIKI_TYPE ? (() => {
          const wiki = wikiFieldsOf(parsed.data);
          return {
            category: wiki.category,
            hub: wiki.hub,
            verified: wiki.verified,
            cited: wiki.cited,
            ...(wiki.citedVersions ? { cited_versions: wiki.citedVersions } : {}),
            ...(wiki.citedQuotes ? { cited_quotes: wiki.citedQuotes } : {}),
          };
        })() : {}),
      },
      body: parsed.body,
      raw,
      modifiedMs: this._contentCache.get(target)?.modifiedMs,
      revision: this._contentCache.get(target)?.revision,
      bytes: byteLength(raw),
    };
  }

  /**
   * Replace one scope's index file with the supplied text.
   * Over-budget text is still written; the returned budget carries the warning.
   * @param {string} text
   * @param {'project'} [scope]
   * @returns {Promise<object>} IndexBudget
   */
  writeIndex(text, scope = 'project') {
    return this._run(async () => {
      const normalized = normalizeScope(scope);
      const content = normalizeNewlines(text === undefined || text === null ? '' : String(text));
      const payload = content === '' || content.endsWith('\n') ? content : `${content}\n`;
      return this._writeIndexLocked(normalized, payload);
    });
  }

  // ---------------------------------------------------------------------------
  // Index consistency (audit / reconcile)
  // ---------------------------------------------------------------------------

  /**
   * Compare the on-disk topic files with the index.
   *
   * - `missing`: topic files that exist but have no `](file)` index line;
   * - `dangling`: index entries whose topic file no longer exists.
   *
   * Link targets that are not plain `.md` file names (headings, external URLs
   * in a hand-written index) are ignored instead of being reported as dangling.
   *
   * @param {'project'} [scope]
   * @param {{entries?:object[]}} [options] Entries already loaded for the same scope.
   * @returns {Promise<{files:string[],missing:Array<{file:string,name:string,
   *   description:string,type:string}>,dangling:string[]}>}
   */
  async auditIndex(scope = 'project', { entries } = {}) {
    const normalized = normalizeScope(scope);
    const listed = entries ?? await this.listEntries(normalized);
    const files = listed.map((entry) => entry.file);
    const disk = new Set(files);
    const lines = splitLines(await this.indexText(normalized));
    const referenced = new Set();
    const dangling = [];
    for (const line of lines) {
      const reference = referencedFile(line);
      if (!isIndexEntryReference(reference) || reference === WIKI_INDEX_FILE) continue;
      if (!disk.has(reference)) {
        if (!dangling.includes(reference)) dangling.push(reference);
        continue;
      }
      referenced.add(reference);
    }
    const missing = [];
    for (const entry of listed) {
      // MEMORY.md lists some wiki pages; the others are in wiki_index.md, not missing.
      if (referenced.has(entry.file) || isWikiFile(entry.file)) continue;
      missing.push({
        file: entry.file,
        name: entry.name,
        description: entry.description,
        type: entry.type,
      });
    }
    return { files, missing, dangling };
  }

  refreshIndex(scope = 'project') {
    return this.reconcileIndex(normalizeScope(scope));
  }

  /**
   * Repair the index: keep lines whose topic file still exists (in their
   * current order), drop dangling entries and append a canonical index line for
   * every missing topic file (ordered by the file `modified` timestamp).
   * @param {'project'} [scope]
   * @returns {Promise<{appended:string[],removed:string[]}>}
   */
  reconcileIndex(scope = 'project') {
    return this._run(async () => {
      const normalized = normalizeScope(scope);
      const audit = await this.auditIndex(normalized);
      const disk = new Set(audit.files);
      const entries = await this.listEntries(normalized);
      const byFile = new Map(entries.map((entry) => [entry.file, entry]));
      const maxLines = Number(this.indexMaxLines) > 0
        ? Number(this.indexMaxLines)
        : Number.POSITIVE_INFINITY;
      const lines = splitLines(await this.indexText(normalized));
      const kept = [];
      const removed = [];
      let pruned = 0;
      // The host owns the wiki lines: a few pages and the index line, rebuilt every time.
      const wikiLines = await this._syncWikiIndexFile();
      for (const line of lines) {
        // A `MOVED TO` stub points at a file that is gone on purpose.
        if (MOVED_TO_RE.test(line)) {
          kept.push(line);
          continue;
        }
        const reference = referencedFile(line);
        if (isWikiName(reference)) continue;
        if (!isIndexEntryReference(reference)) {
          kept.push(line);
          continue;
        }
        if (!disk.has(reference)) {
          if (!removed.includes(reference)) removed.push(reference);
          pruned += 1;
          continue;
        }
        const meta = byFile.get(reference);
        if (meta === undefined) {
          kept.push(line);
          continue;
        }
        // A stale/superseded page has no business taking an index slot; the page
        // stays readable and searchable, it is just no longer advertised.
        let page;
        try {
          page = await this.readEntry(reference, normalized);
        } catch {
          kept.push(line);
          continue;
        }
        if (!isCurrentPage(page)) {
          removed.push(reference);
          pruned += 1;
          continue;
        }
        const tags = indexTags(meta);
        kept.push(line.length > INDEX_LINE_MAX_CHARS || (tags !== '' && !line.includes(tags)) ? indexLine(meta) : line);
      }
      // The wiki section leads, so the caps below drop notes before pages.
      kept.splice(0, kept.length, ...wikiLines, ...kept);
      // Hard line cap: when over it, the entry lines of the least recently
      // modified notes are dropped, not written into the prompt. Wiki lines are
      // dropped only after every note line, last line first. The topic files
      // remain on disk and searchable.
      const isEntryLine = (line) => isIndexEntryReference(referencedFile(line));
      const modifiedByFile = new Map(entries.map((entry) => [entry.file, entry.modified ?? '']));
      const dropEntryLine = () => {
        let dropAt = -1;
        let oldest = '';
        for (let index = 0; index < kept.length; index += 1) {
          const reference = referencedFile(kept[index]);
          if (!isEntryLine(kept[index]) || isWikiName(reference) || reference === WIKI_INDEX_FILE) continue;
          const at = String(modifiedByFile.get(reference) ?? '');
          if (dropAt < 0 || at < oldest) {
            dropAt = index;
            oldest = at;
          }
        }
        for (let index = kept.length - 1; dropAt < 0 && index >= 0; index -= 1) {
          if (isEntryLine(kept[index])) dropAt = index;
        }
        if (dropAt < 0) return false;
        kept.splice(dropAt, 1);
        pruned += 1;
        return true;
      };
      let entryLines = kept.filter(isEntryLine).length;
      while (entryLines > maxLines && dropEntryLine()) entryLines -= 1;
      const missing = audit.missing.slice().sort((left, right) => {
        const leftAt = modifiedByFile.get(left.file) ?? '';
        const rightAt = modifiedByFile.get(right.file) ?? '';
        const byTime = String(rightAt).localeCompare(String(leftAt));
        return byTime !== 0 ? byTime : left.file.localeCompare(right.file);
      });
      const appended = [];
      for (const meta of missing) {
        if (entryLines >= maxLines) break;
        // `audit.missing` is computed before the prune above, so a page whose
        // line was just dropped would be appended back on the next refresh,
        // flipping MEMORY.md every time. Ask the page, not the audit.
        let current = true;
        try {
          current = isCurrentPage(await this.readEntry(meta.file, normalized));
        } catch {
          current = false;
        }
        if (!current) continue;
        kept.push(indexLine(meta));
        appended.push(meta.file);
        entryLines += 1;
      }
      // Byte cap: the prompt reads `indexMaxBytes` too. A 200-line index whose
      // hooks are long enough can silently hide entries past the byte budget,
      // so prune over-budget entry lines here rather than only warning later.
      const render = () => (kept.length > 0 ? `${kept.join('\n')}\n` : '');
      let text = render();
      while (kept.length > 0 && Buffer.byteLength(text, 'utf8') > this.indexMaxBytes) {
        if (!dropEntryLine()) {
          kept.pop();
          pruned += 1;
        }
        text = render();
      }
      await this._writeIndexLocked(normalized, text);
      return { appended, removed, pruned };
    });
  }

  // ---------------------------------------------------------------------------
  // Search and status
  // ---------------------------------------------------------------------------

  /**
   * Ranked keyword search across one scope's memory files (v10).
   *
   * Score whole terms across the name, description, body and filename, with
   * bonuses for query coverage, phrases and complete identifiers. Recency
   * breaks close ties. Only the requested page needs body snippets.
   *
   * @param {string} query
   * @param {{scope?:'project',limit?:number,offset?:number,type?:string,currentOnly?:boolean}} [options]
   *   `currentOnly` scores and snippets only the current content, leaving
   *   superseded values out (automatic recall); explicit search keeps them.
   * @returns {Promise<Array<{file:string,name:string,description:string,type:string,
   *   modified:string,score:number,recency:number,snippets:string[],
   *   via:string,created:string}>>}
   */
  async search(query, options = {}) {
    return (await this.searchPage(query, options)).items;
  }

  async searchPage(query, options = {}) {
    const scope = normalizeScope(options.scope);
    const text = cleanInline(query);
    if (text === '') return { items: [], total: 0 };
    const limitValue = Number(options.limit);
    const limit = Number.isFinite(limitValue) ? Math.max(1, Math.min(200, Math.trunc(limitValue))) : 20;
    const offsetValue = Number(options.offset);
    const offset = Number.isFinite(offsetValue) ? Math.max(0, Math.trunc(offsetValue)) : 0;
    const typeFilter = MEMORY_TYPES.includes(options.type) ? options.type : '';
    const currentOnly = options.currentOnly === true;
    const searchQuery = prepareSearchQuery(text, { aliases: options.aliases });
    const now = Date.now();
    const dir = this._scopeDir(scope);
    const entries = await this.listEntries(scope);
    // The wiki index is not a page, but a search may find it (automatic recall never does).
    const catalog = currentOnly || (typeFilter !== '' && typeFilter !== WIKI_TYPE)
      ? undefined : await this._loadMeta(WIKI_INDEX_FILE, path.join(dir, WIKI_INDEX_FILE), false).catch(() => undefined);
    const all = catalog ? [...entries, catalog] : entries;
    const knownSources = new Set(entries.map(({ file }) => file));
    const candidates = all.filter(({ type }) => typeFilter === '' || type === typeFilter);
    const loaded = await mapNoteFiles(candidates, async (meta) => {
      if (isWikiFile(meta.file) && await this.wikiNeedsReview(meta.cited, options.wikiCorrections, knownSources, meta.citedVersions, { sourceRoot: options.sourceRoot, citedQuotes: meta.citedQuotes, page: meta })) return undefined;
      let raw;
      try {
        raw = await this._readContent(path.join(dir, meta.file));
      } catch {
        return undefined;
      }
      if (raw === undefined) return undefined;
      const parsed = parseFrontmatter(raw);
      // Current-only search excludes retired pages and superseded facts.
      if (currentOnly && !isCurrentPage(parsed.data)) return undefined;
      const body = currentOnly ? currentBody(parsed.body) : parsed.body;
      return { meta, frontmatter: parsed.data, body };
    });
    const idf = buildSearchIdf(loaded.map(({ meta, body }) => [
      meta.name, meta.description, meta.file, meta.category,
      ...(Array.isArray(meta.sources) ? meta.sources : []), body,
    ].filter(Boolean).join('\n')), searchQuery);
    const avgBodyLen = loaded.length > 0
      ? loaded.reduce((sum, { body }) => sum + body.length, 0) / loaded.length
      : 0;
    const hits = await mapNoteFiles(loaded, async ({ meta, frontmatter, body }) => {
      const hit = scoreSearchEntry({ meta, body, query: searchQuery, idf, avgBodyLen, now, includeSnippets: false });
      if (!hit || (options.allowEntry && !await options.allowEntry(meta))) return undefined;
      return { hit, frontmatter, body };
    });
    hits.sort((left, right) => right.hit.score - left.hit.score || left.hit.file.localeCompare(right.hit.file));
    const items = await mapNoteFiles(hits.slice(offset, offset + limit), async ({ hit, frontmatter, body }) => {
      if (options.sourceRoot) {
        const status = await this.checkEntrySources(frontmatter, { sourceRoot: options.sourceRoot });
        if (status.needsReview) return { ...hit, description: '', snippets: [], sourceCheck: status.files };
      }
      hit.snippets = searchSnippets(body, searchQuery, MAX_DESCRIPTION, idf);
      return hit;
    });
    return { items, total: hits.length };
  }

  /**
   * Terms of a search query, from the same tokenizer recall uses: latin words
   * and CJK bigrams (a lone CJK character only when no bigram exists).
   */
  _searchTokens(text) {
    return searchTokens(text);
  }

  /**
   * Up to two body lines that match the query phrase or one of its tokens.
   */
  _snippets(body, tokens, phrase) {
    return buildSearchSnippets(body, tokens, phrase, MAX_DESCRIPTION);
  }

  /**
   * Full status of one scope, for the `memory_status` tool and `/memory json`.
   * @param {'project'} [scope]
   * @returns {Promise<{dir:string,indexFile:string,index:object,entries:object[]}>}
   */
  async status(scope = 'project') {
    const normalized = normalizeScope(scope);
    const dir = this._scopeDir(normalized);
    const indexFile = this._indexFile(normalized);
    const index = this._budget(await this.indexText(normalized));
    const entries = await this.listEntries(normalized);
    return {
      dir,
      indexFile,
      index,
      entries,
      trashRoot: this.trashRoot,
      trashCount: await this.countTrash(),
    };
  }

  /**
   * Number of soft-deleted memory files under `trashRoot`.
   * @returns {Promise<number>}
   */
  async countTrash() {
    const root = this.trashRoot;
    let names;
    try {
      names = await retryFile(() => fs.readdir(root));
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    let count = 0;
    for (const name of names) {
      const batch = path.join(root, name);
      let info;
      try {
        info = await retryFile(() => fs.stat(batch));
      } catch {
        continue;
      }
      if (!info.isDirectory()) continue;
      let files;
      try {
        files = await retryFile(() => fs.readdir(batch));
      } catch {
        continue;
      }
      for (const file of files) if (MEMORY_FILE_RE.test(file)) count += 1;
    }
    return count;
  }
}

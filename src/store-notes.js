import path from 'node:path';
import { parseFrontmatter, stringifyFrontmatter } from './frontmatter.js';
import { currentBody, currentFactLines, isCurrentPage, lifecycleOf, memoryStatusOf } from './memory-body.js';
import { isMemorySnapshot, memoryUseRules, useOf } from './memory-applicability.js';
import { retrievalTokens } from './retrieval-terms.js';
import { wikiLinks, wikiSourceVersion } from './wiki-citations.js';
import { parseSourceVersions } from './sources.js';
import { scanSecrets, SECRET_DETECTED, secretScanDecision, secretScanMode, secretWarnings } from './secrets.js';
import {
  CASE_INSENSITIVE_FS, WIKI_TYPE, WIKI_INDEX_FILE, isWikiFile, isMemoryNoteFile, memoryError, isMissing, byteLength, countLines,
  cleanInline, normalizeDescription, normalizeName, noteTypeOf, provenanceOf, sourcesOf,
  sourceVersionsOf, wikiFieldsOf, stripExtension, normalizeScope, WIKI_CATEGORY_MAX,
  CONFLICT_HASH_CHARS, CONFLICT_ATTEMPTS, slugify, normalizeSource,
} from './store-format.js';
import { mapNoteFiles } from './async-io.js';
import { indexLine, referencedFile, wikiIndexBody } from './store-index.js';
import { createHash } from 'node:crypto';
import { warn } from './log.js';

export class NoteRepository {
  constructor(backend) {
    this.backend = backend;
    this._metaCache = new Map();
  }

  // Metadata for one topic file, validated by stat.
  async loadMeta(name, target, currentOnly) {
    let info;
    try {
      info = await this.backend.lstat(target);
    } catch (error) {
      if (isMissing(error)) {
        this._metaCache.delete(name);
        return undefined;
      }
      throw error;
    }
    if (!info.isFile()) return undefined;
    const revision = this.backend.fileRevision(info);
    const cached = this._metaCache.get(name);
    if (cached?.revision === revision && (!currentOnly || cached.recall !== undefined)) {
      return currentOnly ? cached.recall : cached.meta;
    }
    const raw = await this.backend.readContent(target);
    if (raw === undefined) {
      this._metaCache.delete(name);
      return undefined;
    }
    const parsed = parseFrontmatter(raw);
    const meta = this.entryMeta(name, parsed, raw);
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

  async entryBodyHash(file, scope = 'project') {
    const normalized = normalizeScope(scope);
    const { target } = await this.backend.canonicalTarget(file, normalized);
    const raw = await this.backend.readContent(target);
    if (raw === undefined) return '';
    const { body, data } = parseFrontmatter(raw);
    return wikiSourceVersion(body, data);
  }

  async listEntries(scope = 'project', { currentOnly = false, wikiOnly = false } = {}) {
    await this.backend.recoverBeforeRead();
    normalizeScope(scope);
    const dir = this.backend.scopeDir();
    let names;
    try {
      names = await this.backend.readdir(dir);
    } catch (error) {
      if (isMissing(error)) {
        this._metaCache.clear();
        return [];
      }
      throw error;
    }
    const indexName = this.backend.indexName();
    const noteNames = names.filter((name) => isMemoryNoteFile(name) && (CASE_INSENSITIVE_FS ? name.toLowerCase() !== indexName.toLowerCase() : name !== indexName)).sort();
    const present = new Set(noteNames);
    // Each remaining entry is checked against its own file revision below.
    for (const name of this._metaCache.keys()) {
      if (!present.has(name)) this._metaCache.delete(name);
    }
    return mapNoteFiles(wikiOnly ? noteNames.filter(isWikiFile) : noteNames, name => this.loadMeta(name, path.join(dir, name), currentOnly));
  }

  entryMeta(file, parsed, raw) {
    const data = parsed.data;
    const type = noteTypeOf(data.type, file);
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

  // The generated directory carries no source IDs of its own. Build its
  // reader-specific view from permitted pages, including category headings.
  async visibleWikiPages(allowEntry, entries) {
    const pages = (entries ?? await this.listEntries('project', { wikiOnly: true })).filter(meta => isWikiFile(meta.file) && isCurrentPage(meta));
    return mapNoteFiles(pages, async page => await allowEntry(page) ? page : undefined);
  }

  // A direct read of MEMORY.md must honor the same withdrawals as the opening.
  // Rebuild links from current metadata. Raw lines may contain old titles.
  async visibleDirectory(raw, allowEntry) {
    const entries = await this.listEntries();
    const lines = raw.split(/\r?\n/u).map(referencedFile).filter(Boolean);
    const listed = new Set(lines);
    const pages = entries.filter(meta => isCurrentPage(meta) && (listed.has(meta.file) || isWikiFile(meta.file)));
    const visible = await mapNoteFiles(pages, async meta => await allowEntry(meta) ? meta : undefined);
    const byName = new Map(visible.map(meta => [meta.file, indexLine(meta)]));
    const count = visible.filter(meta => isWikiFile(meta.file)).length;
    if (count) byName.set(WIKI_INDEX_FILE, `- [Wiki index](${WIKI_INDEX_FILE}) — ${count} pages by topic`);
    return lines.map(file => byName.get(file)).filter(Boolean).join('\n');
  }

  async readEntry(file, scope = 'project', { allowEntry } = {}) {
    await this.backend.recoverBeforeRead();
    const normalized = normalizeScope(scope);
    const { name, target } = await this.backend.canonicalTarget(file, normalized);
    await this.backend.assertReadableFile(target, name);
    let raw = await this.backend.readContent(target);
    if (raw === undefined) throw memoryError('NOT_FOUND', `memory file not found: ${name}`);
    if (allowEntry && name.toLowerCase() === this.backend.indexName().toLowerCase()) {
      raw = await this.visibleDirectory(raw, allowEntry);
    } else if (allowEntry && name.toLowerCase() === WIKI_INDEX_FILE) {
      const pages = await this.visibleWikiPages(allowEntry);
      if (!pages.length) throw memoryError('NOT_FOUND', `memory file not found: ${name}`);
      raw = stringifyFrontmatter(parseFrontmatter(raw).data, wikiIndexBody(pages));
    }
    const parsed = parseFrontmatter(raw);
    const meta = this.entryMeta(name, parsed, raw);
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
      modifiedMs: this.backend.contentVersion(target)?.modifiedMs,
      revision: this.backend.contentVersion(target)?.revision,
      bytes: byteLength(raw),
    };
  }

  // Frontmatter fields normalized for safe reuse by update/write paths.
  frontmatterOf(data, file, { fallbackName } = {}) {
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

  // Compose one memory file's text, attributing the write when provenance is available.
  composeFrontmatter({ name, description, type, modified, created: explicitCreated, body, existing, source, sources, sourceVersions, use, lifecycle, wiki, originProject }) {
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

  // Scan text for credentials and enforce the v11 severity policy.
  scanContent(text) {
    const mode = secretScanMode(this.backend.config);
    if (mode === 'off') return { warnings: [] };
    const scan = scanSecrets(typeof text === 'string' ? text : '');
    const decision = secretScanDecision(scan, this.backend.config);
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

  // Keep one copy of a memory file's previous content before it is overwritten: `<projectDir>/.history/<file>/<ts>-<hash8>.md`.
  async recordHistory(file, raw) {
    if (typeof raw !== 'string' || raw === '') return;
    if (!this.backend.keepHistoryEnabled || this.backend.historyMaxPerFile <= 0) return;
    try {
      const dir = path.join(this.backend.historyRoot, file);
      await this.backend.mkdir(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
      const hash = createHash('sha256').update(raw, 'utf8').digest('hex');
      const name = `${stamp}-${hash.slice(0, 8)}.md`;
      await this.backend.atomicWrite(path.join(dir, name), raw);
      await this._pruneHistory(dir, name);
      return { name, hash };
    } catch (error) {
      warn('memory history', error);
    }
  }

  // Delete the oldest snapshots of one history directory down to the configured maximum.
  async _pruneHistory(dir, newest) {
    const max = this.backend.historyMaxPerFile;
    let names;
    try {
      names = await this.backend.readdir(dir);
    } catch {
      return;
    }
    const snapshots = names.filter((name) => name.endsWith('.md')).sort();
    const excess = snapshots.length - max;
    for (const name of snapshots.filter(item => item !== newest).slice(0, Math.max(0, excess))) {
      try {
        await this.backend.unlink(path.join(dir, name));
      } catch {
        /* best-effort pruning */
      }
    }
  }

  async readHistory(file, history) {
    const dir = path.join(this.backend.historyRoot, file);
    // Only receipts written before snapshots were pinned may use the latest file.
    const name = history === undefined
      ? (await this.backend.readdir(dir).catch(() => [])).filter(item => item.endsWith('.md')).sort().at(-1)
      : history?.name;
    if (typeof name !== 'string' || !/^[0-9TZ-]+-[a-f0-9]{8}\.md$/u.test(name)) return undefined;
    const raw = await this.backend.readSafeText(path.join(dir, name));
    if (raw === undefined) return undefined;
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex');
    if (!name.endsWith(`-${hash.slice(0, 8)}.md`) || (history !== undefined && history.hash !== hash)) return undefined;
    return raw;
  }

  async chooseSaveFile(scope, type, name, separate = false) {
    const dir = this.backend.scopeDir(scope);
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
      if (!(await this.backend.exists(target))) return { file: candidate, created: true, existing: undefined };
      if (separate) continue;
      const existing = await this.readEntryData(target);
      if (normalizeName(existing?.name) === name) return { file: candidate, created: false, existing };
    }
    // Five hash/counter collisions: mint a fresh name instead of overwriting.
    const fallback = createHash('sha1')
      .update(`${name}\u0000${Date.now()}\u0000${Math.random()}`)
      .digest('hex')
      .slice(0, 10);
    return { file: `${base}-${fallback}.md`, created: true, existing: undefined };
  }

  // Parsed frontmatter of a topic file, or `undefined` when unreadable.
  async readEntryData(target) {
    try {
      const info = await this.backend.lstat(target);
      if (info.isSymbolicLink()) {
        throw memoryError('PATH_ESCAPE', `refusing to follow symbolic link: ${path.basename(target)}`);
      }
      if (!info.isFile()) return undefined;
      const raw = await this.backend.readFile(target, 'utf8');
      return parseFrontmatter(raw).data;
    } catch (error) {
      if (error?.code === 'PATH_ESCAPE') throw error;
      return undefined;
    }
  }

  async writeNote(target, raw, file, previous) {
    const history = previous === undefined ? undefined : await this.recordHistory(file, previous);
    await this.backend.atomicWrite(target, raw);
    return history;
  }
}

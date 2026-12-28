import { changePin } from './opening-pins.js';
import { lookupToolEvidence } from './tool-evidence.js';

import { warn } from './log.js';
import fs from 'node:fs/promises';
import { listSwitches } from './dream-run.js';
import { checkSources, encodeSourceVersions, normalizeSources, parseSourceVersions } from './sources.js';
import { assertWikiDeletes } from './wiki.js';
import { NOTE_TYPES, WIKI_READONLY_MESSAGE, WIKI_TYPE, isWikiName, entryVersion, normalizeScope } from './store-format.js';
import { memoryHash } from './memory-version.js';
import { currentBody, HISTORY_HEADING_RE, isCurrentPage, memoryBodyLines, stripVerification, SUPERSEDED_LINE_RE } from './memory-body.js';
import { coded, evidenceForFile, requireStore, panelFile } from './status-common.js';
import { compareSearchHits } from './search-evidence.js';

export function createNoteService(rt) {
  // Ranked search with pagination.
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
      ].sort((left, right) => compareSearchHits(left, right) || left.file.localeCompare(right.file));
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

  async function file(pctx, file, scope) {
    if (typeof file !== 'string' || file.trim() === '') {
      throw coded('invalid-file', 'a memory file name is required');
    }
    const { target, file: name, prefix } = await panelFile(rt, pctx, file.trim());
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

  // Create or update one memory file from the editor (v10).
  async function writeFile(pctx, input = {}) {
    const scope = normalizeScope(input.scope);
    const ref = typeof input.file === 'string' ? input.file.trim() : '';
    const newType = NOTE_TYPES.includes(input.type) ? input.type : 'user';
    const user = ref === '' && newType === 'user' ? await rt.userContext?.(pctx) : undefined;
    const { target, file, prefix } = user ? { target: user, file: '', prefix: 'user/' } : await panelFile(rt, pctx, ref);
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
      await rt.invalidateMemory(pctx, 'edit', prefix ? 'user' : 'project');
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
      const check = await checkSources(pctx.paths?.sourceRoot || pctx.paths?.workspaceRoot || pctx.paths?.projectRoot, sources);
      if (check.items.some(item => item.status !== 'ok') || check.items.length !== sources.length) {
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
        warn('noteCorrected after save', error);
      }
    }
    await rt.invalidateMemory(pctx, 'edit', prefix ? 'user' : 'project');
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
    };
  }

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
      const evidenceSessions = new Set();
      const anchors = normalizeSources(sources.flatMap(({ frontmatter }) => frontmatter.sources ?? []));
      const sourceVersions = new Map();
      for (const entry of sources) {
        if (entry.frontmatter.source_session) evidenceSessions.add(entry.frontmatter.source_session);
        for (const id of entry.evidenceSessions) evidenceSessions.add(id);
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
        if (isCurrentPage(entry)) {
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
            await store.restoreNoteBytes(entry.file, entry.raw, { missingOnly: true });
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
    await rt.invalidateMemory(pctx, 'merge');
    const entry = await store.readEntry(result.file, scope);
    return { ok: true, file: result.file, entry, trashed, reconciled };
  }

  // Audit one memory file: provenance, changelog lines that mention it and the dream/pending plan references that include it.
  async function fileHistory(pctx, file) {
    const { target: layer, file: target, prefix } = await panelFile(rt, pctx, typeof file === 'string' ? file.trim() : '');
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

  // Soft-delete one memory file (still gated by `dreamAllowDelete`).
  async function deleteFile(pctx, file, scope) {
    if (typeof file !== 'string' || file.trim() === '') {
      throw coded('invalid-file', 'a memory file name is required');
    }
    if (rt.config.dreamAllowDelete !== true) {
      throw coded('delete-disabled', 'set dreamAllowDelete: true to delete memories (moves them to trash)');
    }
    const { target, file: name, prefix } = await panelFile(rt, pctx, file.trim());
    const store = requireStore(target);
    const result = await store.withWriteTransaction(async () => {
      const entry = await store.readEntry(name, normalizeScope(scope));
      const cited = await assertWikiDeletes(store, [entry.file]);
      const result = await store.trashEntry(entry.file, { scope: normalizeScope(scope), reason: 'delete' });
      await target.state?.clearWikiCorrection?.(result.file, { cited: cited.has(result.file) }).catch(() => {});
      return result;
    });
    await rt.invalidateMemory(pctx, 'delete', prefix ? 'user' : 'project');
    return {
      file: prefix + result.file,
      trashed: result.trashed === true,
      trashPath: result.trashPath,
    };
  }

  async function pin(pctx, { sessionId, file, pin, expectedHash }) {
    const flags = await rt.sessionFlags(pctx, sessionId);
    if (!rt.config.enabled || flags.isolate || flags.learn === false || flags.flagsUnavailable
      || typeof pin !== 'boolean' || (pin && !expectedHash)) throw coded('invalid-query', 'Cannot pin this version');
    await changePin(rt, pctx, file, pin, expectedHash);
  }

  async function history(pctx, { sessionId, q, reference, order, command, exitCode, failed }) {
    const blocked = async () => !rt.config.enabled || (await rt.sessionFlags(pctx, sessionId)).isolate || pctx.state.flagsUnavailable;
    if (await blocked() || (!reference && !q?.trim()) || (exitCode && !Number.isSafeInteger(Number(exitCode)))
      || (order && !['oldest', 'newest'].includes(order)) || (failed && !['true', 'false'].includes(failed))) {
      throw coded('invalid-query', 'History unavailable');
    }
    const result = await lookupToolEvidence({ ctx: rt.ctx, pctx, config: rt.config, sessionId, text: q ?? '',
      reference, nearby: true, maxChars: reference ? 16000 : 6000, readFlags: () => rt.readEvidenceFlags(pctx),
      filters: { order, command: command?.trim() || undefined, exitCode: exitCode ? Number(exitCode) : undefined,
        failed: failed === 'true' ? true : undefined } });
    if (await blocked()) throw coded('invalid-query', 'History unavailable');
    if (reference) return { evidence: result };
    return { items: result?.hits ?? [], partial: result?.partial ?? false };
  }

  return { pin, history, file, deleteFile, search, writeFile, mergeFiles, fileHistory };
}

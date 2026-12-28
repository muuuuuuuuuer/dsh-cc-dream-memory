import { checkCitation, checkCitations as checkCitationList, observedEvidenceLine, singleUseOnly } from './citation.js';
import { memoryHash } from './memory-version.js';
import { replacePassage } from './write-review.js';
import {
  currentBody, currentFactLines, lifecycleOf, memoryStatusOf, mergeObservedEvidence,
  normalizeLifecycle, statusHidingMessage, statusHidingPage, stripObservedEvidence,
} from './memory-body.js';
import { WIKI_CATEGORY_MAX, isWikiFile } from './store-format.js';
import { duplicateWikiBody, wikiConstraintProblems, wikiSizeProblem, wikiUsage } from './wiki.js';
import { scanSecrets } from './secrets.js';
import { captureSourceVersions, checkSources, MAX_SOURCES, normalizeSources, parseSourceVersions } from './sources.js';
import { buildSearchIdf, prepareSearchQuery, scoreSearchEntry } from './store-search.js';
import { parseWikiCitation } from './wiki-reference.js';
import { wikiCorrectionSources, wikiNoteSources, wikiSourceVersion, wikiCitations } from './wiki-citations.js';
import { useOf } from './memory-applicability.js';

const PAGE_CHARS = 8_000;
const NOTE_LIST_PAGE_SIZE = 12;
const SHORT_VERSION_CHARS = 16;
const MIN_VERSION_PREFIX_CHARS = 12;
const REMEMBER_REQUEST = /(?:^|[；;]|(?<=[。！？.!?]))[ \t]*(?:(?:请)?(?:记住它|记住这点|记住这一点)|(?:please )?remember this)[。！？.!?]?[ \t]*$/gimu;

export function shortVersion(hash) {
  return typeof hash === 'string' ? hash.slice(0, SHORT_VERSION_CHARS) : '';
}

export function versionMatches(provided, fullHash) {
  if (typeof provided !== 'string' || typeof fullHash !== 'string' || !fullHash) return false;
  const trimmed = provided.trim().toLowerCase();
  if (trimmed === fullHash.toLowerCase()) return true;
  return trimmed.length >= MIN_VERSION_PREFIX_CHARS
    && trimmed.length <= fullHash.length
    && /^[0-9a-f]+$/u.test(trimmed)
    && fullHash.toLowerCase().startsWith(trimmed);
}

function textPageEnd(text, offset, length) {
  const end = Math.min(text.length, offset + length);
  const last = text.charCodeAt(end - 1);
  return end < text.length && last >= 0xd800 && last <= 0xdbff ? end - 1 : end;
}

export function textOf(value) {
  return typeof value === 'string' ? value : '';
}

export async function canonicalNoteName(store, file) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return file;
  return store.canonicalNoteName(file).catch(() => file);
}

function citedSource(item, corrections) {
  if (!item.sessionId) {
    const file = textOf(item.memoryFile);
    const version = item.source === 'memory' ? corrections[file] : undefined;
    return version ? `${file}#${version}` : file;
  }
  return `session:${item.sessionId}${Number.isSafeInteger(item.seq) ? `#${item.seq}` : ''}`;
}

// The wiki frontmatter one Dream change sets.
function wikiFieldsFor(args, previous, content, valid, corrections, files) {
  const cited = valid.map((item) => citedSource(item, corrections)).filter(Boolean);
  const refined = new Set(valid.filter(({ sessionId, seq }) => sessionId && Number.isSafeInteger(seq)).map(({ sessionId }) => `session:${sessionId}`));
  const citedNotes = new Set(valid.filter(({ source }) => source === 'memory').map(({ memoryFile }) => memoryFile));
  const rawFact = ({ text, heading }) => heading ? text.slice(heading.length + 3) : text;
  const currentFacts = new Set(currentFactLines(content).map(rawFact));
  const retainsOldFacts = currentFactLines(previous?.body).some((fact) => currentFacts.has(rawFact(fact)));
  const earlier = (previous?.frontmatter.cited ?? []).filter((source) => {
    const { kind, file } = parseWikiCitation(source);
    return !refined.has(source) && (kind !== 'note' || (!citedNotes.has(file) && (files.has(file) || retainsOldFacts)));
  });
  const pending = new Set(wikiCorrectionSources(earlier, corrections));
  const keep = earlier.filter((source) => pending.has(parseWikiCitation(source).file));
  const previousVersions = parseSourceVersions(previous?.frontmatter.cited_versions);
  const quotedVersions = new Map(valid.filter(({ source, sourceBodyHash }) => source === 'memory' && sourceBodyHash)
    .map(({ memoryFile, sourceBodyHash }) => [memoryFile, sourceBodyHash]));
  const fields = {
    verified: new Date().toISOString().slice(0, 10),
    cited: wikiCitations([...keep, ...cited, ...earlier]),
  };
  // Quotes are verified against the live note, even when the same draft changes that note.
  fields.citedVersions = wikiNoteSources(fields.cited).flatMap((file) => {
    const version = quotedVersions.get(file) ?? previousVersions[file];
    return version ? [`${file}=${version}`] : [];
  });
  // The sentence each cited note was quoted for, so a later edit of that note can be checked locally.
  const citedFiles = new Set(wikiNoteSources(fields.cited));
  const quotes = valid.filter(({ source, quote, memoryFile }) => source === 'memory' && quote && memoryFile && citedFiles.has(memoryFile))
    .map(({ memoryFile, quote }) => `${memoryFile}=${String(quote).replace(/\s+/gu, ' ').trim().slice(0, 200)}`);
  const kept = (previous?.frontmatter.cited_quotes ?? []).filter((item) => {
    const file = String(item).slice(0, String(item).indexOf('='));
    return citedFiles.has(file) && !citedNotes.has(file);
  });
  const citedQuotes = [...new Set([...kept, ...quotes])].slice(0, 24);
  fields.citedQuotes = citedQuotes;
  if (typeof args.category === 'string') fields.category = args.category.replace(/\s+/gu, ' ').trim().slice(0, WIKI_CATEGORY_MAX);
  if (typeof args.hub === 'boolean') fields.hub = args.hub;
  return fields;
}

// Return only a small page of redacted note metadata to the worker.
export async function listDreamNotes(store, files, args = {}) {
  if (files.size === 0) return JSON.stringify({ items: [], next_offset: null, empty_catalog: true });
  const query = textOf(args.query).slice(0, 240).trim();
  const requestedOffset = Number(args.offset);
  const offset = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
  const publicDescription = (entry) => scanSecrets(entry.description ?? '').matches.length ? '' : entry.description;
  let candidates;
  if (query && args.include_body === true) {
    candidates = await store.search(query, {
      aliases: 'cross',
      offset,
      limit: NOTE_LIST_PAGE_SIZE + 1,
      currentOnly: true,
      allowEntry: ({ file }) => files.has(file),
    });
  } else {
    const notes = (await store.listEntries('project')).filter((entry) => files.has(entry.file));
    let ranked = notes;
    if (query) {
      const searchQuery = prepareSearchQuery(query, { aliases: 'cross' });
      const redacted = notes.map((entry) => ({ ...entry, description: publicDescription(entry) }));
      const idf = buildSearchIdf(redacted.map((entry) => [
        entry.name, entry.description, entry.file, entry.category,
        ...(Array.isArray(entry.sources) ? entry.sources : []),
      ].filter(Boolean).join('\n')), searchQuery);
      ranked = redacted
        .map((entry) => ({ entry, hit: scoreSearchEntry({ meta: entry, body: '', query: searchQuery, idf, includeSnippets: false }) }))
        .filter(({ hit }) => hit !== null)
        .sort((a, b) => b.hit.score - a.hit.score || a.entry.file.localeCompare(b.entry.file))
        .map(({ entry }) => entry);
    }
    candidates = ranked.slice(offset, offset + NOTE_LIST_PAGE_SIZE + 1);
  }
  const now = Date.now();
  return JSON.stringify({
    items: candidates.slice(0, NOTE_LIST_PAGE_SIZE).map((entry) => {
      const modifiedMs = Date.parse(entry.modified ?? '');
      const ageDays = Number.isFinite(modifiedMs) ? Math.max(0, Math.floor((now - modifiedMs) / (24 * 60 * 60 * 1000))) : 0;
      return {
        file: entry.file, type: entry.type, description: publicDescription(entry),
        ...(entry.category ? { category: entry.category } : {}),
        ...(ageDays >= 30 ? { ageDays } : {}),
        ...(entry.env?.length ? { env: entry.env } : {}),
        ...(entry.not_env?.length ? { not_env: entry.not_env } : {}),
      };
    }),
    next_offset: candidates.length > NOTE_LIST_PAGE_SIZE ? offset + NOTE_LIST_PAGE_SIZE : null,
    empty_catalog: false,
  });
}

// The note edits a child may make in the shadow copy, and the check every citation goes through.

export function workspaceFor({ config, shadowStore, liveStore, readEvents, wikiCorrections, allowNote, onMutate, onPageRead }) {
  const pageReads = new Map();
  // Every version read in full: reading an edited draft afterwards does not undo an earlier full read.
  const fullReads = new Set();
  const pendingNotePages = new Map();
  const notePageKey = (args) => JSON.stringify([textOf(args.file), Number(args.offset ?? 0)]);
  function noteDelivered(args, text) {
    const key = notePageKey(args);
    const page = pendingNotePages.get(key);
    pendingNotePages.delete(key);
    if (!page || typeof text !== 'string' || memoryHash(text) !== page.hash) return;
    const { file, offset, end, version, length } = page;
    onPageRead(file);
    const read = pageReads.get(file);
    if (offset !== 0 && (read?.version !== version || offset > read.end)) return;
    const covered = Math.max(end, read?.version === version ? read.end : 0);
    pageReads.set(file, { version, end: covered, complete: covered === length });
    if (covered === length) fullReads.add(JSON.stringify([file, version]));
  }

  async function readNote(args) {
    const file = textOf(args.file);
    if (file === '') return 'ERROR: file is required';
    try {
      const entry = await shadowStore.readEntry(file, 'project', { allowEntry: allowNote });
      if (!await allowNote(entry)) return 'ERROR: the note has a withdrawn or unavailable source';
      const version = memoryHash(entry.raw);
      if (scanSecrets(entry.body).matches.length > 0) return 'ERROR: note contains a sensitive passage';
      const offset = Number(args.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > entry.body.length) return 'ERROR: invalid offset';
      if (offset > 0 && !versionMatches(args.version, version)) return 'ERROR: page version changed; start at offset 0';
      const description = entry.frontmatter.description.slice(0, 250);
      const cited = entry.frontmatter.cited?.filter((source) => !scanSecrets(source).matches.length);
      const use = offset === 0 ? useOf(entry.frontmatter) : {};
      const header = { file: entry.file, version: shortVersion(version), description: scanSecrets(description).matches.length ? '' : description,
        ...(offset === 0 && cited?.length ? { cited: cited.map((source) => source.slice(0, 120)) } : {}),
        ...(offset === 0 ? lifecycleOf(entry.frontmatter) : {}),
        ...(Object.keys(use).length ? { use } : {}) };
      const headerChars = JSON.stringify({ ...header, next: Number.MAX_SAFE_INTEGER }).length + 1;
      const end = textPageEnd(entry.body, offset, PAGE_CHARS - headerChars);
      const next = end < entry.body.length ? end : null;
      const text = JSON.stringify({ ...header, next }) + '\n' + entry.body.slice(offset, end);
      pendingNotePages.set(notePageKey(args), { file: entry.file, offset, end, version, length: entry.body.length, hash: memoryHash(text) });
      return text;
    } catch (error) {
      return `ERROR: ${error?.message ?? error}`;
    }
  }

  async function writeNote(args, files, valid = []) {
    let body = textOf(args.body);
    const targeted = args.op === 'add' || args.op === 'edit';
    if (!body.trim()) return 'ERROR: body is required; put source quotes in citations';
    const file = textOf(args.file).trim();
    if (file === '') return 'ERROR: supply a topic filename such as project_release.md';
    const wiki = isWikiFile(file);
    const description = textOf(args.description).trim();
    try {
      const previous = await shadowStore.readEntry(file).catch((error) => {
        if (error?.code !== 'NOT_FOUND') throw error;
        return null;
      });
      if (config.userMemory === 'global'
        && (textOf(args.type).trim() === 'user' || (!previous && file.startsWith('user_')))
        && previous?.frontmatter.type !== 'user') {
        return 'ERROR: Dream works on project notes. Do not create a user note with global user memory enabled.';
      }
      if (targeted && !previous) return 'ERROR: add and edit require an existing note';
      let currentVersion;
      if (previous) {
        currentVersion = memoryHash(previous.raw);
        const read = pageReads.get(previous.file);
        if (args.version && !versionMatches(args.version, currentVersion)) {
          if (read?.version === currentVersion && read.end >= previous.body.length) {
            return `ERROR: ${previous.file}: version string mismatch (current version is ${shortVersion(currentVersion)}); copy the version from dream_read_note`;
          }
          return `ERROR: ${previous.file}: page changed; read the new version before replacing it`;
        }
        if ((targeted || previous.body.length > PAGE_CHARS) && (!versionMatches(args.version, currentVersion) || read?.version !== currentVersion || read.end < previous.body.length)) {
          return `ERROR: ${previous.file}: read all pages of this memory and pass its version before replacing it`;
        }
      }
      if (args.op === 'add') {
        // Insert before headings and History, where this fact stands on its own.
        const fact = body.trim();
        if (previous.body.trim() === fact) return 'UNCHANGED ' + previous.file;
        body = fact + '\n\n' + previous.body;
      } else if (args.op === 'edit') {
        const edited = replacePassage(previous.body, textOf(args.old_text), body);
        if (edited.error) return 'ERROR: old_text must match one unique passage in the current note';
        if (edited.unchanged) return 'UNCHANGED ' + previous.file;
        body = edited.body;
      }
      const baseContent = !previous ? body.replace(REMEMBER_REQUEST, '').trim() : body;
      if (baseContent === '') return 'ERROR: the note needs a durable fact';
      let lifecycle;
      if (args.status !== undefined || args.valid_from !== undefined || args.superseded_by !== undefined) {
        try {
          lifecycle = normalizeLifecycle({ ...lifecycleOf(previous?.frontmatter), ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.valid_from !== undefined ? { valid_from: args.valid_from } : {}), ...(args.superseded_by !== undefined ? { superseded_by: args.superseded_by } : {}) });
        } catch (error) {
          return `ERROR: ${file}: ${error.message}`;
        }
      }
      // A one-time instruction alone may document the past, never change a
      // standing rule. Preserve the source for explicit historical lookup.
      // Extra citations may merely contrast the normal defaults with a temporary
      // override. Check the title line of a new direct note in that case.
      const temporary = valid.some(item => item.singleUse) && (
        valid.every(item => item.singleUse)
        || (!wiki && !previous && singleUseOnly(baseContent.trimStart().split('\n', 1)[0]))
      );
      if (temporary && (wiki || (previous && memoryStatusOf(previous) === 'current'))) {
        return 'ERROR: single-use instructions cannot change a current note or Wiki guide. Omit this change.';
      }
      if (temporary) lifecycle = { status: 'historical' };
      const hiding = temporary || args.retire === true ? '' : statusHidingPage(previous ?? undefined, lifecycle?.status ?? 'current');
      if (hiding) return `ERROR: ${file}: ${statusHidingMessage(hiding)}`;
      // On direct notes, deterministically preserve verbatim tool-result
      // observations from verified citations so exact exit codes, thresholds,
      // and run/build IDs survive prose summarization losslessly.
      const observedLines = !wiki ? valid.map(observedEvidenceLine).filter(Boolean) : [];
      const content = observedLines.length > 0 ? mergeObservedEvidence(baseContent, observedLines) : baseContent;
      if (wiki) {
        if (!previous && !description) return `ERROR: ${file}: a wiki page needs a description; say when to open it in the index`;
        const usage = await wikiUsage(shadowStore, files);
        const duplicate = duplicateWikiBody(content, usage);
        if (duplicate && !previous) return 'ERROR: reuse ' + duplicate;
        const problem = wikiSizeProblem({ body: content, previousChars: previous?.body.length ?? 0, usage, config,
          sources: new Set(valid.filter(({ verified }) => verified).map(({ memoryFile, sessionId }) => memoryFile || (sessionId && `session:${sessionId}`)).filter(Boolean)).size });
        if (problem) return `ERROR: ${file}: ${problem}`;
      }
      // The single active fact is already the best short index entry.
      const facts = !previous ? currentFactLines(stripObservedEvidence(content)) : [];
      const shortFact = facts.length === 1 && !facts[0].heading && !facts[0].fenced
        && facts[0].text.length <= 160 ? facts[0].text : '';
      // Recall and the index pick a note by its description; a blank one is never chosen.
      if (!wiki && !previous && !shortFact && !description) return `ERROR: ${file}: a new note needs a description; say when to open it in the index`;
      const requestedSources = normalizeSources(args.sources);
      const projectRoot = liveStore?.paths?.sourceRoot || liveStore?.paths?.workspaceRoot || liveStore?.paths?.projectRoot;
      const knownSources = previous?.frontmatter.sources ?? [];
      const newSources = (requestedSources ?? []).filter((anchor) => !knownSources.includes(anchor));
      const broken = (await checkSources(projectRoot, newSources)).broken;
      const ignored = new Set(broken.map(({ source }) => source));
      const sources = ignored.size > 0
        ? [...new Set([...knownSources, ...requestedSources.filter((anchor) => !ignored.has(anchor))])].slice(0, MAX_SOURCES)
        : requestedSources;
      // A Dream rewrite that lists a source re-checks it (the proposal is reviewed before it
      // goes live); anchors it leaves out keep their stored baseline.
      const keptBaseline = previous && {
        ...previous.frontmatter,
        sources: knownSources.filter((anchor) => !(requestedSources ?? []).includes(anchor)),
      };
      const sourceVersions = await captureSourceVersions(projectRoot, sources, keptBaseline);
      const evidenceSessions = [...(args.proposalSources ?? [])];
      const citedNoteEntries = [];
      const addCitedNote = (entry) => {
        if (entry && !citedNoteEntries.some(existing => existing.file === entry.file)) citedNoteEntries.push(entry);
      };
      for (const item of valid.filter(({ verified }) => verified)) {
        if (item.sessionId) evidenceSessions.push(item.sessionId);
        if (item.source === 'memory' && item.memoryFile) {
          let draft;
          if (wiki && files.has(item.memoryFile)) {
            draft = await shadowStore.readEntry(item.memoryFile);
            const check = await checkCitation({ memory_file: item.memoryFile, quote: item.quote },
              { note: () => currentBody(draft.body) });
            if (!check.evidence) return 'ERROR: cited passage changed during this review';
            item.sourceBodyHash = wikiSourceVersion(draft.body, draft.frontmatter);
          }
          const cited = await liveStore.readEntry(item.memoryFile).catch(() => null);
          if (wiki) addCitedNote(draft ?? cited);
          evidenceSessions.push(...(cited?.frontmatter?.evidence_sessions ?? []));
          if (cited?.frontmatter?.source_session) evidenceSessions.push(cited.frontmatter.source_session);
        }
      }
      if (wiki && previous?.frontmatter.cited?.length) {
        for (const priorFile of wikiNoteSources(previous.frontmatter.cited)) {
          if (!files.has(priorFile) || citedNoteEntries.some(entry => entry.file === priorFile)) continue;
          const priorEntry = await shadowStore.readEntry(priorFile).catch(() => liveStore.readEntry(priorFile).catch(() => null));
          addCitedNote(priorEntry);
        }
      }
      if (wiki && citedNoteEntries.length > 0) {
        const wikiText = [description || previous?.frontmatter.description || '', currentBody(content)].filter(Boolean).join('\n');
        const omitted = wikiConstraintProblems(wikiText, citedNoteEntries);
        if (omitted.length > 0) {
          return `ERROR: ${file}: ${omitted.join(' ')} Preserve cited scope and avoid rules in the Wiki page.`;
        }
      }
      const result = await shadowStore.writeRawEntry(file, {
        // The host sets verified and cited; whatever the model sent for them is ignored.
        wiki: wiki ? wikiFieldsFor(args, previous, content, valid, wikiCorrections, files) : undefined,
        scope: 'project',
        sources,
        sourceVersions,
        ...(!wiki && args.use !== undefined ? { use: args.use } : {}),
        ...(lifecycle ? { lifecycle } : {}),
        // Omitted fields keep the page's current value (new pages get the
        // store defaults); an empty string must not blank them.
        expectedHash: targeted ? currentVersion : undefined,
        name: targeted ? undefined : textOf(args.name),
        type: targeted ? undefined : textOf(args.type) || undefined,
        description: wiki ? description || undefined : targeted ? undefined : shortFact || description || undefined,
        body: content,
        source: { via: 'dream-agent', evidenceSessions },
      }, { onMutate });
      const warning = broken.length > 0
        ? ' (unavailable new source anchors omitted: ' + broken.map(({ source, status }) => source + ' (' + status + ')').join(', ') + ')'
        : '';
      return 'WROTE ' + result.file + warning;
    } catch (error) {
      return `ERROR: ${error?.message ?? error}`;
    }
  }

  async function deleteNote(args) {
    const file = textOf(args.file);
    if (file === '') return 'ERROR: file is required';
    if (config?.dreamAllowDelete === false) return 'ERROR: page deletion is disabled';
    try {
      await shadowStore.trashEntry(file, { scope: 'project', reason: 'dream-agent delete', onMutate });
      return 'DELETED ' + file;
    } catch (error) {
      return `ERROR: ${error?.message ?? error}`;
    }
  }

  const applyChange = (change, files, valid) => (change.op === 'delete' ? deleteNote(change) : writeNote(change, files, valid));

  // Every citation of one change, through the check the main-session tools use (`src/citation.js`): sessions are the offered ones, notes are the live copies.
  const checkCitations = (raw) => checkCitationList(raw, {
    requireSeq: true,
    resolveNote: (file) => canonicalNoteName(liveStore, file),
    requireToolOrigin: () => true,
    session: id => readEvents.get(id),
    note: async (memoryFile) => {
      try {
        const entry = await liveStore.readEntry(memoryFile);
        return await allowNote(entry) ? { text: currentBody(entry.body), bodyHash: wikiSourceVersion(entry.body, entry.frontmatter) } : '';
      } catch {
        return '';
      }
    },
  });

  return { applyChange, checkCitations, readNote, pageReads, fullReads, noteDelivered };
}

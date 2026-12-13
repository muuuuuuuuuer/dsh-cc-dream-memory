import { projectSessions } from './project-sessions.js';
import { eventText, isInjectedEvent } from './citation.js';
import { memoryHash } from './memory-version.js';
import { mapNoteFiles } from './async-io.js';
import { pendingDreamSessions } from './dream-proposals.js';
import { freezeTranscript, isSocialOnly } from './dream-transcript.js';
import { untilAborted } from './async-io.js';
import { buildSessionTranscript, renderTranscriptPage } from './dream-session-text.js';
import { countFailedToolResults, isReadOnlyExplorationTool, toolCallIdOf } from './session-events.js';
import { detectExplicitCorrections } from './dream-topics.js';
import { IMMEDIATE_DREAM } from './dream-trigger.js';
import { buildSuspects } from './dream-focus.js';

const SOURCE_SESSION_LOOKUPS = 8;
/** Cap automatic Dream batches by cumulative event volume so one run never ingests thousands of events at once. */
const AUTO_DREAM_EVENT_BUDGET = 800;
export function candidateState(state) {
  const raw = state?.snapshot?.() ?? {};
  const processed = Array.isArray(raw.dreamProcessedSessions) ? raw.dreamProcessedSessions : [];
  return new Map(processed.map((item) => [item.id, item]));
}

/**
 * Whether a candidate session is low-signal work already fully consumed by
 * auto-extract (pure dialogue or error-free read-only exploration), with no
 * failed tool results, recall dismissals, or suspect linkage.
 */
export function isLowSignalAutoExtracted(candidate, {
  extractSeq,
  hasExtractOffset = false,
  extractIncomplete = false,
  extractWritten = false,
  correctionQueue = [],
  suspects = [],
  recallDismissals = {},
} = {}) {
  const bounds = candidate?.bounds;
  if (!bounds || !Number.isSafeInteger(bounds.lastSeq) || bounds.lastSeq < 0) return false;
  if (!Number.isSafeInteger(extractSeq) || extractSeq < bounds.lastSeq || hasExtractOffset || extractIncomplete) return false;
  if (Array.isArray(correctionQueue) && correctionQueue.some((item) => item?.sessionId === candidate.id)) return false;
  const all = [...(bounds.all?.values?.() ?? [])];
  if (!extractWritten && detectExplicitCorrections(all).length > 0) return false;
  if (countFailedToolResults(all) > 0) return false;
  const readOnlyCallIds = new Set();
  for (const event of all) {
    if (event?.type === 'tool/call') {
      const name = typeof event.data?.name === 'string' ? event.data.name : '';
      if (!isReadOnlyExplorationTool(name)) return false;
      const id = toolCallIdOf(event);
      if (id) readOnlyCallIds.add(id);
    }
  }
  if (Array.isArray(bounds.tools)) {
    for (const event of bounds.tools) {
      const id = toolCallIdOf(event);
      if (!id || !readOnlyCallIds.has(id)) return false;
    }
  }
  if (recallDismissals?.[candidate.id]?.length > 0) return false;
  if (Array.isArray(suspects) && suspects.some((item) => item?.sourceSession === candidate.id)) return false;
  return true;
}

export function candidatesOf({ pctx, inventory, lookbackReviewed = false, sessionIds, focus, excludeSessionId, skipDeferred = false, maxSessions }) {
  const wanted = sessionIds ? new Set(sessionIds) : null;
  const { sessions } = inventory;
  const processed = candidateState(pctx.state);
  const snapshot = pctx.state.snapshot?.() ?? {};
  const active = new Set((snapshot.sessionsSince ?? []).map((item) => item.id));
  const awaiting = pendingDreamSessions(snapshot);
  const deferred = new Map((snapshot.dreamDeferredSessions ?? []).map((item) => [item.id, item.at]));
  const extractSeqs = snapshot.extractSeqs ?? {};
  const recallDismissals = snapshot.recallDismissals ?? {};
  const correctionSessions = new Set((snapshot.correctionQueue ?? []).map(({ sessionId }) => sessionId));
  const signalTier = (id) => {
    if (recallDismissals[id]?.length > 0) return 0;
    if (snapshot.extractIncomplete?.[id] > (processed.get(id)?.seq ?? -1)) return 1;
    if (Object.hasOwn(extractSeqs, id) && extractSeqs[id] != null && Number.isSafeInteger(Number(extractSeqs[id])) && Number(extractSeqs[id]) >= 0) return 2;
    return 1;
  };
  const candidates = [];
  for (const { id, header } of sessions) {
    if (id === excludeSessionId || (wanted && !wanted.has(id))) continue;
    if (awaiting.has(id) && !wanted) continue;
    // `/memory session learn off`: the user kept this conversation out of learning.
    if (pctx.state.flagsOf?.(id).learn === false) continue;
    const mark = processed.get(id);
    const reviewed = Boolean(mark && !mark.partial && !active.has(id));
    if (reviewed && !wanted && !focus) continue;
    const deferredAt = deferred.get(id) || 0;
    if (deferredAt && skipDeferred && !wanted) continue;
    candidates.push({ id, createdAt: Number(header?.createdAt) || 0, readSeq: mark?.seq ?? null, checkedAt: mark?.at ?? 0,
      deferredAt, signalTier: signalTier(id), lookback: Boolean(lookbackReviewed && reviewed) });
  }
  candidates.sort((a, b) => a.deferredAt - b.deferredAt
    || Number(correctionSessions.has(b.id)) - Number(correctionSessions.has(a.id))
    || a.checkedAt - b.checkedAt || a.signalTier - b.signalTier || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  // Never fill the final fresh batch with an unchanged deferred source. A
  // later manual run with only deferred work can revisit it.
  const fresh = candidates.filter((item) => !item.deferredAt);
  const queue = fresh.length ? fresh : candidates;
  return wanted ? candidates : queue.slice(0, maxSessions);
}

async function loadCandidateTranscripts(candidates, { sessionQuery, scopeOf, workspaceDir, ranges, boundary, signal }) {
  const projectScope = scopeOf(workspaceDir);
  await mapNoteFiles(candidates, async (candidate) => {
    if (signal?.aborted) return;
    try {
      const snapshot = await untilAborted(sessionQuery.readSession(candidate.id), signal);
      if (!Array.isArray(snapshot?.events) || (snapshot.session?.cwd && scopeOf(snapshot.session.cwd) !== projectScope)) return;
      const range = ranges?.find(({ id }) => id === candidate.id);
      const through = range?.lastSeq ?? (boundary?.id === candidate.id ? boundary.seq : Infinity);
      candidate.hasNewEvents = Number.isFinite(through) && snapshot.events.some((event) => event?.seq > through);
      // A sequence-number placeholder from an unavailable event reader is
      // not evidence that the conversation was empty.
      if (snapshot.events.some((event) => event?.seq <= through && Object.keys(event).length === 1)) return;
      candidate.bounds = freezeTranscript(snapshot.events, through, eventText, isInjectedEvent);
    } catch {
      // A missing transcript stays unsettled.
    }
  });
  signal?.throwIfAborted();
}

function sourceHash(candidate, through) {
  if (!candidate?.bounds || through > candidate.bounds.lastSeq) return '';
  if (candidate.bounds.all) return candidate.bounds.fingerprint;
  return memoryHash(JSON.stringify(candidate.bounds.events.filter(({ seq }) => seq <= through && seq > (candidate.readSeq ?? -1))));
}

/** Freeze the offered transcripts and check a resumed run against its original sources. */
export async function planDreamSessions(run, {
  checkpoint, manifest, requestedFocus, reason, reviewSessionIds, sessionId, sessionThroughSeq,
}) {
  const { ctx, runtime, pctx, config, loopSignal, automatic, stateAtStart, focus, noSessions, resume, warn } = run;
  const capturedAt = checkpoint?.capturedAt ?? Date.now();
  const suspects = await buildSuspects(pctx, { onUse: automatic, runtime }).catch((error) => {
    warn('suspect list', error);
    return [];
  });
  const lookbackIds = new Set(checkpoint?.lookback ?? []);
  const selection = {
    ctx, pctx, config, signal: loopSignal, focus: automatic ? '' : requestedFocus, skipDeferred: automatic,
    excludeSessionId: reason === 'eval' && config.evalMode ? pctx.sessionId : undefined,
  };
  let candidates = [];
  if (!noSessions) {
    const sessionIds = checkpoint?.sessionIds ?? reviewSessionIds;
    const inventory = sessionIds?.length === 0 ? null : await projectSessions({
      ...selection, wanted: sessionIds ? new Set(sessionIds) : null,
    });
    if (sessionIds) {
      if (inventory) {
        candidates = candidatesOf({ ...selection, inventory, sessionIds,
          lookbackReviewed: ['verified-workflow', 'targeted-maintenance', IMMEDIATE_DREAM].includes(manifest.reason) })
          .slice(0, checkpoint ? sessionIds.length : config.dreamMaxSessions);
        if (!checkpoint) for (const item of candidates) if (item.lookback) lookbackIds.add(item.id);
      }
    } else {
      const cap = config.dreamMaxSessions;
      // Suspect source sessions get up to half the slots, or the single
      // slot when no unreviewed session is waiting.
      const named = [...new Set(suspects.flatMap(({ sourceSession, reviewSessions }) => [...(reviewSessions ?? []), sourceSession]).filter(Boolean))]
        .slice(0, SOURCE_SESSION_LOOKUPS);
      const found = named.length === 0 ? [] : candidatesOf({ ...selection, inventory, sessionIds: named, lookbackReviewed: true });
      const recent = candidatesOf({ ...selection, inventory, maxSessions: cap });
      const lookups = found.slice(0, Math.floor(cap / 2) || (recent.length === 0 ? 1 : 0));
      candidates = [...lookups, ...recent.filter(({ id }) => !lookups.some((item) => item.id === id))].slice(0, cap);
      for (const item of candidates) if (item.lookback) lookbackIds.add(item.id);
    }
    if (candidates.length > 0) {
      await loadCandidateTranscripts(candidates, { sessionQuery: ctx.get('sessionQuery'), scopeOf: inventory.scopeOf,
        workspaceDir: pctx.workspaceDir, ranges: checkpoint?.ranges, signal: loopSignal,
        boundary: Number.isSafeInteger(sessionThroughSeq) ? { id: sessionId, seq: sessionThroughSeq } : null });
    }
  }
  for (const item of candidates) item.lookback = lookbackIds.has(item.id);
  const reviewable = candidates.filter(({ lookback }) => !lookback);
  const work = new Map((checkpoint?.work ?? []).map((record) => [record.id, record]));
  const frozenChanged = checkpoint?.ranges?.some((range) => {
    const item = candidates.find(({ id }) => id === range.id);
    return !item?.bounds || item.readSeq !== range.readSeq || item.bounds.lastSeq !== range.lastSeq
      || item.bounds.fingerprint !== range.fingerprint;
  });
  if (checkpoint && (frozenChanged || candidates.length !== checkpoint.sessionIds.length || [...work.values()].some((record) => {
    const item = candidates.find(({ id }) => id === record.id);
    return !item || item.readSeq !== record.readSeq || sourceHash(item, record.seq) !== record.sourceHash;
  }))) {
    return null;
  }
  // A session with no unreviewed text (one that only ran a slash command,
  // say) has nothing to read. Settle it here instead of offering it.
  const extractSeqs = stateAtStart.extractSeqs ?? {};
  const extractOffsets = stateAtStart.extractOffsets ?? {};
  const extractIncomplete = stateAtStart.extractIncomplete ?? {};
  const extractWrittenSessions = stateAtStart.extractWrittenSessions ?? {};
  const correctionQueue = stateAtStart.correctionQueue ?? [];
  const recallDismissals = stateAtStart.recallDismissals ?? {};
  const settled = reviewable.filter((item) => {
    const { bounds, readSeq } = item;
    if (!bounds) return false;
    if (!bounds.required.some((seq) => seq > (readSeq ?? -1))) return true;
    if ((automatic || !focus) && (!bounds.dialogue.length || isSocialOnly(bounds, eventText))) return true;
    return !checkpoint && automatic && config.autoExtract !== false && !focus
      && isLowSignalAutoExtracted(item, {
        extractSeq: Object.hasOwn(extractSeqs, item.id) ? Number(extractSeqs[item.id]) : undefined,
        hasExtractOffset: Boolean(extractOffsets[item.id]),
        extractIncomplete: extractIncomplete[item.id] > (item.readSeq ?? -1),
        extractWritten: (Number(extractWrittenSessions[item.id]?.count) || 0) > 0,
        correctionQueue,
        suspects,
        recallDismissals,
      });
  });
  let offered = reviewable.filter((item) => !settled.includes(item));
  if (!checkpoint && automatic && manifest.reason !== 'verified-workflow' && offered.length > 1) {
    if (manifest.reason === IMMEDIATE_DREAM) {
      offered.sort((a, b) => Number(b.id === sessionId) - Number(a.id === sessionId));
    }
    let budgetEvents = 0;
    const kept = [];
    for (const item of offered) {
      const size = item.bounds?.all?.size ?? 0;
      if (kept.length > 0 && budgetEvents + size > AUTO_DREAM_EVENT_BUDGET) continue;
      kept.push(item);
      budgetEvents += size;
    }
    if (kept.length < offered.length) {
      const keptIds = new Set([...kept, ...settled].map(({ id }) => id));
      offered = kept;
      candidates = candidates.filter((item) => item.lookback || keptIds.has(item.id));
    }
  }
  const activeReviewable = candidates.filter(({ lookback }) => !lookback);
  const emptySessions = settled.map(({ id, bounds, hasNewEvents }) => ({ id, seq: bounds.lastSeq, complete: true, capturedAt, hasNewEvents }));
  // Sessions the child still has to settle. On resume the ones already
  // settled by an earlier part of this run are not offered again.
  const sessions = offered.filter(({ id, bounds }) => bounds?.required.some((seq) => seq > (work.get(id)?.seq ?? -1)));
  const readable = [...sessions, ...candidates.filter(({ lookback, bounds }) => lookback && bounds)];
  const publishCheckpoint = resume && work.size > 0 && sessions.length === 0;
  return {
    suspects, capturedAt, lookbackIds, candidates, work, settled, offered, activeReviewable,
    emptySessions, sessions, readable, publishCheckpoint,
    feedback: { correctionQueue, recallDismissals, extractSeqs, extractOffsets, extractIncomplete },
  };
}

export function createSessionReader({ readable, sessions, work }, { seenSessions, failures }) {
  // Where the child has read each session to, counted from the first
  // unreviewed event; a read that starts later leaves a gap and counts for nothing.
  const readThrough = new Map();
  const pendingPages = new Map();
  const skipped = new Set();
  const shownDigests = new Set();
  function screen(id) {
    if (!seenSessions.has(id) && !shownDigests.has(id)) return false;
    skipped.add(id);
    return true;
  }
  const firstSeq = (item) => (item.lookback ? 0 : (item.readSeq ?? -1) + 1);
  const pageKey = ({ session_id, from_seq, limit, mode }) => JSON.stringify([session_id, from_seq, limit, mode ?? 'work']);
  const effectiveReadMode = (rawMode) => (rawMode === 'dialogue' ? 'dialogue' : rawMode === 'digest' ? 'digest' : 'work');
  const readSession = async (args) => {
    const item = readable.find(({ id }) => id === args.session_id);
    if (!item) return 'ERROR: session_id is not one of the offered sessions';
    if (args.from_seq !== undefined && !(Number.isSafeInteger(args.from_seq) && args.from_seq >= 0)) return 'ERROR: from_seq must be a non-negative integer';
    const mode = effectiveReadMode(args.mode);
    const from = args.from_seq ?? firstSeq(item);
    item.transcripts ??= {};
    item.transcripts[mode] ??= buildSessionTranscript([...item.bounds.all.values()], {
      work: mode === 'work',
      digest: mode === 'digest',
      includeFailedExitCodes: mode === 'dialogue',
    });
    const page = renderTranscriptPage(item.transcripts[mode], { fromSeq: from, limit: args.limit });
    const unreviewed = sessions.filter(({ id }) => !work.has(id)).length;
    const text = JSON.stringify({
      session_id: item.id, mode, from_seq: from, messages: page.count,
      next_from_seq: page.nextFromSeq, last_event_seq: item.bounds.lastSeq,
      unreviewed_sessions: unreviewed,
    }) + '\n' + page.text;
    pendingPages.set(pageKey({ ...args, mode }), { hash: memoryHash(text), id: item.id, from, page });
    return text;
  };
  const sessionDelivered = (args, text) => {
    const key = pageKey({ ...args, mode: effectiveReadMode(args.mode) });
    const pendingPage = pendingPages.get(key);
    pendingPages.delete(key);
    if (!pendingPage || typeof text !== 'string' || memoryHash(text) !== pendingPage.hash) return;
    const item = readable.find(({ id }) => id === pendingPage.id);
    seenSessions.add(item.id);
    if (item.lookback) return;
    const covered = readThrough.get(item.id) ?? (item.readSeq ?? -1);
    if (pendingPage.from > covered + 1) return;
    const { nextFromSeq } = pendingPage.page;
    readThrough.set(item.id, Math.max(covered, nextFromSeq === null ? item.bounds.lastSeq : nextFromSeq - 1));
  };
  const settleReady = () => {
    const blocked = new Set([...failures.values()].flat());
    const settledNow = [];
    for (const item of sessions) {
      if (work.has(item.id) || blocked.has(item.id)) continue;
      const seq = item.bounds.required.at(-1);
      const read = (readThrough.get(item.id) ?? -2) >= seq;
      if (!read && !skipped.has(item.id)) continue;
      work.set(item.id, { id: item.id, seq, readSeq: item.readSeq, sourceHash: sourceHash(item, seq),
        rawSourceRead: seenSessions.has(item.id), screened: !read && shownDigests.has(item.id) && !seenSessions.has(item.id),
        summary: read ? 'read to the end' : 'screened: nothing reusable' });
      settledNow.push(item.id);
    }
    return settledNow;
  };
  return { readSession, sessionDelivered, settleReady, screen, shownDigests, firstSeq };
}

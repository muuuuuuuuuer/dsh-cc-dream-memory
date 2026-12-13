import { MAX_SESSIONS, EXTRACT_DAILY_FIELDS, extractionCount, normalizeExtractDays } from './state-format.js';

export class ExtractState {
  constructor(storage) {
    this.storage = storage;
  }

  async markExtractResult({ ok = false, reason = '', written = 0, incomplete = false, extraction } = {}) {
    await this.storage.mutate((state) => {
      state.lastExtractReason = String(reason).slice(0, 200);
      state.lastExtractWritten = Math.max(0, Math.trunc(Number(written) || 0));
      state.lastExtractIncomplete = incomplete === true;
      const now = new Date();
      if (ok || state.lastExtractWritten > 0) state.lastExtractAt = now.getTime();
      if (!extraction) return;
      const day = now.toISOString().slice(0, 10);
      const daily = state.extractDaily[day] ?? Object.fromEntries(EXTRACT_DAILY_FIELDS.map((key) => [key, 0]));
      daily.attempts++;
      if (extraction.stopped === 'max-turns') {
        daily.maxTurns++;
        if (state.lastExtractWritten === 0) daily.maxTurnsWithoutWrites++;
      }
      daily.explicitRequests += extractionCount(extraction.explicitRequests);
      daily.explicitOpen += Math.min(extractionCount(extraction.explicitOpen), extractionCount(extraction.explicitRequests));
      state.extractDaily[day] = daily;
      state.extractDaily = normalizeExtractDays(state.extractDaily);
    });
  }

  /** Persist one session's extraction cursor (max event seq already processed). */
  async noteExtractSeq(sessionId, seq, nextOffset, { advance = true, incompleteAt, writtenCount = 0, writtenFiles = [] } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const value = Math.max(0, Math.trunc(Number(seq) || 0));
    const visibleThrough = Math.max(value, nextOffset?.seq ?? 0);
    await this.storage.mutate((state) => {
      state.extractSeqs = state.extractSeqs && typeof state.extractSeqs === 'object' ? state.extractSeqs : {};
      if (value < Number(state.extractSeqs[sessionId] ?? 0)) return;
      const offsets = state.extractOffsets;
      const previous = offsets[sessionId];
      const previousCursor = state.extractSeqs[sessionId] ?? -1;
      if (nextOffset && previous?.seq === nextOffset.seq && previous.offset > nextOffset.offset) return;
      if (advance) {
        if (nextOffset) offsets[sessionId] = nextOffset;
        else delete offsets[sessionId];
        state.extractSeqs[sessionId] = value;
      }
      if (Number.isSafeInteger(incompleteAt) && incompleteAt >= 0) {
        state.extractIncomplete[sessionId] = Math.max(state.extractIncomplete[sessionId] ?? 0, Math.min(incompleteAt, visibleThrough));
      } else if (advance && !nextOffset && state.extractIncomplete[sessionId] > previousCursor && state.extractIncomplete[sessionId] <= value) {
        // A retry covered an earlier failure that had not advanced the cursor.
        delete state.extractIncomplete[sessionId];
      }
      if (Number(writtenCount) > 0) {
        state.extractWrittenSessions = state.extractWrittenSessions && typeof state.extractWrittenSessions === 'object'
          ? state.extractWrittenSessions : {};
        const prev = state.extractWrittenSessions[sessionId] ?? { count: 0, lastSeq: 0, files: [] };
        state.extractWrittenSessions[sessionId] = {
          count: prev.count + Math.trunc(Number(writtenCount)),
          lastSeq: Math.max(prev.lastSeq, visibleThrough),
          files: [...new Set([...prev.files, ...(Array.isArray(writtenFiles) ? writtenFiles.filter((f) => typeof f === 'string') : [])])].slice(-20),
        };
      }
      const keys = Object.keys(state.extractSeqs);
      if (keys.length > MAX_SESSIONS) {
        for (const key of keys.slice(0, keys.length - MAX_SESSIONS)) {
          delete state.extractSeqs[key];
          delete offsets[key];
          delete state.extractIncomplete[key];
          delete state.extractWrittenSessions?.[key];
        }
      }
    });
  }

  async noteExplicitCorrection({ sessionId, seq = 0, topic = 'general-correction', note = '', snippet = '' } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const safeSeq = Math.max(0, Math.trunc(Number(seq) || 0));
    const safeTopic = typeof topic === 'string' && topic !== '' ? topic : 'general-correction';
    const id = `${sessionId}:${safeSeq}:${safeTopic}`;
    await this.storage.mutate((state) => {
      const queue = Array.isArray(state.correctionQueue) ? state.correctionQueue : [];
      if (queue.some((item) => item.id === id) || state.settledCorrections.some((item) => item.id === id)) return;
      state.correctionQueue = [
        ...queue,
        {
          id,
          sessionId,
          seq: safeSeq,
          topic: safeTopic,
          ...(typeof note === 'string' && note !== '' ? { note } : {}),
          snippet: String(snippet ?? '').slice(0, 180),
          createdAt: Date.now(),
        },
      ].slice(-100);
    });
  }

  async settleExtractCorrections(items) {
    if (!items.length) return;
    await this.storage.mutate((state) => {
      const now = Date.now();
      const completed = new Map(state.settledCorrections.map((item) => [item.id, item]));
      const ids = new Set();
      for (const { id: queuedId, sessionId, seq, topic } of items) {
        const id = queuedId ?? `${sessionId}:${seq}:${topic}`;
        ids.add(id);
        if (!completed.has(id)) completed.set(id, { id, at: now });
      }
      state.settledCorrections = [...completed.values()].slice(-100);
      state.correctionQueue = state.correctionQueue.filter(({ id }) => !ids.has(id));
      for (const { sessionId, seq } of items) {
        if (state.extractIncomplete[sessionId] === seq && !state.correctionQueue.some((item) => item.sessionId === sessionId)) {
          delete state.extractIncomplete[sessionId];
        }
      }
    });
  }
}

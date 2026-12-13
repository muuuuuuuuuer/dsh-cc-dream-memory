import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { MAX_SESSIONS, MAX_CORRECTED, MAX_MAINTENANCE, MAX_REJECTED } from './state-format.js';

function applyDreamCoverage(state, drop, reads) {
  const processed = Array.isArray(state.dreamProcessedSessions) ? state.dreamProcessedSessions : [];
  const captured = new Map();
  for (const read of reads) {
    if (typeof read?.id !== 'string' || read.id === '') continue;
    const seq = Math.max(0, Math.trunc(Number(read.seq) || 0));
    const partial = read.complete !== true;
    const existing = processed.find((item) => item.id === read.id);
    if (existing) {
      existing.seq = Math.max(Number(existing.seq) || 0, seq);
      existing.at = Date.now();
      if (partial) existing.partial = true;
      else delete existing.partial;
    } else {
      processed.push({ id: read.id, at: Date.now(), seq, ...(partial ? { partial: true } : {}) });
    }
    if (read.capturedAt) captured.set(read.id, read.capturedAt);
    drop.add(read.id);
  }
  state.dreamProcessedSessions = processed.slice(-MAX_SESSIONS);
  state.dreamDeferredSessions = state.dreamDeferredSessions.filter((item) => !drop.has(item.id));
  state.sessionsSince = state.sessionsSince.filter((entry) =>
    !drop.has(entry.id) || (captured.has(entry.id) && (entry.lastActivityAt || entry.at) >= captured.get(entry.id)));
}

function recordRunOutcome(state, outcome) {
  state.dreamRunOutcomes = [...state.dreamRunOutcomes.filter((item) => item.runId !== outcome.runId), outcome].slice(-20);
}

function recordDreamMaintenance(state, maintenance) {
  if (maintenance.length === 0) return;
  const recent = new Map(Object.entries(state.dreamMaintenance));
  for (const { file, key } of maintenance) {
    recent.delete(file);
    recent.set(file, key);
  }
  state.dreamMaintenance = Object.fromEntries([...recent].slice(-MAX_MAINTENANCE));
}

function recordRunDecision(state, runId, decision) {
  if (!runId) return;
  const prior = state.dreamRunOutcomes.find((item) => item.runId === runId);
  recordRunOutcome(state, { ...prior, runId, status: 'done', decision,
    applied: decision === 'applied' || decision === 'partially-applied' });
}

export class DreamState {
  constructor(storage) {
    this.storage = storage;
  }

  /** Record that a session produced a turn; distinct ids only. */
  async ensureSession(sessionId, at = Date.now()) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    await this.storage.mutate((state) => {
      state.dreamDeferredSessions = state.dreamDeferredSessions.filter((item) => item.id !== sessionId || item.at > at);
      const prior = state.sessionsSince.find((entry) => entry.id === sessionId);
      if (prior) {
        prior.lastActivityAt = Math.max(prior.lastActivityAt || prior.at, Number(at) || Date.now());
        prior.turns = (Number(prior.turns) || 1) + 1;
        return;
      }
      state.sessionsSince.push({ id: sessionId, at: Number(at) || Date.now(), turns: 1 });
      if (state.sessionsSince.length > MAX_SESSIONS) {
        state.sessionsSince = state.sessionsSince.slice(-MAX_SESSIONS);
      }
    });
  }

  /** Undo restores session eligibility: remove processed watermarks from a batch. */
  async restoreDreamProcessed(ids, { runId, ranges, pendingRunId } = {}) {
    const restore = new Set((ids ?? []).filter((id) => typeof id === 'string'));
    const reviewed = new Map((ranges ?? []).map((item) => [item.id, item]));
    if (restore.size === 0 && !runId && !pendingRunId) return;
    await this.storage.mutate((state) => {
      state.dreamProcessedSessions = (Array.isArray(state.dreamProcessedSessions) ? state.dreamProcessedSessions : [])
        .filter((entry) => !restore.has(entry.id) || (reviewed.has(entry.id) && entry.seq > reviewed.get(entry.id).seq));
      if (pendingRunId) state.dreamPending = state.dreamPending.map((item) =>
        item.runId === pendingRunId ? { ...item, appliedSome: false } : item);
      recordRunDecision(state, runId, 'undone');
    });
  }

  /** A successful dry-run is not a failure; drop a stale error from an earlier attempt. */
  async clearDreamError() {
    await this.storage.mutate((state) => {
      state.lastError = '';
    });
  }

  async markDreamStart() {
    await this.storage.mutate((state) => {
      state.lastDreamAttemptAt = Date.now();
      state.lastDreamSkipReason = '';
    });
  }

  async markDreamDone({
    sessions = 0,
    ops = 0,
    summary = '',
    dialogue = true,
  } = {}) {
    await this.storage.mutate((state) => {
      state.lastDreamAt = Date.now();
      if (dialogue) state.lastDialogueDreamAt = state.lastDreamAt;
      state.lastAutoCancelAt = 0;
      state.lastDreamSessions = Number(sessions) || 0;
      state.lastDreamOps = Number(ops) || 0;
      state.lastDreamSummary = String(summary ?? '').slice(0, 2000);
      state.lastError = '';
      state.consecutiveFailures = 0;
      state.counters.dreams = (Number(state.counters.dreams) || 0) + 1;
    });
  }

  /** Record a user-cancelled or aborted automatic Dream so it cools down instead of re-firing on the next turn. */
  async markAutoDreamCancelled() {
    await this.storage.mutate((state) => {
      const now = Date.now();
      state.lastAutoCancelAt = now;
      state.lastScanAt = now;
      state.lastError = '';
    });
  }

  async markDreamFailed(reason) {
    await this.storage.mutate((state) => {
      state.lastError = String(reason?.message ?? reason ?? 'dream failed').slice(0, 2000);
      state.counters.failures = (Number(state.counters.failures) || 0) + 1;
      state.consecutiveFailures = Math.max(0, Number(state.consecutiveFailures) || 0) + 1;
    });
  }

  /** Under the project lock, check the latest queue including sessions not yet eligible for settlement. */
  async hasPendingDreamEdit(sessionId, file) {
    const { dreamPending } = await this.storage.read();
    return dreamPending.some(batch => {
      if (!batch.sessions?.includes(sessionId) && !batch.reviewRecords?.some(item => item.id === sessionId)) return false;
      if (!file) return true;
      const targets = [...(batch.files ?? []).map(item => item.file), ...Object.keys(batch.base ?? {}),
        ...(batch.dependencies ?? []), ...(batch.groups ?? []).flatMap(group => group.dependencies ?? [])];
      return targets.some(name => String(name).toLowerCase() === file.toLowerCase());
    });
  }

  /**
   * Record the pending copy produced by a finished run: its directory, the
   * baseline hashes it was built from, and the file-level diff the panel shows.
   */
  async enqueueDreamPending(pending = null, outcome, maintenance = []) {
    await this.storage.mutate((state) => {
      if (!pending || typeof pending.dir !== 'string' || !pending.dir) {
        state.dreamPending = [];
        return;
      }
      const next = [...state.dreamPending];
      const index = next.findIndex((item) => item.runId === pending.runId || item.dir === pending.dir);
      if (index < 0) next.push({ ...pending });
      else next[index] = { ...pending };
      state.dreamPending = next;
      if (outcome) {
        recordRunOutcome(state, outcome);
        recordDreamMaintenance(state, maintenance);
      }
    });
  }

  /** Publish a terminal result and its covered input in the same state write. */
  async completeDreamRun(outcome, reads, maintenance = []) {
    await this.storage.mutate((state) => {
      if (reads.length > 0) {
        const coveredIds = new Set();
        applyDreamCoverage(state, coveredIds, reads);
        state.correctionQueue = (state.correctionQueue ?? []).filter((item) => !coveredIds.has(item.sessionId));
      }
      recordDreamMaintenance(state, maintenance);
      recordRunOutcome(state, outcome);
    });
  }

  /** Save the human decision and any accepted progress in one state write. */
  async settleShadowPending(runId, decision, rejected = [], { reads, appliedFiles, remaining, groupOnly, switchReceipt } = {}) {
    await this.storage.mutate((state) => {
      const pending = state.dreamPending.find((item) => item.runId === runId);
      if (!pending) throw new Error('pending Dream changed before settlement');
      const settleAll = ['applied', 'rejected'].includes(decision) && Array.isArray(pending.reviewRecords);
      const settled = reads ?? (settleAll ? pending.reviewRecords : []);
      if (settled.length > 0) {
        const coveredIds = new Set();
        applyDreamCoverage(state, coveredIds, settled);
        state.correctionQueue = (state.correctionQueue ?? []).filter((item) => !coveredIds.has(item.sessionId));
      }
      if (!remaining && (pending.blockedReadIds?.length || decision === 'deferred' || decision === 'partially-applied')) {
        const consumed = new Set(settled.map(({ id }) => id));
        const held = (pending.reviewRecords ?? []).filter(({ id }) => !consumed.has(id));
        const deferred = new Map(state.dreamDeferredSessions.map((item) => [item.id, item]));
        const activity = new Map(state.sessionsSince.map((item) => [item.id, item.lastActivityAt || item.at]));
        for (const { id, capturedAt, agentNote } of held) {
          if (agentNote) continue;
          deferred.delete(id);
          const at = capturedAt || pending.createdAt || Date.now();
          if ((activity.get(id) || 0) < at) deferred.set(id, { id, at });
        }
        state.dreamDeferredSessions = [...deferred.values()].slice(-MAX_SESSIONS);
      }
      state.dreamRejected = [...new Set([...state.dreamRejected, ...rejected])].slice(-MAX_REJECTED);
      if (decision === 'applied' || decision === 'partially-applied') {
        const observed = new Map((Array.isArray(pending.corrected) ? pending.corrected : [])
          .map((item) => [item?.file, item?.version ?? null]));
        state.correctedFiles = state.correctedFiles.filter((file) => {
          if ((groupOnly || decision === 'partially-applied') && appliedFiles && !appliedFiles.has(file)) return true;
          if (!observed.has(file) || observed.get(file) !== (state.correctionVersions[file] ?? null)) return true;
          delete state.correctionVersions[file];
          return false;
        });
      }
      if (switchReceipt) state.dreamSwitchReceipt = switchReceipt;
      state.lastDreamDecision = { runId, decision, reads: settled, at: Date.now() };
      const appliedSome = pending.appliedSome || decision === 'applied' || decision === 'partially-applied';
      const leftSome = pending.leftSome || decision !== 'applied';
      if (!remaining) recordRunDecision(state, runId, appliedSome && leftSome ? 'partially-applied' : decision);
      state.dreamPending = state.dreamPending.flatMap((item) => item !== pending
        ? [item] : remaining ? [{ ...remaining, appliedSome, leftSome }] : []);
    });
  }

  /**
   * Drop a pending record whose copy is gone. `dreamReadiness` trusts the
   * record, so a deleted directory would otherwise block every automatic run
   * forever; the run that could repair it is the one readiness refuses to
   * start. Returns true when a stale record was cleared.
   * @returns {Promise<boolean>}
   */
  async dropStaleShadowPending() {
    const missing = async (dir) => fs.stat(dir).then(() => false, (error) => error?.code === 'ENOENT');
    const stale = [];
    for (const pending of this.storage.current().dreamPending) {
      if (await missing(pending.dir)) stale.push(pending);
    }
    if (stale.length === 0) return false;
    let dropped = false;
    await this.storage.mutate(async (state) => {
      const queue = [];
      for (const current of state.dreamPending) {
        const same = stale.some((pending) => current.runId === pending.runId
          && current.dir === pending.dir && current.createdAt === pending.createdAt);
        if (same && await missing(current.dir)) dropped = true;
        else queue.push(current);
      }
      state.dreamPending = queue;
    });
    return dropped;
  }

  async noteScan() {
    await this.storage.mutate((state) => {
      state.lastScanAt = Date.now();
    });
  }

  async markSkipped(reason = '') {
    await this.storage.mutate((state) => {
      state.counters.skipped = (Number(state.counters.skipped) || 0) + 1;
      if (reason !== '') state.lastDreamSkipReason = String(reason).slice(0, 80);
    });
  }

  /** Remember that the user corrected this note in a live session. */
  async noteCorrected(file, { confirmed = false } = {}) {
    if (typeof file !== 'string' || file === '') return;
    await this.storage.mutate((state) => {
      state.correctedFiles = [...state.correctedFiles.filter((item) => item !== file), file].slice(-MAX_CORRECTED);
      const version = randomUUID();
      state.correctionVersions = { ...state.correctionVersions, [file]: version };
      if (confirmed) state.wikiCorrections = { ...state.wikiCorrections, [file]: version };
      for (const key of Object.keys(state.correctionVersions)) {
        if (!state.correctedFiles.includes(key)) delete state.correctionVersions[key];
      }
    });
  }

  /** Forget a deleted note, keeping an invalidation token while Wiki pages cite its name. */
  async clearWikiCorrection(file, { cited = false } = {}) {
    if (typeof file !== 'string' || file === '') return;
    await this.storage.mutate((state) => {
      state.correctedFiles = state.correctedFiles.filter((item) => item !== file);
      delete state.correctionVersions[file];
      if (cited) state.wikiCorrections[file] = randomUUID();
      else delete state.wikiCorrections[file];
    });
  }

  /** Clear reviewed corrections that did not require a note edit during automatic Dream. */
  async clearReviewedCorrections(files = []) {
    const names = new Set((Array.isArray(files) ? files : []).filter((item) => typeof item === 'string' && item !== ''));
    if (names.size === 0) return;
    await this.storage.mutate((state) => {
      state.correctedFiles = state.correctedFiles.filter((file) => !names.has(file));
      for (const file of names) delete state.correctionVersions[file];
    });
  }

  /** Carry a source's correction to its new file name before relinking Wiki citations. */
  async carryWikiCorrection(oldFile, newFile) {
    if (!this.storage.current().wikiCorrections[oldFile] && !(await this.storage.readForMutation().catch(() => undefined))?.wikiCorrections?.[oldFile]) return;
    await this.storage.mutate((state) => {
      const version = state.wikiCorrections[oldFile];
      if (version) state.wikiCorrections = { ...state.wikiCorrections, [newFile]: version };
    });
  }
}

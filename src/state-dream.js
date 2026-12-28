import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { MAX_CORRECTED } from './state-format.js';

function recordRunOutcome(state, outcome) {
  state.dreamRunOutcomes = [...state.dreamRunOutcomes.filter((item) => item.runId !== outcome.runId), outcome].slice(-20);
}

function recordRunDecision(state, runId, decision) {
  if (!runId) return;
  const prior = state.dreamRunOutcomes.find((item) => item.runId === runId);
  recordRunOutcome(state, { ...prior, runId, status: 'done', decision,
    applied: decision === 'applied' || decision === 'partially-applied' });
}

function mergeReviewedSessions(current = {}, incoming = {}) {
  const next = { ...(current && typeof current === 'object' ? current : {}) };
  for (const [id, item] of Object.entries(incoming && typeof incoming === 'object' ? incoming : {})) {
    if (typeof id !== 'string' || id === '' || !item || typeof item !== 'object') continue;
    const seq = Number(item.seq);
    const at = Number(item.at);
    if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isFinite(at)) continue;
    const prior = next[id];
    next[id] = {
      seq: prior && Number.isSafeInteger(prior.seq) ? Math.max(prior.seq, seq) : seq,
      at: prior && Number.isFinite(prior.at) ? Math.max(prior.at, at) : at,
    };
  }
  return Object.fromEntries(Object.entries(next).slice(-500));
}

export class DreamState {
  constructor(storage) {
    this.storage = storage;
  }
  async restoreDreamProcessed(ids, { runId, pendingRunId } = {}) {
    await this.storage.mutate((state) => {
      if (pendingRunId) state.dreamPending = state.dreamPending.map((item) =>
        item.runId === pendingRunId ? { ...item, appliedSome: false } : item);
      if (Array.isArray(ids) && ids.length > 0 && state.dreamReviewedSessions) {
        const next = { ...state.dreamReviewedSessions };
        for (const id of ids) delete next[id];
        state.dreamReviewedSessions = next;
      }
      recordRunDecision(state, runId, 'undone');
    });
  }

  async markDreamFailed(error) {
    await this.storage.mutate(state => { state.lastError = String(error?.message ?? error).slice(0, 500); });
  }

  async markDreamDone({
    sessions = 0,
    ops = 0,
    summary = '',
    reviewedSessions,
  } = {}) {
    await this.storage.mutate((state) => {
      state.lastDreamAt = Date.now();
      state.lastDreamSessions = Number(sessions) || 0;
      state.lastDreamOps = Number(ops) || 0;
      state.lastDreamSummary = String(summary ?? '').slice(0, 2000);
      if (reviewedSessions && typeof reviewedSessions === 'object') {
        state.dreamReviewedSessions = mergeReviewedSessions(state.dreamReviewedSessions, reviewedSessions);
      }
      state.lastError = '';
    });
  }

  async enqueueDreamPending(pending = null, outcome, { supersedeRunIds = [] } = {}) {
    const replaced = [];
    const targetIds = new Set(Array.isArray(supersedeRunIds) ? supersedeRunIds.filter(Boolean) : []);
    await this.storage.mutate((state) => {
      if (!pending || typeof pending.dir !== 'string' || !pending.dir) {
        state.dreamPending = [];
        return;
      }
      const next = [];
      for (const item of state.dreamPending) {
        const canReplace = targetIds.has(item.runId) && item.trigger === 'schedule'
          && !item.author && !item.appliedSome && !item.leftSome && !item.mergedIds?.length;
        if (canReplace) {
          replaced.push({ runId: item.runId, dir: item.dir });
          recordRunDecision(state, item.runId, 'superseded');
          continue;
        }
        next.push(item);
      }
      const index = next.findIndex((item) => item.runId === pending.runId || item.dir === pending.dir);
      if (index < 0) next.push({ ...pending });
      else next[index] = { ...pending };
      state.dreamPending = next;
      if (outcome) {
        recordRunOutcome(state, outcome);
      }
    });
    return replaced;
  }

  async supersedeScheduledPending(runIds = []) {
    const replaced = [];
    const targetIds = new Set(Array.isArray(runIds) ? runIds.filter(Boolean) : []);
    if (targetIds.size === 0) return replaced;
    await this.storage.mutate((state) => {
      state.dreamPending = state.dreamPending.filter((item) => {
        const canReplace = targetIds.has(item.runId) && item.trigger === 'schedule'
          && !item.author && !item.appliedSome && !item.leftSome && !item.mergedIds?.length;
        if (!canReplace) return true;
        replaced.push({ runId: item.runId, dir: item.dir });
        recordRunDecision(state, item.runId, 'superseded');
        return false;
      });
    });
    return replaced;
  }

  async settleShadowPending(runId, decision, _rejected = [], { appliedFiles, remaining, groupOnly, switchReceipt } = {}) {
    await this.storage.mutate((state) => {
      const pending = state.dreamPending.find((item) => item.runId === runId);
      if (!pending) throw new Error('pending Dream changed before settlement');
      if (decision === 'applied' || decision === 'partially-applied') {
        const observed = new Map((Array.isArray(pending.corrected) ? pending.corrected : [])
          .map((item) => [item?.file, item?.version ?? null]));
        state.correctedFiles = state.correctedFiles.filter((file) => {
          if ((groupOnly || decision === 'partially-applied') && appliedFiles && !appliedFiles.has(file)) return true;
          if (!observed.has(file) || observed.get(file) !== (state.correctionVersions[file] ?? null)) return true;
          delete state.correctionVersions[file];
          return false;
        });
        if (!remaining && pending.reviewedSessions && typeof pending.reviewedSessions === 'object') {
          state.dreamReviewedSessions = mergeReviewedSessions(state.dreamReviewedSessions, pending.reviewedSessions);
        }
      }
      if (switchReceipt && pending.mergedIds?.length) {
        const inputs = new Set(pending.mergedIds);
        const merged = state.dreamPending.filter(item => item.author && inputs.has(item.runId));
        if (merged.length !== inputs.size) throw Error('A proposal changed before the merge was published');
        state.dreamPending = state.dreamPending.filter(item => !merged.includes(item));
        for (const item of merged) recordRunDecision(state, item.runId, 'merged');
      }
      if (switchReceipt) state.dreamSwitchReceipt = switchReceipt;
      state.lastDreamDecision = { runId, decision, at: Date.now() };
      const appliedSome = pending.appliedSome || decision === 'applied' || decision === 'partially-applied';
      const leftSome = pending.leftSome || decision !== 'applied';
      if (!remaining) recordRunDecision(state, runId, appliedSome && leftSome ? 'partially-applied' : decision);
      state.dreamPending = state.dreamPending.flatMap((item) => item !== pending
        ? [item] : remaining ? [{ ...remaining, appliedSome, leftSome }] : []);
    });
  }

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

  async clearWikiCorrection(file, { cited = false } = {}) {
    if (typeof file !== 'string' || file === '') return;
    await this.storage.mutate((state) => {
      state.correctedFiles = state.correctedFiles.filter((item) => item !== file);
      delete state.correctionVersions[file];
      if (cited) state.wikiCorrections[file] = randomUUID();
      else delete state.wikiCorrections[file];
    });
  }

  async carryWikiCorrection(oldFile, newFile) {
    if (!this.storage.current().wikiCorrections[oldFile] && !(await this.storage.readForMutation().catch(() => undefined))?.wikiCorrections?.[oldFile]) return;
    await this.storage.mutate((state) => {
      const version = state.wikiCorrections[oldFile];
      if (version) state.wikiCorrections = { ...state.wikiCorrections, [newFile]: version };
    });
  }
}

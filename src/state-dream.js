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

export class DreamState {
  constructor(storage) {
    this.storage = storage;
  }
  async restoreDreamProcessed(ids, { runId, pendingRunId } = {}) {
    await this.storage.mutate((state) => {
      if (pendingRunId) state.dreamPending = state.dreamPending.map((item) =>
        item.runId === pendingRunId ? { ...item, appliedSome: false } : item);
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
  } = {}) {
    await this.storage.mutate((state) => {
      state.lastDreamAt = Date.now();
      state.lastDreamSessions = Number(sessions) || 0;
      state.lastDreamOps = Number(ops) || 0;
      state.lastDreamSummary = String(summary ?? '').slice(0, 2000);
      state.lastError = '';
    });
  }

  async enqueueDreamPending(pending = null, outcome) {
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
      }
    });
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

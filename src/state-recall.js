import { applyRecallOutcomes, reviewRecallOutcomes, storeRecallExposure } from './recall-ledger.js';
import { MAX_MAINTENANCE } from './state-format.js';

export class RecallState {
  constructor(storage) {
    this.storage = storage;
  }

  /** Write one turn as a unit, including recovery counters and deduplication receipts. */
  async recordRecallOutcomes(signals) {
    if (!signals.length) return;
    await this.storage.mutate((state) => applyRecallOutcomes(state, signals));
  }

  async recordRecallOutcomeSignal(files, kind, now = Date.now(), details = {}) {
    const names = new Set((Array.isArray(files) ? files : []).map((file) => String(file ?? '').trim()));
    await this.recordRecallOutcomes([...names].map((file) => ({ ...details, file, kind, now })));
  }

  /**
   * Mark the outcome observations a finished Dream review was given, so they are
   * not offered again after the note changes. Takes Dream maintenance targets.
   */
  async markRecallOutcomesReviewed(targets = []) {
    const reviewed = (Array.isArray(targets) ? targets : []).filter(({ file, recall } = {}) =>
      typeof file === 'string' && Array.isArray(recall?.observations));
    if (reviewed.length === 0) return;
    await this.storage.mutate((state) => reviewRecallOutcomes(state, reviewed));
  }

  async noteRecallSourceCheck(file, revision, needed) {
    if (!file || !revision || (needed ? this.storage.current().recallSourceChecks[file] === revision : !this.storage.current().recallSourceChecks[file])) return;
    await this.storage.mutate((state) => {
      if (needed) {
        const checks = new Map(Object.entries(state.recallSourceChecks));
        checks.delete(file);
        checks.set(file, revision);
        state.recallSourceChecks = Object.fromEntries([...checks].slice(-MAX_MAINTENANCE));
      } else if (state.recallSourceChecks[file] === revision) {
        delete state.recallSourceChecks[file];
      }
    });
  }

  /** Read dismissals without refreshing the unrelated cached project state. */
  async readRecallDismissals(sessionId) {
    const state = await this.storage.readForMutation().catch(() => undefined) ?? this.storage.current();
    const files = state.recallDismissals?.[sessionId];
    return new Set(Array.isArray(files) ? files : []);
  }

  /** Add one scoped file once and report whether it was newly dismissed. */
  async dismissRecall(sessionId, ref) {
    let added = false;
    await this.storage.mutate((state) => {
      const dismissals = state.recallDismissals;
      const files = Object.hasOwn(dismissals, sessionId) ? dismissals[sessionId] : [];
      if (files.includes(ref)) return;
      state.recallDismissals = { ...dismissals, [sessionId]: [...files, ref] };
      added = true;
    });
    return added;
  }

  /** Read persisted recent recall exposures for one session. */
  recallExposuresOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return [];
    const list = this.storage.current().recallExposures?.[sessionId];
    return Array.isArray(list) ? list : [];
  }

  /** Persist a compact recent recall exposure so feedback attribution survives restarts. */
  async recordRecallExposure(sessionId, exposure) {
    if (typeof sessionId !== 'string' || sessionId === '' || !exposure || typeof exposure !== 'object' || typeof exposure.key !== 'string') return;
    await this.storage.mutate((state) => storeRecallExposure(state, sessionId, exposure));
  }
}

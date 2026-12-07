/**
 * Dream engine: the filesystem half of a run.
 *
 * Analysis and model work live in `src/dream-agent.js`, which writes its result
 * into a copy of the memory directory (see `src/dream-shadow.js`). This module
 * owns what happens to that copy: the human either switches to it or throws it
 * away, and a switch can be undone from the backup taken right before it.
 *
 * A run ends with a pending copy and a file-level diff. The reviewer can
 * confirm, defer or reject each change before applying the selected pages.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from './store.js';
import { withFileLock } from './lock.js';
import { recordDream } from './metrics.js';
import { matchesRecord, readLedger, recordVerification, removeVerification, restoreVerificationRecord } from './verification-ledger.js';
import { RUN_DIR_RE, listSwitches, readRunManifest, validRunId } from './dream-run.js';
import { pendingDreamSessions, pendingDreamTarget, pendingDreams } from './dream-proposals.js';
import { checkCitations } from './citation.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { untilAborted } from './dream-transcript.js';
import { selectSafeAutoApplyGroups } from './dream-coverage.js';
import { applyUserLayer, isUserLayerFile, restoreUserLayer, userLayerConflicts, userLayerNote, userLayerUndoConflicts, withUserLayer } from './user-layer.js';
import {
  mergeIndexText,
  dreamSwitchJournalPath,
  journalSharedDream,
  diffShadow,
  shadowConflicts,
  shadowPathsOf,
  switchShadow as commitShadow,
} from './dream-shadow.js';

/** Hash of one file's text. */
function hashText(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

/** Message of an unknown thrown value. */
function errorMessage(error) {
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error);
}

/** Directory-name timestamp for one backup batch. */
function timestampName(ms) {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

/** Switch batches and run folders kept under `.dreams/`; older ones are deleted after a switch. */
const DREAM_KEEP = 30;

/** Best-effort warning; never throws. */
function warn(scope, error) {
  try {
    console.warn(`[dsh-cc-memory] ${scope}: ${errorMessage(error)}`);
  } catch {
    // stderr may be unavailable
  }
}

/**
 * Record one dream metrics event (`applied` / `rejected` / `failed`).
 * @param {object|undefined} paths project paths (metrics module owns the file).
 * @param {object} payload `{ event, ops? }`
 * @returns {Promise<boolean>} whether the event was recorded.
 */
export async function recordDreamEvent(paths, payload) {
  try {
    if (!paths) return false;
    await recordDream(paths, payload);
    return true;
  } catch (error) {
    warn('record dream metrics', error);
    return false;
  }
}

/** Total tokens of one usage object (falls back to input+output). */
export function totalTokensOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const total = Number(usage.totalTokens);
  if (Number.isFinite(total) && total >= 0) return total;
  const input = Number(usage.inputTokens);
  const output = Number(usage.outputTokens);
  if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0) return input + output;
  return null;
}

/** Drop one session's cached injection so the next turn re-reads memory. */
function invalidate(runtime, agent) {
  try {
    const sessionId = typeof agent?.session?.id === 'string'
      ? agent.session.id
      : typeof agent?.id === 'string' ? agent.id : '';
    if (sessionId && runtime && typeof runtime.invalidateInjection === 'function') {
      runtime.invalidateInjection(sessionId);
    }
  } catch (error) {
    warn('invalidate injection', error);
  }
}

/** Proposal keys the pending copy recorded for these files. */
function proposalsOf(pending, files) {
  const byFile = pending?.proposals && typeof pending.proposals === 'object' ? pending.proposals : {};
  return files.flatMap((file) => (Array.isArray(byFile[file]) ? byFile[file] : []));
}

async function removePendingDraft(paths, pending) {
  const dir = validRunId(pending.runId) && pending.groups?.length
    ? path.join(paths.dreamsDir, pending.runId, 'pending') : path.join(paths.dreamsDir, 'shadow');
  if (path.resolve(pending.dir) !== path.resolve(dir)) return;
  await fs.rm(dir, { recursive: true, force: true });
}

async function settleWithoutSwitch(store, state, pending, decision, rejected, reads, remaining) {
  const sources = new Set(pending.groups?.length ? [] : pending.analysisFiles ?? []);
  if (sources.size === 0 || reads.length === 0) return state.settleShadowPending(pending.runId, decision, rejected, { reads, remaining });
  return store.withWriteTransaction(async () => {
    const changed = (await shadowConflicts({ store, base: pending.base, files: sources })).length > 0;
    await state.settleShadowPending(pending.runId, decision, rejected,
      { reads: changed ? [] : reads, remaining: changed && remaining ? { ...remaining, reviewRecords: pending.reviewRecords } : remaining });
  });
}

/**
 * The dream engine.
 */
export class DreamEngine {
  constructor({ runtime } = {}) {
    this.runtime = runtime;
  }

  /** Current settings, honoring runtime overrides. */
  get effectiveConfig() {
    return this.runtime.config;
  }

  /** The pending copy and its diff, or null. */
  async pendingSwitch(pctx = {}, id = '') {
    const target = pendingDreamTarget(pctx.state?.snapshot(), id);
    if (!target) return null;
    try {
      if (!(await fs.stat(target.batch.dir)).isDirectory()) return null;
    } catch {
      return null;
    }
    return target;
  }

  /**
   * Apply the pending copy. Every changed file is passed unless it is named in
   * `reject` or `defer`. A rejected file stays as it is, and the change it
   * proposed is remembered so a later Dream does not propose it again. A
   * deferred file also stays as it is and nothing is remembered: it stays in
   * the pending draft, with the sessions it came from still under review,
   * until it is decided or the draft is discarded. A high-impact change or a change without checked claim support applies only when it is in
   * `confirm`, which the reviewer sends after reading that file's diff; the
   * run id and the page revisions still bind the decision to those exact bytes.
   * Rejecting every file is the same as {@link discardShadow} with a rejection.
   * @param {{pctx:object, agent?:object, reject?:string[], defer?:string[], confirm?:string[], runId?:string}} options
   * @returns {Promise<{ok:boolean, error?:string, conflicts?:object[], backupDir?:string, counts?:object, rejected?:string[], deferred?:string[], confirmedWithoutSource?:string[]}>}
   */
  async switchShadow({ pctx, agent, reject = [], defer = [], confirm = [], runId = '', autoApply = false } = {}) {
    if (!pctx?.paths) return { ok: false, error: 'no-project' };
    return withFileLock(pctx.paths.lockFile, async () => {
      await pctx.state?.read?.();
      return this.#switchShadow({ pctx, agent, reject, defer, confirm, runId, autoApply });
    }, { strict: true, reclaimDeadOwner: true });
  }

  async #switchShadow({ pctx, agent, reject, defer, confirm, runId, autoApply, discardDeferred = false }) {
    const store = pctx?.store;
    const paths = pctx?.paths;
    const state = pctx?.state;
    if (!store || !paths || !state) return { ok: false, error: 'no-project' };
    const target = await this.pendingSwitch(pctx, runId);
    if (runId && !target) {
      return { ok: false, error: 'stale-dream', message: 'The pending Dream changed. Refresh the Memory page.' };
    }
    if (!target) return { ok: false, error: 'no-pending' };
    const { batch: pending, group } = target;
    const config = this.effectiveConfig;
    if (autoApply && (config.enabled === false || config.autoMemoryEnabled === false || config.dreamAutoApplySafe !== true
      || !group || !selectSafeAutoApplyGroups({
        groups: [group], files: pending.files, proofs: pending.proofs, evidence: pending.evidence,
        pendingSnapshot: state.snapshot(), runId: pending.runId,
      }).includes(group.id))) {
      return { ok: false, error: 'auto-apply-ineligible' };
    }
    const shadowStore = new MemoryStore({ paths: shadowPathsOf(paths, pending.dir), getConfig: () => config });
    const stamp = timestampName(Date.now());
    const allChanges = pending.files ?? (await diffShadow({ store, shadowStore, base: pending.base })).files;
    const selected = group ? allChanges.filter(({ file }) => group.files.includes(file)) : allChanges;
    const others = group ? allChanges.filter(({ file }) => !group.files.includes(file)) : [];
    // A retired page and the page its facts moved into are one decision.
    const withLinked = (files) => {
      const together = new Set(files);
      let previousSize;
      do {
        previousSize = together.size;
        for (const [retiredFile, into] of Object.entries(pending.links ?? {})) {
          if (together.has(retiredFile) || together.has(into)) {
            together.add(retiredFile);
            together.add(into);
          }
        }
        for (const component of pending.groups ?? []) {
          if (component.files.some((file) => together.has(file))) {
            for (const file of component.files) together.add(file);
          }
        }
      } while (together.size !== previousSize);
      return together;
    };
    const rejected = withLinked(reject);
    const deferred = withLinked(defer);
    for (const file of rejected) deferred.delete(file);
    const passed = selected.filter((item) => !rejected.has(item.file) && !deferred.has(item.file));
    const changedFiles = selected.map((item) => item.file);
    const proofs = new Map((pending.proofs ?? []).map((item) => [item.file, item]));
    const evidence = pending.evidence ?? [];
    const boundEvidence = evidence.filter((item) => item?.verified);
    const deferredFiles = changedFiles.filter((file) => deferred.has(file));
    // Without bound evidence, the sessions whose Dream task changed the file hold it.
    const originOf = (file) => (Array.isArray(pending.origins?.[file]) ? pending.origins[file] : null);
    const sourcesOf = (file) => {
      const proof = proofs.get(file);
      if (['preserved', 'description'].includes(proof?.kind)) return [];
      if (proof?.kind !== 'citation' || proof.unsupportedClaims?.length !== 0) return originOf(file);
      const sources = boundEvidence.filter((item) => item.file === file);
      return sources.length > 0 ? sources.flatMap((item) => item.sessionId ? [item.sessionId] : item.source === 'agent-memory' ? [item.memoryFile] : []) : originOf(file);
    };
    const heldFiles = passed.filter(({ file }) => proofs.get(file)?.heldClaims?.length > 0).map(({ file }) => file);
    const newlyDeferred = [...deferredFiles, ...heldFiles].map(sourcesOf);
    const blockedReadIds = new Set(pending.blockedReadIds ?? []);
    for (const id of newlyDeferred.includes(null) ? (pending.reviewRecords ?? []).map(({ id }) => id) : newlyDeferred.flat()) {
      blockedReadIds.add(id);
    }
    const kept = discardDeferred ? others : [...others, ...selected.filter(({ file }) => deferred.has(file))];
    const keptNames = new Set(kept.map(({ file }) => file));
    const deferredSources = kept.map(({ file }) => sourcesOf(file));
    const heldSessions = new Set([...blockedReadIds, ...deferredSources.flat()]);
    for (const id of pendingDreamSessions({ dreamPending: pendingDreams(state.snapshot()).filter((item) => item.runId !== pending.runId) })) {
      heldSessions.add(id);
    }
    const settledReads = deferredSources.includes(null) ? []
      : (pending.reviewRecords ?? []).filter(({ id }) => !heldSessions.has(id));
    const settledIds = new Set(settledReads.map(({ id }) => id));
    const remaining = kept.length > 0 ? {
      ...pending, files: kept, groups: (pending.groups ?? []).filter((item) => item.files.some((file) => keptNames.has(file))),
      counts: Object.fromEntries(['added', 'changed', 'removed'].map((action) => [action, kept.filter((item) => item.action === action).length])),
      reviewRecords: (pending.reviewRecords ?? []).filter(({ id }) => !settledIds.has(id)),
      blockedReadIds: [...blockedReadIds],
    } : undefined;
    const rejectedFiles = changedFiles.filter((file) => rejected.has(file));
    if (passed.length === 0) {
      const decision = deferredFiles.length > 0 ? 'deferred' : 'rejected';
      await settleWithoutSwitch(store, state, pending, decision, proposalsOf(pending, rejectedFiles), settledReads, remaining);
      if (!remaining) await removePendingDraft(paths, pending).catch((error) => warn('remove pending draft', error));
      if (decision === 'rejected') await recordDreamEvent(paths, { event: 'rejected' });
      return { ok: true, discarded: !remaining, decision, rejected: rejectedFiles, deferred: deferredFiles };
    }
    const confirmed = new Set(confirm);
    const sourced = ({ file, action }) => {
      const proof = proofs.get(file);
      return proof?.action === action && (['preserved', 'description'].includes(proof.kind)
        || (proof.kind === 'citation' && typeof proof.highImpact === 'boolean' && proof.unsupportedClaims?.length === 0));
    };
    const unconfirmed = passed.filter((item) => {
      const proof = proofs.get(item.file);
      // A confirmation needs a proof record to bind the reviewed bytes to.
      if (proof?.action !== item.action) return true;
      const required = !sourced(item) || proof.requiresExplicitReview === true || proof.highImpact === true;
      return required && !confirmed.has(item.file);
    });
    if (unconfirmed.length > 0) return { ok: false, error: 'evidence-required',
      files: unconfirmed.map(({ file }) => file),
      message: 'Review and explicitly confirm, defer, or reject: ' + unconfirmed.map(({ file }) => file).join(', ') };
    const confirmedWithoutSource = passed.filter((item) => !sourced(item)).map(({ file }) => file);
    const passedFiles = new Set(passed.map((item) => item.file));
    // Shared user notes are not part of this project's switch: they are checked
    // here, before anything is published, and written to the user store inside it.
    const userPassed = passed.filter(({ file }) => isUserLayerFile(file));
    const projectPassed = passed.filter(({ file }) => !isUserLayerFile(file));
    const needsUserStore = userPassed.length > 0
      || boundEvidence.some((item) => item.source === 'memory' && passedFiles.has(item.file) && isUserLayerFile(item.memoryFile));
    const userStore = needsUserStore ? (await this.runtime.userContext?.(pctx))?.store : undefined;
    if (userPassed.length > 0) {
      if (!userStore) return { ok: false, error: 'user-layer-unavailable', message: 'The shared user memory is not available, so its changes cannot be applied.' };
      const conflicts = await userLayerConflicts({ userStore, shadowStore, files: userPassed, base: pending.base, proofs });
      if (conflicts.length > 0) return { ok: false, error: 'conflict', conflicts };
    }
    const readStore = userStore ? withUserLayer(store, userStore) : store;
    const appliedSources = passed.map(({ file }) => sourcesOf(file));
    const appliedSessions = new Set(appliedSources.flat());
    const undoScope = group ? pending.reviewRecords ?? [] : settledReads;
    const undoReads = appliedSources.includes(null) ? undoScope : undoScope.filter(({ id }) => appliedSessions.has(id));
    const priorLedger = await readLedger(store, 'project').catch(() => ({ entries: {} }));
    const priorVerification = Object.fromEntries(projectPassed.map(({ file }) => [file, priorLedger.entries?.[file] ?? null]));
    const priorUserLedger = userPassed.length > 0 && userStore
      ? await readLedger(userStore, 'project').catch(() => ({ entries: {} }))
      : { entries: {} };
    const userPriorVerification = Object.fromEntries(
      userPassed.map(({ file }) => {
        const name = userLayerNote(file);
        return [name, priorUserLedger.entries?.[name] ?? null];
      }),
    );
    let userCounts = { changed: 0, removed: 0 };
    let userNotes = [];
    const result = await commitShadow({
      store,
      readStore,
      userStore: userPassed.length > 0 ? userStore : undefined,
      shadowStore,
      paths,
      base: pending.base,
      stamp,
      files: new Set(projectPassed.map(({ file }) => file)),
      revisions: new Map(projectPassed.map(({ file }) => [file, proofs.get(file).revision])),
      // A quote taken from another page is a dependency too: editing that page
      // before the switch leaves the approved change without the support the
      // reviewer read it on.
      dependencies: [
        ...(pending.groups ?? []).filter((component) => component.files.some((file) => passedFiles.has(file)))
          .flatMap((component) => component.dependencies),
        ...passed.map(({ file }) => proofs.get(file).dependsOn).filter(Boolean),
        ...(!pending.groups?.length && settledReads.length > 0 ? pending.analysisFiles ?? [] : []),
        ...boundEvidence
          .filter((item) => item.source === 'memory' && passedFiles.has(item.file))
          .map((item) => item.memoryFile),
      ],
      beforePublish: async () => {
        const refs = boundEvidence.filter(({ file, sessionId }) => passedFiles.has(file) && sessionId);
        const noteRefs = boundEvidence.filter(({ file, source }) => passedFiles.has(file) && source === 'memory');
        const agentRefs = boundEvidence.filter(({ file, source, memoryFile }) =>
          passedFiles.has(file) && source === 'agent-memory' && typeof memoryFile === 'string');
        if (!refs.length && !noteRefs.length && !agentRefs.length) return [];
        const freshFlags = await this.runtime.readEvidenceFlags?.(pctx) ?? await state.readSessionFlags?.() ?? {};
        const query = this.runtime.ctx?.get?.('sessionQuery');
        const snapshots = new Map();
        const signal = AbortSignal.timeout(4000);
        const invalid = new Set();
        const allowNote = await memorySourcePolicy(this.runtime, pctx, signal);
        for (const { file, memoryFile } of noteRefs) {
          const source = await readStore.readEntry(memoryFile).catch(() => null);
          if (!source || !await allowNote(source)) invalid.add(file);
        }
        const agentStores = agentRefs.length ? await this.runtime.agentMemoryStores?.(pctx) : null;
        for (const { file, memoryFile } of agentRefs) {
          const rawRef = memoryFile.startsWith('agent:') ? memoryFile.slice('agent:'.length) : '';
          const slash = rawRef.indexOf('/');
          const preset = slash > 0 ? rawRef.slice(0, slash) : '';
          const noteName = slash > 0 ? rawRef.slice(slash + 1) : '';
          const agentStore = preset && agentStores ? agentStores.get(preset) : null;
          const source = agentStore && noteName ? await agentStore.readEntry(noteName, 'project').catch(() => null) : null;
          if (!source || !await allowNote(source)) {
            invalid.add(file);
          } else {
            for (const id of [source.frontmatter?.source_session, ...(source.frontmatter?.evidence_sessions ?? [])]) {
              if (id) refs.push({ file, sessionId: id, checkFlagOnly: true });
            }
          }
        }
        for (const { file, sessionId, seq, quote, role, checkFlagOnly } of refs) {
          const flags = freshFlags[sessionId];
          if (flags?.revoke || flags?.isolate || flags?.learn === false) {
            invalid.add(file);
            continue;
          }
          if (checkFlagOnly) continue;
          if (typeof query?.readSession !== 'function') {
            invalid.add(file);
            continue;
          }
          if (!snapshots.has(sessionId)) snapshots.set(sessionId, untilAborted(query.readSession(sessionId), signal)
            .then((snapshot) => new Map((snapshot?.events ?? []).map((event) => [event.seq, event]))).catch(() => new Map()));
          const events = await snapshots.get(sessionId);
          const verified = await checkCitations([{ session_id: sessionId, seq, quote }], { session: () => events });
          if (verified.evidence[0]?.role !== role) invalid.add(file);
        }
        const finalFlags = await this.runtime.readEvidenceFlags?.(pctx) ?? await state.readSessionFlags?.() ?? {};
        for (const { file, sessionId } of refs) {
          if (finalFlags[sessionId]?.revoke || finalFlags[sessionId]?.isolate || finalFlags[sessionId]?.learn === false) invalid.add(file);
        }
        return [...invalid];
      },
      recordSwitch: async ({ backupDir, counts, switchReceipt, updateJournal }) => {
        const publish = async () => {
          // A failure here (a stale note, a write error) rolls back both the
          // project pages and any journaled shared user notes.
          if (userPassed.length > 0) {
            await updateJournal({ sharedUser: true });
            const { notes, ...appliedUserCounts } = await applyUserLayer({
              userStore,
              shadowStore,
              files: userPassed,
              base: pending.base,
              proofs,
              backupDir,
              recordJournal: (entries) => journalSharedDream(userStore, paths, switchReceipt, entries),
            });
            userCounts = appliedUserCounts;
            userNotes = notes;
          }
          await writeSwitchMeta(store, paths, {
            stamp, backupDir, counts, files: projectPassed, summary: group ? passed.map(({ file }) => file).join(', ') : pending.summary,
            sessions: undoReads.map(({ id }) => id), runId: pending.runId, confirmedWithoutSource,
            ...(group ? { proposalId: group.id, readRanges: undoReads } : {}),
            evidence: evidence.filter((item) => passedFiles.has(item.file)),
            priorVerification,
            ...(Object.keys(userPriorVerification).length > 0 ? { userPriorVerification } : {}),
            userLayer: userNotes,
          });
          // Settlement is the last step under the write transaction. A failed
          // state write must restore the same pages and index as a failed copy.
          const liveNotes = await Promise.all(projectPassed.map(({ file }) => store.readEntry(file, 'project').catch(() => null)));
          const sessionIds = [...new Set([
            ...boundEvidence.filter(({ file }) => passedFiles.has(file)).map(({ sessionId }) => sessionId),
            ...liveNotes.flatMap((note) => [
              note?.frontmatter?.source_session,
              ...(note?.frontmatter?.evidence_sessions ?? []),
            ]),
          ].filter(Boolean))];
          const flags = await this.runtime.readEvidenceFlags?.(pctx) ?? {};
          if (sessionIds.some((id) => flags[id]?.revoke || flags[id]?.isolate || flags[id]?.learn === false)) {
            throw new Error('A cited source was withdrawn during publication');
          }
          await state.settleShadowPending(pending.runId,
            rejectedFiles.length > 0 || deferredFiles.length > 0 ? 'partially-applied' : 'applied',
            proposalsOf(pending, rejectedFiles), { reads: settledReads, appliedFiles: passedFiles, remaining, groupOnly: Boolean(group), switchReceipt });
          if (userPassed.length > 0) {
            await fs.rm(dreamSwitchJournalPath(userStore.paths), { force: true }).catch((error) => warn('clear shared Dream journal', error));
          }
        };
        return userPassed.length > 0 ? userStore.withWriteTransaction(publish) : publish();
      },
    });
    if (result.ok !== true) {
      return result;
    }
    // A page whose final revision cites words the user wrote is recorded the
    // same way a tool write with such a citation is. Best-effort: the switch
    // already happened.
    for (const item of passed) {
      const { file, action } = item;
      const isUser = isUserLayerFile(file);
      const targetStore = isUser ? userStore : store;
      const targetFile = isUser ? userLayerNote(file) : file;
      if (!targetStore) continue;
      if (action === 'removed') {
        await removeVerification(targetStore, 'project', targetFile).catch(() => {});
        continue;
      }
      if (!sourced(item)) continue;
      const revision = proofs.get(file)?.revision;
      if (!revision || revision === 'removed'
        || !boundEvidence.some((ev) => ev.file === file && ev.role === 'user' && ev.revision === revision)) continue;
      try {
        const entry = await targetStore.readEntry(targetFile);
        const publishedHash = isUser ? userNotes.find(({ name }) => name === targetFile)?.after : revision;
        if (hashText(entry.raw) !== publishedHash) continue;
        await recordVerification({
          store: targetStore,
          file: targetFile,
          name: entry.frontmatter.name,
          description: entry.frontmatter.description,
          body: entry.body,
          source: 'user-citation',
        });
      } catch {
        /* the page stays listed by name */
      }
    }
    // The copy is settled into live memory; the backup under `.dreams/` stays.
    if (!remaining) await removePendingDraft(paths, pending).catch((error) => warn('remove pending draft', error));
    await pruneDreams(paths);
    await recordDreamEvent(paths, {
      event: 'applied',
      ops: (result.counts.added ?? 0) + (result.counts.changed ?? 0) + (result.counts.removed ?? 0) + userCounts.changed + userCounts.removed,
    });
    this.runtime?.invalidateAllInjections?.('dream-switch');
    invalidate(this.runtime, agent);
    return { ok: true, backupDir: result.backupDir, counts: result.counts, rejected: rejectedFiles, deferred: deferredFiles, confirmedWithoutSource,
      ...(userPassed.length > 0 ? { userLayer: userCounts } : {}) };
  }

  /**
   * Defer the pending copy without consuming its evidence or rejecting its facts.
   */
  async discardShadow({ pctx, runId = '' } = {}) {
    if (!pctx?.paths) return { ok: false, error: 'no-project' };
    return withFileLock(pctx.paths.lockFile, async () => {
      await pctx.state?.read?.();
      return this.#discardShadow(pctx, runId);
    }, { strict: true, reclaimDeadOwner: true });
  }

  async #discardShadow(pctx, runId = '') {
    const paths = pctx?.paths;
    if (!paths) return { ok: false, error: 'no-project' };
    const target = await this.pendingSwitch(pctx, runId);
    if (runId && !target) {
      return { ok: false, error: 'stale-dream', message: 'The pending Dream changed. Refresh the Memory page.' };
    }
    if (!target) return { ok: false, error: 'no-pending' };
    const { batch: pending, group } = target;
    if (group) return this.#switchShadow({ pctx, reject: [], confirm: [], defer: group.files, runId, discardDeferred: true });
    await settleWithoutSwitch(pctx.store, pctx.state, pending, 'deferred', [], []);
    await removePendingDraft(paths, pending).catch((error) => warn('remove pending draft', error));
    return { ok: true, discarded: true, decision: 'deferred' };
  }

  /**
   * Undo the last switch: restore the notes the switch rewrote, move the ones
   * it created to the trash, and leave every other note alone.
   * @returns {Promise<{ok:boolean, error?:string, batch?:string, restored?:string[], trashed?:string[], conflicts?:Array<object>}>}
   */
  async undoLastDream({ pctx, agent } = {}) {
    if (!pctx?.store || !pctx?.paths) return { ok: false, error: 'no-project' };
    return withFileLock(pctx.paths.lockFile,
      () => pctx.store.withWriteTransaction(() => this.#undoLastDream(pctx, agent)), { strict: true, reclaimDeadOwner: true });
  }

  async #undoLastDream(pctx, agent) {
    const store = pctx?.store;
    const paths = pctx?.paths;
    const state = pctx?.state;
    if (!store || !paths || !state) return { ok: false, error: 'no-project' };
    const switches = await listSwitches(paths);
    const meta = switches.find((item) => item.undone !== true);
    if (!meta) return { ok: false, error: 'no-undoable-batch' };
    const hashes = meta.hashes && typeof meta.hashes === 'object' ? meta.hashes : {};
    const backupDir = meta.backupDir;
    const rewritten = Array.isArray(meta.rewritten) ? meta.rewritten.filter((name) => hashes[name]) : [];
    const created = Array.isArray(meta.created) ? meta.created.filter((name) => hashes[name]) : [];
    // Pages the switch removed come back from the backup, unless a page of
    // that name exists again (then it is the human's, and undo stops).
    const removed = Array.isArray(meta.removed) ? meta.removed.filter((name) => typeof name === 'string' && name !== '') : [];
    const conflicts = [];
    const alreadyRestored = new Set();
    const removing = new Set(Array.isArray(meta.undoRemoving) ? meta.undoRemoving : []);
    const saveUndoMeta = async (patch) => {
      const { file, batch, ...data } = meta;
      await store._atomicWrite(file, `${JSON.stringify({ ...data, ...patch }, null, 2)}\n`);
    };
    const backupHash = async (name) => {
      try {
        return `sha256:${hashText(await fs.readFile(path.join(backupDir, name), 'utf8'))}`;
      } catch {
        return '';
      }
    };
    for (const name of removed) {
      if (await fs.stat(path.join(paths.memoryDir, name)).then(() => true, () => false)) {
        // A retry after a partial undo: the backup is already live again.
        if ((await backupHash(name)) === `sha256:${hashText(await fs.readFile(path.join(paths.memoryDir, name), 'utf8'))}`) {
          alreadyRestored.add(name);
          continue;
        }
        conflicts.push({ file: name, expected: 'missing', actual: 'present', reason: 'recreated since the switch' });
      }
    }
    for (const name of [...rewritten, ...created]) {
      if (alreadyRestored.has(name)) continue;
      const expected = hashes[name];
      let actual = 'missing';
      try {
        actual = `sha256:${hashText((await store.readEntry(name, 'project')).raw)}`;
      } catch {
        if (actual === 'missing' && created.includes(name) && removing.has(name)
          && !(await store._exists(path.join(paths.memoryDir, name)))) continue;
      }
      if (actual !== expected) {
        if (actual === (await backupHash(name))) {
          alreadyRestored.add(name);
          continue;
        }
        conflicts.push({ file: name, expected, actual, reason: 'edited since the switch' });
      }
    }
    // Shared user notes the switch wrote are checked with the rest, before anything is restored.
    const userNotes = (Array.isArray(meta.userLayer) ? meta.userLayer : [])
      .filter((item) => item && typeof item.name === 'string' && item.name !== '' && item.name === path.basename(item.name));
    let userStore;
    let userDone = new Set();
    if (userNotes.length > 0) {
      userStore = (await this.runtime.userContext?.(pctx))?.store;
      if (!userStore) {
        conflicts.push(...userNotes.map(({ name }) => ({ file: `user-layer--${name}`, reason: 'the shared user memory is not available' })));
      } else {
        const checked = await userLayerUndoConflicts({ userStore, notes: userNotes, backupDir });
        conflicts.push(...checked.conflicts);
        userDone = checked.done;
      }
    }
    if (conflicts.length > 0) return { ok: false, error: 'conflict', conflicts };
    const restored = [];
    const failed = [];
    let userRestored = [];
    if (userNotes.length > 0) {
      const outcome = await restoreUserLayer({ userStore, notes: userNotes, backupDir, done: userDone });
      if (outcome.conflicts.length > 0) {
        return { ok: false, error: 'conflict', conflicts: outcome.conflicts };
      }
      userRestored = outcome.restored;
      failed.push(...outcome.failed);
    }
    for (const name of [...rewritten, ...removed]) {
      if (alreadyRestored.has(name)) {
        restored.push(name);
        continue;
      }
      try {
        const raw = await fs.readFile(path.join(backupDir, name), 'utf8');
        await store._atomicWrite(path.join(paths.memoryDir, name), raw);
        restored.push(name);
      } catch (error) {
        failed.push({ file: name, error: error?.message ?? String(error) });
        warn(`restore ${name}`, error);
      }
    }
    const trashed = [];
    for (const name of created) {
      try {
        if (removing.has(name) && !(await store._exists(path.join(paths.memoryDir, name)))) {
          trashed.push(name);
          continue;
        }
        removing.add(name);
        await saveUndoMeta({ undoRemoving: [...removing] });
        await store.trashEntry(name, { scope: 'project', reason: 'dream undo', expectedHash: hashes[name].slice(7) });
        trashed.push(name);
      } catch (error) {
        failed.push({ file: name, error: error?.message ?? String(error) });
        warn(`trash ${name}`, error);
      }
    }
    if (failed.length > 0) {
      // Keep the batch undoable: the retry sees restored files as already done.
      await store.refreshIndex('project').catch(() => {});
      this.runtime.invalidateAllInjections('dream-undo');
      invalidate(this.runtime, agent);
      return { ok: false, error: 'undo-partial', partial: true, restored, trashed, failed, backupDir,
        ...(userNotes.length > 0 ? { userRestored } : {}) };
    }
    // Reconciliation preserves existing hooks, so restore just this batch's
    // index lines from the backup before reconciling the restored pages.
    const backupIndex = (await store._readText(path.join(backupDir, 'MEMORY.md'))) ?? '';
    const touched = new Set([...rewritten, ...removed, ...created]);
    await store.writeIndex(mergeIndexText(await store.indexText('project'), backupIndex, touched), 'project');
    await store.refreshIndex('project');
    // Restore verification records from before the undone Dream switch so prior
    // verified notes keep their user/citation approval while newly added entries
    // are removed cleanly.
    try {
      if (meta.priorVerification && typeof meta.priorVerification === 'object') {
        for (const name of new Set([...restored, ...trashed])) {
          if (!Object.hasOwn(meta.priorVerification, name)) continue;
          const prev = meta.priorVerification[name];
          if (prev && typeof prev === 'object') {
            await restoreVerificationRecord({ store, scope: 'project', file: name, record: prev });
          } else {
            await removeVerification(store, 'project', name);
          }
        }
      } else {
        const ledger = await readLedger(store, 'project');
        for (const name of trashed) {
          if (Object.hasOwn(ledger.entries, name)) await removeVerification(store, 'project', name);
        }
        for (const name of rewritten) {
          const record = ledger.entries[name];
          if (!record || record.source !== 'user-citation') continue;
          const entry = await store.readEntry(name, 'project').catch(() => null);
          if (!entry || !matchesRecord(record, { name: entry.frontmatter.name, description: entry.frontmatter.description, body: entry.body })) {
            await removeVerification(store, 'project', name);
          }
        }
      }
      if (userStore && meta.userPriorVerification && typeof meta.userPriorVerification === 'object') {
        for (const name of userRestored) {
          if (!Object.hasOwn(meta.userPriorVerification, name)) continue;
          const prev = meta.userPriorVerification[name];
          if (prev && typeof prev === 'object') {
            await restoreVerificationRecord({ store: userStore, scope: 'project', file: name, record: prev });
          } else {
            await removeVerification(userStore, 'project', name);
          }
        }
      }
    } catch {
      /* ledger cleanup is best effort */
    }
    // The run consumed these sessions; an undo makes them eligible again so the
    // human can dream them once more.
    await state.read?.();
    const otherApplied = switches.some((item) => item !== meta && !item.undone && item.runId === meta.runId);
    const stillPending = pendingDreams(state.snapshot()).some((item) => item.runId === meta.runId);
    await state.restoreDreamProcessed(Array.isArray(meta.sessions) ? meta.sessions : [], {
      runId: otherApplied || stillPending ? undefined : meta.runId, ranges: meta.readRanges,
      pendingRunId: stillPending && !otherApplied ? meta.runId : undefined,
    });
    await saveUndoMeta({ undoRemoving: [...removing], undone: true, undoneAt: Date.now() });
    const batch = path.basename(path.dirname(backupDir));
    await store
      .writeChangelog(
        [
          '',
          `## ${new Date().toISOString()} undo of ${batch}`,
          `- restored: ${restored.length === 0 ? 'nothing' : restored.join(', ')}`,
          `- trashed: ${trashed.length === 0 ? 'nothing' : trashed.join(', ')}`,
          ...(userRestored.length > 0 ? [`- shared user notes restored: ${userRestored.join(', ')}`] : []),
        ].join('\n'),
      )
      .catch((error) => warn('undo changelog', error));
    this.runtime.invalidateAllInjections('dream-undo');
    invalidate(this.runtime, agent);
    return { ok: true, batch, restored, trashed, backupDir, ...(userNotes.length > 0 ? { userRestored } : {}) };
  }
}

/**
 * Write `meta.json` beside the backup copy: what changed, which files, the
 * hashes the switch produced (undo refuses when a note moved since).
 */
async function writeSwitchMeta(store, paths, payload) {
  const backupDir = payload.backupDir;
  const dir = path.dirname(backupDir);
  const diff = Array.isArray(payload.files) ? payload.files : [];
  const created = diff.filter((item) => item.action === 'added').map((item) => item.file);
  const rewritten = diff.filter((item) => item.action === 'changed').map((item) => item.file);
  const removed = diff.filter((item) => item.action === 'removed').map((item) => item.file);
  const hashes = {};
  for (const file of [...created, ...rewritten]) {
    hashes[file] = `sha256:${hashText(await fs.readFile(path.join(paths.memoryDir, file), 'utf8'))}`;
  }
  await store._atomicWrite(path.join(dir, 'meta.json'), `${JSON.stringify({
    kind: 'dream-switch',
    stamp: payload.stamp,
    appliedAt: Date.now(),
    runId: payload.runId,
    summary: payload.summary,
    sessions: payload.sessions,
    ...(payload.proposalId ? { proposalId: payload.proposalId, readRanges: payload.readRanges } : {}),
    counts: payload.counts,
    files: diff.map((item) => item.file),
    created,
    rewritten,
    removed,
    // Changes the reviewer accepted after reading the diff, without a checked source.
    confirmedWithoutSource: Array.isArray(payload.confirmedWithoutSource) ? payload.confirmedWithoutSource : [],
    evidence: payload.evidence,
    ...(payload.priorVerification ? { priorVerification: payload.priorVerification } : {}),
    ...(payload.userPriorVerification ? { userPriorVerification: payload.userPriorVerification } : {}),
    // Shared user notes this switch wrote; the pre-switch copies sit in `<dir>/user-layer/`.
    ...(Array.isArray(payload.userLayer) && payload.userLayer.length > 0 ? { userLayer: payload.userLayer } : {}),
    backupDir,
    hashes,
  }, null, 2)}\n`);
}

/**
 * Keep the newest `DREAM_KEEP` switch batches and the newest `DREAM_KEEP` run
 * folders under `.dreams/`. Only run folders with a readable terminal manifest
 * are eligible for pruning. Best-effort: a failure warns, never throws.
 * @param {{dreamsDir:string}} paths
 */
export async function pruneDreams(paths) {
  try {
    const doomed = (await listSwitches(paths)).slice(DREAM_KEEP).map((meta) => path.dirname(meta.file));
    const runs = (await fs.readdir(paths.dreamsDir)).filter((name) => RUN_DIR_RE.test(name)).sort().reverse();
    for (const name of runs.slice(DREAM_KEEP)) {
      const dir = path.join(paths.dreamsDir, name);
      const status = (await readRunManifest(dir))?.status;
      if (['done', 'failed', 'cancelled'].includes(status)) doomed.push(dir);
    }
    for (const dir of doomed) await fs.rm(dir, { recursive: true, force: true });
  } catch (error) {
    warn('dream cleanup', error);
  }
}

export { listSwitches } from './dream-run.js';

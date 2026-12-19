// Dream engine: the filesystem half of a run.

import fs from 'node:fs/promises';
import path from 'node:path';
import { MemoryStore } from './store.js';
import { withFileLock } from './lock.js';
import { pendingDreamTarget, pendingDreams, RUN_DIR_RE, listSwitches, readRunManifest, validRunId } from './dream-run.js';
import { checkCitations } from './citation.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { projectSessions } from './project-sessions.js';
import { isUserLayerFile, withUserLayer } from './user-layer.js';
import { diffShadow, shadowPathsOf, switchShadow as commitShadow } from './dream-shadow.js';
import { writeSwitchMeta } from './store-publication.js';
import { warn } from './log.js';
import { restoreSwitchFiles, saveUndoMeta } from './store-restore.js';

function timestampName(ms) {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

const DREAM_KEEP = 30;

async function removePendingDraft(paths, pending) {
  if (!validRunId(pending.runId)) return;
  const dir = path.join(paths.dreamsDir, pending.runId, 'pending');
  if (path.resolve(pending.dir) !== path.resolve(dir)) return;
  await fs.rm(dir, { recursive: true, force: true });
}

export class DreamEngine {
  constructor({ runtime } = {}) {
    this.runtime = runtime;
  }

  get effectiveConfig() {
    return this.runtime.config;
  }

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

  // Apply the pending copy.
  async switchShadow({ pctx, reject = [], defer = [], confirm = [], runId = '', batchOnly = false } = {}) {
    if (!pctx?.paths) return { ok: false, error: 'no-project' };
    return withFileLock(pctx.paths.lockFile, async () => {
      await pctx.state?.read?.();
      return this.#switchShadow({ pctx, reject, defer, confirm, runId, batchOnly });
    }, { strict: true, reclaimDeadOwner: true });
  }

  async #switchShadow({ pctx, reject, defer, confirm, runId, batchOnly, discardDeferred = false }) {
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
    const queue = pendingDreams(state.snapshot());
    const merged = (pending.mergedIds ?? []).map(id => queue.find(item => item.runId === id && item.author));
    const config = this.effectiveConfig;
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
        for (const { file, memoryFile } of pending.evidence ?? []) {
          if (memoryFile && together.has(memoryFile)) together.add(file);
        }
        for (const component of pending.groups ?? []) {
          if (component.files.some((file) => together.has(file))) {
            for (const file of component.files) together.add(file);
          }
        }
      } while (together.size !== previousSize);
      return together;
    };
    if (batchOnly) {
      if (!runId || reject.length || defer.length || confirm.length) return { ok: false, error: 'invalid-batch' };
      const eligible = new Set((pending.proofs ?? []).filter(proof =>
        ['receipt', 'duplicate', 'anchors'].includes(proof.batchReason) && proof.highImpact === false
        && !proof.requiresExplicitReview && proof.kind === 'citation' && proof.action !== 'removed')
        .map(item => item.file));
      defer = selected.filter(item => !eligible.has(item.file)).map(item => item.file);
      const held = withLinked(defer);
      if (selected.every(item => held.has(item.file))) return { ok: false, error: 'no-batch-items' };
    }
    const rejected = withLinked(reject);
    const deferred = withLinked(defer);
    for (const file of rejected) deferred.delete(file);
    const passed = selected.filter((item) => !rejected.has(item.file) && !deferred.has(item.file));
    const changedFiles = selected.map((item) => item.file);
    const proofs = new Map((pending.proofs ?? []).map((item) => [item.file, item]));
    const evidence = pending.evidence ?? [];
    const boundEvidence = evidence.filter((item) => item?.verified);
    const deferredFiles = changedFiles.filter((file) => deferred.has(file));
    const kept = discardDeferred ? others : [...others, ...selected.filter(({ file }) => deferred.has(file))];
    const keptNames = new Set(kept.map(({ file }) => file));
    const remaining = kept.length > 0 ? {
      ...pending, files: kept, summary: kept.map(item => item.action + ' ' + item.file).join(', '), groups: (pending.groups ?? []).filter((item) => item.files.some((file) => keptNames.has(file))),
      counts: Object.fromEntries(['added', 'changed', 'removed'].map((action) => [action, kept.filter((item) => item.action === action).length])),
    } : undefined;
    const rejectedFiles = changedFiles.filter((file) => rejected.has(file));
    if (passed.length === 0) {
      const decision = deferredFiles.length > 0 ? 'deferred' : 'rejected';
      await state.settleShadowPending(pending.runId, decision, [], { remaining });
      if (!remaining) await removePendingDraft(paths, pending).catch((error) => warn('remove pending draft', error));
      return { ok: true, discarded: !remaining, decision, rejected: rejectedFiles, deferred: deferredFiles };
    }
    if (merged.some(item => !item)) return { ok: false, error: 'stale-dream' };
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
    if (remaining) {
      // Subsequent decisions compare against the exact pages published by this switch.
      remaining.base = { ...pending.base };
      for (const { file, action } of passed) {
        if (action === 'removed') delete remaining.base[file];
        else remaining.base[file] = proofs.get(file).revision;
      }
    }
    const passedFiles = new Set(passed.map((item) => item.file));
    // A quote taken from another page is a dependency too: editing that page
    // before the switch leaves the approved change without the support the
    // reviewer read it on.
    const dependencies = [
      ...(pending.groups ?? []).filter((component) => component.files.some((file) => passedFiles.has(file)))
        .flatMap((component) => component.dependencies),
      ...passed.map(({ file }) => proofs.get(file).dependsOn).filter(Boolean),
      ...(!pending.groups?.length ? pending.analysisFiles ?? [] : []),
      ...boundEvidence
        .filter((item) => item.source === 'memory' && passedFiles.has(item.file))
        .map((item) => item.memoryFile),
    ];
    // A change may read or quote a shared user note; conflict and citation checks
    // must resolve any `user-layer--` dependency against the user store.
    const usesShared = dependencies.some(isUserLayerFile);
    const userStore = usesShared ? (await this.runtime.userContext?.(pctx))?.store : undefined;
    const readStore = userStore ? withUserLayer(store, userStore) : store;
    const result = await commitShadow({
      store,
      readStore,
      shadowStore,
      paths,
      base: pending.base,
      stamp,
      files: passedFiles,
      sourceHashes: new Map(passed.map(({ file }) => [file, proofs.get(file).sourceHash])),
      revisions: new Map(passed.map(({ file }) => [file, proofs.get(file).revision])),
      dependencies,
      beforePublish: async () => {
        const refs = boundEvidence.filter(({ file, sessionId }) => passedFiles.has(file) && sessionId);
        const noteRefs = boundEvidence.filter(({ file, source }) => passedFiles.has(file) && source === 'memory');
        if (pending.author || merged.length) {
          const flags = await this.runtime.readEvidenceFlags(pctx);
          if ([pending.author, ...(pending.ancestors ?? []), ...(pending.contributors ?? [])].some(id => flags[id]?.isolate || flags[id]?.learn === false)) return [...passedFiles];
        }
        if (!refs.length && !noteRefs.length) return [];
        const freshFlags = await this.runtime.readEvidenceFlags?.(pctx) ?? await state.readSessionFlags?.() ?? {};
        const query = this.runtime.ctx?.get?.('sessionQuery');
        const snapshots = new Map();
        const signal = AbortSignal.timeout(4000);
        const wanted = new Set(refs.map(item => item.sessionId));
        const delegatedIds = new Set(pending.author ? [pending.author] : pending.contributors ?? []);
        const { sessions, readEvents } = refs.length
          ? await projectSessions({ ctx: this.runtime.ctx, config, pctx, signal, wanted, delegatedIds, flags: freshFlags })
          : { sessions: [] };
        const allowed = new Set(sessions.map(item => item.id));
        const invalid = new Set();
        const allowNote = await memorySourcePolicy(this.runtime, pctx, signal);
        for (const { file, memoryFile } of noteRefs) {
          const source = await readStore.readEntry(memoryFile).catch(() => null);
          if (!source || !await allowNote(source)) invalid.add(file);
        }
        for (const { file, sessionId, seq, quote, role, receiptHash } of refs) {
          const flags = freshFlags[sessionId];
          if (flags?.isolate || flags?.learn === false) {
            invalid.add(file);
            continue;
          }
          if (!allowed.has(sessionId) || typeof query?.readSession !== 'function') {
            invalid.add(file);
            continue;
          }
          if (!snapshots.has(sessionId)) snapshots.set(sessionId, readEvents(sessionId)
            .then((events) => new Map((events ?? []).map((event) => [event.seq, event]))).catch(() => new Map()));
          const events = await snapshots.get(sessionId);
          const verified = await checkCitations([{ session_id: sessionId, seq, quote }], { session: () => events, requireToolOrigin: () => true });
          if (verified.evidence[0]?.role !== role || (receiptHash && verified.evidence[0]?.receiptHash !== receiptHash)) invalid.add(file);
        }
        const finalFlags = await this.runtime.readEvidenceFlags?.(pctx) ?? await state.readSessionFlags?.() ?? {};
        for (const { file, sessionId } of refs) {
          if (finalFlags[sessionId]?.isolate || finalFlags[sessionId]?.learn === false) invalid.add(file);
        }
        return [...invalid];
      },
      recordSwitch: async ({ backupDir, counts, switchReceipt }) => {
        const publish = async () => {
          await writeSwitchMeta(store, paths, {
            stamp, backupDir, counts, files: passed, summary: group || passed.length !== allChanges.length ? passed.map(({ file }) => file).join(', ') : pending.summary,
            sessions: [...new Set(boundEvidence.filter(item => passedFiles.has(item.file)).map(item => item.sessionId).filter(Boolean))], runId: pending.runId, confirmedWithoutSource,
            ...(group ? { proposalId: group.id } : {}),
            evidence: evidence.filter((item) => passedFiles.has(item.file)),
          });
          // Settlement is the last step under the write transaction. A failed
          // state write must restore the same pages and index as a failed copy.
          const liveNotes = await Promise.all(passed.map(({ file }) => store.readEntry(file, 'project').catch(() => null)));
          const sessionIds = [...new Set([
            ...boundEvidence.filter(({ file }) => passedFiles.has(file)).map(({ sessionId }) => sessionId),
            ...liveNotes.flatMap((note) => [
              note?.frontmatter?.source_session,
              ...(note?.frontmatter?.evidence_sessions ?? []),
            ]),
          ].filter(Boolean))];
          const flags = await this.runtime.readEvidenceFlags?.(pctx) ?? {};
          if (sessionIds.some((id) => flags[id]?.isolate || flags[id]?.learn === false)) {
            throw new Error('A cited source was withdrawn during publication');
          }
          await state.settleShadowPending(pending.runId,
            rejectedFiles.length > 0 || deferredFiles.length > 0 ? 'partially-applied' : 'applied',
            [], { appliedFiles: passedFiles, remaining, groupOnly: Boolean(group), switchReceipt });
        };
        return publish();
      },
    });
    if (result.ok !== true) {
      return result;
    }
    // The copy is settled into live memory; the backup under `.dreams/` stays.
    if (!remaining) await removePendingDraft(paths, pending).catch((error) => warn('remove pending draft', error));
    if (!remaining) for (const source of merged) {
      await removePendingDraft(paths, source).catch(error => warn('remove merged proposal', error));
    }
    await pruneDreams(paths);
    return { ok: true, backupDir: result.backupDir, counts: result.counts, rejected: rejectedFiles, deferred: deferredFiles, confirmedWithoutSource };
  }

  // Defer the pending copy without consuming its evidence or rejecting its facts.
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
    await pctx.state.settleShadowPending(pending.runId, 'deferred');
    await removePendingDraft(paths, pending).catch((error) => warn('remove pending draft', error));
    return { ok: true, discarded: true, decision: 'deferred' };
  }

  // Undo the last switch: restore the notes the switch rewrote, move the ones it created to the trash, and leave every other note alone.
  async undoLastDream({ pctx } = {}) {
    if (!pctx?.store || !pctx?.paths) return { ok: false, error: 'no-project' };
    return withFileLock(pctx.paths.lockFile,
      () => pctx.store.withWriteTransaction(() => this.#undoLastDream(pctx)), { strict: true, reclaimDeadOwner: true });
  }

  async #undoLastDream(pctx) {
    const store = pctx?.store;
    const paths = pctx?.paths;
    const state = pctx?.state;
    if (!store || !paths || !state) return { ok: false, error: 'no-project' };
    const switches = await listSwitches(paths);
    const meta = switches.find((item) => item.undone !== true);
    if (!meta) return { ok: false, error: 'no-undoable-batch' };
    const result = await restoreSwitchFiles(store, meta);
    if (!result.ok) return result;
    const { restored, trashed, backupDir, removing } = result;
    await state.read?.();
    const otherApplied = switches.some((item) => item !== meta && !item.undone && item.runId === meta.runId);
    const stillPending = pendingDreams(state.snapshot()).some((item) => item.runId === meta.runId);
    await state.restoreDreamProcessed(Array.isArray(meta.sessions) ? meta.sessions : [], {
      runId: otherApplied || stillPending ? undefined : meta.runId, ranges: meta.readRanges,
      pendingRunId: stillPending && !otherApplied ? meta.runId : undefined,
    });
    await saveUndoMeta(store, meta, { undoRemoving: [...removing], undone: true, undoneAt: Date.now() });
    const batch = path.basename(path.dirname(backupDir));
    await store
      .writeChangelog(
        [
          '',
          `## ${new Date().toISOString()} undo of ${batch}`,
          `- restored: ${restored.length === 0 ? 'nothing' : restored.join(', ')}`,
          `- trashed: ${trashed.length === 0 ? 'nothing' : trashed.join(', ')}`,
        ].join('\n'),
      )
      .catch((error) => warn('undo changelog', error));
    return { ok: true, batch, restored, trashed, backupDir };
  }
}

// Keep the newest `DREAM_KEEP` switch batches and the newest `DREAM_KEEP` run folders under `.dreams/`.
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

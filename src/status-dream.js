import { configureSchedule, scheduleStatus } from './dream-schedule.js';
import { listSwitches, pendingDreamTarget, withdrawnDraft } from './dream-run.js';
function bodyLineChanges(before, after) {
  const lines = value => String(value ?? '').replace(/\r\n?/g, '\n').split('\n');
  const oldLines = lines(before);
  const newLines = lines(after);
  const unmatched = (source, target) => {
    const remaining = new Map();
    for (const text of target) remaining.set(text, (remaining.get(text) ?? 0) + 1);
    return source.flatMap((text, index) => {
      const count = remaining.get(text) ?? 0;
      if (count > 0) { remaining.set(text, count - 1); return []; }
      return text.trim() ? [{ line: index + 1, text }] : [];
    });
  };
  return { addedLines: unmatched(newLines, oldLines), removedLines: unmatched(oldLines, newLines) };
}
import { shadowConflicts, shadowPathsOf, withDraftOrigins } from './dream-shadow.js';
import { mergeIndexText } from './store-publication.js';
import { MemoryStore } from './store.js';
import { memoryHash } from './memory-version.js';
import { coded, evidenceForFile, lossless, requireStore } from './status-common.js';

async function indexPreview(store, copy, pending, group) {
  const files = new Set(group?.files ?? pending.files.map(item => item.file));
  const [live, draft] = await Promise.all([store.indexText('project'), copy.indexText('project')]);
  if (pending.base && (await shadowConflicts({ store, base: pending.base, files })).length) {
    throw coded('stale-dream', 'A live note changed. Refresh the Memory page.');
  }
  // Consent only covers the reviewed files. Other index lines can contain withdrawn facts.
  const before = mergeIndexText('', live, files).replace(/^\n/u, '');
  // Old desktop drafts may have a plain index without links or a baseline.
  const after = !pending.base && !draft.includes('](') ? draft : mergeIndexText(before, draft, files).replace(/^\n/u, '');
  return [before, after];
}

export function createDreamService(rt) {
  async function dreamDiff(pctx, runId, file) {
    const store = requireStore(pctx);
    await pctx.state.read?.();
    const target = runId && pendingDreamTarget(pctx.state.snapshot(), runId);
    if (!target) {
      throw coded('stale-dream', 'The pending Dream changed. Refresh the Memory page.');
    }
    const { batch: pending, group } = target;
    const change = pending.files?.find((item) => item.file === file);
    if (file !== 'MEMORY.md' && (!change || (group && !group.files.includes(file)))) {
      throw coded('no-file', 'This file is not part of the pending Dream.');
    }
    const copy = new MemoryStore({ paths: shadowPathsOf(pctx.paths, pending.dir), getConfig: () => rt.config });
    const raw = async (from) => (await from.readEntry(file, 'project')).raw;
    const [before, after] = file === 'MEMORY.md'
      ? await indexPreview(store, copy, pending, group)
      : await Promise.all([change.action === 'added' ? '' : raw(store).catch((error) => {
        if (error?.code !== 'NOT_FOUND') throw error;
        return '';
      }), change.action === 'removed' ? '' : raw(copy)]);
    if (change && change.action !== 'added' && pending.base && pending.base[file] !== memoryHash(before)) {
      throw coded('stale-dream', 'A live note changed. Refresh the Memory page.');
    }
    const proof = (pending.proofs ?? []).find((item) => item.file === file);
    if (proof && change?.action !== 'removed' && file !== 'MEMORY.md' && proof?.revision !== memoryHash(after)) {
      throw coded('stale-dream', 'The reviewed draft changed. Refresh the Memory page.');
    }
    await pctx.state.read?.();
    if (!pendingDreamTarget(pctx.state.snapshot(), runId)) {
      throw coded('stale-dream', 'The pending Dream changed. Refresh the Memory page.');
    }
    const scope = file === 'MEMORY.md' ? undefined : file;
    const reviewed = await withDraftOrigins(pending, rt, pctx);
    if (withdrawnDraft(reviewed, scope, null) && withdrawnDraft(reviewed, scope, await rt.readEvidenceFlags?.(pctx))) {
      throw coded('source-withdrawn', 'A source for this draft is no longer available.');
    }
    return {
      before,
      after,
      ...(pending.rationales?.[file] ? { rationale: pending.rationales[file] } : {}),
      evidence: evidenceForFile(pending.evidence, file),
      unsupportedClaims: proof?.unsupportedClaims ?? [],
      heldClaims: proof?.heldClaims ?? [],
      claimReviews: proof?.claimReviews ?? [],
      highImpact: proof?.highImpact === true,
      impactKinds: proof?.impactKinds ?? [],
      ...(proof?.constraintWarnings?.length ? { constraintWarnings: proof.constraintWarnings } : {}),
      ...bodyLineChanges(before, after),
    };
  }

  // Dream switches (newest first).
  async function dreamHistory(pctx) {
    const switches = await listSwitches(pctx.paths);
    const target = switches.find((meta) => meta.undone !== true);
    const items = switches.map((meta) => {
      const allFiles = Array.isArray(meta.files) ? meta.files : [];
      return {
        ts: meta.batch,
        appliedAt: Number(meta.appliedAt) || 0,
        summary: typeof meta.summary === 'string' ? meta.summary : '',
        files: allFiles,
        ops: allFiles.length,
        undoable: meta === target,
        undone: meta.undone === true,
      };
    });
    return { ok: true, items };
  }

  async function dream(pctx, options = {}) {
    const action = String(options.action ?? 'start').toLowerCase();
    const agent = options.agent ?? pctx?.agent;
    const runId = String(options.runId ?? '');
    const launch = {
      agent,
      sessionId: options.sessionId,
      force: true,
      sourceSession: options.sourceSession,
      reason: options.reason || '',
      focus: typeof options.focus === 'string' ? options.focus : '',
      noSessions: options.noSessions === true,
    };
    const launched = ({ done, ...info }) => ({ ok: true, result: lossless(info) });
    switch (action) {
      case 'schedule': {
        if (typeof options.hours !== 'string' || !options.hours) throw coded('invalid-kind', 'Supply an hourly interval, on, or off.');
        await configureSchedule(rt, pctx, agent, options.hours, { minSessions: options.minSessions });
        return { ok: true, result: { ok: true, schedule: await scheduleStatus(rt, pctx) } };
      }
      case 'merge':
        if (!runId) throw coded('invalid-id', 'Select a proposal to merge.');
        return launched(await rt.startDream(pctx, { agent, sessionId: options.sessionId, mergeId: runId, noSessions: true }));
      case 'start':
      case 'run': {
        const started = await rt.startDream(pctx, launch);
        if (action === 'run' && started.done) return { ok: true, result: lossless(await started.done) };
        return launched(started);
      }
      case 'status':
        return { ok: true, result: lossless(await rt.dreamRun(pctx, runId)) };
      case 'cancel':
        return { ok: true, result: lossless(await rt.cancelDreamRun(pctx, runId)) };
      case 'batch':
      case 'switch': {
        const files = (value) => (Array.isArray(value) ? value.filter((file) => typeof file === 'string') : []);
        const reject = files(options.reject);
        const result = await rt.switchDream({ pctx, agent, batchOnly: action === 'batch', reject, defer: files(options.defer), confirm: files(options.confirm), runId });
        return { ok: true, result: lossless(result) };
      }
      case 'discard':
        return { ok: true, result: lossless(await rt.discardDream({ pctx, agent, runId })) };
      case 'undo': {
        // A correction made before the latest adoption must not swallow that undo.
        const latest = (await listSwitches(pctx.paths)).find(item => !item.undone);
        const correction = await pctx.state?.takeUserCorrection?.(latest?.appliedAt ?? -1);
        if (correction) {
          const restored = [];
          for (const { file, hash, history } of correction.files) {
            if (await pctx.store.restoreFromHistory(file, { expectedHash: hash, history }).catch(() => false)) restored.push(file);
          }
          if (restored.length) await rt.invalidateMemory(pctx, 'correction-undo');
          return { ok: true, result: { ok: restored.length > 0, correction: restored, ...(restored.length === 0 ? { error: 'correction-changed-since' } : {}) } };
        }
        const result = await rt.undoLastDream(pctx, { agent });
        return { ok: true, result: lossless(result) };
      }
      default:
        throw coded('unknown-action', `unknown dream action: ${action}`);
    }
  }

  return { dream, dreamHistory, dreamDiff };
}

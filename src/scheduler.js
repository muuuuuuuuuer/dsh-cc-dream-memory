/**
 * Turns durable session events into automatic extraction and Dream work.
 * The Dream launcher owns readiness and execution.
 */
import { runAutoExtract } from './auto-extract.js';
import { isDirectMemoryEvent, dreamTopicSignals, selectDreamTopic } from './dream-topics.js';
import { projectSessions } from './project-sessions.js';
import { isInjectedEvent } from './citation.js';
import { indexToolEvidence } from './tool-evidence.js';
import { dreamReadiness } from './readiness.js';
import { buildFocus } from './dream-focus.js';
import { clearRunCheckpoint, listRunManifests } from './dream-run.js';
import { isDelegated } from './session-kind.js';
import { pendingDreams, pendingDreamSessions } from './dream-proposals.js';
import { IMMEDIATE_DREAM, latestDreamTrigger } from './dream-trigger.js';
import { collectTurnOutcomes, isRecallCorrection, readExposure } from './recall-events.js';
import { verifyFailedBefore, visibleFeedback } from './recall-outcomes.js';
import { warn } from './log.js';

// runAutoExtract results that are not failures: nothing to read, nothing durable, or extraction off.
const BENIGN_EXTRACT_REASONS = new Set([
  'disabled', 'learn-off', 'no-session-query', 'no-new-events', 'empty-transcript',
  'external-tools', 'no-user-material', 'no-model', 'no-tools', 'no-writes', 'dream-pending',
]);
const EXTRACT_BACKOFF_BASE_MS = 60_000;
const EXTRACT_BACKOFF_MAX_MS = 3_600_000;
const EXTRACT_TIMED_RETRIES = 4;

export function registerScheduler(ctx, runtime) {
  const cleanups = [];
  const projectQueues = new Map();
  const runningDreams = new Set();
  const queuedDreamChecks = new Map();
  const direct = new Set();
  const idle = new Map();
  const topicCache = new Map();
  const focusInputs = new Map();
  const activity = new Map();
  const observed = new Map();
  const memoryReads = new Set();
  const lastImmediateAt = new Map();
  const extractBackoff = new Map();
  /** One retry timer per session, set when a failure starts a backoff. */
  const backoffTimers = new Map();
  let disposed = false;

  const onSessionEvent = (session, event) => {
    if (disposed) return;
    if (!event || !['tool/call', 'tool/result', 'turn/end', 'user/message'].includes(event.type) || isDelegated(session) || isInjectedEvent(event)) return;
    const sessionId = typeof session?.id === 'string' ? session.id : event?.data?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') return;
    if (event.type === 'tool/call') {
      if (event.data?.name === 'memory_read') memoryReads.add(sessionId);
      if (memoryReads.size > 1024) memoryReads.delete(memoryReads.values().next().value);
      return;
    }
    if (event.type === 'tool/result' || event.type === 'user/message') {
      // Index turns for search independently of whether any fact is saved.
      if (Number.isSafeInteger(event.seq)) {
        observed.set(sessionId, event.seq);
        if (observed.size > 1024) observed.delete(observed.keys().next().value);
      }
      if (event.type === 'tool/result') return;
    }
    clearTimeout(idle.get(sessionId));
    idle.delete(sessionId);
    activity.delete(sessionId);
    if (event.type === 'user/message') {
      if (runtime.config.autoExtract && isDirectMemoryEvent(event)) {
        direct.add(sessionId);
        if (direct.size > 1024) direct.delete(direct.values().next().value);
      }
      if (Number.isSafeInteger(event.seq) && isRecallCorrection(event)) {
        const cwd = session?.header?.cwd;
        runtime.track(runtime.forSessionId(sessionId, cwd).then((projectContext) => {
          if (!projectContext) return;
          const exposures = runtime.recallFeedback?.(sessionId, projectContext);
          if (!exposures?.length) return;
          return queueProject(projectContext, () => recordFeedback(projectContext, sessionId, event.seq, exposures, event));
        }).catch((error) => warn('recall outcome ledger', error)));
      }
      return;
    }
    const turnEvent = Symbol();
    if (runtime.config.autoExtract && runtime.config.autoExtractIdleMs > 0) activity.set(sessionId, turnEvent);
    const cwd = session?.header?.cwd;
    const at = Number(event?.time) || Date.now();
    const urgent = direct.delete(sessionId);
    const throughSeq = Number.isSafeInteger(event.seq) ? event.seq : Infinity;
    const hasObservations = observed.has(sessionId) && observed.get(sessionId) <= throughSeq;
    if (hasObservations) observed.delete(sessionId);
    const hasReads = memoryReads.delete(sessionId);
    runtime.track(handleTurnEnd(sessionId, cwd, at, session, { urgent, throughSeq, turnEvent, hasObservations, hasReads }).catch((error) => warn('turn-end handling', error)));
  };

  function queueProject(projectContext, job) {
    const key = projectContext.paths.projectDir;
    const previous = projectQueues.get(key) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => { if (!disposed) return job(); });
    projectQueues.set(key, work);
    return work.finally(() => {
      if (projectQueues.get(key) === work) projectQueues.delete(key);
    });
  }

  async function handleTurnEnd(sessionId, cwd, at, session, options) {
    const projectContext = await runtime.forSessionId(sessionId, cwd);
    if (!projectContext) return;
    return queueProject(projectContext, async () => {
      await projectContext.state.read?.();
      if (projectContext.state.flagsOf(sessionId).learn === false) {
        if (activity.get(sessionId) === options.turnEvent) activity.delete(sessionId);
        return;
      }
      await projectContext.state.ensureSession(sessionId, at);
      if (options.hasObservations && runtime.config.enabled !== false && runtime.config.autoMemoryEnabled !== false) {
        await indexToolEvidence({ ctx, pctx: projectContext, sessionId, throughSeq: options.throughSeq })
          .catch((error) => warn('tool observation index', error));
      }
      await recordFeedback(projectContext, sessionId, options.throughSeq, runtime.recallFeedback?.(sessionId, projectContext), undefined, options.hasReads);
      await maybeAutoExtract(projectContext, sessionId, at, session, options);
      await maybeAutoDream(projectContext, sessionId, options.throughSeq);
    });
  }

  async function recordFeedback(projectContext, sessionId, throughSeq, exposures, correction, hasReads = false) {
    if ((!hasReads && !exposures?.length) || !Number.isSafeInteger(throughSeq)) return;
    await projectContext.state?.read?.().catch(() => {});
    const flags = runtime.sessionFlags?.(projectContext, sessionId) ?? projectContext.state.flagsOf(sessionId);
    if (flags.learn === false || flags.isolate === true || runtime.config.enabled === false || runtime.config.autoMemoryEnabled === false) return;
    const sessionQuery = ctx.get?.('sessionQuery');
    if (typeof sessionQuery?.readSession !== 'function') return;
    try {
      const log = await sessionQuery.readSession(sessionId);
      const events = (Array.isArray(log?.events) ? log.events : [])
        .filter((ev) => Number.isSafeInteger(ev?.seq) && ev.seq <= throughSeq)
        .sort((a, b) => a.seq - b.seq);
      if (hasReads) {
        const read = readExposure(events);
        if (read) {
          runtime.rememberRecallFeedback(sessionId, read.key, { opening: read.opening }, projectContext);
          exposures = runtime.recallFeedback(sessionId, projectContext);
        }
      }
      const signals = collectTurnOutcomes(events, exposures ?? [], correction);
      if (!signals.length) return;
      const rows = visibleFeedback(projectContext.state.snapshot()).recallOutcomes;
      const revisions = new Map();
      const batch = [];
      for (const item of signals) {
        if (!revisions.has(item.file)) {
          const entry = await projectContext.store.readEntry(item.file).catch(() => null);
          revisions.set(item.file, entry?.revision);
        }
        const revision = revisions.get(item.file);
        if (!revision) continue;
        const now = Number(events.find(({ seq }) => seq === item.seq)?.time) || Date.now();
        const receipt = JSON.stringify([sessionId, item.receipt]);
        const base = { file: item.file, now, revision, observedRevision: item.revision, environment: item.environment,
          evidence: { sessionId, seq: item.seq } };
        batch.push({ ...base, kind: item.kind, receipt, record: item.record,
          afterFailure: item.kind === 'followed' && (item.afterFailure || verifyFailedBefore(rows?.[item.file], item.verifyCommand, revision, item.environment)) });
        if (item.recovered) batch.push({ ...base, kind: 'recovered', receipt: receipt + ':recovered' });
      }
      await projectContext.state.recordRecallOutcomes(batch);
    } catch (error) {
      warn('recall outcome ledger', error);
    }
  }

  function observeDream(projectContext, run) {
    if (!run.started) return;
    const key = projectContext.paths.projectDir;
    runningDreams.add(key);
    runtime.track(Promise.resolve(run.done).then(async (outcome) => {
      if (outcome?.skipped) await projectContext.state.markSkipped(outcome.skipReason);
      if (!outcome?.ready) await projectContext.state.noteScan();
    }).catch((error) => warn('auto dream', error)).finally(() => {
      runningDreams.delete(key);
      const queued = queuedDreamChecks.get(key) ?? [];
      queuedDreamChecks.delete(key);
      if (!disposed) {
        for (const { sessionId, throughSeq } of queued) {
          runtime.track(queueProject(projectContext, () => maybeAutoDream(projectContext, sessionId, throughSeq)));
        }
      }
    }));
  }

  async function maybeAutoDream(projectContext, sessionId, throughSeq = Infinity) {
    const key = projectContext.paths.projectDir;
    if (runningDreams.has(key)) {
      const waiting = queuedDreamChecks.get(key) ?? [];
      queuedDreamChecks.set(key, [...waiting.filter((item) => item.sessionId !== sessionId), { sessionId, throughSeq }].slice(-32));
      return;
    }
    await projectContext.state?.dropStaleShadowPending?.();
    const readiness = dreamReadiness(projectContext, { config: runtime.config });
    if (disposed || readiness.reasons.some(({ code }) => !['min-sessions', 'min-hours', 'throttle'].includes(code))) return;
    const dialogueReady = readiness.gates.minSessions.ok;
    const scanReady = readiness.gates.throttleMs === 0;
    const query = ctx.get?.('sessionQuery');
    const canReviewDialogue = typeof query?.readSession === 'function' && typeof query?.filterSessions === 'function';
    const [latest] = scanReady ? await listRunManifests(projectContext.paths, 1) : [];
    if (latest?.checkpoint && latest.manifest.trigger === 'auto') {
      // A user-stopped automatic run whose cooldown has already expired must not
      // deadlock future automatic Dreams: discard the stale checkpoint and start fresh.
      if (latest.manifest.error === 'subagent-aborted') {
        await clearRunCheckpoint(latest.dir).catch((error) => warn('clear aborted auto checkpoint', error));
      } else {
        const resumed = await runtime.startDream(projectContext, {
          runId: latest.runId, resume: true, trigger: 'auto', sessionId,
        });
        if (resumed.started) await projectContext.state.noteScan();
        observeDream(projectContext, resumed);
        return;
      }
    }
    const snapshot = projectContext.state.snapshot();
    const deferred = new Set(snapshot.dreamDeferredSessions.map(({ id }) => id));
    const awaiting = pendingDreamSessions(snapshot);
    const ids = snapshot.sessionsSince.map(({ id }) => id)
      .filter((id) => !deferred.has(id) && !awaiting.has(id) && projectContext.state.flagsOf(id).learn !== false);
    let turnEvents = null;
    let afterTrigger = -1;
    if (canReviewDialogue && ids.includes(sessionId)) {
      afterTrigger = snapshot.dreamProcessedSessions.find(({ id }) => id === sessionId)?.seq ?? -1;
      if (throughSeq > afterTrigger) {
        try {
          const events = (await query.readSession(sessionId))?.events;
          if (Array.isArray(events)) turnEvents = events.filter(({ seq }) => seq <= throughSeq);
        } catch (error) {
          warn('read immediate Dream signals', error);
        }
      }
    }
    const inputs = JSON.stringify([snapshot.wikiCorrections, snapshot.correctionVersions, snapshot.recallSourceChecks,
      snapshot.correctionQueue, Object.entries(snapshot.recallOutcomes ?? {}).filter(([, row]) => row.evidence || row.observations?.length)
        .map(([file, row]) => [file, row.revision, row.evidence, row.observations, row.verifiedReviewed]),
      pendingDreams(snapshot).map((batch) => [batch.runId, batch.files?.map(({ file }) => file)])]);
    let focus = null;
    if (scanReady || focusInputs.get(key) !== inputs) {
      focusInputs.set(key, inputs);
      await projectContext.state.noteScan();
      focus = await buildFocus(projectContext, { onUse: true, runtime });
    }
    const correctionPrefix = sessionId + ':';
    const settledCorrections = new Set(snapshot.settledCorrections.filter(({ id }) => id.startsWith(correctionPrefix))
      .map(({ id }) => Number(id.slice(correctionPrefix.length).split(':', 1)[0])));
    const immediateSignal = turnEvents !== null && latestDreamTrigger(turnEvents, afterTrigger, settledCorrections) >= 0;
    const immediateCooldownMs = Math.max(0, Math.min(Number(runtime.config.scanThrottleMs) || 300_000, 300_000));
    const immediateCooledDown = (Date.now() - (lastImmediateAt.get(key) ?? 0)) >= immediateCooldownMs;
    const immediate = immediateSignal && immediateCooledDown;
    if (!immediate && focus && (focus.bypassMinSessions || (dialogueReady && readiness.gates.minHours.ok && focus.files.length > 0))) {
      const correctionSessions = canReviewDialogue
        ? focus.correctionSessions.filter((id) => !awaiting.has(id)).slice(0, runtime.config.dreamMaxSessions) : [];
      const run = await runtime.startDream(projectContext, {
        trigger: 'auto', reason: 'targeted-maintenance', focus: focus.text, maintenance: focus.maintenance,
        noSessions: correctionSessions.length === 0, reviewSessionIds: correctionSessions, sessionId,
      });
      observeDream(projectContext, run);
      return;
    }
    if ((!immediate && !readiness.gates.minHours.ok) || !canReviewDialogue || ids.length === 0) return;
    const config = runtime.config;
    const preferred = [sessionId, ...ids.slice().reverse().filter((id) => id !== sessionId)].filter((id) => ids.includes(id)).slice(0, 16);
    const backlog = preferred.filter((id) => snapshot.extractIncomplete?.[id] > (snapshot.dreamProcessedSessions.find((item) => item.id === id)?.seq ?? -1)
      || (snapshot.correctionQueue ?? []).some((item) => item.sessionId === id));
    let topic = null;
    const previous = snapshot.dreamProcessedSessions.filter(({ id, partial }) => !partial && !ids.includes(id) && !deferred.has(id)
      && projectContext.state.flagsOf(id).learn !== false).sort((a, b) => b.at - a.at).slice(0, 8);
    const recent = new Set(preferred);
    if (preferred.length + previous.length >= 2) {
      const { sessions } = await projectSessions({ ctx, pctx: projectContext, config, wanted: new Set([...preferred, ...previous.map(({ id }) => id)]) });
      const candidates = await Promise.all(sessions.map(async ({ id }) => {
        const lookback = !recent.has(id);
        const after = snapshot.dreamProcessedSessions.find((item) => item.id === id)?.seq ?? -1;
        const dismissals = snapshot.recallDismissals?.[id] ?? [];
        const key = JSON.stringify([projectContext.paths.projectDir, id]);
        const activity = snapshot.sessionsSince.find((item) => item.id === id);
        const revision = JSON.stringify([activity?.turns, activity?.lastActivityAt, after, dismissals, lookback, id === sessionId ? throughSeq : null]);
        const cached = topicCache.get(key);
        if (cached?.revision === revision) return { id, lookback, keys: cached.keys };
        try {
          const events = id === sessionId && turnEvents ? turnEvents : (await query.readSession(id))?.events;
          const keys = dreamTopicSignals(events, dismissals, after, { lookback });
          topicCache.set(key, { revision, keys });
          if (topicCache.size > 128) topicCache.delete(topicCache.keys().next().value);
          return { id, lookback, keys };
        } catch {
          return { id, lookback, keys: new Map() };
        }
      }));
      topic = selectDreamTopic(candidates, config.dreamMaxSessions, { anchorSessionId: immediate ? sessionId : undefined });
    }
    // minSessions=1 remains the explicit opt-in to ordinary per-session review.
    const single = !immediate && !topic && backlog.length === 0 && scanReady && config.minSessions === 1
      ? (await projectSessions({ ctx, pctx: projectContext, config, wanted: new Set(preferred) })).sessions.map(({ id }) => id)
      : [];
    const reviewSessionIds = topic?.ids ?? (immediate ? [sessionId] : (backlog.length ? backlog : single).slice(0, config.dreamMaxSessions));
    if (reviewSessionIds.length === 0) {
      const reason = config.minSessions === 1 ? 'no-focus' : 'no-recurring-topic';
      if (dialogueReady && (scanReady || snapshot.lastDreamSkipReason !== reason)) await projectContext.state.markSkipped(reason);
      return;
    }
    const reason = immediate ? IMMEDIATE_DREAM : topic?.verified ? 'verified-workflow' : topic ? 'recurring-topic'
      : backlog.length ? 'extraction-backlog' : 'single-session-review';
    const eventFocus = `Start with the explicit user correction or observed recovery in session ${JSON.stringify(sessionId)}. Search related sessions if needed to establish the scope, previous behavior, and verification. Continue with the ordinary Dream review.`;
    const run = await runtime.startDream(projectContext, {
      trigger: 'auto', reason, focus: immediate ? [eventFocus, topic?.focus].filter(Boolean).join('\n\n')
        : topic?.focus ?? (backlog.length ? 'Check the listed sessions for durable facts missed when extraction hit its write limit.' : ''),
      reviewSessionIds, noSessions: false, sessionId, ...(immediate ? { sessionThroughSeq: throughSeq } : {}),
    });
    if (immediate && run?.started) lastImmediateAt.set(key, Date.now());
    observeDream(projectContext, run);
  }

  /**
   * Track failed extraction windows. A failure starts a backoff; `retry` lets
   * the scheduler run the window once more when the backoff ends, so a
   * conversation that stopped during the backoff is not left unextracted
   * until its next turn.
   */
  function noteExtractOutcome(sessionId, ok, retry) {
    clearTimeout(backoffTimers.get(sessionId));
    backoffTimers.delete(sessionId);
    if (ok) {
      extractBackoff.delete(sessionId);
      return;
    }
    const failures = (extractBackoff.get(sessionId)?.failures ?? 0) + 1;
    extractBackoff.delete(sessionId);
    const entry = {
      failures, throughSeq: retry?.throughSeq,
      until: Date.now() + Math.min((retry?.delayMs ?? EXTRACT_BACKOFF_BASE_MS) * 2 ** (failures - 1), EXTRACT_BACKOFF_MAX_MS),
    };
    extractBackoff.set(sessionId, entry);
    if (extractBackoff.size > 1024) extractBackoff.delete(extractBackoff.keys().next().value);
    // A few timed retries (1, 2, 4, 8 min); a window that keeps failing waits for the next turn.
    if (!retry || disposed || failures > EXTRACT_TIMED_RETRIES) return;
    // Still the current backoff when it fires: any later extraction (success or
    // another failure) replaced the entry and owns its own retry.
    const current = () => !disposed && extractBackoff.get(sessionId) === entry;
    const timer = setTimeout(() => {
      if (backoffTimers.get(sessionId) !== timer) return;
      backoffTimers.delete(sessionId);
      if (!current()) return;
      runtime.track(queueProject(retry.projectContext, async () => {
        if (!current()) return;
        await retry.projectContext.state?.read?.().catch(() => {});
        await maybeAutoExtract(retry.projectContext, sessionId, retry.at, retry.session, { throughSeq: retry.throughSeq, idlePass: true });
      }).catch((error) => warn('extract retry', error)));
    }, Math.max(0, entry.until - Date.now()) + 50);
    timer.unref?.();
    backoffTimers.set(sessionId, timer);
  }

  // A different host can settle the shadow. Poll only the queue, with one
  // unref'ed timer per waiting session. No retry budget or model calls.
  function waitForReview(sessionId, retry) {
    if (disposed) return;
    const { projectContext, at, session, throughSeq } = retry;
    const timer = setTimeout(() => {
      runtime.track(queueProject(projectContext, async () => {
        if (backoffTimers.get(sessionId) !== timer) return;
        backoffTimers.delete(sessionId);
        if (await projectContext.state.hasPendingDreamEdit(sessionId)) return waitForReview(sessionId, retry);
        await maybeAutoExtract(projectContext, sessionId, at, session, { throughSeq, idlePass: true });
      }).catch(error => warn('deferred extraction', error)));
    }, 5000);
    timer.unref?.();
    backoffTimers.set(sessionId, timer);
  }

  function maybeAutoExtract(projectContext, sessionId, at, session, { urgent = false, throughSeq, idlePass = false, turnEvent } = {}) {
    const config = runtime.config;
    if (config.enabled === false || !config.autoMemoryEnabled || !config.autoExtract || disposed
      || projectContext.state.flagsOf(sessionId).learn === false) {
      if (turnEvent && activity.get(sessionId) === turnEvent) activity.delete(sessionId);
      return;
    }
    if (!idlePass) {
      const turn = runtime.noteTurnEnd(sessionId, at);
      if (!urgent && turn.turnsSinceExtract < config.autoExtractEveryTurns) {
        if (config.autoExtractIdleMs > 0 && activity.get(sessionId) === turnEvent) {
          const timer = setTimeout(() => {
            if (idle.get(sessionId) !== timer) return;
            idle.delete(sessionId);
            runtime.track(queueProject(projectContext, async () => {
              if (activity.get(sessionId) !== turnEvent) return;
              activity.delete(sessionId);
              await projectContext.state?.read?.().catch(() => {});
              await maybeAutoExtract(projectContext, sessionId, at, session, { throughSeq, idlePass: true });
              await maybeAutoDream(projectContext, sessionId, throughSeq);
            }));
          }, config.autoExtractIdleMs);
          timer.unref?.();
          idle.set(sessionId, timer);
        }
        return;
      }
    }
    if (turnEvent && activity.get(sessionId) === turnEvent) activity.delete(sessionId);
    // Failed windows are retried with a growing delay; explicit requests skip it.
    const prior = extractBackoff.get(sessionId);
    if (prior && prior.until <= Date.now() && (prior.throughSeq !== throughSeq || !backoffTimers.has(sessionId) && !idlePass)) {
      noteExtractOutcome(sessionId, true);
    } else if (!urgent && prior?.until > Date.now()) return;
    runtime.resetExtractTurns?.(sessionId);
    const state = projectContext.state;
    const retry = { projectContext, at, session, throughSeq };
    const work = runAutoExtract({
      ctx: runtime.ctx,
      runtime,
      pctx: projectContext,
      sessionId,
      agent: session ?? projectContext.agent ?? { id: sessionId },
      trigger: urgent ? 'explicit' : idlePass ? 'idle' : 'auto',
      throughSeq,
      signal: runtime.disposeSignal,
    })
      .then(async (result) => {
        const capped = result?.ok === true && result.incomplete;
        // One unattended retry for a stalled window. Keep its cursor pending for
        // the next turn or Dream. Transient transport failures retain full backoff.
        const stalled = !result?.written && !result?.extraction?.explicitOpen
          && ['max-turns', 'stalled', 'write-incomplete'].includes(result?.reason);
        const schedule = stalled && extractBackoff.has(sessionId) ? null : retry;
        noteExtractOutcome(sessionId, (result?.ok === true && !capped) || BENIGN_EXTRACT_REASONS.has(result?.reason),
          capped ? { ...retry, delayMs: config.autoExtractIdleMs || EXTRACT_BACKOFF_BASE_MS } : schedule);
        if (result?.reason === 'dream-pending') {
          waitForReview(sessionId, retry);
          return;
        }
        await state.markExtractResult({
          ok: result?.ok === true,
          reason: result?.ok === true ? (result.incomplete ? 'write-limit' : String(result.mode ?? 'ok')) : String(result?.reason ?? 'failed'),
          written: result?.written,
          extraction: result?.extraction,
          incomplete: result?.incomplete === true || (result?.ok === false && result?.written > 0),
        });
      })
      .catch(async (error) => {
        noteExtractOutcome(sessionId, false, retry);
        warn('auto extract', error);
        try {
          await state.markExtractResult({ reason: 'error' });
        } catch (inner) {
          warn('state.markExtractResult', inner);
        }
      });
    return work;
  }

  // `session/event` is the post-commit fire-and-forget append feed; `turn/end`
  // is durable, so a dream check never races the turn it just observed.
  if (typeof ctx.on === 'function') {
    cleanups.push(ctx.on('session/event', onSessionEvent));
  }

  return () => {
    disposed = true;
    for (const timer of idle.values()) clearTimeout(timer);
    idle.clear();
    direct.clear();
    topicCache.clear();
    queuedDreamChecks.clear();
    focusInputs.clear();
    activity.clear();
    observed.clear();
    lastImmediateAt.clear();
    extractBackoff.clear();
    for (const timer of backoffTimers.values()) clearTimeout(timer);
    backoffTimers.clear();
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch (error) {
        warn('scheduler cleanup', error);
      }
    }
  };
}

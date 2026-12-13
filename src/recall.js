/**
 * Automatic recall.
 *
 * The index tells the model what exists. A small JSON selector sees the memory
 * manifest and either the user query or a new failure observed during execution.
 *
 * If the selector cannot answer, a unique literal match can still be attached.
 * Weak or ambiguous matches leave the turn unchanged.
 *
 * Recall has several rules that are easy to get wrong:
 *  - only current pages are candidates;
 *  - one opening selection per typed input and a bounded number of distinct failure selections
 *    per host turn;
 *  - a full page is deduplicated per `scope + file + version`. A clipped
 *    attachment only marks its match, leaving other passages eligible;
 *  - an opening recall attaches notes whole or as a pointer, never a slice:
 *    when every eligible note fits `autoRecallMaxChars` they all go, without a
 *    selector call. Only failure recall attaches the matched passage and its
 *    caveats, within its smaller budget.
 *
 * The attachment is its own message added through the host's `agent/pre-step`
 * waterfall rather than part of the runtime-context snapshot, because any change
 * to that snapshot makes the host re-send all of it.
 */

import { randomUUID } from 'node:crypto';
import { scanSecrets } from './secrets.js';
import { describeLlmError } from './llm-call.js';
import { contentToText, EDIT_TOOL_RE, exitCodeOf, isMemoryToolName, parseToolArguments, toolCallIdOf, toolCommandOf } from './session-events.js';
import { environmentsIn, environmentConflict, environmentName } from './memory-applicability.js';
import { recallUserKey } from './recall-events.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { lastRecoveryFor, lookupToolEvidence } from './tool-evidence.js';
import { isDelegated } from './session-kind.js';
import { DEFAULT_MAX_FILES, MODEL_MAX_FILES, QUERY_MAX_CHARS, selectedEntries, selectRecallByModel, recallWaitOf } from './recall-selector.js';
import { refOf, fastRecallCondition, literalCandidates, extractTechnicalIdentifiers, rankForQuery } from './recall-candidates.js';
import { DEFAULT_MAX_CHARS, WRAPPER_OPEN, WRAPPER_CLOSE } from './recall-text.js';
import { RECALL_SOURCE_KIND, createRecallDelivery } from './recall-delivery.js';
import { openRecallPool, planRecallPool } from './recall-pool.js';

export { RECALL_SOURCE_KIND } from './recall-delivery.js';
const FOLLOW_UP_CONTEXT_CHARS = 600;
const FAILURE_RECALL_MAX_CHARS = 2_000;
/** Each new, different failure of one turn may bring notes once more, this many times. */
const MAX_FAILURE_RECALLS = 3;
const FAILURE_OUTPUT_WINDOW = 1_600;
const FOLLOW_UP = /(?:^\s*(?:and|also|what about|how about|why did it|where is it)\b|\b(?:that|those|same|previous)\b|那条|那个|那一步|那几|刚才|前面|上面|同样|这个|这些|它的|具体命令|还有吗|然后呢|那.+呢[？?]?$|^[^，。？！?!]{1,12}呢[？?]?$)/iu;

export { recallKey, rankForQuery, recallManifest, diagnoseRecallCandidates } from './recall-candidates.js';
export { parseModelSelection, selectRecallByModel, recallWaitOf } from './recall-selector.js';
export { buildRecallText } from './recall-text.js';
export { currentBody, isCurrentPage, memoryStatusOf } from './memory-body.js';

/**
 * Text and stable identity of the latest user message.
 *
 * One user turn can span several model steps; the last typed user message stays
 * the same across those steps, so this key deduplicates the opening selection.
 */
function fitQuery(text, limit) {
  if (text.length <= limit) return text;
  const marker = '\n[… omitted …]\n';
  const prefix = Math.floor((limit - marker.length) / 2);
  return text.slice(0, prefix) + marker + text.slice(-(limit - marker.length - prefix));
}

function lastUserQuery(messages) {
  if (!Array.isArray(messages)) return null;
  const utterances = messages.filter((message) => message?.role === 'user' && message.source?.kind === 'user');
  const message = utterances.at(-1);
  const textOf = (value) => (Array.isArray(value?.content) ? value.content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n').trim();
  const text = textOf(message);
  if (!text) return null;
  const key = recallUserKey(message, text);
  const previous = text.length <= 160 && FOLLOW_UP.test(text) ? textOf(utterances.at(-2)) : '';
  const context = previous ? `\n\nPrevious user message (for reference): ${fitQuery(previous, FOLLOW_UP_CONTEXT_CHARS)}` : '';
  return { key, query: fitQuery(text, QUERY_MAX_CHARS - context.length) + context,
    scope: environmentsIn(text) || environmentsIn(previous) };
}

function toolCallScope(data) {
  if (!data || EDIT_TOOL_RE.test(data.name ?? '')) return 0;
  const args = parseToolArguments({ data });
  if (typeof args === 'string') return environmentsIn(args);
  if (!args || typeof args !== 'object') return 0;
  const parts = [args.environment, args.env, args.target, args.lane, args.command]
    .filter((value) => typeof value === 'string' && value.length > 0 && value.length <= 2_000);
  return parts.length > 0 ? environmentsIn(parts.join(' ')) : 0;
}

/** The shell command of a tool call, when it has one. */
function toolCallCommand(data) {
  const args = parseToolArguments({ data });
  const command = toolCommandOf(args);
  return command.length <= 2_000 ? command.trim() : '';
}

function failureRecallSignal(event, toolInfo, turn) {
  const tool = typeof toolInfo === 'string' ? toolInfo : toolInfo?.name ?? '';
  const callScope = typeof toolInfo === 'object' ? (toolInfo?.scope ?? 0) : 0;
  const data = event.data;
  const result = data.message ?? {};
  const content = contentToText(result.content);
  const sample = content.length <= FAILURE_OUTPUT_WINDOW * 2 ? content
    : `${content.slice(0, FAILURE_OUTPUT_WINDOW)}\n${content.slice(-FAILURE_OUTPUT_WINDOW)}`;
  if (/\[killed by signal:|\[sandbox: file access denied/iu.test(sample)) return null;
  const exitCode = exitCodeOf({ content: sample });
  const errorLine = sample.split(/\r?\n/u).find((line) =>
    /^\s*(?:\[error\]|error(?:\s|:)|failed(?:\s|:)|(?:[A-Za-z]{2,}(?:Error|Exception))\s*:)/iu.test(line));
  const exception = errorLine?.match(/^\s*([A-Za-z]{2,}(?:Error|Exception))\s*:/u)?.[1];
  const isError = result.isError === true || data.error != null;
  const nonzero = Number.isSafeInteger(exitCode) && exitCode !== 0;
  if (!isError && !nonzero && (!errorLine || exitCode === 0)) return null;
  if (scanSecrets(sample).matches.length) return null;
  const identifiers = extractTechnicalIdentifiers(errorLine ?? sample)
    .filter((id) => id.length <= 48);
  if (!nonzero && !exception && identifiers.length === 0) return null;
  const known = new Set(extractTechnicalIdentifiers(turn.query.toUpperCase()));
  const fresh = identifiers.filter((id) => !known.has(id)).slice(0, 3);
  if (identifiers.length > 0 && fresh.length === 0) return null;
  const outputScope = environmentsIn(sample.match(/^\s*(?:environment|env|环境)\s*[:=：]\s*([^\r\n]+)$/imu)?.[1]);
  const observedScope = outputScope || callScope;
  if (environmentConflict(turn.scope, observedScope)) return null;
  const scope = environmentName(observedScope) ? observedScope : turn.scope;
  const scopeLabel = environmentName(scope);
  const query = [fresh.map((id) => id.toUpperCase()).join(' '), exception,
    nonzero ? `exit code ${exitCode}` : '', tool, scopeLabel].filter(Boolean).join(' ');
  const signature = `${query}|${scope}`;
  return { query, scope, signature, identifiers: fresh, exitCode: nonzero ? exitCode : undefined, exception, seq: event.seq, callId: toolCallIdOf(event),
    command: typeof toolInfo === 'object' ? toolInfo?.command ?? '' : '',
    ...(errorLine ? { errorLine: errorLine.replace(/\s+/gu, ' ').trim().slice(0, 160) } : {}) };
}

/**
 * Hook recall into one agent's steps.
 *
 * Only `model` attaches notes automatically. The default `agent` uses the
 * short directory in inject.js and explicit tools. `off` keeps the legacy
 * snapshot without automatic selection.
 *
 * @param {{agent:object, agentCtx:object, runtime:object, config:()=>object, shown?:Set<string>}} params
 * @returns {() => void} disposer.
 */
export function attachRecall({ agent, agentCtx, runtime, config, shown = new Set() }) {
  let lastTurn = '';
  let activeTurn;
  let warnedTimeout = false;
  let stopEvents = null;
  // DSH pre-step sees newly claimed inbox input. Tool results are already
  // committed to the session by that point and do not appear in that input.
  const observeToolEvent = (session, event) => {
    if (!activeTurn || session?.id !== agent.id || !event?.data) return;
    const { data } = event;
    if (Number.isSafeInteger(data.turn) && data.turn !== activeTurn.hostTurn) return;
    if (['tool/call', 'tool/result'].includes(event.type) && Number.isSafeInteger(event.seq)) {
      activeTurn.lastToolSeq = Math.max(activeTurn.lastToolSeq ?? -1, event.seq);
    }
    if (activeTurn.attempts >= MAX_FAILURE_RECALLS) return;
    if (event.type === 'tool/call') {
      const id = toolCallIdOf(event);
      if (typeof id === 'string' && /^[a-z][a-z0-9_-]{0,63}$/iu.test(data.name ?? '') && !isMemoryToolName(data.name)) {
        activeTurn.tools.set(id, { name: data.name, scope: toolCallScope(data), command: toolCallCommand(data) });
      }
    } else if (event.type === 'tool/result') {
      const id = toolCallIdOf(event);
      const tool = activeTurn.tools.get(id);
      if (!tool) return;
      activeTurn.tools.delete(id);
      if (activeTurn.failure?.identifiers.length) return;
      const failure = failureRecallSignal(event, tool, activeTurn);
      if (failure && !activeTurn.seenFailures.has(failure.signature) && (!activeTurn.failure || failure.identifiers.length)) {
        activeTurn.failure = failure;
      }
    }
  };
  // A selection that outlived `recallWaitMs`: tied to the host turn that started
  // it, attached at the next pre-step of that turn if it has finished by then.
  let pendingLate = null;
  let stopLateEvents = null;
  const discardLate = () => {
    const late = pendingLate;
    if (!late) return;
    pendingLate = null;
    late.controller.abort();
    late.unused();
  };
  const watchTurnEnd = () => {
    if (stopLateEvents !== null) return;
    stopLateEvents = agentCtx.on('session/event', (session, event) => {
      if (!pendingLate || session?.id !== agent.id || event?.type !== 'turn/end') return;
      if (Number.isSafeInteger(event.data?.turn) && event.data.turn !== pendingLate.hostTurn) return;
      discardLate();
    }) ?? (() => {});
  };
  const stop = agentCtx.on('agent/pre-step', async (payload, next) => {
    let decision = await next();
    let lateMode = false;
    let startedAt = Date.now();
    let failure;
    let activeObservations = () => null;
    let evidenceLookup;
    const recordOutcome = (info, { skipObservations = false } = {}) => {
      const observations = skipObservations || info?.status === 'late-unused' ? null : activeObservations();
      const outcome = { at: Date.now(), ...info,
        ...(evidenceLookup ? { evidenceLookup } : {}),
        ...(observations && !['disabled', 'isolated'].includes(info.status)
          ? { status: 'attached', observations: observations.delivered, observationSegments: observations.segments,
            indexedObservations: observations.indexed } : {}),
        ...(failure ? { trigger: 'tool-failure' } : {}), elapsedMs: Date.now() - startedAt };
      const earlier = failure && info.attached?.length === 0 ? runtime.getLastRecall?.(agent.id) : null;
      runtime.setLastRecall?.(agent.id, earlier?.attached?.length ? { ...earlier, afterToolFailure: outcome } : outcome);
    };
    try {
      if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision;
      const effective = config();
      if (effective?.enabled === false || effective?.autoMemoryEnabled === false
        || effective?.recallMode !== 'model' || payload?.signal?.aborted) {
        discardLate();
        return decision;
      }
      const turn = lastUserQuery(payload?.messages);
      if (pendingLate) {
        const late = pendingLate;
        if (!turn || turn.key !== late.turnKey || (Number.isSafeInteger(payload.turn) && payload.turn !== late.hostTurn)) {
          discardLate();
        } else if (late.result === undefined) {
          // Still running: do not wait again and never start a second selection.
          return decision;
        } else {
          pendingLate = null;
          return await late.attach(decision, payload);
        }
      }
      let query;
      let scope;
      let failureTask;
      if (turn && turn.key !== lastTurn) {
        lastTurn = turn.key;
        const sameHostTurn = Number.isSafeInteger(payload.turn) && activeTurn?.hostTurn === payload.turn;
        const attempts = sameHostTurn ? activeTurn.attempts ?? 0 : 0;
        const seenFailures = sameHostTurn ? (activeTurn.seenFailures ?? new Set()) : new Set();
        activeTurn = effective.recallAfterToolFailure !== false && Number.isSafeInteger(payload.turn) && Number.isSafeInteger(payload.step)
          ? { ...turn, hostTurn: payload.turn, openingStep: payload.step, tools: new Map(), attempts, seenFailures } : undefined;
        if (activeTurn && stopEvents === null) stopEvents = agentCtx.on('session/event', observeToolEvent) ?? (() => {});
        ({ query, scope } = turn);
      } else {
        if (effective.recallAfterToolFailure === false || activeTurn?.hostTurn !== payload.turn) {
          activeTurn = undefined;
          return decision;
        }
        if (!activeTurn?.failure || activeTurn.attempts >= MAX_FAILURE_RECALLS || payload.step <= activeTurn.openingStep) return decision;
        failure = activeTurn.failure;
        activeTurn.failure = undefined;
        activeTurn.seenFailures.add(failure.signature);
        failureTask = fitQuery(activeTurn.query, FOLLOW_UP_CONTEXT_CHARS);
        ({ query, scope } = failure);
      }
      const applicabilityQuery = failureTask ? `${failureTask}\n${query}` : query;
      const useContext = { query: applicabilityQuery,
        ...(failure && environmentName(scope) ? { observedEnvironment: scope } : {}) };
      const matchesFastConditions = fastRecallCondition(applicabilityQuery);
      startedAt = Date.now();
      const project = await runtime.forAgent(agent);
      if (!project?.store) return decision;
      const recallDisabled = (diag = {}) => {
        if (runtime.sessionFlags?.(project, agent.id)?.isolate !== true) return false;
        recordOutcome({
          offered: 0,
          totalCandidates: 0,
          omittedByBudget: 0,
          ...diag,
          status: 'isolated',
          reason: 'session-isolated',
          attached: [],
        });
        return true;
      };
      await project.state?.read?.();
      if (recallDisabled()) return decision;
      const allowedSource = await memorySourcePolicy(runtime, project, payload.signal);
      const maxFiles = failure ? 1 : Math.max(1, Number(effective?.autoRecallMaxFiles) || DEFAULT_MAX_FILES);
      const configuredChars = Number(effective?.autoRecallMaxChars) > 0 ? Number(effective.autoRecallMaxChars) : DEFAULT_MAX_CHARS;
      let observations;
      const evidenceStarted = Date.now();
      const lookup = !failure && effective.recallToolEvidence !== false && !isDelegated(agent) && runtime.ctx
        ? lookupToolEvidence({ ctx: runtime.ctx, pctx: project, config: effective, sessionId: agent.id, text: query, scope,
          maxChars: Math.min(3600, Math.floor(configuredChars * 0.6)), signal: payload.signal,
          readFlags: () => runtime.readEvidenceFlags?.(project),
          diagnostic: (value) => { evidenceLookup = value; } }).catch((error) => {
          evidenceLookup = { status: error?.name === 'TimeoutError' ? 'timeout' : error?.name === 'AbortError' ? 'aborted' : 'error',
            elapsedMs: Date.now() - evidenceStarted };
          return null;
        }) : Promise.resolve(null);
      activeObservations = () => {
        if (!observations || payload.signal?.aborted) return null;
        const current = config();
        if (current.enabled === false || current.autoMemoryEnabled === false || current.recallMode !== 'model' || current.recallToolEvidence === false
          || runtime.sessionFlags?.(project, agent.id)?.isolate === true
          || observations.delivered.some(({ sessionId }) => project.state?.flagsOf?.(sessionId)?.learn === false)) return null;
        return observations;
      };
      const finish = (nextDecision = decision) => {
        // Tool evidence went out with the step that did not wait; a late attach adds only the notes.
        const evidence = lateMode ? null : activeObservations();
        if (!evidence) return nextDecision;
        const evidenceMessage = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: evidence.text }],
          source: { kind: RECALL_SOURCE_KIND } };
        return { ...nextDecision, messages: [...nextDecision.messages, evidenceMessage] };
      };
      const pool = await openRecallPool({ runtime, project, agent, useContext, shown, failure, allowedSource });
      const { candidates, eligible, failureIds, selectionShown } = pool;
      observations = await lookup;
      await project.state?.read?.();
      const freshEvidenceFlags = observations && await runtime.readEvidenceFlags?.(project);
      if (observations?.delivered.some(({ sessionId }) => freshEvidenceFlags?.[sessionId]?.learn === false
        || freshEvidenceFlags?.[sessionId]?.isolate)) observations = null;
      if (payload.signal?.aborted || recallDisabled()) return decision;
      const maxChars = failure ? Math.min(configuredChars, FAILURE_RECALL_MAX_CHARS)
        : configuredChars - (observations?.text.length ?? 0);
      const rememberExecution = (execution) => {
        if (!Number.isSafeInteger(failure?.seq) || payload?.signal?.aborted
          || runtime.sessionFlags?.(project, agent.id)?.learn === false) return;
        runtime.rememberRecallFeedback?.(agent.id, activeTurn.key, {
          execution,
          failure: { seq: failure.seq, callId: failure.callId, scope: failure.scope,
            afterSeq: Math.max(failure.seq, activeTurn.lastToolSeq ?? -1), step: payload.step },
        }, project);
      };

      // Alongside the remedy, how the same command was fixed last time, from the recorded history.
      const recoveryMessages = async () => {
        const recovery = failure && runtime.ctx && !isDelegated(agent)
          ? await lastRecoveryFor({ ctx: runtime.ctx, pctx: project, config: effective, sessionId: agent.id, command: failure.command,
            errorLine: failure.errorLine, signal: payload.signal }).catch(() => null) : null;
        return recovery ? [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: `${WRAPPER_OPEN}\n${recovery}\n${WRAPPER_CLOSE}` }],
          source: { kind: RECALL_SOURCE_KIND } }] : [];
      };
      if (candidates.length === 0) {
        // Whole-store recall can already have delivered the remedy this turn.
        // Attribute it only when a unique current note and an exact failure
        // identifier were both present in that opening delivery.
        if (activeTurn && failureIds.size > 0 && eligible.length === 1) {
          const [entry] = eligible;
          const exposure = runtime.recallFeedback?.(agent.id, project)?.find(({ key }) => key === activeTurn.key);
          const delivered = exposure?.opening?.find((item) => item.scope === 'project'
            && item.scope === entry.scope && item.file === entry.file && item.revision === entry.revision
            && item.correctionAnchors.some((id) => failureIds.has(id.toLowerCase())));
          if (delivered && !exposure.failure) rememberExecution([delivered]);
        }
        recordOutcome({ status: 'empty-pool', attached: [], offered: 0, totalCandidates: 0, omittedByBudget: 0 });
        // The note may already have gone out; the recovery is separate evidence.
        const extra = await recoveryMessages();
        return finish(extra.length ? { ...decision, messages: [...decision.messages, ...extra] } : decision);
      }
      if (failure && activeTurn) activeTurn.attempts += 1;
      const entries = rankForQuery(candidates, query);

      const attachItems = createRecallDelivery({
        pool, maxChars, failure, shown, runtime, project, agent, turn, rememberExecution, recoveryMessages,
      });

      // Fast path: when every candidate was already shown earlier in this chat
      // and was only re-queued to check cited/source drift, run lightweight
      // source checks directly — skip full-store reads and selector model calls.
      if (pool.onlyShownSourceChecks) {
        const visible = await pool.readVisible(entries, new Map(), Infinity, payload.signal, recallDisabled);
        if (!visible) return decision;
        const { filteredSources } = visible;
        if (filteredSources.length === 0) {
          recordOutcome({
            offered: 0,
            totalCandidates: entries.length,
            omittedByBudget: 0,
            selectorMs: 0,
            selectorStatus: 'ok',
            selectorReason: 'already-shown',
            status: 'no-match',
            attached: [],
          });
          return finish();
        }
        const { attachedFiles, delivery, nextDecision } = await attachItems([], filteredSources, decision, payload);
        recordOutcome({
          offered: 0,
          totalCandidates: entries.length,
          omittedByBudget: 0,
          selectorMs: 0,
          selectorStatus: 'ok',
          selectorReason: 'source-recheck',
          status: 'filtered-out',
          filteredSources,
          attached: attachedFiles,
          delivery,
        });
        return finish(nextDecision);
      }

      const selectorStartedAt = Date.now();
      const { smallPool, pinned, selectable } = await planRecallPool(pool, entries, {
        maxChars, scope, matchesFastConditions, slots: Math.min(MODEL_MAX_FILES, maxFiles) - 1, failure, effective,
      });

      // Everything after the selector answers. It runs in the step that waited
      // for it or, when the selector was late, in a later step of the same host
      // turn (`late`), where `decision` and `payload` are that step's.
      // `withPinned` false: the pinned notes already went out with the step that did not wait.
      const settle = async (selection, late, withPinned = true) => {
        const pinnedNow = withPinned ? pinned : [];
        const diagBase = {
          offered: Number(selection.offeredCount) || 0,
          totalCandidates: Number(selection.totalPoolCount) || entries.length,
          omittedByBudget: Number(selection.omittedByBudget) || 0,
          omittedSample: selection.omittedSample ?? [],
          expandedTerms: selection.matchedAliases ?? [],
          selectorMs: Date.now() - selectorStartedAt,
          selectorStatus: selection.status,
          selectorReason: selection.reason ?? selection.status,
          ...(pinnedNow.length > 0 ? { pinned: pinnedNow.map(refOf) } : {}),
          ...(late ? { late: true } : {}),
        };
        if (recallDisabled(diagBase)) return decision;
        if (selection.status === 'timeout') {
          if (!warnedTimeout) {
            warnedTimeout = true;
            // eslint-disable-next-line no-console
            console.warn('[cc-memory] recall selector timed out; configure recallProvider/recallModel with a fast model or raise recallTimeoutMs if this repeats');
          }
        }
        const failureStatus = selection.status === 'ok' ? '' : selection.status === 'timeout' ? 'timeout'
          : ['invalid-reply', 'incomplete-reply', 'no-model', 'aborted'].includes(selection.reason) ? selection.reason : 'error';
        if (payload?.signal?.aborted || failureStatus === 'aborted') return decision;
        const files = [...pinnedNow.map(refOf), ...selection.files];
        // A pinned-only pass is not a selector miss: the literal fallback waits for the selector's answer.
        const literalPool = withPinned ? selectable : entries;
        const literal = selection.files.length === 0 && !['pinned-only', 'small-store'].includes(selection.reason)
          ? literalCandidates(literalPool, query, selectionShown, scope) : null;
        if (!failureStatus && files.length === 0 && !literal?.tokenHit) {
          recordOutcome({ ...diagBase, status: 'no-match', attached: [] }, { skipObservations: late });
          return finish();
        }
        if (failureStatus && !literal && pinnedNow.length === 0) {
          recordOutcome({ ...diagBase, status: failureStatus, reason: selection.reason ?? failureStatus, attached: [] }, { skipObservations: late });
          return finish();
        }
        const picked = selectedEntries(files, entries);
        const matches = new Map(selection.matches);
        if (literal) {
          const literalRef = refOf(literal.entry);
          if (!picked.some((item) => refOf(item) === literalRef)) picked.push(literal.entry);
          if (!matches.has(literalRef)) matches.set(literalRef, literal.match);
        }
        // The size estimate can predate the selector by several model steps.
        // Read selected files from disk again and compare their offered revisions.
        if (!smallPool && selection.reason !== 'pinned-only') pool.clearReads();
        const visible = await pool.readVisible(picked, matches, smallPool ? Infinity : maxFiles,
          payload.signal, () => recallDisabled(diagBase));
        if (!visible) return decision;
        const { items, filteredSources } = visible;
        const { attachedFiles, delivery, nextDecision } = await attachItems(items, filteredSources, decision, payload);
        const finalStatus = attachedFiles.length > 0 ? 'attached' : (filteredSources.length > 0 ? 'filtered-out' : failureStatus || 'no-match');
        recordOutcome({ ...diagBase, status: finalStatus, ...(failureStatus ? { reason: failureStatus } : {}), filteredSources, attached: attachedFiles, delivery }, { skipObservations: late });
        return finish(nextDecision);
      };

      if (smallPool) {
        return await settle({ status: 'ok', reason: 'small-store', files: smallPool.map(refOf), offeredCount: smallPool.length, totalPoolCount: entries.length }, false);
      }
      const controller = new AbortController();
      const relay = () => controller.abort();
      payload.signal?.addEventListener('abort', relay, { once: true });
      const running = selectRecallByModel({
        ctx: runtime.ctx,
        config: effective,
        query,
        entries: selectable,
        messages: payload?.messages,
        signal: controller.signal,
        scope,
        failureTask,
        shown: selectionShown,
        maxFiles: Math.max(1, Math.min(MODEL_MAX_FILES, maxFiles) - pinned.length),
      });
      // Only a new user message waits a bounded time; a tool-failure follow-up waits for the whole selection.
      const waitMs = failure ? 0 : recallWaitOf(effective);
      const stillRunning = Symbol('selector still running');
      let waitTimer;
      const first = waitMs > 0
        ? await Promise.race([running, new Promise((resolve) => { waitTimer = setTimeout(() => resolve(stillRunning), waitMs); })])
        : await running;
      clearTimeout(waitTimer);
      payload.signal?.removeEventListener('abort', relay);
      if (first !== stillRunning) return await settle(first, false);

      // Late: let this step go on without recall and keep the selection for the
      // next step of this host turn. It is not waited for again.
      const waitedMs = Date.now() - selectorStartedAt;
      const pendingInfo = { offered: 0, totalCandidates: entries.length, omittedByBudget: 0, selectorMs: waitedMs, selectorStatus: 'pending' };
      const late = { turnKey: turn.key, hostTurn: payload.turn, controller, result: undefined };
      running.then((value) => { late.result = value; },
        (error) => { late.result = { status: 'fallback', files: [], reason: describeLlmError(error) }; });
      late.attach = async (nextDecision, nextPayload) => {
        try {
          decision = nextDecision;
          payload = nextPayload;
          lateMode = true;
          await project.state?.read?.();
          const current = config();
          if (payload.signal?.aborted || current.enabled === false || current.autoMemoryEnabled === false
            || current.recallMode !== 'model' || recallDisabled(pendingInfo)) return decision;
          return await settle(late.result, true, false);
        } catch (error) {
          // eslint-disable-next-line no-console
          console.warn('[cc-memory] late recall:', error?.message ?? error);
          return nextDecision;
        }
      };
      late.unused = () => {
        recordOutcome({ ...pendingInfo, selectorMs: Date.now() - selectorStartedAt, status: 'late-unused',
          reason: 'selector-finished-after-last-step', attached: [] });
      };
      pendingLate = late;
      watchTurnEnd();
      recordOutcome({ ...pendingInfo, status: 'pending', reason: 'selector-late', attached: [] });
      // The pinned notes need no selector: they go out with this step, not with the late result.
      if (pinned.length > 0) {
        return await settle({ status: 'ok', reason: 'pinned-only', files: [], offeredCount: 0, totalPoolCount: entries.length }, false);
      }
      return finish();
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn('[cc-memory] recall:', error?.message ?? error);
      return decision;
    }
  });
  return () => {
    discardLate();
    if (typeof stop === 'function') stop();
    if (typeof stopEvents === 'function') stopEvents();
    if (typeof stopLateEvents === 'function') stopLateEvents();
  };
}

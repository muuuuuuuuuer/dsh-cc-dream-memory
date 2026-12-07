import { createHash } from 'node:crypto';
import { eventRole, eventText, isInjectedEvent } from './citation.js';
import { contentToText, isMemoryToolName, isReadOnlyExplorationTool, toolCallIdOf, toolResultExitCode } from './dream-session-text.js';
import { declaredEnvironments, environmentConflict, environmentName, environmentsIn } from './memory-applicability.js';
import { stripObservedEvidence } from './memory-body.js';

const NEGATED = /\b(?:do not|don't|never|avoid|deprecated|superseded|instead of)\b|不要|不能|禁止|已废弃|已弃用/iu;
const CORRECTION = /^\s*(?:no[,!:]|actually\b|correction\b|that(?:'s| is) (?:wrong|incorrect)\b|(?:不对|错了|更正|纠正一下)[\s，、。:：！!])/iu;
const DISTINCT = /\b(?:[A-Z]{2,}(?:-[A-Z0-9]+|_[A-Z0-9]+)+|[A-Z]{2,}[0-9]{2,})\b/gu;
const ACTION = /\b([\w-]+)`?\s+with\s+action\s+`?([A-Za-z0-9_./:-]{5,100})/giu;
const VERIFY = /(?:^\s*(?:[-*]\s+)?(?:verify(?: with)?|核实方式|如何验证)\s*[:：]|\bthen (?:verify|check|rerun)\b|再(?:验证|核实))/iu;
const ENV_ARG = /(?:--(?:env(?:ironment)?|lane|target)(?:\s+|=)|\b(?:NODE_ENV|DEPLOY_ENV)=)["']?([\w-]+)/giu;
const normalize = (value) => String(value ?? '').trim();
const hash = (value) => createHash('sha256').update(value).digest('hex');

export function recallUserKey(message, text) {
  return typeof message?.id === 'string' && message.id !== '' ? 'id:' + message.id : 'text:' + hash(text.trim()).slice(0, 16);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

function toolCall(event) {
  const { data = {} } = event;
  const { name } = data;
  const id = toolCallIdOf(event) || data.id;
  if (!id || !name || isMemoryToolName(name) || isReadOnlyExplorationTool(name)) return null;
  let args = data.arguments ?? data.args;
  if (typeof args === 'string' && args.trimStart().startsWith('{')) {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (args == null) return null;
  const command = normalize(typeof args === 'string' ? args : args.command ?? args.cmd);
  return { id, name, seq: event.seq, args, command, key: JSON.stringify([name, canonical(args)]) };
}

function resultOutcome(event) {
  const data = event.data ?? {};
  const result = data.message ?? data;
  const text = contentToText(result.content);
  // Cancelled, denied or timed-out work does not test the recalled procedure.
  if (result.cancelled || data.cancelled || /\[killed by signal:|\[sandbox:|\[timed out\]/iu.test(text)) return null;
  const code = result.exitCode ?? data.exitCode ?? toolResultExitCode(event);
  const success = result.success ?? data.success ?? result.ok ?? data.ok;
  if (Number.isSafeInteger(code)) return code === 0 && success !== false && !result.isError && !data.isError ? 'ok' : 'failed';
  if (typeof success === 'boolean') return success && !result.isError && !data.isError ? 'ok' : 'failed';
  return null;
}

export function recalledEvidence({ item, text, mode }) {
  if (mode === 'pointer' || !item?.revision || !text) return null;
  const allowed = stripObservedEvidence(text).split('\n').filter((line) => !NEGATED.test(line));
  const commands = new Set();
  const actions = [];
  const correctionAnchors = [...text.matchAll(DISTINCT)].map((match) => match[0]);
  let inFence = false;
  for (const raw of allowed) {
    if (/^\s*```/u.test(raw)) {
      inFence = !inFence;
      continue;
    }
    const line = raw.split(VERIFY)[0];
    const snippets = [...line.matchAll(/`([^`\r\n]+)`/gu)].map((match) => match[1]);
    if (inFence || /^\s*(?:[-*]\s+)?(?:run|执行)\s+/iu.test(line)) snippets.push(line.replace(/^\s*(?:[-*]\s+)?(?:run|执行)\s+/iu, ''));
    for (const snippet of snippets) {
      const value = normalize(snippet);
      if (value.length <= 300 && /^[\w./\\-]+\s+\S/u.test(value) && !/[;&|]/u.test(value)) commands.add(value);
    }
    for (const [, tool, action] of line.matchAll(ACTION)) {
      actions.push({ tool, action });
    }
  }
  return { file: item.file, scope: item.scope, revision: item.revision, commands: [...commands].slice(0, 12),
    actions: actions.slice(0, 8), correctionAnchors: [...new Set(correctionAnchors)].slice(0, 12) };
}

function matchesAction(call, original, note, scope) {
  if (call.key === original.key || call.name !== original.name || environmentConflict(scope, environmentsIn(call.command))) return false;
  const cwd = (args) => args?.cwd ?? args?.workdir ?? '';
  if (cwd(call.args) !== cwd(original.args)) return false;
  if (call.command) {
    const environments = (command) => [...command.matchAll(ENV_ARG)].map((match) => match[1].toLowerCase());
    const previous = environments(original.command);
    const current = environments(call.command);
    if (previous.length && current.length && !current.every((name) => previous.includes(name))) return false;
    return note.commands.includes(call.command);
  }
  if (!note.actions.some(({ tool, action }) => tool === call.name && action === call.args?.action)) return false;
  const { action: _prior, ...prior } = original.args;
  const { action: _next, ...next } = call.args;
  return JSON.stringify(canonical(prior)) === JSON.stringify(canonical(next));
}

function openingEvent(events, exposure) {
  return events.findLast((event) => event.type === 'user/message' && !isInjectedEvent(event)
    && recallUserKey(event.data?.message ?? event.data, eventText(event)) === exposure.key);
}

export function executionFeedback(events, exposure) {
  const { failure, execution } = exposure ?? {};
  if (!Number.isSafeInteger(failure?.seq) || execution?.length !== 1 || execution[0].scope !== 'project') return null;
  const note = execution[0];
  const user = openingEvent(events, exposure);
  const original = events.filter((event) => event.type === 'tool/call' && !isInjectedEvent(event) && event.seq < failure.seq
    && (!user || event.seq > user.seq)).map(toolCall).findLast((call) => call?.id === failure.callId);
  const baseline = events.find((event) => event.type === 'tool/result' && event.seq === failure.seq
    && toolCallIdOf(event) === failure.callId && !isInjectedEvent(event));
  if (!original || !baseline || resultOutcome(baseline) !== 'failed'
    || events.some((e) => e.seq > failure.seq && e.type === 'user/message' && !isInjectedEvent(e))) return null;
  const environment = environmentName(declaredEnvironments(original.command) || failure.scope);
  const pending = new Map();
  let tried = null;
  let executionResult = null;
  let interveningWork = false;
  for (const event of events) {
    if (event.seq <= failure.afterSeq || isInjectedEvent(event)) continue;
    if (event.type === 'tool/call') {
      const call = toolCall(event);
      if (!call || (Number.isSafeInteger(event.data?.step) && Number.isSafeInteger(failure.step) && event.data.step < failure.step)) continue;
      if (!tried && matchesAction(call, original, note, failure.scope)) {
        tried = call;
        pending.set(call.id, 'action');
      } else if (executionResult && !interveningWork && call.key === original.key) {
        pending.set(call.id, 'verification');
      } else if (tried) {
        interveningWork = true;
      }
    } else if (event.type === 'tool/result') {
      const id = toolCallIdOf(event);
      const stage = pending.get(id);
      if (!stage) continue;
      pending.delete(id);
      if (stage === 'verification' && interveningWork) continue;
      const outcome = resultOutcome(event);
      if (!outcome) continue;
      const receipt = 'execution:' + failure.seq;
      if (outcome === 'failed') return { ...note, kind: 'failed', seq: event.seq, receipt, environment };
      if (stage === 'verification') return { ...note, kind: 'helped', seq: event.seq, receipt, environment };
      executionResult = { ...note, kind: 'executed', seq: event.seq, receipt, environment };
    }
  }
  return executionResult;
}

export function correctionFeedback(events, exposure, event) {
  if (!exposure?.key?.startsWith('id:') || !isRecallCorrection(event)) return null;
  const cutoff = events.findLastIndex((item) => item.seq === event.seq);
  if (cutoff < 0) return null;
  const earlier = events.slice(0, cutoff);
  const preceding = earlier.findLast((item) => item.type === 'user/message' && !isInjectedEvent(item));
  if (!preceding || openingEvent(earlier, exposure) !== preceding) return null;
  const text = eventText(event);
  const anchors = new Set([...text.matchAll(DISTINCT)].map((match) => match[0]));
  const mentioned = new Map();
  for (const note of [...(exposure.opening ?? []), ...(exposure.execution ?? [])]) {
    if (!text.includes(note.file) && !note.correctionAnchors.some((anchor) => anchors.has(anchor))
      && !note.commands.some((command) => text.includes('`' + command + '`'))) continue;
    mentioned.set(JSON.stringify([note.scope, note.file, note.revision]), note);
  }
  const [note] = mentioned.values();
  return mentioned.size === 1 && note.scope === 'project'
    ? { ...note, kind: 'contradicted', seq: event.seq, receipt: 'correction:' + event.seq,
      environment: environmentName(declaredEnvironments(text)) } : null;
}

export function isRecallCorrection(event) {
  return eventRole(event) === 'user' && CORRECTION.test(eventText(event));
}

export function recallOutcomesForContext(row, revision, { query = '', observedEnvironment } = {}) {
  if (!revision || row?.revision !== revision) return {};
  if (!row.observations?.length) return row;
  const environment = environmentName(observedEnvironment ?? declaredEnvironments(query));
  if (!environment) return {};
  const matching = row.observations.filter((item) => item.environment === environment);
  return Object.fromEntries(['helped', 'failed', 'contradicted'].map((kind) => [kind,
    new Set(matching.filter((item) => item.kind === kind).map(({ sessionId }) => sessionId)).size]));
}

export function recallOutcomeWeight(row, revision, context) {
  if (!revision || row?.revision !== revision) return 0;
  if (!row.observations?.length) return row.helped >= 2 && !row.failed && !row.contradicted ? 1 : 0;
  const { helped = 0, failed = 0, contradicted = 0 } = recallOutcomesForContext(row, revision, context);
  if (contradicted || (failed >= 2 && !helped)) return -1;
  return helped >= 2 && !failed ? 1 : 0;
}

export function recallOutcomeEvidence(row) {
  const observations = row.observations ?? [];
  if (!row.evidence || observations.some(({ sessionId, seq }) => row.evidence.sessionId === sessionId && row.evidence.seq === seq)) return observations;
  return [...observations, { ...row.evidence, kind: row.contradicted ? 'contradicted' : 'failed', environment: '' }];
}

export function recallOutcomeSuspects(entries, snapshot) {
  return entries.flatMap((entry) => {
    const outcome = snapshot.recallOutcomes?.[entry.file];
    if (entry.historical || entry.snapshot || outcome?.revision !== entry.revision || !recallOutcomeEvidence(outcome ?? {}).some(({ kind }) => kind !== 'helped')) return [];
    return [{ entry, outcome }];
  }).sort((a, b) => (b.outcome.contradicted + b.outcome.failed) - (a.outcome.contradicted + a.outcome.failed)
    || b.outcome.lastAt - a.outcome.lastAt || a.entry.file.localeCompare(b.entry.file));
}

export function describeRecallConcern(evidence) {
  const labels = { helped: 'verified recovery', failed: 'failed recalled action or verification', contradicted: 'user corrected an anchor unique to this recalled note' };
  const references = evidence.map(({ kind, environment, sessionId, seq }) =>
    `${labels[kind]} in ${environment || 'an unconfirmed environment'} (session ${sessionId}, seq ${seq})`);
  return `${references.join('. ')}. Compare outcomes with the original evidence. Preserve the cases that still work. Narrow the rule only when the evidence supports the difference. If the cause is unresolved, preserve the counterexample and state what to verify next time.`;
}

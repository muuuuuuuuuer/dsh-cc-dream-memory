import { createHash } from 'node:crypto';
import { eventRole, eventText, isInjectedEvent } from './citation.js';
import { contentToText, isMemoryToolName, isReadOnlyExplorationTool, toolCallIdOf, toolResultExitCode } from './dream-session-text.js';
import { declaredEnvironments, environmentConflict, environmentName, environmentsIn } from './memory-applicability.js';
import { stripObservedEvidence } from './memory-body.js';
import { scanSecrets } from './secrets.js';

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
  const raw = result.exitCode ?? data.exitCode ?? toolResultExitCode(event);
  const code = Number.isSafeInteger(raw) ? raw : null;
  const success = result.success ?? data.success ?? result.ok ?? data.ok;
  if (code !== null) return { kind: code === 0 && success !== false && !result.isError && !data.isError ? 'ok' : 'failed', code, text };
  if (typeof success === 'boolean') return { kind: success && !result.isError && !data.isError ? 'ok' : 'failed', code, text };
  return null;
}

// Shell words with `--key=value` split, so `--env=staging` and `--env staging` compare equal.
function commandWords(command) {
  return (normalize(command).match(/"[^"]*"|'[^']*'|\S+/gu) ?? []).flatMap((word) => {
    const at = /^--[\w-]+=/u.test(word) ? word.indexOf('=') : -1;
    return at < 0 ? [word] : [word.slice(0, at), word.slice(at + 1)];
  });
}

const sameWords = (a, b) => a.length === b.length && a.every((word, index) => word === b[index]);
const CD_PREFIX = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*&&\s*/u;

/** The recalled command, run as written, from a subdirectory (`cd dir && …`) or with options appended. */
function runsRecalledCommand(command, recalled) {
  const rest = normalize(command).replace(CD_PREFIX, '');
  if (/[;&|]/u.test(rest)) return false;
  const used = commandWords(rest);
  const wanted = commandWords(recalled);
  return wanted.length > 0 && sameWords(used.slice(0, wanted.length), wanted)
    && (used.length === wanted.length || used[wanted.length].startsWith('-'));
}

/** The original failing check run again: same tool, directory and command words. */
function sameCheck(call, original) {
  if (call.name !== original.name || (call.args?.cwd ?? call.args?.workdir ?? '') !== (original.args?.cwd ?? original.args?.workdir ?? '')) return false;
  return call.command && original.command ? sameWords(commandWords(call.command), commandWords(original.command)) : call.key === original.key;
}

const RECORD_CHARS = 300;
const OUTPUT_CHARS = 160;
/** Text kept in an outcome record: bounded, and withheld when it looks like a secret. */
function recordText(value, { tail = false } = {}) {
  const text = normalize(value).replace(/\s+/gu, ' ');
  if (!text) return '';
  if (scanSecrets(text).matches.length) return '[withheld: possible secret]';
  return tail ? text.slice(-OUTPUT_CHARS) : text.slice(0, RECORD_CHARS);
}

/** One step: what ran, its exit code and the end of its output, where versions and error text usually appear. */
function recordStep(call, outcome) {
  const command = recordText(call.command || [call.name, call.args?.action].filter(Boolean).join(' '));
  if (!command) return undefined;
  const output = recordText(String(outcome?.text ?? '').replace(/\[exit code: -?\d+\]/gu, ''), { tail: true });
  return { command, exitCode: Number.isSafeInteger(outcome?.code) ? outcome.code : null, ...(output ? { output } : {}) };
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
  if (sameCheck(call, original) || call.name !== original.name || environmentConflict(scope, environmentsIn(call.command))) return false;
  const cwd = (args) => args?.cwd ?? args?.workdir ?? '';
  if (cwd(call.args) !== cwd(original.args)) return false;
  if (call.command) {
    const environments = (command) => [...command.matchAll(ENV_ARG)].map((match) => match[1].toLowerCase());
    const previous = environments(original.command);
    const current = environments(call.command);
    if (previous.length && current.length && !current.every((name) => previous.includes(name))) return false;
    return note.commands.some((command) => runsRecalledCommand(call.command, command));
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

/**
 * A note recalled with the user's message, its command run as written as the turn's first action,
 * failing with an error the note does not describe. Only the failure counts: with no failed check
 * before it, a success verifies nothing.
 */
function openingFeedback(events, exposure) {
  const notes = (exposure?.opening ?? []).filter((note) => note.scope === 'project' && note.commands?.length);
  const user = notes.length ? openingEvent(events, exposure) : null;
  if (!user) return null;
  let first = null;
  let step;
  let result = null;
  for (const event of events) {
    if (event.seq <= user.seq || isInjectedEvent(event)) continue;
    if (event.type === 'user/message') break;
    if (event.type === 'tool/call' && !first) {
      first = toolCall(event);
      step = event.data?.step;
    } else if (first && event.type === 'tool/result' && toolCallIdOf(event) === first.id) {
      result = event;
      break;
    }
  }
  const outcome = result && resultOutcome(result);
  if (outcome?.kind !== 'failed' || !first.command) return null;
  const asked = eventText(user);
  // Run because of the note: delivered before this step, and not a command the user gave.
  const matched = notes.filter((note) => !(Number.isSafeInteger(note.step) && Number.isSafeInteger(step) && step < note.step)
    && note.commands.some((command) => runsRecalledCommand(first.command, command) && !asked.includes(command)));
  if (matched.length !== 1) return null;
  const [note] = matched;
  // An error the note names is one it expects; the failure path handles its remedy.
  if (note.correctionAnchors.some((anchor) => outcome.text.includes(anchor))) return null;
  const environment = environmentName(declaredEnvironments(first.command) || declaredEnvironments(asked));
  return { ...note, kind: 'failed', seq: result.seq, receipt: 'opening:' + first.seq, environment,
    record: { action: recordStep(first, outcome) } };
}

export function executionFeedback(events, exposure) {
  if (!exposure?.failure) return openingFeedback(events, exposure);
  const { failure, execution } = exposure ?? {};
  if (!Number.isSafeInteger(failure?.seq) || execution?.length !== 1 || execution[0].scope !== 'project') return null;
  const note = execution[0];
  const user = openingEvent(events, exposure);
  const original = events.filter((event) => event.type === 'tool/call' && !isInjectedEvent(event) && event.seq < failure.seq
    && (!user || event.seq > user.seq)).map(toolCall).findLast((call) => call?.id === failure.callId);
  const baseline = events.find((event) => event.type === 'tool/result' && event.seq === failure.seq
    && toolCallIdOf(event) === failure.callId && !isInjectedEvent(event));
  const baselineOutcome = baseline && resultOutcome(baseline);
  if (!original || baselineOutcome?.kind !== 'failed'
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
        pending.set(call.id, { stage: 'action', call });
      } else if (executionResult && !interveningWork && sameCheck(call, original)) {
        pending.set(call.id, { stage: 'verification', call });
      } else if (tried) {
        interveningWork = true;
      }
    } else if (event.type === 'tool/result') {
      const id = toolCallIdOf(event);
      const { stage, call } = pending.get(id) ?? {};
      if (!stage) continue;
      pending.delete(id);
      if (stage === 'verification' && interveningWork) continue;
      const outcome = resultOutcome(event);
      if (!outcome) continue;
      const receipt = 'execution:' + failure.seq;
      // What was run and how each step ended, so the record stands without the transcript.
      const record = { baseline: recordStep(original, baselineOutcome),
        action: stage === 'action' ? recordStep(call, outcome) : executionResult.record.action,
        ...(stage === 'verification' ? { verification: recordStep(call, outcome) } : {}) };
      const signal = { ...note, seq: event.seq, receipt, environment, record };
      if (outcome.kind === 'failed') return { ...signal, kind: 'failed' };
      if (stage === 'verification') return { ...signal, kind: 'helped' };
      executionResult = { ...signal, kind: 'executed' };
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
      environment: environmentName(declaredEnvironments(text)), record: { correction: recordText(text) } } : null;
}

export function isRecallCorrection(event) {
  return eventRole(event) === 'user' && CORRECTION.test(eventText(event));
}

/** Observations made on the row's own note revision; older ones are carried only for review. */
function currentObservations(row) {
  return (row?.observations ?? []).filter((item) => (item.revision ?? row.revision) === row.revision);
}

function countsBySession(observations) {
  return Object.fromEntries(['helped', 'failed', 'contradicted'].map((kind) => [kind,
    new Set(observations.filter((item) => item.kind === kind).map(({ sessionId }) => sessionId)).size]));
}

export function recallOutcomesForContext(row, revision, { query = '', observedEnvironment } = {}) {
  if (!revision || row?.revision !== revision) return {};
  if (!row.observations?.length) return row;
  const scope = observedEnvironment ?? declaredEnvironments(query);
  const environment = environmentName(scope);
  // A task that names no environment matches outcomes observed without one (a local repository, say).
  if (!environment && scope) return {};
  return countsBySession(currentObservations(row).filter((item) => item.environment === environment));
}

export function recallOutcomeWeight(row, revision, context) {
  if (!revision || row?.revision !== revision) return 0;
  if (!row.observations?.length) return row.helped >= 2 && !row.failed && !row.contradicted ? 1 : 0;
  const { helped = 0, failed = 0, contradicted = 0 } = recallOutcomesForContext(row, revision, context);
  if (contradicted || (failed >= 2 && !helped)) return -1;
  return helped >= 2 && !failed ? 1 : 0;
}

/**
 * Environments where this revision earns the ranking bonus: verified recovery in
 * two sessions and no failure or correction there. The Memory panel's
 * "verified" badge and Dream's Wiki hint use the same bar.
 */
export function verifiedEnvironments(row, revision) {
  if (!revision || row?.revision !== revision) return [];
  if (!row.observations?.length) return row.helped >= 2 && !row.failed && !row.contradicted ? [''] : [];
  const current = currentObservations(row);
  return [...new Set(current.map(({ environment }) => environment))].filter((environment) => {
    const { helped, failed, contradicted } = countsBySession(current.filter((item) => item.environment === environment));
    return helped >= 2 && !failed && !contradicted;
  });
}

export function recallOutcomeEvidence(row) {
  const observations = row.observations ?? [];
  if (!row.evidence || observations.some(({ sessionId, seq }) => row.evidence.sessionId === sessionId && row.evidence.seq === seq)) return observations;
  return [...observations, { ...row.evidence, kind: row.contradicted ? 'contradicted' : 'failed', environment: '' }];
}

/**
 * Failures and corrections Dream has not reviewed yet. They outlive an edit to
 * the note: an unrelated change does not answer them, a finished Dream review does.
 */
export function pendingCounterexamples(row, revision) {
  if (!row?.revision || !revision) return [];
  return recallOutcomeEvidence(row).filter((item) => item.kind !== 'helped' && !item.reviewed)
    .map((item) => ({ ...item, earlier: (item.revision ?? row.revision) !== revision }));
}

export function recallOutcomeSuspects(entries, snapshot) {
  return entries.flatMap((entry) => {
    const outcome = snapshot.recallOutcomes?.[entry.file];
    if (entry.historical || entry.snapshot || !pendingCounterexamples(outcome, entry.revision).length) return [];
    return [{ entry, outcome }];
  }).sort((a, b) => (b.outcome.contradicted + b.outcome.failed) - (a.outcome.contradicted + a.outcome.failed)
    || b.outcome.lastAt - a.outcome.lastAt || a.entry.file.localeCompare(b.entry.file));
}

const quoteStep = ({ command, exitCode, output }) => {
  const details = [Number.isSafeInteger(exitCode) ? `exit ${exitCode}` : '', output ? `output ends ${JSON.stringify(output)}` : ''].filter(Boolean);
  return JSON.stringify(command) + (details.length ? ` (${details.join('; ')})` : '');
};

function describeObservation({ kind, environment, sessionId, seq, earlier, baseline, action, verification, correction }, label) {
  const steps = correction ? [`the user wrote ${JSON.stringify(correction)}`] : [
    baseline && `after ${quoteStep(baseline)} failed`,
    action && `ran ${quoteStep(action)}`,
    verification && `then reran the check ${quoteStep(verification)}`,
  ].filter(Boolean);
  return `${label[kind]} in ${environment || 'an unconfirmed environment'} (session ${sessionId}, seq ${seq}`
    + `${earlier ? ', on an earlier version of this note' : ''})${steps.length ? ': ' + steps.join(', ') : ''}`;
}

export function describeRecallConcern(evidence) {
  const labels = { helped: 'verified recovery', failed: 'failed recalled action or verification', contradicted: 'user corrected an anchor unique to this recalled note' };
  const references = evidence.map((item) => describeObservation(item, labels));
  return `${references.join('. ')}. Compare outcomes with the original evidence. Preserve the cases that still work. Narrow the rule only when the evidence supports the difference. If the cause is unresolved, preserve the counterexample and state what to verify next time.`;
}

export function describeVerifiedProcedure(evidence) {
  const references = evidence.map((item) => describeObservation(item, { helped: 'verified recovery' }));
  return `${references.join('. ')}. This procedure recovered the same failure in separate sessions. Keep its conditions to the environments observed. If a Wiki guide covers this task, make sure it names this action and its verification command and links this note; create a guide only under the usual Wiki rules. Cite these tool results.`;
}

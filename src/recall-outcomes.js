import { createHash } from 'node:crypto';
import { eventRole, eventText, isInjectedEvent } from './citation.js';
import { contentToText, editedPaths, editPath, isErrorResult, isMemoryToolName, isReadOnlyExplorationTool, messageOf, parseToolArguments, toolCallIdOf, toolCommandOf, toolResultExitCode } from './dream-session-text.js';
import { declaredEnvironments, environmentConflict, environmentName, environmentsIn } from './memory-applicability.js';
import { scanSecrets } from './secrets.js';

const CORRECTION = /^\s*(?:no[,!:]|actually\b|correction\b|that(?:'s| is) (?:wrong|incorrect)\b|(?:不对|错了|更正|纠正一下)[\s，、。:：！!])/iu;
const DISTINCT = /\b(?:[A-Z]{2,}(?:-[A-Z0-9]+|_[A-Z0-9]+)+|[A-Z]{2,}[0-9]{2,})\b/gu;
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

/** Every edited file is one the note names: the same path, or an absolute path ending in it. */
function editsNamedFiles(call, note) {
  const named = note.edits ?? [];
  return call.edited.length > 0 && named.length > 0 && call.edited.every((file) =>
    named.some((wanted) => file === wanted || file.endsWith('/' + wanted)));
}

function toolCall(event) {
  const { data = {} } = event;
  const { name } = data;
  const id = toolCallIdOf(event);
  if (!id || !name || isMemoryToolName(name) || isReadOnlyExplorationTool(name)) return null;
  const args = parseToolArguments(event);
  if (args == null) return null;
  const command = normalize(toolCommandOf(args));
  const edited = editedPaths(name, args);
  return { id, name, seq: event.seq, args, command, edited, key: JSON.stringify([name, canonical(args)]) };
}

function resultOutcome(event, call) {
  const text = contentToText(event.data?.message?.content);
  // Cancelled, denied or timed-out work does not test the recalled procedure.
  if (/\[killed by signal:|\[sandbox:|\[timed out\]/iu.test(text)) return null;
  if (isErrorResult(event)) return call?.command ? { kind: 'failed', code: null, text } : null;
  const code = toolResultExitCode(event, { ran: Boolean(call?.command) });
  return code === undefined ? null : { kind: code === 0 ? 'ok' : 'failed', code, text };
}

function editOutcome(event) {
  return { kind: isErrorResult(event) ? 'failed' : 'ok', code: null, text: contentToText(event.data?.message?.content) };
}

const CD_PREFIX = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*&&\s*/u;
const stripCd = (command) => normalize(command).replace(CD_PREFIX, '');

// The one command normalizer: shell words after a leading `cd dir &&`, with `--key=value` split so
// `--env=staging` and `--env staging` compare equal.
function commandWords(command) {
  return (stripCd(command).match(/"[^"]*"|'[^']*'|\S+/gu) ?? []).flatMap((word) => {
    const at = /^--[\w-]+=/u.test(word) ? word.indexOf('=') : -1;
    return at < 0 ? [word] : [word.slice(0, at), word.slice(at + 1)];
  });
}

/** Test, snapshot and fixture files: changing them can turn a check green without fixing anything. */
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|__snapshots__|__mocks__|fixtures?|specs?|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.snap$|(?:^|\/)(?:test_[^/]+|[^/]+_test)\.[a-z]+$/iu;
export const touchesTests = (call, note) => call.edited.some((file) => TEST_PATH.test(file)
  && !(note.edits ?? []).some((wanted) => file === wanted || file.endsWith('/' + wanted)));

const sameWords = (a, b) => a.length === b.length && a.every((word, index) => word === b[index]);
/**
 * A call running one of the note's commands: a shell command as written (a note may
 * prefix it with the tool's name), or `<tool> <action>` for a tool called with an action.
 */
function runsNoteCommand(call, command, matches = runsRecalledCommand) {
  if (!call.command) return command === `${call.name} ${call.args?.action}`;
  return matches(call.command, command)
    || (command.startsWith(call.name + ' ') && matches(call.command, command.slice(call.name.length + 1)));
}

/** A check run with exactly the words the note gives: an added option could skip what it checks. */
/** A command's identity for "the same command again": its words with a leading `cd dir &&` dropped. */
export const commandKey = (command) => commandWords(command).join(' ');

const runsCheckAsWritten = (command, check) => sameWords(commandWords(command), commandWords(check));

/** The recalled command, run as written, from a subdirectory (`cd dir && …`) or with options appended. */
export function runsRecalledCommand(command, recalled) {
  if (/[;&|]/u.test(stripCd(command))) return false;
  const used = commandWords(command);
  const wanted = commandWords(recalled);
  return wanted.length > 0 && sameWords(used.slice(0, wanted.length), wanted)
    && (used.length === wanted.length || used[wanted.length].startsWith('-'));
}

/** The original failing check run again: same tool, directory and command words. */
function sameCheck(call, original) {
  if (call.name !== original.name || (call.args?.workdir ?? '') !== (original.args?.workdir ?? '')) return false;
  return call.command && original.command ? sameWords(commandWords(call.command), commandWords(original.command)) : call.key === original.key;
}

const RECORD_CHARS = 300;
const OUTPUT_CHARS = 160;
/** Text kept in an outcome record: bounded, and withheld when it looks like a secret. */
export function recordText(value, { tail = false } = {}) {
  const text = normalize(value).replace(/\s+/gu, ' ');
  if (!text) return '';
  if (scanSecrets(text).matches.length) return '[withheld: possible secret]';
  return tail ? text.slice(-OUTPUT_CHARS) : text.slice(0, RECORD_CHARS);
}

/** One step: what ran, its exit code and the end of its output, where versions and error text usually appear. */
function recordStep(call, outcome) {
  const command = recordText(call.command || [call.name, call.args?.action, ...call.edited].filter(Boolean).join(' '));
  if (!command) return undefined;
  const output = recordText(String(outcome?.text ?? '').replace(/\[exit code: -?\d+\]/gu, ''), { tail: true });
  return { command, exitCode: Number.isSafeInteger(outcome?.code) ? outcome.code : null, ...(output ? { output } : {}) };
}

/**
 * What a delivered note asks the agent to do, from its `run` field: a shell
 * command as written, or `<tool> <action>` for a tool called with an action.
 * A note without `run` records no execution outcome.
 */
export function recalledEvidence({ item, text, mode }) {
  if (mode === 'pointer' || !item?.revision || !text) return null;
  const list = (value, limit) => [...new Set((Array.isArray(value) ? value : []).map(normalize)
    .filter((entry) => entry !== '' && entry.length <= 300))].slice(0, limit);
  const commands = list(item.frontmatter?.run, 12);
  const verify = list(item.frontmatter?.verify, 4);
  const edits = list(item.frontmatter?.edit, 10).map(editPath);
  const correctionAnchors = [...text.matchAll(DISTINCT)].map((match) => match[0]);
  return { file: item.file, scope: item.scope, revision: item.revision, commands,
    ...(verify.length ? { verify } : {}), ...(edits.length ? { edits } : {}),
    correctionAnchors: [...new Set(correctionAnchors)].slice(0, 12) };
}

function matchesAction(call, original, note, scope) {
  if (sameCheck(call, original) || call.name !== original.name || environmentConflict(scope, environmentsIn(call.command))) return false;
  const cwd = (args) => args?.workdir ?? '';
  if (cwd(call.args) !== cwd(original.args)) return false;
  if (call.command) {
    const environments = (command) => [...command.matchAll(ENV_ARG)].map((match) => match[1].toLowerCase());
    const previous = environments(original.command);
    const current = environments(call.command);
    if (previous.length && current.length && !current.every((name) => previous.includes(name))) return false;
    return note.commands.some((command) => runsNoteCommand(call, command));
  }
  if (!note.commands.some((command) => runsNoteCommand(call, command))) return false;
  const { action: _prior, ...prior } = original.args;
  const { action: _next, ...next } = call.args;
  return JSON.stringify(canonical(prior)) === JSON.stringify(canonical(next));
}

function openingEvent(events, exposure) {
  return events.findLast((event) => event.type === 'user/message' && !isInjectedEvent(event)
    && recallUserKey(messageOf(event), eventText(event)) === exposure.key);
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
  const outcome = result && resultOutcome(result, first);
  if (outcome?.kind !== 'failed' || !first.command) return null;
  const asked = eventText(user);
  // Run because of the note: delivered before this step, and not a command the user gave.
  const matched = notes.filter((note) => !(Number.isSafeInteger(note.step) && Number.isSafeInteger(step) && step < note.step)
    && note.commands.some((command) => runsNoteCommand(first, command) && !asked.includes(command)));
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
  if (!Number.isSafeInteger(failure?.seq) || !execution?.length) return null;
  // Several notes delivered together (a Wiki page brings the notes it cites): the outcome
  // goes to the one note whose step ran, and to none when two notes name that step.
  const signals = execution.filter((note) => note.scope === 'project')
    .map((note) => noteExecutionFeedback(events, exposure, note)).filter(Boolean);
  return signals.length === 1 ? signals[0] : null;
}

function noteExecutionFeedback(events, { failure, ...exposure }, note) {
  const user = openingEvent(events, exposure);
  const original = events.filter((event) => event.type === 'tool/call' && !isInjectedEvent(event) && event.seq < failure.seq
    && (!user || event.seq > user.seq)).map(toolCall).findLast((call) => call?.id === failure.callId);
  const baseline = events.find((event) => event.type === 'tool/result' && event.seq === failure.seq
    && toolCallIdOf(event) === failure.callId && !isInjectedEvent(event));
  const baselineOutcome = baseline && resultOutcome(baseline, original);
  if (!original || baselineOutcome?.kind !== 'failed'
    || events.some((e) => e.seq > failure.seq && e.type === 'user/message' && !isInjectedEvent(e))) return null;
  const environment = environmentName(declaredEnvironments(original.command) || failure.scope);
  // The original check, or a check the note's `verify` field names, run in the same environment.
  const verifies = (call) => sameCheck(call, original) || ((note.verify ?? []).some((command) => runsNoteCommand(call, command, runsCheckAsWritten))
    && !environmentConflict(failure.scope, environmentsIn(call.command)));
  const pending = new Map();
  let tried = null;
  let executionResult = null;
  let interveningWork = false;
  let testEdited = false;
  for (const event of events) {
    if (event.seq <= failure.afterSeq || isInjectedEvent(event)) continue;
    if (event.type === 'tool/call') {
      const call = toolCall(event);
      if (!call || (Number.isSafeInteger(event.data?.step) && Number.isSafeInteger(failure.step) && event.data.step < failure.step)) continue;
      if (touchesTests(call, note)) testEdited = true;
      if (interveningWork) continue;
      if (executionResult && verifies(call)) {
        pending.set(call.id, { stage: 'verification', call });
      } else if (matchesAction(call, original, note, failure.scope) || editsNamedFiles(call, note)) {
        // Every step the note names is part of one remedy: several files, or an edit and then a command.
        // Each is checked, so any of them failing records the failure.
        tried ??= call;
        pending.set(call.id, { stage: 'action', call });
      } else if (tried) {
        interveningWork = true;
      }
    } else if (event.type === 'tool/result') {
      const id = toolCallIdOf(event);
      const { stage, call } = pending.get(id) ?? {};
      if (!stage) continue;
      pending.delete(id);
      if (stage === 'verification' && interveningWork) continue;
      // An edit reports no exit code: it worked unless the tool says it failed.
      const outcome = resultOutcome(event, call) ?? (stage === 'action' && call.edited.length ? editOutcome(event) : null);
      if (!outcome) continue;
      const receipt = 'execution:' + failure.seq;
      // What was run and how each step ended, so the record stands without the transcript.
      // The record keeps the first step of the remedy, or the step that failed.
      const record = { baseline: recordStep(original, baselineOutcome),
        action: stage === 'action' && (!executionResult || outcome.kind === 'failed') ? recordStep(call, outcome) : executionResult.record.action,
        ...(stage === 'verification' ? { verification: recordStep(call, outcome) } : {}) };
      const signal = { ...note, seq: event.seq, receipt, environment, record };
      if (outcome.kind === 'failed') return { ...signal, kind: 'failed' };
      // Green after a test, snapshot or fixture edit the note did not name is not evidence the remedy worked.
      if (stage === 'verification') return testEdited ? { ...signal, kind: 'executed' } : { ...signal, kind: 'helped', recovered: sameCheck(call, original) };
      executionResult = { ...signal, kind: 'executed' };
    }
  }
  return executionResult;
}

/**
 * Connect a successful opening action to an exact check. A failed check is
 * counterevidence even without a baseline. A pass is "followed", never proof
 * of recovery. Keep one result per procedure and let a clean retry of the
 * same check replace a transient failure.
 */
export function procedureOutcomes(events, exposure) {
  const notes = (exposure?.opening ?? []).filter((note) => note.scope === 'project' && note.verify?.length
    && (note.commands?.length || note.edits?.length));
  const user = notes.length ? openingEvent(events, exposure) : null;
  if (!user) return [];
  const asked = declaredEnvironments(eventText(user));
  let action;
  const results = new Map();
  const failures = new Map();
  const changedTests = new Set();
  const pending = new Map();
  for (const event of events) {
    if (event.seq <= user.seq || isInjectedEvent(event)) continue;
    if (event.type === 'user/message') break;
    if (event.type === 'tool/call') {
      const call = toolCall(event);
      if (!call) continue;
      const step = event.data?.step;
      const live = notes.filter((note) => !(Number.isSafeInteger(note.step) && Number.isSafeInteger(step) && step < note.step));
      for (const note of live) if (touchesTests(call, note)) changedTests.add(note);
      if (action && live.includes(action.note) && action.note.verify.some((check) => runsNoteCommand(call, check, runsCheckAsWritten))) {
        const scope = declaredEnvironments(call.command) | action.scope;
        if ((!scope || environmentName(scope)) && !environmentConflict(asked, scope)
          && (!action.call.command || (action.call.args.workdir ?? '') === (call.args.workdir ?? ''))) {
          pending.set(call.id, { stage: 'verify', note: action.note, call, step: action.step, environment: environmentName(scope || asked) });
        }
        continue;
      }
      const actions = live.filter((note) => note.commands.some((command) => runsNoteCommand(call, command)) || editsNamedFiles(call, note));
      // A different operation between action and check breaks attribution.
      // Overlapping writes are ambiguous even if their results arrive in order.
      action = undefined;
      if (pending.size) {
        pending.clear();
        continue;
      }
      if (actions.length === 1) pending.set(call.id, { stage: 'action', note: actions[0], call });
    } else if (event.type === 'tool/result') {
      const id = toolCallIdOf(event);
      const { stage, note, call, step, environment } = pending.get(id) ?? {};
      if (!stage) continue;
      pending.delete(id);
      const outcome = resultOutcome(event, call) ?? (stage === 'action' && call.edited.length ? editOutcome(event) : null);
      if (!outcome) continue;
      if (stage === 'action') {
        if (outcome.kind === 'ok') action = { note, call, step: recordStep(call, outcome), scope: declaredEnvironments(call.command) };
        continue;
      }
      if (changedTests.has(note)) continue;
      const verifyCommand = normalize(call.command);
      const key = JSON.stringify([environment, call.name, call.args.workdir ?? '', commandWords(verifyCommand)]);
      const outstanding = failures.get(note) ?? new Map();
      const signal = { ...note, seq: event.seq, receipt: 'followed:' + user.seq, environment, verifyCommand };
      if (outcome.kind === 'failed') {
        if (!Number.isSafeInteger(outcome.code)) continue;
        outstanding.set(key, { ...signal, kind: 'failed', record: { action: step, verification: recordStep(call, outcome) } });
        failures.set(note, outstanding);
      } else {
        outstanding.delete(key);
      }
      // A passing second check cannot erase a different failed check.
      results.set(note, outstanding.values().next().value ?? { ...signal, kind: 'followed', afterFailure: failures.has(note) });
    }
  }
  return [...results.values()];
}

/** Whether a verify command already failed in this note's recorded outcomes (the project's earlier sessions). */
export function verifyFailedBefore(row, command) {
  const wanted = commandWords(command);
  return (row?.observations ?? []).some((item) => ['baseline', 'action', 'verification'].some((name) => {
    const step = item[name];
    return step && Number.isSafeInteger(step.exitCode) && step.exitCode !== 0
      && sameWords(commandWords(step.command), wanted);
  }));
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
  return (row?.observations ?? []).filter((item) => item.revision === row.revision);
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

/** A Dream repair awaiting a human decision still leaves the old procedure live. */
export function unresolvedOutcome(snapshot, file, revision, environment) {
  const row = snapshot?.recallOutcomes?.[file];
  if (!revision || !row) return null;
  return recallOutcomeEvidence(row).findLast((item) => {
    if (item.kind === 'helped' || (item.revision ?? row.revision) !== revision) return false;
    const flags = snapshot.sessionFlags?.[item.sessionId];
    if (flags?.learn === false || flags?.isolate) return false;
    if (environment !== undefined && (item.environment ?? '') !== environment) return false;
    if (!item.reviewed) return true;
    return snapshot.dreamPending?.some((batch) => batch.maintenance?.some((target) =>
      target.file === file && target.recall?.revision === revision && target.recall.observations?.some((ref) =>
        ref.sessionId === item.sessionId && ref.seq === item.seq && ref.kind === item.kind)));
  }) ?? null;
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

function describeObservation({ kind, environment, sessionId, seq, earlier, baseline, action, verification, correction, block }, label) {
  const steps = block ? [`blocked ${JSON.stringify(block)}, and the same command then ran unchanged and exited 0`]
    : correction ? [`the user wrote ${JSON.stringify(correction)}`] : [
    baseline && `after ${quoteStep(baseline)} failed`,
    action && `ran ${quoteStep(action)}`,
    verification && `then ${baseline && runsCheckAsWritten(baseline.command, verification.command) ? 'reran' : 'ran'} the check ${quoteStep(verification)}`,
  ].filter(Boolean);
  return `${block ? 'wrong block of a note rule' : label[kind]} in ${environment || 'an unconfirmed environment'} (session ${sessionId}, seq ${seq}`
    + `${earlier ? ', on an earlier version of this note' : ''})${steps.length ? ': ' + steps.join(', ') : ''}`;
}

/**
 * The outcome record Dream may quote with `{outcome, quote}`: one line per
 * observation, then sessions counted by environment. Sessions the user stopped
 * learning from are left out.
 */
export function outcomeRecordText(row, revision, allowed = () => true) {
  const evidence = row?.revision ? recallOutcomeEvidence(row).filter(({ sessionId }) => allowed(sessionId)) : [];
  if (evidence.length === 0) return '';
  const labels = { helped: 'verified recovery', failed: 'failed recalled action or verification', contradicted: 'user corrected this recalled note' };
  const lines = evidence.map((item) => describeObservation({ ...item, earlier: Boolean(revision) && (item.revision ?? row.revision) !== revision }, labels));
  const environments = new Map();
  for (const { kind, environment, sessionId, block } of evidence) {
    const name = environment || 'an unconfirmed environment';
    if (!environments.has(name)) environments.set(name, { all: new Set(), helped: new Set(), failed: new Set(), contradicted: new Set(), unblocked: new Set() });
    const sessions = environments.get(name);
    sessions.all.add(sessionId);
    sessions[block ? 'unblocked' : kind]?.add(sessionId);
  }
  for (const [name, { all, helped, failed, contradicted, unblocked }] of environments) {
    lines.push(`In ${name}: ${all.size} sessions in total, verified recovery in ${helped.size}, failed in ${failed.size}, corrected by the user in ${contradicted.size}`
      + `, blocked and then run unchanged with exit 0 in ${unblocked.size}.`);
  }
  return lines.join('\n');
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

import { declaredEnvironments, environmentName, evaluateApplicability, useLine } from './memory-applicability.js';
import { runsCheckAsWritten } from './recall-events.js';

/**
 * Observations are bounded, totals are lifetime counts. If a user withdraws
 * a session, rely only on the remaining attributable evidence for this note.
 * Do not rewrite the durable ledger or award a bonus from a hidden observation.
 */
export function visibleFeedback(snapshot = {}) {
  const flags = snapshot.sessionFlags ?? {};
  // Legacy blocks recorded an exit code, not a correction by the user.
  const allowed = ({ sessionId, block }) => !block && !flags[sessionId]?.isolate && flags[sessionId]?.learn !== false;
  const rows = { ...snapshot.recallOutcomes };
  for (const [file, row] of Object.entries(rows)) {
    const evidence = recallOutcomeEvidence(row);
    const observations = evidence.filter(allowed);
    if (observations.length === evidence.length) continue;
    const current = observations.filter((item) => (item.revision ?? row.revision) === row.revision);
    rows[file] = { ...row, ...countsBySession(current), evidence: undefined, observations };
  }
  return { ...snapshot, recallOutcomes: rows };
}

/**
 * Compare only observations of this revision in the same environment.
 * An old staging failure does not make a production run a recovery.
 */
export function verifyFailedBefore(row, command, revision, environment) {
  if (!revision || row?.revision !== revision) return false;
  return currentObservations(row).some((item) => item.environment === environment
    && [item.baseline, item.action, item.verification].some((step) =>
      Number.isSafeInteger(step?.exitCode) && step.exitCode !== 0 && runsCheckAsWritten(step.command, command)));
}

/** Current-revision totals shared by the panel and explicit reads. */
export function outcomeTotals(row, revision, context) {
  if (!revision || row?.revision !== revision) return null;
  if (context?.observedEnvironment) {
    if (!row.observations?.length) return null;
    const scoped = recallOutcomesForContext(row, revision, context);
    return scoped.helped || scoped.failed || scoped.contradicted ? scoped : null;
  }
  const { helped = 0, executed = 0, failed = 0, contradicted = 0 } = row;
  return helped || executed || failed || contradicted ? { helped, executed, failed, contradicted } : null;
}

/** Observations made on the row's own note revision; older ones are carried only for review. */
function currentObservations(row) {
  return (row?.observations ?? []).filter((item) => item.revision === row.revision);
}

function countsBySession(observations) {
  return Object.fromEntries(['helped', 'failed', 'contradicted'].map((kind) => [kind,
    new Set(observations.filter((item) => !item.block && item.kind === kind).map(({ sessionId }) => sessionId)).size]));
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

function verified({ helped, failed, contradicted }) {
  return helped >= 2 && !failed && !contradicted;
}

export function recallOutcomeWeight(row, revision, context) {
  if (!revision || row?.revision !== revision) return 0;
  if (!row.observations?.length) return verified(row) ? 1 : 0;
  const { helped = 0, failed = 0, contradicted = 0 } = recallOutcomesForContext(row, revision, context);
  if (contradicted || (failed >= 2 && !helped)) return -1;
  return verified({ helped, failed, contradicted }) ? 1 : 0;
}

/**
 * Environments where this revision earns the ranking bonus: verified recovery in
 * two sessions and no failure or correction there. The Memory panel's
 * "verified" badge and Dream's Wiki hint use the same bar.
 */
export function verifiedEnvironments(row, revision) {
  if (!revision || row?.revision !== revision) return [];
  if (!row.observations?.length) return verified(row) ? [''] : [];
  const current = currentObservations(row);
  return [...new Set(current.map(({ environment }) => environment))].filter((environment) => {
    return verified(countsBySession(current.filter((item) => item.environment === environment)));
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
  return recallOutcomeEvidence(row).filter((item) => !item.block && item.kind !== 'helped' && !item.reviewed)
    .map((item) => ({ ...item, earlier: (item.revision ?? row.revision) !== revision }));
}

/** A Dream repair awaiting a human decision still leaves the old procedure live. */
export function unresolvedOutcome(snapshot, file, revision, environment) {
  const row = snapshot?.recallOutcomes?.[file];
  if (!revision || !row) return null;
  return recallOutcomeEvidence(row).findLast((item) => {
    if (item.block || item.kind === 'helped' || (item.revision ?? row.revision) !== revision) return false;
    if (environment !== undefined && (item.environment ?? '') !== environment) return false;
    if (!item.reviewed) return true;
    return snapshot.dreamPending?.some((batch) => batch.maintenance?.some((target) =>
      target.file === file && target.recall?.revision === revision && target.recall.observations?.some((ref) =>
        ref.sessionId === item.sessionId && ref.seq === item.seq && ref.kind === item.kind)));
  }) ?? null;
}

/**
 * Shared by memory_read and automatic delivery. Scope and source restrictions
 * win. A dispute replaces the instructions in automatic recall; explicit reads
 * keep the original text available for inspection.
 */
export function evaluateRecallUse(rules, context, entry, snapshot, revisions, citedRules) {
  const use = evaluateApplicability(rules, context);
  if (entry.scope !== 'project' || !['usable', 'verify-first'].includes(use.verdict)) return use;
  // Each branch retains its own conditions. A restriction in one source
  // does not make a multi-branch guide inapplicable as a whole.
  for (const file of entry.citedNotes ?? []) {
    const source = citedRules?.get(file);
    if (!source) continue;
    const { env, notEnv, appliesWhen, kind } = source;
    const longCondition = appliesWhen?.length > 300;
    const conditions = useLine({ env, notEnv, appliesWhen: longCondition ? 'read the full condition in this note' : appliesWhen,
      kind: kind === 'snapshot' ? kind : undefined });
    if (!conditions) continue;
    const result = evaluateApplicability(source, context);
    const verdict = longCondition && result.verdict === 'usable' ? 'verify-first' : result.verdict;
    (use.sourceConditions ??= []).push(`${file} (${verdict}) ${conditions}`);
    if (verdict !== 'usable' && use.verdict === 'usable') {
      use.verdict = 'verify-first';
      use.reason = 'Use only the parts of this guide whose source conditions match the task.';
    }
  }
  const scope = context.observedEnvironment ?? declaredEnvironments(context.query);
  const environment = environmentName(scope);
  if (!environment && scope) return use;
  for (const file of [entry.file, ...(entry.citedNotes ?? [])]) {
    const revision = file === entry.file ? entry.revision : revisions?.get(file);
    const failed = unresolvedOutcome(snapshot, file, revision, environment);
    if (!failed) continue;
    const step = failed.verification ?? failed.action;
    const source = file === entry.file ? 'this note' : 'cited note ' + file;
    const problem = failed.kind === 'contradicted' ? 'was corrected by the user' : 'failed';
    const detail = step ? `: ${JSON.stringify(step.command)}${Number.isSafeInteger(step.exitCode) ? ` exited ${step.exitCode}` : ''}` : '';
    const reason = `A recalled step of ${source} ${problem} in ${environment || 'an unconfirmed environment'}${detail}. Check that it applies before you rely on it.`;
    return { ...use, verdict: 'verify-first', reason, disputed: true };
  }
  return use;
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
  return `${block ? 'unchanged retry succeeded' : label[kind]} in ${environment || 'an unconfirmed environment'} (session ${sessionId}, seq ${seq}`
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

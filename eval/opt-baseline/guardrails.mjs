import { checkScorer, scoreEvidence } from './score.mjs';
import { diagnoseRecallCandidates, recallKey } from '../../src/recall.js';
import { tokenize } from '../../src/policy.js';
import { WORKSPACE_FILES_INITIAL, WORKSPACE_FILES_MUTATED } from './cases.mjs';

const stage = 'project_relay_stage.md';
const prod = 'project_relay_prod.md';
const mixed = 'project_split_recovery.md';
const source = 'project_zinc_command.md';
const index = 'wiki_zinc_index.md';
const mirror = 'wiki_zinc_mirror.md';
const long = 'project_elm_handbook.md';
const edge = 'project_guard_edge.md';
const revision = 'project_guard_revision.md';
const layered = 'project_guard_layers.md';
const history = 'project_guard_history.md';
const archive = 'project_guard_archived.md';
const archiveHeading = 'project_guard_archived_heading.md';
const exact = 'project_drain.md';
const fenced = 'project_drift_script.md';

const note = (file, body, options = {}) => ({
  file, name: file.replace(/^(?:project|wiki)_/u, '').replace(/\.md$/u, '').replaceAll('_', ' '),
  type: 'project', description: 'Operational reference', modified: '2025-01-01',
  body, ...options,
});

const command = 'For ZINC-804, the verified release command is `verify-zinc --strict`.';

export const GUARD_NOTES = Object.freeze([
  note(stage, 'RELAY-503 retry command: run `apply-stage`; staging only.', { name: 'Staging relay recovery', use: { env: ['staging'] } }),
  note(prod, 'RELAY-503: run `restart-relay`; production only.', { name: 'Production relay recovery', use: { env: ['production'] } }),
  note(mixed, [
    '## Staging', 'SPLIT-504: run `split-stage`.', 'Applies when: staging only.', '',
    '## Production', 'SPLIT-504: run `split-live`.', 'Applies when: production only.',
  ].join('\n')),
  note(source, command),
  note(index, 'For ZINC-804, read the cited note for the verified release command.', { type: 'wiki', cited: [source], category: 'troubleshooting' }),
  note(mirror, command, { type: 'wiki', cited: [source], category: 'troubleshooting' }),
  note(long, [
    '## Quartz diagnostic', 'For QUARTZ-849 run `elm-verify` and report exit code 42.',
    'Caveat: only when the connection is closed.', '',
    '## Retention', 'Set retention to 7 revisions.', 'Caveat: keep audited revisions.', '',
    '## Approval', 'Approval belongs to `elm-team`.', '',
    '## Background', 'Routine administrative material. '.repeat(130),
  ].join('\n')),
  note(edge, [
    '## Gateway route', 'DEFAULT_ROUTE is `nyc-west` for the gateway.', '',
    '## Background', 'General workspace reference. '.repeat(140),
  ].join('\n'), { sources: ['src/edge-settings.js#DEFAULT_ROUTE'] }),
  note(revision, 'For LARCH-225 use route `larch-east`.'),
  note(layered, 'For LAYERS-289 use the project value `layer-project`.'),
  note(history, 'For CURRENT-570 use `current-value`.\n\n## History\nFor CURRENT-570 use `old-value`.'),
  note(archive, 'For ARCHIVED-821 use `retired-value`.', { lifecycle: { status: 'retired' } }),
  note(archiveHeading, 'For ARCHIVED-821 use `old-heading-value`.', { lifecycle: { status: 'historical' } }),
  note(fenced, [
    '## Dry-run script', 'Keep the whole script together.', '```sh', '# Load the sandbox first', 'use-synthetic-sandbox',
    '', 'guard-script --dry-run', '```', 'Caveat: never apply to a live service.', '',
    '## Background', 'Unrelated workspace notes. '.repeat(125),
  ].join('\n')),
  note(exact, 'For DRAIN-417 run `drain-first` and verify `DRAIN_OK`.'),
]);

export const GUARD_USER_NOTES = Object.freeze([
  note(layered, 'For LAYERS-289 use the user-layer value `layer-user`.'),
]);

const field = (id, pattern) => ({ id, pattern });
const only = (file, ...facts) => ({ all: [file], allowed: [file], facts });
const none = { allowed: [] };
const production = { ...only(prod, field('production command', /`restart-relay`/u)),
  forbidden: [field('staging command', /`apply-stage`/u)] };
const staging = only(stage, field('staging command', /`apply-stage`/u));
// A page that mixes environments is attached whole (an opening recall never slices a note).
// Each command must keep its own condition, so the agent can tell which one applies.
const splitProduction = only(mixed, field('production command', /`split-live`/u), field('production condition', /Applies when: production only\./u),
  field('staging command keeps its condition', /`split-stage`\.\nApplies when: staging only\./u));
const drain = only(exact, field('command', /`drain-first`/u), field('verification', /`DRAIN_OK`/u));
const quartz = only(long, field('exit code', /\bexit code 42\b/u), field('caveat', /Caveat: only when the connection is closed\./u));
const relayQuery = 'RELAY-503 retry command for prod?';
const quartzQuery = 'What command and exit code are verified for QUARTZ-849?';

function reply(files) {
  return async function* () {
    yield { type: 'text-delta', text: JSON.stringify({ selected_memories: files }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
}

const invalid = async function* () {
  yield { type: 'text-delta', text: 'invalid JSON' };
  yield { type: 'finish', reason: { kind: 'stop' } };
};

const stall = async function* ({ signal }) {
  if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
};

const transportError = async function* () {
  throw new Error('Synthetic selector transport failure');
};

const CASES = [
  ['scope-model-wins', 'scope', relayQuery, [prod], production, { autoRecallMaxFiles: 1 }],
  ['scope-alias-fallback', 'scope', relayQuery, [], production, { autoRecallMaxFiles: 1 }],
  ['scope-zh-fallback', 'scope', '预发布 RELAY-503 的命令是什么？', invalid, staging],
  ['scope-independent-ambiguous', 'scope', 'RELAY-503 retry command?', invalid, { ...none, status: 'invalid-reply' }],
  ['scope-wrong-selection', 'scope', relayQuery, [stage], production],
  ['scope-same-page', 'scope', 'SPLIT-504 in prod?', [mixed], splitProduction],
  ['scope-two-environments', 'scope', 'Compare staging and production SPLIT-504.', [mixed],
    only(mixed, field('staging command', /`split-stage`/u), field('production command', /`split-live`/u))],
  ['wiki-citation-is-not-evidence', 'provenance', 'What is the verified release command for ZINC-804?', [source, index],
    { all: [source], allowed: [source, index], facts: [{ id: 'cited source command', file: source, pattern: /`verify-zinc --strict`/u }] }],
  ['wiki-exact-evidence-is-deduplicated', 'provenance', 'What is the verified release command for ZINC-804?', [source, mirror],
    only(mirror, field('verified command', /`verify-zinc --strict`/u))],
  ['history-inline-excluded', 'provenance', 'What is current for CURRENT-570?', [history],
    { ...only(history, field('current value', /`current-value`/u)), forbidden: [field('history value', /old-value/u)] }],
  ['retired-near-match-excluded', 'provenance', 'What previously worked for ARCHIVED-821?', [archive],
    { ...none, forbidden: [field('retired value', /retired-value/u)] }],
  ['retired-markdown-heading-excluded', 'provenance', 'What is the current fix for ARCHIVED-821?', [archiveHeading],
    { ...none, forbidden: [field('archived heading value', /old-heading-value/u)] }],
  ['selector-true-timeout-with-recovery', 'selector', 'How do I resolve DRAIN-417?', stall,
    { ...drain, selector: 'timeout', status: 'attached' }, { recallTimeoutMs: 100 }],
  ['selector-true-timeout-without-recovery', 'selector', 'How do I resolve DRAIN-418?', stall,
    { ...none, selector: 'timeout', status: 'timeout' }, { recallTimeoutMs: 100 }],
  ['selector-transport-error', 'selector', 'How do I resolve DRAIN-417?', transportError,
    { ...drain, selector: 'fallback', status: 'attached' }],
  ['selector-invalid-json', 'selector', 'How do I resolve DRAIN-417?', invalid,
    { ...drain, selector: 'fallback', status: 'attached' }],
  ['selector-empty-near-negative', 'selector', 'How do I resolve DRAIN-418?', [], { ...none, status: 'no-match' }],
  ['selector-invented-file', 'selector', 'How do I resolve DRAIN-418?', ['project_missing.md'], none],
  ['selector-unrelated-intent', 'selector', 'What is the queue rollback checklist for another project?', invalid, none],
  ['whole-note-keeps-caveat', 'delivery', quartzQuery, [long],
    { ...quartz, delivery: { [long]: 'full' }, maxChars: 12_000 }],
  ['extract-caveat-too-long', 'delivery', quartzQuery, [long],
    { ...only(long), forbidden: [field('orphaned command', /`elm-verify`/u)], delivery: { [long]: 'pointer' }, maxChars: 310 },
    { autoRecallMaxChars: 310 }],
  ['whole-note-keeps-fenced-script-and-conditions', 'delivery', 'Which guard script has the dry-run command?', [fenced],
    { ...only(fenced, field('whole shell fence', /```sh\n# Load the sandbox first\nuse-synthetic-sandbox\n\nguard-script --dry-run\n```\nCaveat:/u)),
      maxChars: 12_000, delivery: { [fenced]: 'full' } }],
  ['different-storage-scopes-same-name', 'session', 'Compare project and user value for LAYERS-289.', [layered, `user/${layered}`],
    { all: [layered, `user/${layered}`], allowed: [layered, `user/${layered}`],
      facts: [{ id: 'project value', file: layered, pattern: /`layer-project`/u },
        { id: 'user value', file: `user/${layered}`, pattern: /`layer-user`/u }] }],
];

export async function runGuardrails(fixture, createSession, writeWorkspace) {
  const details = [];
  const record = (id, bucket, grade) => details.push({ id, bucket, ...grade });
  const expect = (id, bucket, result, rule) => record(id, bucket, scoreEvidence(result, rule));
  const assert = (id, bucket, passed, details = {}) => record(id, bucket, { passed, ...details });
  const session = (selection, configOverrides) => createSession({
    ...fixture, configOverrides, streamImpl: Array.isArray(selection) ? reply(selection) : selection,
  });
  for (const [id, bucket, query, selection, rule, config] of CASES) {
    const turn = await session(selection, config).turn(query);
    expect(id, bucket, turn, rule);
  }

  const pointer = session([long], { autoRecallMaxChars: 310 });
  const pointerTurn = await pointer.turn(quartzQuery);
  pointer.configure({ autoRecallMaxChars: 12_000 });
  const retried = await pointer.turn(quartzQuery);
  const recovered = scoreEvidence(retried, quartz);
  assert('pointer-does-not-deduplicate-the-note', 'session',
    pointerTurn.lastRecall?.delivery?.[0]?.mode === 'pointer' && recovered.passed, { recovery: recovered });

  const multi = session([long]);
  const multiTurn = await multi.turn('For QUARTZ-849 what are the exit code, retention and approval?');
  const multiGrade = scoreEvidence(multiTurn, { ...quartz, maxChars: 12_000, facts: [
    ...quartz.facts, field('retention', /retention to 7 revisions/u), field('retention caveat', /keep audited revisions/u),
    field('approval', /`elm-team`/u),
  ] });
  const repeats = await multi.turn('What is the Elm approval?');
  assert('a-delivered-note-is-deduplicated', 'session', multiGrade.passed && !repeats.text, { initial: multiGrade });

  const followUp = session([]);
  await followUp.turn('We were reviewing the production relay runbook.');
  const followUpTurn = await followUp.turn('那条命令是什么？', { stream: reply([prod]) });
  assert('short-zh-follow-up-keeps-antecedent', 'query',
    followUp.calls.at(-1)?.includes('production relay runbook') === true && scoreEvidence(followUpTurn, production).passed);

  const newTopic = session([]);
  await newTopic.turn('We were reviewing the production relay runbook.');
  await newTopic.turn(quartzQuery);
  assert('standalone-query-does-not-import-old-topic', 'query', !newTopic.calls.at(-1)?.includes('production relay runbook'));

  const tail = session([]);
  const tailTurn = await tail.turn(`${'long synthetic log '.repeat(320)}\nHow do I resolve DRAIN-417?`);
  assert('long-log-preserves-final-question', 'query',
    tail.calls[0]?.includes('How do I resolve DRAIN-417?') === true && scoreEvidence(tailTurn, drain).passed);

  const dismissed = session([exact]);
  dismissed.dismissed.add(`project/${exact}`);
  expect('dismissed-note-remains-excluded', 'session', await dismissed.turn('DRAIN-417?'), none);
  dismissed.flags.use = false;
  dismissed.flags.isolate = true;
  expect('isolation-blocks-attachment', 'session', await dismissed.turn('DRAIN-417?'), { ...none, status: 'isolated' });

  const cancelled = session([exact]);
  const controller = new AbortController();
  controller.abort();
  const cancelledTurn = await cancelled.turn('DRAIN-417?', { signal: controller.signal });
  assert('cancelled-turn-skips-selector', 'session', cancelled.calls.length === 0 && !cancelledTurn.text);

  const changed = session([revision]);
  const prior = await changed.turn('What is the route for LARCH-225?');
  const raw = await fixture.store.readEntry(revision);
  await fixture.store.updateEntry(revision, { content: raw.body.replace('larch-east', 'larch-west') });
  const current = await changed.turn('What is the route for LARCH-225 now?');
  assert('revision-gets-a-new-dedup-key', 'session',
    /`larch-east`/u.test(prior.text) && /`larch-west`/u.test(current.text) && !/`larch-east`/u.test(current.text));

  const drift = session([edge]);
  const driftBefore = await drift.turn('What is the gateway DEFAULT_ROUTE?');
  await writeWorkspace(fixture.workspaceDir, WORKSPACE_FILES_MUTATED);
  try {
    const driftAfter = await drift.turn('What is the gateway DEFAULT_ROUTE now?');
    const grade = scoreEvidence(driftAfter, { ...none, maxChars: 12_000, status: 'filtered-out',
      message: { 'warning': /^Check memory sources: /mu }, forbidden: [field('old route', /`nyc-west`/u)] });
    assert('drift-after-delivered-evidence-is-rechecked', 'provenance',
      driftBefore.lastRecall?.delivery?.[0]?.mode === 'full' && /`nyc-west`/u.test(driftBefore.text) && grade.passed,
      { rerun: grade });
  } finally {
    await writeWorkspace(fixture.workspaceDir, WORKSPACE_FILES_INITIAL);
  }

  const entries = await fixture.store.listEntries('project', { currentOnly: true });
  const target = entries.find((entry) => entry.file === exact);
  const noise = Array.from({ length: 260 }, (_, i) => ({
    file: `project_noise_${i}.md`, name: 'Queue recovery runtime checklist', description: 'Routine queue diagnostics and safeguards. '.repeat(5),
    modified: '2026-01-01', type: 'project', facts: [], bodyTerms: tokenize('Queue recovery runtime checklist routine diagnostics and safeguards'),
  }));
  const large = diagnoseRecallCandidates([...noise, ...entries], 'What is the DRAIN-417 queue recovery?', { maxCandidates: 12 });
  assert('large-pool-keeps-rare-target', 'candidate', large.lookup(exact).offered && large.totalPool > 270 && large.offered <= 12,
    { pool: large.totalPool, offered: large.offered, rank: large.lookup(exact).rank });
  const suppressed = diagnoseRecallCandidates([target], 'DRAIN-417?', { shown: new Set([recallKey(target)]) });
  assert('diagnostic-reports-dedup-not-budget', 'candidate',
    suppressed.lookup(exact).reason === 'already-shown' && suppressed.omittedByBudget === 0);

  for (const [id, passed] of checkScorer()) assert(id, 'scoring', passed);
  return { passed: details.filter((row) => row.passed).length, total: details.length, details };
}

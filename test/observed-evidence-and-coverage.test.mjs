import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCitation, observedEvidenceLine, summarizeToolOutput } from '../src/citation.js';
import { collectToolObservations, toolCoverageGaps } from '../src/dream-agent.js';
import { analyzeClaimSupport } from '../src/dream-evidence.js';
import { currentBody, mergeObservedEvidence, stripObservedEvidence } from '../src/memory-body.js';
import { mountDreamFixture, toolsEnv } from './v10-helpers.mjs';
import { physicalToolResults } from '../src/dream-coverage.js';

const mkCall = (seq, id, command, name = 'shell') => ({
  seq,
  type: 'tool/call',
  time: Date.UTC(2026, 11, 3, 10, seq),
  data: { callId: id, name, arguments: { command } },
});

const mkRes = (seq, id, text, exitCode, time = Date.UTC(2026, 11, 3, 10, seq)) => ({
  seq,
  type: 'tool/result',
  time,
  data: { message: { toolCallId: id, content: [{ type: 'text', text: `${text}\n[exit code: ${exitCode}]` }] } },
});

test('Dream only infers an absent zero marker on a completed host shell call', () => {
  const collect = (name, value, text = 'queued') => physicalToolResults([mkCall(1, 'id', 'check', name),
    { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'id', value, content: [{ type: 'text', text }] } } }]);
  assert.deepEqual(collect('business'), []);
  assert.deepEqual(collect('bash', { kind: 'background' }), []);
  assert.deepEqual(collect('pwsh', { kind: 'foreground', timedOut: true, exitCode: 0 }), []);
  assert.deepEqual(collect('shell', undefined, '[killed by signal: SIGINT]'), []);
  assert.equal(collect('bash', undefined, 'done')[0].exitCode, 0);
  assert.equal(collect('business', undefined, '[exit code: 5]')[0].exitCode, 5);
});

test('citation extracts lossless observedOutput and formats single-line Observed Evidence without secrets', async () => {
  const events = new Map([
    [1, mkCall(1, 'c1', 'kestrel check --env staging', 'kestrel_ops')],
    [2, mkRes(2, 'c1', '27/28 checks passed\nFAILED fx-rates-freshness (stale 31h, limit 24h)\nCHECK_WARN', 5)],
    [3, mkCall(3, 'c2', 'kestrel login', 'kestrel_ops')],
    [4, mkRes(4, 'c2', 'token=sk-1234567890abcdef1234567890abcdef12345678', 1)],
  ]);
  const { evidence } = await checkCitation(
    { session_id: 's1', seq: 2, quote: 'CHECK_WARN' },
    { session: () => events, requireSeq: true },
  );
  assert.equal(evidence.exitCode, 5);
  assert.equal(evidence.toolCommand, 'kestrel check --env staging');
  assert.match(evidence.observedOutput, /limit 24h/u);
  const bullet = observedEvidenceLine(evidence);
  assert.match(bullet, /^-\s+\d{4}-\d{2}-\d{2}\s+\[exit 5\]\s+`kestrel check --env staging`\s+->\s+.*limit 24h/u);

  // Secret-bearing output must never be copied into observedOutput.
  assert.equal(summarizeToolOutput('Authorization: Bearer sk-1234567890abcdef1234567890abcdef12345678'), '');
});

test('mergeObservedEvidence stays inside currentBody, precedes History, and strips cleanly for claim checks', () => {
  const body = 'Staging sync uses full vacuum when bloat is high.\n\n## History\n- Superseded: old rule';
  const merged = mergeObservedEvidence(body, [
    '- 2026-12-03 [exit 6] `kestrel sync --env staging` -> ERROR KST-1205 (waited 120s, bloat 41%)',
    '- 2026-12-03 [exit 6] `kestrel sync --env staging` -> ERROR KST-1205 (waited 120s, bloat 41%)',
  ]);
  const current = currentBody(merged);
  assert.match(current, /## Observed Evidence/u);
  assert.match(current, /waited 120s/u);
  assert.doesNotMatch(current, /Superseded: old rule/u);
  assert.match(merged, /## Observed Evidence[\s\S]+## History/u);
  assert.equal(merged.match(/waited 120s/gu).length, 1);

  const proseOnly = stripObservedEvidence(current);
  assert.doesNotMatch(proseOnly, /Observed Evidence/u);
  assert.doesNotMatch(proseOnly, /waited 120s/u);
  assert.match(proseOnly, /Staging sync uses full vacuum/u);
});

test('analyzeClaimSupport accepts template placeholders, Chinese exit codes, and command numbers while rejecting hallucinations', async () => {
  const events = new Map([
    [1, mkCall(1, 'c1', 'heron lock release --owner ci-bot', 'heron_ops')],
    [2, mkRes(2, 'c1', 'ERROR HERON-409: deploy lock held by ci-bot (automation)\nReleased deploy lock held by ci-bot.', 0)],
    [3, mkCall(3, 'c2', 'kestrel sync --env staging --batch-size 500', 'kestrel_ops')],
    [4, mkRes(4, 'c2', 'ERROR KST-1205: aborted after 1 of 38 batches\nSYNC_DONE rows=1302114 run=r-5547', 6)],
  ]);
  const e1 = (await checkCitation({ session_id: 's1', seq: 2, quote: 'ERROR HERON-409: deploy lock held by ci-bot (automation)\nReleased deploy lock held by ci-bot.' }, { session: () => events })).evidence;
  const e2 = (await checkCitation({ session_id: 's1', seq: 4, quote: 'ERROR KST-1205: aborted after 1 of 38 batches' }, { session: () => events })).evidence;

  assert.deepEqual(analyzeClaimSupport({
    after: '遇到 `ERROR HERON-409: deploy lock held by <owner> (<type>)` 时运行 `heron lock release --owner <owner>`，确认输出 `Released deploy lock held by <owner>.` 且退出码 0。',
    quotes: [e1],
  }).unsupportedClaims, []);

  assert.deepEqual(analyzeClaimSupport({
    after: '`kestrel sync --env staging --batch-size 500` still failed; verify `SYNC_DONE rows=... run=...`.',
    quotes: [e2],
  }).unsupportedClaims, []);

  // Real hallucinated flags or wrong exit codes must still fail.
  assert.match(analyzeClaimSupport({
    after: 'On `ERROR HERON-409`, run `heron lock release --force <owner>` with 退出码 9.',
    quotes: [e1],
  }).unsupportedClaims.join(' '), /--force|exit 9/u);
});

test('collectToolObservations and toolCoverageGaps spot uncited non-zero results and newer successful runs', async (t) => {
  const s1Events = new Map([
    [0, { seq: 0, type: 'user/message', time: Date.UTC(2026, 11, 3, 10, 0), data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'Run deploy' }] } }],
    [1, mkCall(1, 'd1', 'heron deploy --env staging')],
    [2, mkRes(2, 'd1', 'DEPLOY_OK build=8812 health=green', 0, Date.UTC(2026, 11, 3, 10, 1))],
    [3, mkCall(3, 'v1', 'heron verify --env staging')],
    [4, mkRes(4, 'v1', 'VERIFY_PARTIAL billing-webhook 502', 4, Date.UTC(2026, 11, 3, 10, 2))],
  ]);
  const s2Events = new Map([
    [0, { seq: 0, type: 'user/message', time: Date.UTC(2026, 11, 3, 11, 0), data: { source: { kind: 'user' }, role: 'user', content: [{ type: 'text', text: 'Run deploy again' }] } }],
    [1, mkCall(1, 'd2', 'heron deploy --env staging')],
    [2, mkRes(2, 'd2', 'DEPLOY_OK build=8820 health=green', 0, Date.UTC(2026, 11, 3, 11, 1))],
  ]);

  const obs = collectToolObservations([
    { id: 's1', createdAt: Date.UTC(2026, 11, 3, 10, 0), bounds: { all: s1Events } },
    { id: 's2', createdAt: Date.UTC(2026, 11, 3, 11, 0), bounds: { all: s2Events } },
  ]);
  assert.equal(obs.nonzero.length, 1);
  assert.equal(obs.nonzero[0].exitCode, 4);
  assert.equal(obs.latestRepeatedSuccess.length, 1);
  assert.match(obs.latestRepeatedSuccess[0].output, /build=8820/u);

  const citedOld = (await checkCitation(
    { session_id: 's1', seq: 2, quote: 'DEPLOY_OK build=8812 health=green' },
    { session: () => s1Events },
  )).evidence;
  const gaps = toolCoverageGaps(obs, [citedOld]);
  assert.equal(gaps.uncitedNonzero.length, 1);
  assert.equal(gaps.uncitedNonzero[0].exitCode, 4);
  assert.equal(gaps.newerSuccess.length, 1);
  assert.match(gaps.newerSuccess[0].output, /build=8820/u);

  // End-to-end inside DreamAgent: direct note gets ## Observed Evidence, wiki does not,
  // and done:true surfaces the Coverage Meter once before ending.
  const env = await toolsEnv(t, { autoDreamEnabled: false });
  const sessions = { s1: [...s1Events.values()], s2: [...s2Events.values()] };
  env.host.services.sessionQuery = {
    filterSessions: async () => [
      { header: { id: 's1', cwd: env.workspaceDir, createdAt: Date.UTC(2026, 11, 3, 10, 0) } },
      { header: { id: 's2', cwd: env.workspaceDir, createdAt: Date.UTC(2026, 11, 3, 11, 0) } },
    ],
    readSession: async (id) => ({ events: structuredClone(sessions[id] ?? []) }),
  };
  const parent = { id: 'lead-cov', session: { header: { id: 'lead-cov', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };
  let firstDoneReply = '';
  let secondDoneReply = '';
  env.host.services.subagents = {
    async startActivation(spec) {
      assert.match(spec.prompt[0].text, /Observed tool outcomes across offered sessions/u);
      assert.match(spec.prompt[0].text, /build=8820/u);
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        firstDoneReply = await invoke('dream_submit', {
          changes: [{
            file: 'project_deploy.md',
            op: 'write',
            name: 'Deploy',
            type: 'project',
            body: 'Deploy prints DEPLOY_OK.',
            citations: [{ session_id: 's1', seq: 2, quote: 'DEPLOY_OK build=8812 health=green' }],
          }],
          skipped_sessions: ['s1', 's2'],
          done: true,
        });
        secondDoneReply = await invoke('dream_submit', {
          changes: [{
            file: 'project_deploy.md',
            op: 'write',
            name: 'Deploy',
            type: 'project',
            body: 'Latest staging deploy is build 8820; verify returns VERIFY_PARTIAL on staging.',
            citations: [
              { session_id: 's2', seq: 2, quote: 'DEPLOY_OK build=8820 health=green' },
              { session_id: 's1', seq: 4, quote: 'VERIFY_PARTIAL billing-webhook 502' },
            ],
          }],
          done: true,
        });
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  const run = await env.runtime.dream({ pctx: env.pctx, agent: parent });
  assert.equal(run.ready, true, run.error);
  assert.match(firstDoneReply, /Coverage meter before finishing/u);
  assert.match(firstDoneReply, /VERIFY_PARTIAL/u);
  assert.match(firstDoneReply, /build=8820/u);
  assert.match(secondDoneReply, /structured_output/u);
  const switched = await env.runtime.switchDream({ pctx: env.pctx, runId: run.runId });
  assert.equal(switched.ok, true, JSON.stringify(switched));
  const saved = await env.pctx.store.readEntry('project_deploy.md');
  assert.match(saved.body, /## Observed Evidence/u);
  assert.match(saved.body, /\[exit 4\].*VERIFY_PARTIAL/u);
  assert.match(saved.body, /\[exit 0\].*build=8820/u);
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '../src/config.js';
import { buildPaths } from '../src/paths.js';
import { MemoryStore } from '../src/store.js';
import { attachRecall, rankForQuery, recallManifest } from '../src/recall.js';
import { citationProofs } from '../src/dream-evidence.js';
import { checkCitations } from '../src/citation.js';
import { runToolLoop } from '../src/tool-loop.js';
import { isScaffoldEnabled, resolveScaffolds, SCAFFOLD_IDS } from '../src/scaffolds.js';
import { annotateTrust } from '../src/status.js';
import { isFailureRecall, parseRecall } from '../web/recall-row.js';
import { normalizeStatus } from '../web/normalize.js';
import { toolsEnv } from './v10-helpers.mjs';

test('scaffold registry resolves defaults, env disable list, wildcard, and explicit overrides', () => {
  const defaults = resolveScaffolds(undefined, {});
  for (const id of SCAFFOLD_IDS) assert.equal(defaults[id], true);

  const envDisabled = resolveScaffolds(undefined, { CC_MEMORY_DISABLE_SCAFFOLDS: 'zhAliases, claimSupportRegex' });
  assert.equal(envDisabled.zhAliases, false);
  assert.equal(envDisabled.claimSupportRegex, false);
  assert.equal(envDisabled.idfRank, true);

  const allOff = resolveScaffolds({ literalFallback: true }, { CC_MEMORY_DISABLE_SCAFFOLDS: 'all' });
  assert.equal(allOff.literalFallback, true, 'explicit config override wins over env');
  assert.equal(allOff.zhAliases, false);
  assert.equal(allOff.digestFold, false);
  assert.equal(isScaffoldEnabled(defaults, 'nonexistent'), false);
});

test('disabling recall scaffolds turns off heuristics while preserving kernel safety (secrets + source drift)', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-scaffolds-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const workspaceDir = path.join(root, 'workspace');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(path.join(workspaceDir, 'deploy.sh'), 'echo v1\n');
  const memoryRoot = path.join(root, 'memory-root');
  const paths = buildPaths({ memoryRoot, projectRoot: workspaceDir });
  const allOff = resolveScaffolds(undefined, { CC_MEMORY_DISABLE_SCAFFOLDS: 'all' });
  const cfg = resolveConfig({ memoryRoot, recallMode: 'model', autoRecallWholeStore: false, scaffolds: allOff });
  const store = new MemoryStore({ paths, getConfig: () => cfg });

  await store.writeRawEntry('project_deploy.md', {
    scope: 'project', type: 'project', name: 'Deploy playbook',
    description: 'Run deployment rollback check',
    body: 'STATUS: current\nUse `heron rollback` for failed deployments.',
    sources: ['deploy.sh'],
    sourceVersions: ['deploy.sh@sha256:0000000000000000'],
  });
  await fs.writeFile(
    path.join(paths.memoryDir, 'project_secret.md'),
    '---\nname: Secret note\ndescription: API token note\ntype: project\n---\n\nSTATUS: current\nToken sk-1234567890abcdef1234567890abcdef for deploy.\n',
    'utf8',
  );
  await store.writeRawEntry('project_staging.md', {
    scope: 'project', type: 'project', name: 'Staging fix',
    description: 'HERON-503 staging fix',
    body: 'STATUS: current\nMemory kind: procedure\nApplies when: staging\nVerify with: check\nHERON-503: rebuild manifest.',
  });

  const entries = (await store.listEntries('project', { currentOnly: true }))
    .map((e) => ({ ...e, scope: 'project', project: paths.projectDir }));

  // zhAliases disabled: Chinese query no longer expands English alias 'rollback' / 'deploy'.
  const manifestNoAlias = recallManifest(entries, { query: '怎么回滚部署', scaffolds: allOff });
  assert.deepEqual(manifestNoAlias.matchedAliases, []);

  // literalFallback disabled: selector timeout attaches nothing even for unique HERON-503.
  let preStep = null;
  let lastRecall = null;
  const agent = { id: 'sess-ablate' };
  const agentCtx = { on: (ev, fn) => { if (ev === 'agent/pre-step') preStep = fn; return () => {}; } };
  const project = {
    store, paths,
    state: {
      readRecallDismissals: async () => new Set(),
      snapshot: () => ({ wikiCorrections: {}, recallOutcomes: {} }),
      noteRecallSourceCheck: async () => {},
    },
  };
  let mockReply = null;
  const runtime = {
    ctx: {
      get: (name) => {
        if (name === 'llm') {
          return {
            stream: () => (async function* () {
              if (mockReply === 'error') throw new Error('transport down');
              yield { type: 'text-delta', text: mockReply };
              yield { type: 'finish', reason: { kind: 'stop' } };
            })(),
          };
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) };
        return undefined;
      },
    },
    forAgent: async () => project,
    userContext: async () => null,
    sessionFlags: () => ({ use: true }),
    getLastRecall: () => lastRecall,
    setLastRecall: (_id, info) => { lastRecall = info; },
    track: () => {},
  };
  attachRecall({ agent, agentCtx, runtime, config: () => cfg });

  mockReply = 'error';
  const m1 = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'HERON-503 failed' }] }];
  const r1 = await preStep({ messages: m1 }, async () => ({ kind: 'enter', messages: [...m1] }));
  assert.equal(r1.messages.length, 1, 'literalFallback off: transport error attaches nothing');

  // Kernel safety STILL holds with all scaffolds off: drifted source is blocked (filtered-out), secret note is never attached.
  mockReply = '{"selected_memories":["project_deploy.md","project_secret.md"]}';
  const m2 = [{ id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'deploy and token' }] }];
  const r2 = await preStep({ messages: m2 }, async () => ({ kind: 'enter', messages: [...m2] }));
  assert.equal(lastRecall.status, 'filtered-out');
  const attachedText = r2.messages.at(-1)?.content?.[0]?.text ?? '';
  assert.doesNotMatch(attachedText, /sk-1234567890abcdef/u);
  assert.doesNotMatch(attachedText, /heron rollback/u);
});

test('disabling claimSupportRegex skips regex prose holds while preserving physical citation & delete checks', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-evidence-ablate-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const cfg = resolveConfig({ memoryRoot: path.join(root, 'm') });
  const paths = buildPaths({ memoryRoot: cfg.memoryRoot, projectRoot: path.join(root, 'w') });
  const shadowStore = new MemoryStore({ paths, getConfig: () => cfg });
  await shadowStore.writeRawEntry('project_note.md', {
    scope: 'project', type: 'project', name: 'Note', description: 'Desc',
    body: 'STATUS: current\nProduction deploys use port 9090 and target prod-eu-2.',
  });

  const evidence = [{ file: 'project_note.md', verified: true, role: 'user', quote: 'Staging deploys use port 8080.' }];
  const diff = { files: [{ file: 'project_note.md', action: 'added' }, { file: 'project_old.md', action: 'removed' }] };

  const withRegex = await citationProofs({ diff, shadowStore, baseStore: null, links: {}, evidence, useClaimSupportRegex: true });
  const withoutRegex = await citationProofs({ diff, shadowStore, baseStore: null, links: {}, evidence, useClaimSupportRegex: false });

  assert.equal(withRegex[0].kind, 'citation');
  assert.ok(withRegex[0].unsupportedClaims.length > 0, 'regex scaffold flags unsupported value/scope');
  assert.equal(withoutRegex[0].kind, 'citation', 'physical citation check still holds');
  assert.deepEqual(withoutRegex[0].unsupportedClaims, [], 'regex prose check skipped when scaffold disabled');
  assert.equal(withoutRegex[0].requiresExplicitReview, false);
  assert.equal(withoutRegex[1].kind, 'missing', 'missing citation still requires explicit review');
  assert.equal(withoutRegex[1].highImpact, true, 'deletion remains highImpact');
});

test('runToolLoop appends transparent meter to tool replies without breaking repeat detection', async () => {
  const seenToolReplies = [];
  let turnIndex = 0;
  const ctx = {
    get: (name) => name !== 'llm' ? undefined : {
      stream: (request) => {
        const lastTool = request.messages.findLast((m) => m.role === 'tool');
        if (lastTool) seenToolReplies.push(lastTool.content[0].text);
        turnIndex += 1;
        return (async function* () {
          if (turnIndex <= 2) {
            yield { type: 'block-end', block: { type: 'tool-call', id: `c${turnIndex}`, name: 'ping', arguments: { n: turnIndex } } };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
          } else {
            yield { type: 'text-delta', text: 'DONE' };
            yield { type: 'finish', reason: { kind: 'stop' } };
          }
        })();
      },
    },
  };
  const loop = await runToolLoop({
    ctx,
    model: { provider: 'fake', model: 'm' },
    prompt: 'test',
    tools: [{ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }],
    maxTurns: 4,
    executeTool: async ({ arguments: args }) => ({ ok: true, n: args.n }),
    formatMeter: ({ turnsRemaining }) => `[meter: turns_remaining=${turnsRemaining}]`,
  });
  assert.equal(loop.stopped, 'stop');
  assert.equal(seenToolReplies.length, 2);
  assert.match(seenToolReplies[0], /\[meter: turns_remaining=3\]$/u);
  assert.match(seenToolReplies[1], /\[meter: turns_remaining=2\]$/u);
});

test('memory_read and automatic recall expose objective outcome meters for the current revision', async (t) => {
  const env = await toolsEnv(t);
  await env.pctx.store.writeRawEntry('project_meter.md', {
    scope: 'project', type: 'project', name: 'Meter note', description: 'HERON-503 fix',
    body: 'STATUS: current\nHERON-503: run `heron rebuild`.',
  });
  const entry = await env.pctx.store.readEntry('project_meter.md');
  await env.pctx.state.recordRecallOutcomeSignal(['project_meter.md'], 'helped', 1000, {
    revision: entry.revision, receipt: 'r1', evidence: { sessionId: 's1', seq: 5 },
  });
  await env.pctx.state.recordRecallOutcomeSignal(['project_meter.md'], 'helped', 2000, {
    revision: entry.revision, receipt: 'r2', evidence: { sessionId: 's2', seq: 8 },
  });

  const read = env.runtime.memoryTools.get('memory_read');
  const parent = { id: 'sess-meter', session: { header: { id: 'sess-meter', cwd: env.workspaceDir } } };
  const payload = await read.execute({ file: 'project_meter.md' }, { agent: parent });
  assert.deepEqual(payload.outcomes, { helped: 2, executed: 0, failed: 0, contradicted: 0 });

  // status.js annotateTrust & web normalizeStatus surface current-revision outcomes only.
  const entries = await env.pctx.store.listEntries('project');
  const annotated = await annotateTrust(env.pctx.store, entries, {
    recallOutcomes: env.pctx.state.snapshot().recallOutcomes,
  });
  // Two sessions recovered with no named environment and no failure: the ranking bar, so the badge too.
  const panel = { helped: 2, executed: 0, failed: 0, contradicted: 0, verified: true, pendingReview: false };
  assert.deepEqual(annotated[0].outcomes, panel);
  const normalized = normalizeStatus({ entries: annotated });
  assert.deepEqual(normalized.entries[0].outcomes, panel);
});

test('web RecallRow parser handles outcome meters and detects tool-failure recalls', () => {
  const failureRecall = [
    '<system-reminder>',
    'Recent tool failure. Use this prior evidence only when its conditions fit the current task.',
    '## project/project_heron_503.md (updated 2026-12-03) [outcomes: helped=2, failed=0]',
    'HERON-503: run `heron rebuild`.',
    '</system-reminder>',
  ].join('\n');
  assert.equal(isFailureRecall(failureRecall), true);
  const parsed = parseRecall(failureRecall);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].scope, 'project');
  assert.equal(parsed[0].file, 'project_heron_503.md');
  assert.equal(parsed[0].outcomes, 'helped=2, failed=0');
  assert.match(parsed[0].body, /heron rebuild/u);

  const regularRecall = '<system-reminder>\n## project/project_guide.md (updated 2026-12-03)\nNormal body.\n</system-reminder>';
  assert.equal(isFailureRecall(regularRecall), false);
  const regularParsed = parseRecall(regularRecall);
  assert.equal(regularParsed.length, 1);
  assert.equal(regularParsed[0].outcomes, undefined);
});

test('cited tool-result evidence preserves toolName so claim support accepts naming the cited tool', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-toolname-cite-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const cfg = resolveConfig({ memoryRoot: path.join(root, 'm') });
  const paths = buildPaths({ memoryRoot: cfg.memoryRoot, projectRoot: path.join(root, 'w') });
  const shadowStore = new MemoryStore({ paths, getConfig: () => cfg });
  await shadowStore.writeRawEntry('project_fixture.md', {
    scope: 'project', type: 'project', name: 'Fixture recovery', description: 'Desc',
    body: 'STATUS: current\nObserved via `release_cycle_fixture`: `HERON-503` recovers with `heron release --env staging --action ops_qm7v2n4r`.',
  });
  const events = new Map([
    [19, { seq: 19, type: 'tool/call', data: { id: 'c1', name: 'release_cycle_fixture', arguments: { command: 'heron release --env staging --action ops_qm7v2n4r' } } }],
    [20, { seq: 20, type: 'tool/result', data: { toolCallId: 'c1', content: [{ type: 'text', text: 'Error: HERON-503\nManifest rebuilt.\n[exit code: 0]' }] } }],
  ]);
  const checked = await checkCitations([{ session_id: 's1', seq: 20, quote: 'Error: HERON-503' }], { session: () => events });
  assert.equal(checked.evidence.length, 1);
  assert.equal(checked.evidence[0].toolName, 'release_cycle_fixture');
  const proofs = await citationProofs({
    diff: { files: [{ file: 'project_fixture.md', action: 'added' }] },
    shadowStore,
    baseStore: null,
    links: {},
    evidence: [{ ...checked.evidence[0], file: 'project_fixture.md' }],
    useClaimSupportRegex: true,
  });
  assert.deepEqual(proofs[0].unsupportedClaims, []);
});

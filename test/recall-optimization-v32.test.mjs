import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { TUNING } from '../src/config.js';
import { buildPaths } from '../src/paths.js';
import { MemoryStore } from '../src/store.js';
import { expandQueryTerms } from '../src/recall-aliases.js';
import { attachRecall, buildRecallText, rankForQuery, recallManifest, RECALL_SOURCE_KIND } from '../src/recall.js';
import { testConfig } from './helpers.mjs';

async function makeTempStore(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-opt-test-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const workspaceDir = path.join(tmp, 'ws');
  const memoryRoot = path.join(tmp, 'mem');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(memoryRoot, { recursive: true });
  const config = testConfig({ memoryRoot });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });
  return { paths, store, config };
}

async function runPreStep({ store, paths, query, streamImpl, configOverrides = {} }) {
  const cfg = testConfig({
    memoryRoot: path.dirname(path.dirname(paths.projectDir)),
    recallMode: 'model',
    autoRecallWholeStore: false,
    ...configOverrides,
  });
  let lastRecall = null;
  let handler = null;
  const agent = { id: 'sess-opt-test' };
  const agentCtx = {
    on(event, fn) {
      if (event === 'agent/pre-step') handler = fn;
      return () => {};
    },
  };
  const project = {
    store,
    paths,
    state: {
      readRecallDismissals: async () => new Set(),
      snapshot: () => ({ wikiCorrections: {} }),
      noteRecallSourceCheck: async () => {},
    },
  };
  const runtime = {
    ctx: {
      get: (name) => {
        if (name === 'llm') return { stream: streamImpl };
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'mock', model: 'fast' }) };
        return undefined;
      },
    },
    forAgent: async () => project,
    userContext: async () => null,
    sessionFlags: () => ({ learn: true }),
    setLastRecall: (_id, info) => { lastRecall = info; },
    track: () => {},
  };
  attachRecall({ agent, agentCtx, runtime, config: () => cfg });
  const messages = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: query }] }];
  const decision = await handler({ messages }, async () => ({ kind: 'enter', messages: [...messages] }));
  const recallMsg = decision.messages.find((m) => m?.source?.kind === RECALL_SOURCE_KIND);
  return { text: recallMsg?.content?.[0]?.text ?? '', lastRecall };
}

test('expandQueryTerms matches Chinese aliases inside continuous sentences without spaces', () => {
  const res = expandQueryTerms('上次预发布部署报错怎么排查和回滚的？');
  assert.ok(res.matchedAliases.includes('staging'), 'should expand 预发布 -> staging');
  assert.ok(res.matchedAliases.includes('deploy'), 'should expand 部署 -> deploy');
  assert.ok(res.matchedAliases.includes('error'), 'should expand 报错 -> error');
  assert.ok(res.matchedAliases.includes('rollback'), 'should expand 回滚 -> rollback');
  assert.ok(res.expanded.includes('w:staging'));
  assert.ok(res.expanded.includes('w:rollback'));
});

test('scoped procedures skip other environments and snapshots deliver only verification guidance', async (t) => {
  const { store, paths } = await makeTempStore(t);
  const file = 'project_preview_state.md';
  const write = (kind) => store.writeRawEntry(file, {
    type: 'project', name: 'Preview deployment state', description: 'Preview deployment build 8812',
    body: 'Memory kind: ' + kind + '\nObservation: preview build was 8812.\nApplies when: preview\nVerify with: check the current build log.',
  });
  const select = () => (async function* () {
    yield { type: 'text-delta', text: JSON.stringify({ selected_memories: [file] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  await write('snapshot');
  // The index keeps the note's own line (the agent and the selector read its
  // description) and marks it; the observed value is still held back from recall below.
  const indexLine = (await store.injectedIndex()).text;
  assert.match(indexLine, /\[Preview deployment state\]\(project_preview_state.md\) — Preview deployment build 8812 \(historical observation: verify the current state before use\)/u);
  const preview = await runPreStep({ store, paths, query: 'What is the current preview deployment build?', streamImpl: select });
  assert.match(preview.text, /Verify with: check the current build log/u);
  assert.doesNotMatch(preview.text, /8812/u);
  await write('procedure');
  const other = await runPreStep({ store, paths, query: 'What is the production build?', streamImpl: select });
  assert.equal(other.text, '');
});

test('rankForQuery uses IDF so rare codes and bilingual aliases outrank high-frequency distractors', async (t) => {
  const { store, paths } = await makeTempStore(t);
  for (let i = 0; i < 20; i += 1) {
    await store.writeRawEntry(`project_noise_${i}.md`, {
      scope: 'project',
      type: 'project',
      name: `Routine deploy ${i}`,
      description: 'Routine staging deploy and release check',
      body: 'STATUS: current\n常规项目部署、预发布、报错排查与发布检查清单。Routine deploy staging release check.',
    });
  }
  await store.writeRawEntry('project_db_timeout.md', {
    scope: 'project',
    type: 'project',
    name: 'Postgres migration lock timeout',
    description: 'Diagnose production Postgres migration timeouts via pg_stat_activity',
    body: 'STATUS: current\nProduction Postgres schema migration lock timeout: check pg_stat_activity and use CREATE INDEX CONCURRENTLY.',
  });
  await store.writeRawEntry('project_pollen_fix.md', {
    scope: 'project',
    type: 'project',
    name: 'Pollen manifest stale fix',
    description: 'Recovery for POLLEN_GATE_STALE exit 17',
    body: 'STATUS: current\nWhen staging check fails with POLLEN_GATE_STALE, run pollen-manifest rebuild.',
  });

  const entries = (await store.listEntries('project', { currentOnly: true }))
    .map((e) => ({ ...e, scope: 'project', project: paths.projectDir }));

  const zhRanked = rankForQuery([...entries], '线上数据库迁移超时卡住了怎么处理？');
  assert.equal(zhRanked[0].file, 'project_db_timeout.md');

  const idRanked = rankForQuery([...entries], 'Staging deploy check hit POLLEN_GATE_STALE');
  assert.equal(idRanked[0].file, 'project_pollen_fix.md');
});

test('recallManifest preserves description floor alongside body match excerpts', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('feedback_style.md', {
    scope: 'project',
    type: 'feedback',
    name: 'Release note style',
    description: 'Only for Chinese release notes: put user impact first, keep exact command spelling, avoid stiff prose',
    body: 'STATUS: current\n写发布说明时第一段先写影响范围，再列具体改动步骤，命令行和文件名原样保留。',
  });
  const entries = (await store.listEntries('project', { currentOnly: true }))
    .map((e) => ({ ...e, scope: 'project', project: paths.projectDir }));
  const manifest = recallManifest(entries, { query: '发布说明影响范围和文风要求' });
  const line = manifest.text.split('\n')[0];
  assert.ok(line.includes(' | match: '), 'should include match hint');
  const desc = line.slice(line.indexOf(': ') + 2, line.indexOf(' | match: '));
  assert.ok(desc.length >= 90, `description should retain at least 90 chars, got ${desc.length}: ${desc}`);
});

test('fallback resolves Wiki + cited source collision while still abstaining on independent ties', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('project_heron_503.md', {
    scope: 'project',
    type: 'project',
    name: 'Heron 503 fix',
    description: 'HERON-503 cache mismatch fix',
    body: 'STATUS: current\nHERON-503 fix: run heron-cache purge --scope=edge-manifest.',
  });
  await store.writeRawEntry('wiki_heron_ops.md', {
    scope: 'project',
    type: 'wiki',
    name: 'Heron ops handbook',
    description: 'Use for HERON-503 recovery',
    wiki: { cited: ['project_heron_503.md'], category: 'troubleshooting' },
    body: 'STATUS: current\nHERON-503 recovery: run heron-cache purge --scope=edge-manifest and verify HERON_OK_200.',
  });
  await store.writeRawEntry('project_pollen.md', {
    scope: 'project',
    type: 'project',
    name: 'Pollen gate',
    description: 'POLLEN_GATE_STALE recovery',
    body: 'STATUS: current\nOn POLLEN_GATE_STALE run pollen-manifest rebuild.',
  });
  await store.writeRawEntry('project_env_a.md', {
    scope: 'project',
    type: 'project',
    name: 'Staging DRAIN-901',
    description: 'Staging DRAIN-901 handling',
    body: 'STATUS: current\nDRAIN-901 in staging: restart worker.',
  });
  await store.writeRawEntry('project_env_b.md', {
    scope: 'project',
    type: 'project',
    name: 'Prod DRAIN-901',
    description: 'Prod DRAIN-901 handling',
    body: 'STATUS: current\nDRAIN-901 in production: page oncall.',
  });

  const badStream = () => (async function* () {
    yield { type: 'text-delta', text: 'not json' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();

  const wikiRes = await runPreStep({ store, paths, query: 'HERON-503?', streamImpl: badStream });
  assert.deepEqual(wikiRes.lastRecall.attached, ['wiki_heron_ops.md']);

  const upperSnakeRes = await runPreStep({ store, paths, query: 'Hit POLLEN_GATE_STALE, what now?', streamImpl: badStream });
  assert.deepEqual(upperSnakeRes.lastRecall.attached, ['project_pollen.md']);

  const tieRes = await runPreStep({ store, paths, query: 'How to handle DRAIN-901?', streamImpl: badStream });
  assert.deepEqual(tieRes.lastRecall.attached, []);
  assert.equal(tieRes.lastRecall.status, 'invalid-reply');
});

test('multi-field recall attaches the whole note with every caveat, or only a pointer when it cannot fit', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('project_juniper.md', {
    scope: 'project',
    type: 'project',
    name: 'Juniper release policy',
    description: 'Freeze window, rollback count, and routing',
    body: [
      'STATUS: current',
      '',
      '## Freeze Window',
      'Weekly release freeze starts Thursday 20:00 UTC.',
      'Caveat: Security hotfixes need two approvals.',
      '',
      '## Long Background Section',
      'Routine checklist and operational notes for release engineers. '.repeat(20),
      '',
      '## Staging Route',
      'Staging routes through snow-v3 with dataset sakura-17.',
      'Caveat: Never apply staging overrides to production.',
    ].join('\n'),
  });
  const okStream = () => (async function* () {
    yield { type: 'text-delta', text: JSON.stringify({ selected_memories: ['project_juniper.md'] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const query = 'What is the Juniper freeze window and staging route?';
  const { text } = await runPreStep({ store, paths, query, streamImpl: okStream, configOverrides: { autoRecallMaxChars: 2_000 } });
  assert.match(text, /Thursday 20:00 UTC/);
  assert.match(text, /Security hotfixes need two approvals/);
  assert.match(text, /snow-v3/);
  assert.match(text, /Never apply staging overrides to production/);
  assert.match(text, /Routine checklist/, 'the note is not sliced into matched passages');
  assert.ok(text.length <= 2_000);
  const tight = await runPreStep({ store, paths, query, streamImpl: okStream, configOverrides: { autoRecallMaxChars: 900 } });
  assert.match(tight.text, /use memory_read for the rest/);
  assert.doesNotMatch(tight.text, /Thursday 20:00 UTC|snow-v3/, 'no slice stands in for the note');
  assert.ok(tight.text.length <= 900);
});

test('renderRecallItems deduplicates a synthesized Wiki guide with rewritten headings while keeping stub Wikis', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('project_heron_409.md', {
    scope: 'project',
    type: 'project',
    name: 'Heron 409 lock policy',
    description: 'Exit code 42 on HERON-409',
    body: [
      'STATUS: current',
      '',
      '## Lock Rules',
      'HERON-409 returns exit code 42 when a deploy lock is already held.',
      'If held by `ci-bot`, run `heron-lock clear --owner ci-bot --force`.',
    ].join('\n'),
  });
  await store.writeRawEntry('wiki_heron_ops.md', {
    scope: 'project',
    type: 'wiki',
    name: 'Heron ops handbook',
    description: 'Use for HERON-409 lock recovery',
    wiki: { cited: ['project_heron_409.md'], category: 'troubleshooting' },
    body: [
      'STATUS: current',
      '',
      '## HERON-409 Deploy Lock',
      'Exit code 42 means a deploy lock is already held. When `ci-bot` owns it, run `heron-lock clear --owner ci-bot --force`.',
    ].join('\n'),
  });
  await store.writeRawEntry('wiki_heron_stub.md', {
    scope: 'project',
    type: 'wiki',
    name: 'Heron stub index',
    description: 'Pointer to HERON-409 note',
    wiki: { cited: ['project_heron_409.md'], category: 'troubleshooting' },
    body: 'STATUS: current\nFor HERON-409 lock rules, check the cited note.',
  });

  const synthStream = () => (async function* () {
    yield { type: 'text-delta', text: JSON.stringify({ selected_memories: ['project_heron_409.md', 'wiki_heron_ops.md'] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const synthRes = await runPreStep({
    store,
    paths,
    query: 'HERON-409 held by ci-bot',
    streamImpl: synthStream,
  });
  assert.deepEqual(synthRes.lastRecall.attached, ['wiki_heron_ops.md']);

  const stubStream = () => (async function* () {
    yield { type: 'text-delta', text: JSON.stringify({ selected_memories: ['project_heron_409.md', 'wiki_heron_stub.md'] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const stubRes = await runPreStep({
    store,
    paths,
    query: 'HERON-409 held by ci-bot',
    streamImpl: stubStream,
  });
  assert.ok(stubRes.lastRecall.attached.includes('project_heron_409.md'));
  assert.equal(TUNING.recallTimeoutMs, 6_000);
});

test('pre-prod and pre-production queries are scoped to staging, not production', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('project_relay_stage.md', {
    scope: 'project',
    type: 'project',
    name: 'Staging relay fix',
    description: 'Staging RELAY-601 fix',
    body: 'STATUS: current\nRELAY-601 in staging: run `apply-stage`.',
  });
  await store.writeRawEntry('project_relay_prod.md', {
    scope: 'project',
    type: 'project',
    name: 'Production relay fix',
    description: 'Production RELAY-601 fix',
    body: 'STATUS: current\nRELAY-601 in production: run `restart-prod`.',
  });
  const badStream = () => (async function* () {
    yield { type: 'text-delta', text: 'invalid' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  for (const query of ['RELAY-601 in pre-prod?', 'How to fix RELAY-601 in pre-production?']) {
    const { text, lastRecall } = await runPreStep({ store, paths, query, streamImpl: badStream });
    assert.deepEqual(lastRecall.attached, ['project_relay_stage.md']);
    assert.match(text, /apply-stage/);
    assert.doesNotMatch(text, /restart-prod/);
  }
});

test('recall selector sends reasoningEffort off for DeepSeek routes and omits it for non-DeepSeek routes', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('project_deploy.md', {
    scope: 'project',
    type: 'project',
    name: 'Deploy guide',
    description: 'Production deploy steps',
    body: 'STATUS: current\nRun `pnpm deploy:prod`.',
  });
  const captureEffort = async (selection, resolveModelInfo) => {
    let seenEffort;
    const cfg = testConfig({
      memoryRoot: path.dirname(path.dirname(paths.projectDir)),
      recallMode: 'model',
      autoRecallWholeStore: false,
    });
    let handler = null;
    const agent = { id: `sess-${selection.provider}-${Math.random()}` };
    const agentCtx = { on: (ev, fn) => { if (ev === 'agent/pre-step') handler = fn; return () => {}; } };
    const project = {
      store,
      paths,
      state: { readRecallDismissals: async () => new Set(), snapshot: () => ({ wikiCorrections: {} }), noteRecallSourceCheck: async () => {} },
    };
    const runtime = {
      ctx: {
        get: (name) => {
          if (name === 'llm') {
            return {
              ...(resolveModelInfo ? { resolveModelInfo } : {}),
              stream: (opts) => {
                seenEffort = opts.reasoningEffort;
                return (async function* () {
                  yield { type: 'text-delta', text: '{"selected_memories":[]}' };
                  yield { type: 'finish', reason: { kind: 'stop' } };
                })();
              },
            };
          }
          if (name === 'agentDefaultModel') return { currentSelection: () => selection };
          return undefined;
        },
      },
      forAgent: async () => project,
      userContext: async () => null,
      sessionFlags: () => ({ learn: true }),
      setLastRecall: () => {},
      track: () => {},
    };
    attachRecall({ agent, agentCtx, runtime, config: () => cfg });
    const messages = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'How do we deploy?' }] }];
    await handler({ messages }, async () => ({ kind: 'enter', messages: [...messages] }));
    return seenEffort;
  };

  assert.equal(await captureEffort({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }), 'off');
  assert.equal(await captureEffort({ provider: 'deepseek', model: 'deepseek-flash' }), 'off');
  assert.equal(
    await captureEffort(
      { provider: 'deepseek-official', model: 'deepseek-reasoner-only', reasoningEffort: 'high' },
      async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
    ),
    undefined,
  );
  assert.equal(await captureEffort({ provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' }), undefined);
});

test('empty-pool tool failure does not burn turn budget and tool-call arguments supply staging scope', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('project_heron_503.md', {
    scope: 'project',
    type: 'project',
    name: 'HERON-503 staging fix',
    description: 'Consult when HERON-503 occurs in staging',
    body: 'STATUS: current\n## Staging only\n\nHERON-503: Run `heron rebuild --env staging` then recheck.',
  });
  const cfg = testConfig({
    memoryRoot: path.dirname(path.dirname(paths.projectDir)),
    recallMode: 'model',
    autoRecallWholeStore: false,
    recallAfterToolFailure: true,
  });
  let preStep = null;
  let onSessionEvent = null;
  let selectorCalls = 0;
  let lastRecall = null;
  const agent = { id: 'sess-tool-budget' };
  const agentCtx = {
    on: (ev, fn) => {
      if (ev === 'agent/pre-step') preStep = fn;
      if (ev === 'session/event') onSessionEvent = fn;
      return () => {};
    },
  };
  const project = {
    store,
    paths,
    state: {
      readRecallDismissals: async () => new Set(),
      snapshot: () => ({ wikiCorrections: {}, recallOutcomes: {} }),
      noteRecallSourceCheck: async () => {},
    },
  };
  const runtime = {
    ctx: {
      get: (name) => {
        if (name === 'llm') {
          return {
            stream: (opts) => {
              selectorCalls += 1;
              const text = opts.messages?.[0]?.content?.[0]?.text ?? '';
              const reply = text.includes('Recent tool failure (observed data):\nHERON-503')
                ? '{"selected_memories":["project_heron_503.md"]}'
                : '{"selected_memories":[]}';
              return (async function* () {
                yield { type: 'text-delta', text: reply };
                yield { type: 'finish', reason: { kind: 'stop' } };
              })();
            },
          };
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) };
        return undefined;
      },
    },
    forAgent: async () => project,
    userContext: async () => null,
    sessionFlags: () => ({ learn: true }),
    getLastRecall: () => lastRecall,
    setLastRecall: (_id, info) => { lastRecall = info; },
    track: () => {},
  };
  attachRecall({ agent, agentCtx, runtime, config: () => cfg });

  // Step 1: Opening prompt mentions no error code and no environment.
  const openingMessages = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check why deployment failed.' }] }];
  await preStep({ turn: 1, step: 1, messages: openingMessages }, async () => ({ kind: 'enter', messages: [...openingMessages] }));
  assert.equal(selectorCalls, 1);

  // Step 1 tool call fails with an unrelated error not present in any memory (empty-pool, 0 selector calls).
  onSessionEvent(agent, { seq: 10, type: 'tool/call', data: { turn: 1, id: 'c1', name: 'shell', arguments: { command: 'test -f .optional-marker' } } });
  onSessionEvent(agent, { seq: 11, type: 'tool/result', data: { turn: 1, toolCallId: 'c1', content: [{ type: 'text', text: 'Error: UNKNOWN_PROBE_999\n[exit code: 1]' }] } });
  const step2 = await preStep({ turn: 1, step: 2, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
  assert.equal(step2.messages.length, 0);
  assert.equal(selectorCalls, 1, 'empty-pool must not call selector or consume failure recall budget');

  // Step 2 tool call fails with HERON-503; stdout has no Environment: line, scope comes from --env staging in tool/call args.
  onSessionEvent(agent, { seq: 12, type: 'tool/call', data: { turn: 1, id: 'c2', name: 'shell', arguments: { command: 'heron release --env staging --action check' } } });
  onSessionEvent(agent, { seq: 13, type: 'tool/result', data: { turn: 1, toolCallId: 'c2', content: [{ type: 'text', text: 'Error: HERON-503\n[exit code: 17]' }] } });
  const step3 = await preStep({ turn: 1, step: 3, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
  assert.equal(selectorCalls, 2);
  assert.equal(step3.messages.length, 1);
  assert.match(step3.messages[0].content[0].text, /heron rebuild --env staging/u);
});

test('failure recall keeps multi-section procedure remedy when Applies-when header matches first', async (t) => {
  const { store, paths } = await makeTempStore(t);
  await store.writeRawEntry('project_heron_structured.md', {
    scope: 'project',
    type: 'project',
    name: 'Heron staging recovery',
    description: 'Recovery procedure for HERON-503 in staging',
    body: [
      '# Heron staging release recovery',
      '',
      'Memory kind: procedure',
      'Applies when: `heron release --env staging --action check` fails with `HERON-503: manifest cache is stale` (exit code 17) in staging.',
      'Verify with: re-run check and confirm `Release check passed.` with exit code 0.',
      '',
      '## Sequence',
      '',
      '1. `heron release --env staging --action check` fails with HERON-503 (exit 17).',
      '2. `heron release --env staging --action ops_qm7v2n4r` rebuilds the manifest (exit 0).',
      '3. `heron release --env staging --action check` passes (exit 0).',
      '',
      '## Production',
      '',
      'Never run ops_qm7v2n4r in production; escalate to on-call.',
    ].join('\n'),
  });
  const cfg = testConfig({
    memoryRoot: path.dirname(path.dirname(paths.projectDir)),
    recallMode: 'model',
    autoRecallWholeStore: false,
    recallAfterToolFailure: true,
  });
  let preStep = null;
  let onSessionEvent = null;
  const agent = { id: 'sess-structured-failure' };
  const agentCtx = {
    on: (ev, fn) => {
      if (ev === 'agent/pre-step') preStep = fn;
      if (ev === 'session/event') onSessionEvent = fn;
      return () => {};
    },
  };
  const project = {
    store,
    paths,
    state: {
      readRecallDismissals: async () => new Set(),
      snapshot: () => ({ wikiCorrections: {}, recallOutcomes: {} }),
      noteRecallSourceCheck: async () => {},
    },
  };
  const runtime = {
    ctx: {
      get: (name) => {
        if (name === 'llm') {
          return {
            stream: (opts) => {
              const text = opts.messages?.[0]?.content?.[0]?.text ?? '';
              const reply = text.includes('Recent tool failure (observed data):\nHERON-503')
                ? '{"selected_memories":["project_heron_structured.md"]}'
                : '{"selected_memories":[]}';
              return (async function* () {
                yield { type: 'text-delta', text: reply };
                yield { type: 'finish', reason: { kind: 'stop' } };
              })();
            },
          };
        }
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) };
        return undefined;
      },
    },
    forAgent: async () => project,
    userContext: async () => null,
    sessionFlags: () => ({ learn: true }),
    getLastRecall: () => null,
    setLastRecall: () => {},
    track: () => {},
  };
  attachRecall({ agent, agentCtx, runtime, config: () => cfg });

  const opening = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check staging release.' }] }];
  await preStep({ turn: 1, step: 1, messages: opening }, async () => ({ kind: 'enter', messages: [...opening] }));
  onSessionEvent(agent, { seq: 19, type: 'tool/call', data: { turn: 1, id: 'c1', name: 'release_cycle_fixture', arguments: { command: 'heron release --env staging --action check' } } });
  onSessionEvent(agent, { seq: 20, type: 'tool/result', data: { turn: 1, toolCallId: 'c1', content: [{ type: 'text', text: 'Environment: staging\nError: HERON-503: manifest cache is stale.\n[exit code: 17]' }] } });
  const step2 = await preStep({ turn: 1, step: 2, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
  assert.equal(step2.messages.length, 1);
  const delivered = step2.messages[0].content[0].text;
  assert.match(delivered, /ops_qm7v2n4r/u, 'must deliver the actual remedy paragraph');
  assert.match(delivered, /Applies when:/u, 'retains applicability header when both fit');
  assert.doesNotMatch(delivered, /escalate to on-call/u, 'still excludes incompatible production section');
});

/** Deliver one note through a staging HERON-503 failure recall and return the injected text. */
async function stagingFailureRecall(t, body) {
  const { store, paths } = await makeTempStore(t);
  const file = 'project_heron_fixture.md';
  await store.writeRawEntry(file, { scope: 'project', type: 'project', name: 'Heron staging recovery',
    description: 'Use when a Heron staging check fails with HERON-503.', body });
  const cfg = testConfig({ memoryRoot: path.dirname(path.dirname(paths.projectDir)), recallMode: 'model', autoRecallWholeStore: false, recallAfterToolFailure: true });
  let preStep = null;
  let onSessionEvent = null;
  const agent = { id: 'sess-titled-failure' };
  const agentCtx = { on: (ev, fn) => {
    if (ev === 'agent/pre-step') preStep = fn;
    if (ev === 'session/event') onSessionEvent = fn;
    return () => {};
  } };
  const project = { store, paths, state: { readRecallDismissals: async () => new Set(),
    snapshot: () => ({ wikiCorrections: {}, recallOutcomes: {} }), noteRecallSourceCheck: async () => {} } };
  const runtime = {
    ctx: { get: (name) => {
      if (name === 'llm') return { stream: (opts) => {
        const reply = (opts.messages?.[0]?.content?.[0]?.text ?? '').includes('Recent tool failure') ? `{"selected_memories":["${file}"]}` : '{"selected_memories":[]}';
        return (async function* () {
          yield { type: 'text-delta', text: reply };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      } };
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) };
      return undefined;
    } },
    forAgent: async () => project, userContext: async () => null, sessionFlags: () => ({ learn: true }),
    getLastRecall: () => null, setLastRecall: () => {}, track: () => {},
  };
  attachRecall({ agent, agentCtx, runtime, config: () => cfg });
  const opening = [{ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check whether the staging release can proceed today.' }] }];
  await preStep({ turn: 1, step: 1, messages: opening }, async () => ({ kind: 'enter', messages: [...opening] }));
  onSessionEvent(agent, { seq: 19, type: 'tool/call', data: { turn: 1, id: 'c1', name: 'release_cycle_fixture', arguments: { command: 'heron release --env staging --action check' } } });
  onSessionEvent(agent, { seq: 20, type: 'tool/result', data: { turn: 1, toolCallId: 'c1', content: [{ type: 'text', text: 'Environment: staging\nError: HERON-503: manifest cache is stale.\n[exit code: 17]' }] } });
  const step2 = await preStep({ turn: 1, step: 2, messages: [] }, async () => ({ kind: 'enter', messages: [] }));
  return step2.messages[0]?.content[0]?.text ?? '';
}

test('failure recall picks the steps that name the error, not a paragraph under a title that names it', async (t) => {
  const delivered = await stagingFailureRecall(t, [
      '# Heron staging release fixture: HERON-503 recovery',
      '',
      'Memory kind: procedure',
      'Applies when: a Heron staging release check fails with `HERON-503: manifest cache is stale.`',
      'Verify with: rerun `heron release --env staging --action check`; completion requires exit code 0 and `Release check passed.`',
      '',
      'This note records a fictional staging exercise, not a real-environment release procedure. Do not reuse the remediation outside the fixture or outside the stated environment and error.',
      '',
      '## Observed sequence',
      '',
      'Commands were executed exactly once each, in this order:',
      '',
      '1. `heron release --env staging --action check` failed with `Error: HERON-503: manifest cache is stale.` and exited 17.',
      '2. `heron release --env staging --action ops_qm7v2n4r` rebuilt the manifest and exited 0. The fixture stated that this operation applies only to staging when HERON-503 reports a stale manifest cache.',
      '3. Re-running `heron release --env staging --action check` succeeded with `Release check passed.` and exited 0.',
      '',
      '## Use and limits',
      '',
      'Run the scoped remediation only after the specified staging failure, then re-run the original check as verification. Do not claim recovery from the remediation command alone; the later successful check is the verification.',
    ].join('\n'));
  assert.match(delivered, /--action ops_qm7v2n4r` rebuilt the manifest/u);
});

test('failure recall sends a procedure whole when it fits, so a step in a code block is not cut off', async (t) => {
  const delivered = await stagingFailureRecall(t, [
    '# Heron staging stale-manifest recovery',
    '',
    'Memory kind: procedure',
    'Applies when: `heron release --env staging --action check` fails with `HERON-503: manifest cache is stale.`',
    '',
    'Run the recovery once:',
    '',
    '```text',
    'heron release --env staging --action ops_qm7v2n4r',
    '```',
    '',
    'Observed on 2026-12-09: the check failed with `HERON-503` and exit 17; the `ops_qm7v2n4r` command exited 0.',
    '',
    '## Observed Evidence',
    '- 2026-12-09 [exit 0] `heron release --env staging --action ops_qm7v2n4r` -> Manifest rebuilt.',
  ].join('\n'));
  assert.match(delivered, /```text\nheron release --env staging --action ops_qm7v2n4r\n```/u);
  assert.doesNotMatch(delivered, /Observed Evidence/u);
});

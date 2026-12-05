/**
 * Verification tests for Batch 3 structural contradiction fixes:
 *   - Contradiction 3: Wiki scale-threshold guidance, Wiki + Observed Evidence
 *     prose deduplication (compact evidence cooperation), and Wiki tab one-click
 *     "Revise with Dream" trigger.
 *   - Contradiction 6: Modular extractions (`dream-coverage.js`, `store-search.js`),
 *     `localeHeuristics` scaffold ablation, updated ARCHITECTURE.md, and a
 *     20 KB+ large-store regression benchmark crossing the 12 KB whole-store boundary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { wikiCreationGuidance, WIKI_SCALE_MIN_NOTES } from '../src/wiki.js';
import { attachRecall, buildRecallText } from '../src/recall.js';
import { observedEvidenceSection } from '../src/memory-body.js';
import { resolveConfig } from '../src/config.js';
import { MemoryRuntime } from '../src/runtime.js';
import { resolveScaffolds, SCAFFOLD_IDS } from '../src/scaffolds.js';
import { runAutoExtract } from '../src/auto-extract.js';
import * as dreamCoverage from '../src/dream-coverage.js';
import * as dreamAgent from '../src/dream-agent.js';
import { buildSearchSnippets, scoreSearchEntry, searchTokens } from '../src/store-search.js';
import { PLUGIN_ROOT, makeTempDir } from './helpers.mjs';
import { toolsEnv } from './v10-helpers.mjs';

// ---------------------------------------------------------------------------
// Contradiction 3: Wiki scale threshold, evidence cooperation, UI revise button
// ---------------------------------------------------------------------------

test('C3: wikiCreationGuidance advises against redundant Wiki pages in small stores unless explicitly focused', () => {
  const smallUsage = { pages: 0, chars: 0, notesChars: 2400, noteBodies: new Map([['a.md', 'x'], ['b.md', 'y']]) };
  const advice = wikiCreationGuidance({ usage: smallUsage, config: { autoRecallMaxChars: 12_000 }, explicitFocus: false });
  assert.match(advice, /Small memory store/i);
  assert.match(advice, /skip creating new Wiki pages/i);

  // Explicit user focus overrides the small-store advisory.
  assert.equal(
    wikiCreationGuidance({ usage: smallUsage, config: { autoRecallMaxChars: 12_000 }, explicitFocus: true }),
    '',
  );

  // Large store (>= WIKI_SCALE_MIN_NOTES or > recall budget) gets no suppression.
  const largeNotes = new Map(Array.from({ length: WIKI_SCALE_MIN_NOTES }, (_, i) => [`n${i}.md`, 'body']));
  assert.equal(
    wikiCreationGuidance({ usage: { pages: 0, chars: 0, notesChars: 5000, noteBodies: largeNotes }, config: { autoRecallMaxChars: 12_000 } }),
    '',
  );
  assert.equal(
    wikiCreationGuidance({ usage: { pages: 0, chars: 0, notesChars: 15_000, noteBodies: smallUsage.noteBodies }, config: { autoRecallMaxChars: 12_000 } }),
    '',
  );
});

test('C3: when a Wiki covers a cited note prose, recall compacts the source note to Observed Evidence only', async (t) => {
  const dir = await makeTempDir(t, 'c3-wiki-compact-');
  const hostCtx = {
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => dir };
      return undefined;
    },
  };
  const runtime = new MemoryRuntime(
    hostCtx,
    resolveConfig({ memoryRoot: path.join(dir, 'store'), autoRecallWholeStore: true }),
  );
  const pctx = await runtime.storeFor(dir);

  const noteBody = [
    'STATUS: current',
    'When staging deployment returns cache stale error, purge the edge cache before redeploying.',
    'Always verify staging health after purging edge cache.',
    '',
    '## Observed Evidence',
    '- 2026-12-03 [exit 0] `heron cache purge --scope edge` -> PURGE_OK build=9914',
  ].join('\n');
  assert.match(observedEvidenceSection(noteBody), /PURGE_OK build=9914/);

  const savedNote = await pctx.store.saveEntry({
    name: 'edge-cache',
    type: 'project',
    description: 'Staging cache purge procedure',
    content: noteBody,
  });
  await pctx.store.writeRawEntry('wiki_deploy-handbook.md', {
    name: 'deploy-handbook',
    type: 'wiki',
    allowWiki: true,
    description: 'Staging deployment handbook',
    wiki: { cited: [savedNote.file] },
    body: [
      'STATUS: current',
      'When staging deployment returns cache stale error, purge the edge cache before redeploying.',
      `Always verify staging health after purging edge cache. See [[${savedNote.file.replace(/\.md$/u, '')}]].`,
    ].join('\n'),
  });

  let preStep;
  const shown = new Set();
  const agent = { id: 'sess-wiki-compact', session: { id: 'sess-wiki-compact', header: { cwd: dir }, on() { return () => {}; } } };
  const agentCtx = {
    on(event, fn) {
      if (event === 'agent/pre-step') preStep = fn;
      return () => {};
    },
  };
  const stop = attachRecall({ agent, agentCtx, runtime, config: () => runtime.config, shown });
  const decision = { kind: 'enter', messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'How to fix staging cache error?' }] }] };
  const next = await preStep({ messages: decision.messages }, () => decision);
  assert.equal(next.messages.length, 2);
  const recallText = next.messages[1].content[0].text;
  assert.match(recallText, /wiki_deploy-handbook\.md/);
  assert.match(recallText, /PURGE_OK build=9914/, 'verbatim Observed Evidence command/output must still be delivered');
  // The repeated prose sentence should appear ONCE (in the Wiki), not twice!
  const proseMatches = recallText.match(/Always verify staging health after purging edge cache/gu) ?? [];
  assert.equal(proseMatches.length, 1, 'source note prose must not be duplicated alongside covering Wiki');
  assert.ok(runtime.getLastRecall(agent.id).delivery.some(({ mode }) => mode === 'evidence'));
  await pctx.state.dismissRecall(agent.id, 'project/wiki_deploy-handbook.md');
  const again = { ...decision, messages: [{ ...decision.messages[0], id: 'm2' }] };
  const delivered = await preStep({ messages: again.messages }, () => again);
  assert.match(delivered.messages[1].content[0].text, /Always verify staging health/);
  stop();
  await runtime.drain();
});

test('C3: client.js includes the one-click Wiki Revise with Dream action and i18n keys', async () => {
  const client = await fs.readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8');
  const en = JSON.parse(await fs.readFile(path.join(PLUGIN_ROOT, 'locale', 'en.json'), 'utf8'));
  const zh = JSON.parse(await fs.readFile(path.join(PLUGIN_ROOT, 'locale', 'zh.json'), 'utf8'));
  assert.match(client, /wiki\.revise/);
  assert.match(client, /dream-revise/);
  assert.equal(typeof en['wiki.revise'], 'string');
  assert.equal(typeof zh['wiki.revise'], 'string');
  assert.equal(typeof en['wiki.reviseStarted'], 'string');
  assert.equal(typeof zh['wiki.reviseStarted'], 'string');
});

// ---------------------------------------------------------------------------
// Contradiction 6: Modular extractions, localeHeuristics scaffold, 20 KB+ store
// ---------------------------------------------------------------------------

test('C6: extracted modules dream-coverage.js and store-search.js preserve exports and behavior', () => {
  assert.equal(dreamAgent.collectToolObservations, dreamCoverage.collectToolObservations);
  assert.equal(dreamAgent.toolCoverageGaps, dreamCoverage.toolCoverageGaps);
  assert.equal(dreamAgent.selectSafeAutoApplyGroups, dreamCoverage.selectSafeAutoApplyGroups);

  const tokens = searchTokens('回滚部署 staging');
  assert.ok(tokens.includes('staging'));
  assert.ok(tokens.includes('回滚'));
  const scored = scoreSearchEntry({
    meta: { file: 'project_deploy.md', name: 'staging deploy', description: '回滚部署指南', type: 'project', modified: new Date().toISOString() },
    body: 'Run heron rollback --env staging\nSecond line',
    tokens,
    phrase: 'staging',
  });
  assert.ok(scored && scored.score > 5);
  assert.deepEqual(buildSearchSnippets('foo\nRun heron rollback --env staging\nbar', ['staging'], 'staging'), ['Run heron rollback --env staging']);
});

test('C6: localeHeuristics scaffold controls hardcoded social-chatter skip in auto-extract', async (t) => {
  assert.ok(SCAFFOLD_IDS.includes('localeHeuristics'));
  const off = resolveScaffolds({ localeHeuristics: false }, {});
  assert.equal(off.localeHeuristics, false);

  const env = await toolsEnv(t, { autoExtract: true, scaffolds: { localeHeuristics: false } });
  env.host.services.sessionQuery = {
    readSession: async () => ({
      events: [{ seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'thanks!' }] } }],
    }),
  };
  let llmInvoked = false;
  env.host.services.llm = {
    async *stream() {
      llmInvoked = true;
      yield { type: 'text-delta', text: 'DONE' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  env.host.services.agentDefaultModel = { currentSelection: () => ({ provider: 'p', model: 'm' }) };

  await runAutoExtract({
    ctx: env.host,
    runtime: env.runtime,
    pctx: env.pctx,
    sessionId: 'sess-no-locale-scaffold',
    agent: { id: 'sess-no-locale-scaffold' },
  });
  assert.equal(llmInvoked, true, 'disabling localeHeuristics must let the model see social-only turns instead of regex-skipping');
});

test('C6: 20 KB+ large-store regression cleanly crosses the 12 KB whole-store boundary without bloat', async (t) => {
  const dir = await makeTempDir(t, 'c6-large-20kb-');
  let selectorInvoked = 0;
  const hostCtx = {
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => dir };
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      if (name === 'llm') {
        return {
          async *stream() {
            selectorInvoked += 1;
            yield { type: 'text-delta', text: JSON.stringify({ selected_memories: ['project_needle-kestrel-902.md'] }) };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      }
      return undefined;
    },
  };
  const runtime = new MemoryRuntime(
    hostCtx,
    resolveConfig({ memoryRoot: path.join(dir, 'store'), autoRecallWholeStore: true, autoRecallMaxChars: 12_000 }),
  );
  const pctx = await runtime.storeFor(dir);

  // Create 24 distractor notes (~24 KB total) + 1 target note to cross the 12 KB cliff cleanly.
  for (let i = 0; i < 24; i += 1) {
    await pctx.store.saveEntry({
      name: `service-module-${i}`,
      type: 'project',
      description: `Operational notes for internal service module ${i}`,
      content: `STATUS: current\nModule ${i} operational checklist: ${'details '.repeat(120)}`,
    });
  }
  await pctx.store.saveEntry({
    name: 'needle-kestrel-902',
    type: 'project',
    description: 'Fix for ERROR KST-902 gateway timeout',
    content: 'STATUS: current\nWhen encountering ERROR KST-902, run `kestrel gateway reset --pool alpha` and confirm `GATEWAY_OK`.',
  });

  let preStep;
  const shown = new Set();
  const agent = { id: 'sess-20kb', session: { id: 'sess-20kb', header: { cwd: dir }, on() { return () => {}; } } };
  const agentCtx = {
    on(event, fn) {
      if (event === 'agent/pre-step') preStep = fn;
      return () => {};
    },
  };
  const stop = attachRecall({ agent, agentCtx, runtime, config: () => runtime.config, shown });

  const decision = {
    kind: 'enter',
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'Hit ERROR KST-902 in gateway, what command fixes it?' }] }],
  };
  const next = await preStep({ messages: decision.messages }, () => decision);
  assert.equal(selectorInvoked, 1, 'store > 12 KB must seamlessly hand off from whole-store to model selector');
  assert.equal(next.messages.length, 2);
  const attached = next.messages[1].content[0].text;
  assert.ok(attached.length <= 12_000, `attached recall (${attached.length}) must stay within 12,000-char budget`);
  assert.match(attached, /kestrel gateway reset --pool alpha/);
  assert.match(attached, /GATEWAY_OK/);
  assert.equal(runtime.getLastRecall('sess-20kb')?.selectorReason !== 'small-store', true);

  // Verify ARCHITECTURE.md reflects v0.33.0
  const arch = await fs.readFile(path.join(PLUGIN_ROOT, 'docs', 'ARCHITECTURE.md'), 'utf8');
  assert.match(arch, /0\.33\.0/);
  assert.match(arch, /store-search\.js/);
  assert.match(arch, /dream-coverage\.js/);
  assert.match(arch, /src\/trust\.js/);

  stop();
});

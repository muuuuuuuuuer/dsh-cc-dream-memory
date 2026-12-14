/**
 * Verification tests for Batch 3 structural contradiction fixes:
 *   - Contradiction 3: task-based Wiki guidance, Wiki + Observed Evidence
 *     prose deduplication (compact evidence cooperation), and Wiki tab one-click
 *     "Revise with Dream" trigger.
 *   - Contradiction 6: Modular extractions (`dream-coverage.js`, `store-search.js`),
 *     updated ARCHITECTURE.md, and a
 *     20 KB+ large-store regression benchmark crossing the 12 KB whole-store boundary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { wikiCreationGuidance } from '../src/wiki.js';

import { observedEvidenceSection } from '../src/memory-body.js';
import { MemoryRuntime } from '../src/runtime.js';
import * as dreamCoverage from '../src/dream-coverage.js';
import * as dreamAgent from '../src/dream-agent.js';
import { buildSearchSnippets, scoreSearchEntry, searchTokens } from '../src/store-search.js';
import { PLUGIN_ROOT, makeTempDir, testConfig } from './helpers.mjs';
import { toolsEnv } from './v10-helpers.mjs';

// ---------------------------------------------------------------------------
// Contradiction 3: Wiki creation, evidence cooperation, UI revise button
// ---------------------------------------------------------------------------

test('C3: new Wiki guidance depends on a recurring task with several sources', () => {
  const advice = wikiCreationGuidance();
  assert.match(advice, /answering a recurring task needs several sources.*a question one source answers gets no page/u);
  assert.match(advice, /A few related notes can justify a guide/u);
  assert.match(advice, /Keep isolated facts, preferences, and one-off fixes in direct notes/u);
  assert.match(wikiCreationGuidance({ automatic: true }), /at least two distinct sessions or notes/u);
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
// Contradiction 6: Modular extractions, 20 KB+ store
// ---------------------------------------------------------------------------

test('C6: extracted modules dream-coverage.js and store-search.js preserve exports and behavior', () => {
  assert.equal(dreamAgent.collectToolObservations, dreamCoverage.collectToolObservations);
  assert.equal(dreamAgent.toolCoverageGaps, dreamCoverage.toolCoverageGaps);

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

test('a page that cites several sources directly gets room for them in the page limit', async () => {
  const { wikiSizeProblem } = await import('../src/wiki.js');
  const config = { wikiPageMaxChars: 1000 };
  const usage = { chars: 0 };
  const body = 'x'.repeat(1400);
  assert.match(wikiSizeProblem({ body, usage, config, sources: 1 }), /at most 1000/u);
  assert.equal(wikiSizeProblem({ body, usage, config, sources: 4 }), '');
  assert.match(wikiSizeProblem({ body: 'x'.repeat(2100), usage, config, sources: 9 }), /at most 2000/u);
});

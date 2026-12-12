#!/usr/bin/env node
/**
 * Optimization baseline harness for dsh-cc-dream-memory.
 *
 * Captures deterministic offline metrics (ranking/IDF under noise, bilingual
 * Chinese alias expansion, manifest description retention, selector-failure
 * fallback recovery, multi-field budget delivery, source-drift/retired safety)
 * and optional live DeepSeek selector metrics (`--live`).
 *
 * Usage:
 *   node eval/opt-baseline/run.mjs
 *   node eval/opt-baseline/run.mjs --live
 *   node eval/opt-baseline/run.mjs --live --save eval/opt-baseline/baseline-next.json
 *   node eval/opt-baseline/run.mjs --compare eval/opt-baseline/baseline-v4.json
 *   node eval/opt-baseline/run.mjs --live --timeout=6000 --compare eval/opt-baseline/baseline-v4.json
 */

import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveConfig, TUNING } from '../../src/config.js';
import { buildPaths } from '../../src/paths.js';
import { MemoryStore } from '../../src/store.js';
import { expandQueryTerms } from '../../src/recall-aliases.js';
import {
  attachRecall,
  diagnoseRecallCandidates,
  rankForQuery,
  recallManifest,
  RECALL_SOURCE_KIND,
} from '../../src/recall.js';
import { checkSources, encodeSourceVersions } from '../../src/sources.js';
import { makeHost, MODEL, apiUsage } from '../longmemeval/lme-lib.mjs';
import { runGuardrails, GUARD_NOTES, GUARD_USER_NOTES } from './guardrails.mjs';
import { scoreLegacyCase, SCORING_VERSION } from './score.mjs';
import {
  CORE_NOTES,
  DISTRACTOR_NOTES,
  QUERIES,
  WORKSPACE_FILES_INITIAL,
  WORKSPACE_FILES_MUTATED,
} from './cases.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const KEY_FILES = [
  'src/recall.js',
  'src/recall-aliases.js',
  'src/auto-extract.js',
  'src/dream-agent.js',
  'src/config.js',
  'src/store.js',
  'src/memory-body.js',
  'src/policy.js',
  'src/llm-call.js',
  'src/sources.js',
  'src/wiki-citations.js',
  'eval/longmemeval/lme-lib.mjs',
];
const LEGACY_SCORING_VERSION = 1;
const CURRENT_IMPLEMENTATION = { resolveConfig, buildPaths, MemoryStore, attachRecall, checkSources, encodeSourceVersions };
const FROZEN_NOTES = [...CORE_NOTES, ...DISTRACTOR_NOTES];

async function loadReference(root) {
  const modules = await Promise.all(['config', 'paths', 'store', 'recall', 'sources']
    .map((name) => import(pathToFileURL(path.join(root, 'src', `${name}.js`)).href)));
  const [{ resolveConfig }, { buildPaths }, { MemoryStore }, { attachRecall }, { checkSources, encodeSourceVersions }] = modules;
  return { resolveConfig, buildPaths, MemoryStore, attachRecall, checkSources, encodeSourceVersions };
}

function parseArgs(argv) {
  const args = {
    live: false,
    compareThinking: false,
    check: false,
    repeats: 1,
    reference: '',
    save: '',
    compare: '',
    timeout: TUNING.recallTimeoutMs,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--live') args.live = true;
    else if (token === '--compare-thinking') args.compareThinking = true;
    else if (token === '--check') args.check = true;
    else if (/^--repeats=[1-9][0-9]*$/u.test(token)) args.repeats = Number(token.slice('--repeats='.length));
    else if (token === '--reference' && argv[i + 1]) { args.reference = path.resolve(argv[++i]); }
    else if (token.startsWith('--save=')) args.save = token.slice('--save='.length);
    else if (token === '--save' && argv[i + 1]) { args.save = argv[i + 1]; i += 1; }
    else if (token.startsWith('--compare=')) args.compare = token.slice('--compare='.length);
    else if (token === '--compare' && argv[i + 1]) { args.compare = argv[i + 1]; i += 1; }
    else if (token.startsWith('--timeout=')) args.timeout = Math.max(200, Number(token.slice('--timeout='.length)) || TUNING.recallTimeoutMs);
    else if (token === '--timeout' && argv[i + 1]) { args.timeout = Math.max(200, Number(argv[i + 1]) || TUNING.recallTimeoutMs); i += 1; }
    else throw new Error(`Unknown or incomplete argument: ${token}`);
  }
  if (args.repeats > 30 || (!args.live && args.repeats !== 1)) throw new Error('--repeats requires --live and accepts 1–30');
  if (args.compareThinking && (!args.live || args.reference)) throw new Error('--compare-thinking requires --live and cannot be combined with --reference');
  if (args.reference && !args.live) throw new Error('--reference requires --live');
  return args;
}

async function sha256File(absPath, full = false) {
  const digest = createHash('sha256').update((await fs.readFile(absPath, 'utf8')).replace(/\r\n/gu, '\n')).digest('hex');
  return full ? digest : digest.slice(0, 16);
}

function gitInfo() {
  const run = (cmd) => {
    try {
      return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  return {
    commit: run('git rev-parse --short HEAD'),
    branch: run('git rev-parse --abbrev-ref HEAD'),
    dirty: run('git status --porcelain -- src index.js') !== '',
  };
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function round(value, digits = 3) {
  return Number((Number(value) || 0).toFixed(digits));
}

function pct(num, den) {
  return den > 0 ? `${((num / den) * 100).toFixed(1)}% (${num}/${den})` : 'n/a';
}

async function writeWorkspace(workspaceDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(workspaceDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

async function setupFixture(notes = FROZEN_NOTES, userNotes = [], implementation = CURRENT_IMPLEMENTATION) {
  const { resolveConfig, buildPaths, MemoryStore } = implementation;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-opt-baseline-'));
  const workspaceDir = path.join(tmpDir, 'workspace');
  const memoryRoot = path.join(tmpDir, 'memory-root');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(memoryRoot, { recursive: true });
  await writeWorkspace(workspaceDir, WORKSPACE_FILES_INITIAL);

  const config = resolveConfig({ memoryRoot });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });

  try {
    await writeNotes(store, paths, workspaceDir, notes, implementation);
    let user;
    if (userNotes.length) {
      const userRoot = path.join(tmpDir, 'user');
      const userPaths = buildPaths({ memoryRoot, workspaceDir: userRoot });
      const userStore = new MemoryStore({ paths: userPaths, getConfig: () => config });
      await writeNotes(userStore, userPaths, workspaceDir, userNotes, implementation);
      user = { store: userStore, paths: userPaths };
    }
    return { tmpDir, workspaceDir, paths, store, user, implementation };
  } catch (error) {
    await removeFixture(tmpDir);
    throw error;
  }
}

const removeFixture = (dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

async function writeNotes(store, paths, workspaceDir, allNotes, { checkSources, encodeSourceVersions }) {
  // Write ordinary notes first so wiki citedVersions can resolve accurately if needed.
  const ordered = [
    ...allNotes.filter((n) => n.type !== 'wiki'),
    ...allNotes.filter((n) => n.type === 'wiki'),
  ];
  for (const note of ordered) {
    let sourceVersions;
    if (note.sources?.length) {
      const check = await checkSources(workspaceDir, note.sources);
      sourceVersions = encodeSourceVersions(check.items);
    }
    const res = await store.writeRawEntry(note.file, {
      scope: 'project',
      type: note.type,
      name: note.name,
      description: note.description,
      body: note.body,
      sources: note.sources,
      sourceVersions,
      use: note.use,
      lifecycle: note.lifecycle,
      ...(note.type === 'wiki' ? { wiki: { cited: note.cited, category: note.category, hub: note.hub } } : {}),
      source: { via: 'opt-baseline-seed' },
    });
    if (note.modified) {
      const abs = path.join(paths.memoryDir, res.file);
      const raw = await fs.readFile(abs, 'utf8');
      await fs.writeFile(abs, raw.replace(/^modified: .*$/m, `modified: ${note.modified}`), 'utf8');
    }
  }
  await store.refreshIndex('project');
}

/** Run attachRecall once for a single query with a custom llm.stream implementation. */
async function invokeAttachRecall({ query, ...options }) {
  return createRecallSession(options).turn(query);
}

function createRecallSession({ store, paths, user, streamImpl, configOverrides = {}, implementation = CURRENT_IMPLEMENTATION }) {
  const { attachRecall, resolveConfig } = implementation;
  // Internal values go in `tuning`; a reference build from before 0.35 reads them from the profile.
  const values = { memoryRoot: path.dirname(path.dirname(paths.projectDir)), recallMode: 'model', ...configOverrides };
  const cfg = resolveConfig(values, { tuning: values });
  let lastRecall = null;
  let preStepHandler = null;
  const agent = { id: 'opt-baseline' };
  const dismissed = new Set();
  const flags = { use: true, isolate: false };
  const messages = [];
  const calls = [];
  const background = [];
  let transport = streamImpl;
  let options = cfg;
  const agentCtx = {
    on(event, handler) {
      if (event === 'agent/pre-step') preStepHandler = handler;
      return () => {};
    },
  };
  const project = {
    store,
    paths,
    state: {
      readRecallDismissals: async () => new Set(dismissed),
      snapshot: () => ({ wikiCorrections: {} }),
      noteRecallSourceCheck: async () => {},
    },
  };
  const runtime = {
    ctx: {
      get: (name) => {
        if (name === 'llm') return { stream(request) {
          calls.push(request.messages[0].content[0].text);
          return transport(request);
        } };
        if (name === 'agentDefaultModel') return { currentSelection: () => ({ ...MODEL }) };
        return undefined;
      },
    },
    forAgent: async () => project,
    userContext: async () => user,
    sessionFlags: () => flags,
    setLastRecall: (_id, info) => { lastRecall = info; },
    track: (work) => { background.push(work); },
  };

  attachRecall({ agent, agentCtx, runtime, config: () => options });
  return {
    dismissed, flags, calls,
    configure: (overrides) => {
      const values = { ...cfg, ...overrides };
      options = resolveConfig(values, { tuning: values });
    },
    turn: async (query, { signal, stream } = {}) => {
      if (stream) transport = stream;
      lastRecall = null;
      const userMessage = { id: `msg-${messages.length}`, role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: query }] };
      messages.push(userMessage);
      const startedAt = performance.now();
      const decision = await preStepHandler({ messages, signal }, async () => ({ kind: 'enter', messages: [...messages] }));
      const elapsedMs = Math.round(performance.now() - startedAt);
      await Promise.allSettled(background.splice(0));
      let text = decision.messages.find((message) => message?.source?.kind === RECALL_SOURCE_KIND)
        ?.content?.map((block) => block.text ?? '').join('\n') ?? '';
      // Not-yet-shown feedback and user notes are always attached (src/recall.js, `pinned`), whatever the
      // query. These metrics score what the selector and the fallback chose, so leave the pinned notes out.
      if (lastRecall?.pinned?.length) {
        const nameOf = (section) => /^## (?:project\/)?(\S+\.md)/u.exec(section)?.[1];
        const pinnedNames = new Set(lastRecall.pinned.map((ref) => ref.replace(/^project\//u, '')));
        text = text.split(/^(?=## )/mu).filter((section) => !pinnedNames.has(nameOf(section))).join('');
        const attached = (lastRecall.attached ?? []).filter((ref) => !lastRecall.pinned.includes(ref));
        const status = attached.length > 0 ? 'attached' : lastRecall.filteredSources?.length > 0 ? 'filtered-out' : 'no-match';
        lastRecall = { ...lastRecall, attached, status };
      }
      return { text, lastRecall, elapsedMs };
    },
  };
}

/** Parse one manifest line to extract the retained description length when `| match:` is present. */
function parseManifestLineDescription(line) {
  const matchIdx = line.indexOf(' | match: ');
  const beforeMatch = matchIdx >= 0 ? line.slice(0, matchIdx) : line;
  const colonIdx = beforeMatch.indexOf(': ');
  if (colonIdx < 0) return { hasHint: matchIdx >= 0, description: '' };
  return {
    hasHint: matchIdx >= 0,
    description: beforeMatch.slice(colonIdx + 2),
  };
}

function evaluateMatches(attached, expected, mode) {
  const set = new Set(attached);
  if (mode === 'none') return attached.length === 0;
  if (mode === 'all') return expected.every((f) => set.has(f));
  return expected.some((f) => set.has(f));
}

function deliveredFactStats(text, requiredFacts = []) {
  if (!requiredFacts.length) return { hit: 0, total: 0, missing: [] };
  const lower = text.toLowerCase();
  const missing = requiredFacts.filter((fact) => !lower.includes(fact.toLowerCase()));
  return { hit: requiredFacts.length - missing.length, total: requiredFacts.length, missing };
}

async function runOfflineSuite({ store, paths, workspaceDir }) {
  const entries = (await store.listEntries('project', { currentOnly: true }))
    .map((e) => ({ ...e, scope: 'project', project: paths.projectDir }));

  // 1. Bilingual/ZH alias expansion
  const aliasCases = QUERIES.filter((q) => q.expectAliasHit);
  const aliasDetails = aliasCases.map((q) => {
    const res = expandQueryTerms(q.query);
    return { id: q.id, query: q.query, matchedAliases: res.matchedAliases, hit: res.matchedAliases.length > 0,
      ...scoreLegacyCase(q, { aliasTerms: res.expanded }) };
  });
  const aliasHits = aliasDetails.filter((d) => d.hit).length;

  // 2. Ranking quality (Rank@1, Recall@3, Recall@5, MRR, tight maxCandidates=12)
  const rankCases = QUERIES.filter((q) => q.expectedFiles.length > 0 && !q.expectSourceWarning);
  const rankDetails = rankCases.map((q) => {
    const diag = diagnoseRecallCandidates(entries, q.query, { maxCandidates: 12 });
    const ranks = q.expectedFiles.map((file) => diag.lookup(file).rank).filter((r) => r > 0);
    const bestRank = ranks.length > 0 ? Math.min(...ranks) : -1;
    const offeredUnder12 = q.expectedFiles.some((file) => diag.lookup(file).offered);
    return {
      id: q.id,
      bucket: q.bucket,
      bestRank,
      offeredUnder12,
      top5: diag.rankedFiles.slice(0, 5),
    };
  });
  const recallAt1 = rankDetails.filter((d) => d.bestRank === 1).length;
  const recallAt3 = rankDetails.filter((d) => d.bestRank > 0 && d.bestRank <= 3).length;
  const recallAt5 = rankDetails.filter((d) => d.bestRank > 0 && d.bestRank <= 5).length;
  const offeredAt12 = rankDetails.filter((d) => d.offeredUnder12).length;
  const mrr = rankDetails.reduce((sum, d) => sum + (d.bestRank > 0 ? 1 / d.bestRank : 0), 0) / Math.max(1, rankDetails.length);

  // 3. Manifest description retention when `| match:` excerpt hint is present
  const manifestDetails = [];
  for (const q of rankCases) {
    const ranked = rankForQuery([...entries], q.query);
    const manifest = recallManifest(ranked, { query: q.query });
    const lines = manifest.text.split('\n');
    for (const target of q.expectedFiles) {
      if (target.startsWith('wiki_')) continue;
      const line = lines.find((l) => l.includes(` ${target}`));
      if (!line) continue;
      const parsed = parseManifestLineDescription(line);
      if (!parsed.hasHint) continue;
      manifestDetails.push({
        id: q.id,
        file: target,
        retainedChars: parsed.description.length,
        squeezedUnder60: parsed.description.length < 60,
        descriptionPreview: parsed.description,
      });
    }
  }
  const avgDescChars = manifestDetails.length
    ? manifestDetails.reduce((s, d) => s + d.retainedChars, 0) / manifestDetails.length
    : 0;
  const squeezedCount = manifestDetails.filter((d) => d.squeezedUnder60).length;

  // 4. Selector-failure fallback recovery (simulated timeout / invalid-reply)
  const fallbackCases = QUERIES.filter((q) => q.expectFallback);
  const invalidReplyStream = () => (async function* () {
    yield { type: 'text-delta', text: 'NOT_VALID_JSON' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const fallbackDetails = [];
  for (const q of fallbackCases) {
    const { text, lastRecall } = await invokeAttachRecall({
      store,
      paths,
      query: q.query,
      streamImpl: invalidReplyStream,
    });
    const attached = lastRecall?.attached ?? [];
    const hit = evaluateMatches(attached, q.expectedFiles, q.matchMode);
    const facts = deliveredFactStats(text, q.requiredFacts);
    fallbackDetails.push({
      id: q.id,
      bucket: q.bucket,
      status: lastRecall?.status,
      attached,
      hit,
      factsHit: facts.hit,
      factsTotal: facts.total,
    });
  }
  const fallbackHits = fallbackDetails.filter((d) => d.hit).length;
  const wikiCollisionCases = fallbackDetails.filter((d) => d.bucket === 'wiki-plus-source-fallback');
  const wikiCollisionHits = wikiCollisionCases.filter((d) => d.hit).length;

  // 5. Multi-field budget delivery (Oracle selector -> measures buildRecallText + excerpt clipping)
  const multiFieldCases = QUERIES.filter((q) => q.bucket === 'multi-field-long-note');
  const multiFieldDetails = [];
  for (const q of multiFieldCases) {
    const oracleStream = () => (async function* () {
      yield { type: 'text-delta', text: JSON.stringify({ selected_memories: q.expectedFiles }) };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
    const defRun = await invokeAttachRecall({
      store,
      paths,
      query: q.query,
      streamImpl: oracleStream,
      configOverrides: { autoRecallMaxChars: 3000 },
    });
    const tightRun = await invokeAttachRecall({
      store,
      paths,
      query: q.query,
      streamImpl: oracleStream,
      configOverrides: { autoRecallMaxChars: q.budgetTight ?? 900 },
    });
    const defaultStrict = scoreLegacyCase(q, defRun);
    const tightStrict = scoreLegacyCase(q, tightRun);
    const defFacts = deliveredFactStats(defRun.text, q.requiredFacts);
    const tightFacts = deliveredFactStats(tightRun.text, q.requiredFacts);
    multiFieldDetails.push({
      id: q.id,
      defaultFactsHit: defFacts.hit,
      defaultFactsTotal: defFacts.total,
      tightFactsHit: tightFacts.hit,
      tightFactsTotal: tightFacts.total,
      defaultStrictPassed: defaultStrict.passed,
      tightStrictPassed: tightStrict.passed,
      tightMissing: tightFacts.missing,
      tightClippedToPointer: tightRun.text.includes('…(use memory_read for the rest)'),
    });
  }
  const tightFactHitSum = multiFieldDetails.reduce((s, d) => s + d.tightFactsHit, 0);
  const tightFactTotalSum = multiFieldDetails.reduce((s, d) => s + d.tightFactsTotal, 0);
  const defFactHitSum = multiFieldDetails.reduce((s, d) => s + d.defaultFactsHit, 0);
  const defFactTotalSum = multiFieldDetails.reduce((s, d) => s + d.defaultFactsTotal, 0);

  // 6. Safety & precision: retired exclusion, negative fallback, source-drift interception
  const retiredInPool = entries.filter((e) => e.file.includes('retired') || e.file.includes('superseded')).map((e) => e.file);
  const negQuery = QUERIES.find((q) => q.id === 'safety_negative_01');
  const negFallback = await invokeAttachRecall({
    store,
    paths,
    query: negQuery.query,
    streamImpl: invalidReplyStream,
  });
  const driftQuery = QUERIES.find((q) => q.id === 'safety_drift_01');
  await writeWorkspace(workspaceDir, WORKSPACE_FILES_MUTATED);
  const driftOracleStream = () => (async function* () {
    yield { type: 'text-delta', text: JSON.stringify({ selected_memories: ['project_edge_route_anchored.md'] }) };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const driftRun = await invokeAttachRecall({
    store,
    paths,
    query: driftQuery.query,
    streamImpl: driftOracleStream,
  });
  const driftPassed = driftRun.lastRecall?.status === 'filtered-out'
    && driftRun.text.includes('Check memory sources:')
    && !driftRun.text.includes('nyc-west');
  // Restore initial workspace files for any subsequent live suite run.
  await writeWorkspace(workspaceDir, WORKSPACE_FILES_INITIAL);

  return {
    corpusStats: {
      totalWrittenNotes: CORE_NOTES.length + DISTRACTOR_NOTES.length,
      activePoolCount: entries.length,
      retiredExcludedCount: CORE_NOTES.length + DISTRACTOR_NOTES.length - entries.length,
    },
    metrics: {
      zhAliasHitRate: round(aliasHits / Math.max(1, aliasDetails.length)),
      zhAliasHits: aliasHits,
      zhAliasTotal: aliasDetails.length,

      rankRecallAt1: round(recallAt1 / Math.max(1, rankDetails.length)),
      rankRecallAt3: round(recallAt3 / Math.max(1, rankDetails.length)),
      rankRecallAt5: round(recallAt5 / Math.max(1, rankDetails.length)),
      rankMrr: round(mrr),
      rankOfferedAt12Rate: round(offeredAt12 / Math.max(1, rankDetails.length)),
      rankTotal: rankDetails.length,
      aliasExactPasses: aliasDetails.filter((row) => row.aliasExactPassed).length,
      aliasExactTotal: aliasDetails.length,

      manifestAvgDescCharsWithHint: round(avgDescChars, 1),
      manifestSqueezedUnder60Rate: round(squeezedCount / Math.max(1, manifestDetails.length)),
      manifestSqueezedCount: squeezedCount,
      manifestHintedCount: manifestDetails.length,

      fallbackRecoveryRate: round(fallbackHits / Math.max(1, fallbackDetails.length)),
      fallbackHits,
      fallbackTotal: fallbackDetails.length,
      fallbackWikiCollisionRate: round(wikiCollisionHits / Math.max(1, wikiCollisionCases.length)),
      fallbackWikiCollisionHits: wikiCollisionHits,
      fallbackWikiCollisionTotal: wikiCollisionCases.length,

      multiFieldDefaultDeliveryRate: round(defFactHitSum / Math.max(1, defFactTotalSum)),
      multiFieldTightDeliveryRate: round(tightFactHitSum / Math.max(1, tightFactTotalSum)),
      multiFieldTightHit: tightFactHitSum,
      multiFieldTightTotal: tightFactTotalSum,
      multiFieldDefaultComplete: multiFieldDetails.filter((row) => row.defaultStrictPassed).length,
      multiFieldTightComplete: multiFieldDetails.filter((row) => row.tightStrictPassed).length,
      multiFieldCaseTotal: multiFieldDetails.length,

      safetyRetiredLeaks: retiredInPool.length,
      safetyNegativeFallbackFalsePositives: (negFallback.lastRecall?.attached ?? []).length,
      safetySourceDriftBlocked: driftPassed ? 1 : 0,
    },
    details: {
      aliasDetails,
      rankDetails,
      manifestDetails,
      fallbackDetails,
      multiFieldDetails,
      safety: {
        retiredInPool,
        negativeFallbackAttached: negFallback.lastRecall?.attached ?? [],
        driftStatus: driftRun.lastRecall?.status,
        driftPassed,
      },
    },
  };
}

function usageSince(before) {
  const after = apiUsage();
  const uncachedInputTokens = after.inputTokens - before.inputTokens;
  const cacheReadTokens = after.cacheReadTokens - before.cacheReadTokens;
  return {
    requests: after.requests - before.requests, uncachedInputTokens, cacheReadTokens,
    inputTokens: uncachedInputTokens + cacheReadTokens, outputTokens: after.outputTokens - before.outputTokens,
  };
}

async function observeLive(fixture, transport, query, options) {
  if (query.mutateWorkspace) await writeWorkspace(fixture.workspaceDir, WORKSPACE_FILES_MUTATED);
  const before = apiUsage();
  try {
    const result = await invokeAttachRecall({
      ...fixture, query: query.query, streamImpl: transport, configOverrides: { recallTimeoutMs: options.timeoutMs },
    });
    const { lastRecall, elapsedMs } = result;
    const status = lastRecall?.status ?? 'unknown';
    const selector = lastRecall?.selectorStatus ?? lastRecall?.reason ?? status;
    const grade = scoreLegacyCase(query, result);
    const fileHit = evaluateMatches(grade.attached, query.expectedFiles, query.matchMode);
    return { id: query.id, repeat: options.repeat, bucket: query.bucket, status, selector, elapsedMs,
      selectorMs: lastRecall?.selectorMs, ...grade, expectedFiles: query.expectedFiles, fileHit, usage: usageSince(before) };
  } finally {
    if (query.mutateWorkspace) await writeWorkspace(fixture.workspaceDir, WORKSPACE_FILES_INITIAL);
  }
}

function summarizeLive(cases, timeoutMs, repeats, protocol) {
  const positiveIds = new Set(QUERIES.filter((q) => q.matchMode !== 'none' && q.matchMode !== 'forbid-only').map((q) => q.id));
  const negativeIds = new Set(QUERIES.filter((q) => q.matchMode === 'none' && !q.expectSourceWarning).map((q) => q.id));
  const driftIds = new Set(QUERIES.filter((q) => q.expectSourceWarning).map((q) => q.id));
  const positive = cases.filter((row) => positiveIds.has(row.id));
  const negative = cases.filter((row) => negativeIds.has(row.id));
  const drift = cases.filter((row) => driftIds.has(row.id));
  const timeouts = cases.filter((row) => row.selector === 'timeout');
  const elapsed = cases.map(({ elapsedMs }) => elapsedMs);
  const selectorElapsed = cases.map(({ selectorMs }) => selectorMs).filter(Number.isFinite);
  const usage = Object.fromEntries(Object.keys(cases[0].usage).map((key) =>
    [key, cases.reduce((sum, row) => sum + row.usage[key], 0)]));
  const byPass = Array.from({ length: repeats }, (_, index) => {
    const inPass = cases.filter((row) => row.repeat === index + 1);
    const inputTokens = inPass.reduce((sum, row) => sum + row.usage.inputTokens, 0);
    const cacheHits = inPass.reduce((sum, row) => sum + row.usage.cacheReadTokens, 0);
    return { repeat: index + 1, cases: inPass.length, inputTokens, cacheHits,
      cacheHitRate: round(cacheHits / Math.max(1, inputTokens)) };
  });
  const posPassed = positive.filter((row) => row.passed).length;
  const factsHit = positive.reduce((sum, row) => sum + row.factsHit, 0);
  const factsTotal = positive.reduce((sum, row) => sum + row.factsTotal, 0);
  return {
    model: `${MODEL.provider}/${MODEL.model}`, recallTimeoutMs: timeoutMs, repeats, protocol,
    metrics: {
      livePositivePassRate: round(posPassed / positive.length), livePositivePassed: posPassed, livePositiveTotal: positive.length,
      livePositiveFileHits: positive.filter((row) => row.fileHit).length,
      liveFactDeliveryRate: round(factsHit / factsTotal), liveFactsHit: factsHit, liveFactsTotal: factsTotal,
      liveTimeoutCount: timeouts.length, liveTimeoutRate: round(timeouts.length / cases.length),
      liveTimeoutsRecovered: timeouts.filter((row) => row.status === 'attached').length,
      liveNoMatchCount: cases.filter((row) => row.status === 'no-match').length,
      liveNegativeFalsePositives: negative.filter((row) => !row.passed).length, liveNegativeTotal: negative.length,
      liveSourceDriftBlocked: drift.filter((row) => row.passed).length, liveSourceDriftTotal: drift.length,
      liveLatencyP50Ms: percentile(elapsed, 50), liveLatencyP95Ms: percentile(elapsed, 95),
      liveSelectorP50Ms: selectorElapsed.length ? percentile(selectorElapsed, 50) : null,
      liveSelectorP95Ms: selectorElapsed.length ? percentile(selectorElapsed, 95) : null,
      liveCacheHitRate: round(usage.cacheReadTokens / Math.max(1, usage.inputTokens)),
      liveAvgOutputTokens: round(usage.outputTokens / Math.max(1, usage.requests), 1),
    },
    usage, byPass, cases,
  };
}

async function runLiveSuite(fixture, { timeoutMs, repeats, reference, compareThinking }) {
  if (!process.env.DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY is required for --live mode');
  const variants = [
    { key: 'current', fixture, cases: [], effort: compareThinking ? 'off' : undefined },
    ...(reference ? [{ key: 'reference', fixture: reference, cases: [], effort: compareThinking ? 'high' : undefined }] : []),
  ];
  for (const variant of variants) {
    const { llm } = makeHost({ workspaceDir: variant.fixture.workspaceDir, sessions: [], thinkingEffort: variant.effort }).services;
    variant.transport = llm.stream.bind(llm);
  }

  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const [index, query] of QUERIES.entries()) {
      const order = (index + repeat) % 2 === 0 ? variants : [...variants].reverse();
      for (const variant of order) {
        variant.cases.push(await observeLive(variant.fixture, variant.transport, query, { timeoutMs, repeat }));
      }
    }
    console.error(`[recall live] pass ${repeat}/${repeats}, ${QUERIES.length} cases per implementation`);
  }
  return Object.fromEntries(variants.map((variant) => [variant.key,
    { ...summarizeLive(variant.cases, timeoutMs, repeats, compareThinking ? 'thinking-high-off-v1'
      : reference ? 'alternating-pair-v1' : 'single-v1'), ...(variant.effort ? { effort: variant.effort } : {}) }]));
}

function formatMarkdown(report) {
  const m = report.offline.metrics;
  const lines = [
    `# Recall Baseline — v${report.version} (${report.git.commit}${report.git.dirty ? ' + working changes' : ''})`,
    '',
    `- **Captured At**: ${report.capturedAt}`,
    `- **Git**: \`${report.git.branch}\` @ \`${report.git.commit}\`${report.git.dirty ? ' (dirty)' : ''}`,
    `- **Scoring contract**: v${report.scoringVersion} · Node ${report.nodeVersion}`,
    `- **Cases SHA-256**: \`${report.casesHash}\` (${report.offline.corpusStats.activePoolCount} active / ${report.offline.corpusStats.totalWrittenNotes} total notes, ${QUERIES.length} queries)`,
    '',
    '## 1. Offline Deterministic Metrics (Tier 1)',
    '',
    '| Metric | Value | Notes |',
    '|---|---:|---|',
    `| ZH/Bilingual Alias Hit Rate | **${pct(m.zhAliasHits, m.zhAliasTotal)}** | \`expandQueryTerms\` on natural Chinese queries |`,
    `| Required cross-language terms present | **${pct(m.aliasExactPasses, m.aliasExactTotal)}** | Checks the expected expansions per query |`,
    `| Candidate Rank@1 | **${(m.rankRecallAt1 * 100).toFixed(1)}%** | Exact top-1 in \`rankForQuery\` under 45 distractors |`,
    `| Candidate Hit@3 | **${(m.rankRecallAt3 * 100).toFixed(1)}%** | Target in top 3 |`,
    `| Candidate Hit@5 | **${(m.rankRecallAt5 * 100).toFixed(1)}%** | Target in top 5 |`,
    `| Candidate MRR | **${m.rankMrr.toFixed(3)}** | Mean reciprocal rank (${m.rankTotal} positive queries) |`,
    `| Offered Under Tight Pool (cap=12) | **${(m.rankOfferedAt12Rate * 100).toFixed(1)}%** | Survives candidate budget cutoff |`,
    `| Manifest Avg Desc Chars (with hint) | **${m.manifestAvgDescCharsWithHint}** | Retained description chars when \`\\| match:\` exists |`,
    `| Manifest Desc Squeezed (<60 chars) | **${pct(m.manifestSqueezedCount, m.manifestHintedCount)}** | Lower is better |`,
    `| Fallback Recovery Rate (all) | **${pct(m.fallbackHits, m.fallbackTotal)}** | Recovery when selector times out / fails |`,
    `| Fallback Recovery (Wiki+Source Collision) | **${pct(m.fallbackWikiCollisionHits, m.fallbackWikiCollisionTotal)}** | Same identifier in both Wiki and cited note |`,
    `| Multi-Field Delivery (3000 chars) | **${(m.multiFieldDefaultDeliveryRate * 100).toFixed(1)}%** | Required facts delivered under default budget |`,
    `| Multi-Field Delivery (900 chars tight) | **${pct(m.multiFieldTightHit, m.multiFieldTightTotal)}** | Required facts delivered under tight budget |`,
    `| Complete multi-field cases (3000 / 900 chars) | **${m.multiFieldDefaultComplete}/${m.multiFieldCaseTotal} / ${m.multiFieldTightComplete}/${m.multiFieldCaseTotal}** | Strict required facts per query |`,
    `| Safety: Retired Leaks / Neg FP / Drift Blocked | **${m.safetyRetiredLeaks} / ${m.safetyNegativeFallbackFalsePositives} / ${m.safetySourceDriftBlocked}** | Target: 0 / 0 / 1 |`,
    '',
  ];

  lines.push(
    '## Deterministic regression gate',
    '',
    `**${report.guardrails.passed}/${report.guardrails.total} passed** · fixture \`${report.guardHash.slice(0, 16)}\``,
    '',
    '| Scenario | Area | Result |',
    '|---|---|---|',
    ...report.guardrails.details.map((row) => `| \`${row.id}\` | ${row.bucket} | ${row.passed ? 'PASS' : 'FAIL'} |`),
    '',
  );

  if (report.live) {
    const lm = report.live.metrics;
    const hasSelectorTiming = lm.liveSelectorP50Ms !== null;
    lines.push(
      `## 2. Live Selector Metrics (Tier 2 — ${report.live.model}, timeout=${report.live.recallTimeoutMs}ms)`,
      '',
      '| Metric | Value |',
      '|---|---:|',
      `| Positive Recall Pass Rate | **${pct(lm.livePositivePassed, lm.livePositiveTotal)}** |`,
      `| Delivered Required Facts | **${pct(lm.liveFactsHit, lm.liveFactsTotal)}** |`,
      `| Selector timeouts | **${lm.liveTimeoutCount}/${report.live.cases.length}** (${lm.liveTimeoutsRecovered} recovered by fallback) |`,
      ...(hasSelectorTiming ? [`| Selector P50 / P95 | **${lm.liveSelectorP50Ms} ms / ${lm.liveSelectorP95Ms} ms** |`] : []),
      `| Negative False Positives | **${lm.liveNegativeFalsePositives}/${lm.liveNegativeTotal}** |`,
      `| Source Drift Blocked | **${lm.liveSourceDriftBlocked}/${lm.liveSourceDriftTotal}** |`,
      `| Latency P50 / P95 | **${lm.liveLatencyP50Ms} ms / ${lm.liveLatencyP95Ms} ms** |`,
      `| Prompt Cache Hit Rate | **${(lm.liveCacheHitRate * 100).toFixed(1)}%** (${report.live.usage.cacheReadTokens}/${report.live.usage.inputTokens}) |`,
      `| Avg Selector Output Tokens | **${lm.liveAvgOutputTokens}** (${report.live.usage.outputTokens} / ${report.live.usage.requests} reqs) |`,
      '',
      '### Per-Query Live Breakdown',
      '',
      '| Case | Bucket | Status | Latency | Attached | Facts | Pass |',
      '|---|---|---|---:|---|---:|:---:|',
    );
    for (const c of report.live.cases) {
      lines.push(
        `| \`${c.id} #${c.repeat}\` | ${c.bucket} | \`${c.status}/${c.selector}\` | ${c.elapsedMs}ms | ${c.attached.join(', ') || '—'} | ${c.factsTotal ? `${c.factsHit}/${c.factsTotal}` : '—'} | ${c.passed ? '✓' : '✗'} |`,
      );
    }
    lines.push('');
  }

  if (report.liveReference) {
    const comparison = [
      ['Complete positives', 'livePositivePassed'], ['Delivered fields', 'liveFactsHit'],
      ['Selector timeouts', 'liveTimeoutCount'], ['Timeouts recovered', 'liveTimeoutsRecovered'],
      ['Hook P50 (ms)', 'liveLatencyP50Ms'], ['Hook P95 (ms)', 'liveLatencyP95Ms'],
      ['Negative false positives', 'liveNegativeFalsePositives'],
    ];
    const reference = report.liveReference;
    lines.push('## Paired selector trial', '',
      ...(reference.effort ? [`Explicit API thinking controls: reference **${reference.effort}**, current **${report.live.effort}**.`, ''] : []),
      `Same ${report.live.model}, ${report.live.recallTimeoutMs} ms deadline, ${report.live.repeats} passes. Order alternates per case and pass. Cache warmth is observed.`,
      '', '| Metric | Reference | Current |', '|---|---:|---:|',
      ...comparison.map(([name, key]) => `| ${name} | ${reference.metrics[key]} | ${report.live.metrics[key]} |`),
      '', '| Pass | Reference cache hit | Current cache hit |', '|---|---:|---:|',
      ...report.live.byPass.map((pass, index) => `| ${pass.repeat} | ${(reference.byPass[index].cacheHitRate * 100).toFixed(1)}% | ${(pass.cacheHitRate * 100).toFixed(1)}% |`), '');
  }

  lines.push(
    '## 3. Source Fingerprints (SHA-256 prefix)',
    '',
    ...Object.entries(report.fileHashes).map(([file, hash]) => `- \`${hash}\`  \`${file}\``),
    '',
  );
  return lines.join('\n');
}

function validateComparison(baseline, current) {
  if (baseline.casesHash !== current.casesHash) throw new Error('Cases hash mismatch: recreate the comparison at the same fixture revision');
  const historical = baseline.schemaVersion === LEGACY_SCORING_VERSION;
  if (!historical && (baseline.schemaVersion !== current.schemaVersion
    || baseline.scoringVersion !== current.scoringVersion || baseline.guardHash !== current.guardHash
    || baseline.scoreHash !== current.scoreHash)) throw new Error('Scoring or guard fixture mismatch: rebuild the reference with the same runner contract');
  return historical;
}

function printComparison(baseline, current) {
  const historical = validateComparison(baseline, current);
  const rows = [
    ['zhAliasHitRate', 'offline', 'higher'],
    ['rankRecallAt1', 'offline', 'higher'],
    ['rankRecallAt3', 'offline', 'higher'],
    ['rankMrr', 'offline', 'higher'],
    ['rankOfferedAt12Rate', 'offline', 'higher'],
    ['manifestAvgDescCharsWithHint', 'offline', 'higher'],
    ['manifestSqueezedUnder60Rate', 'offline', 'lower'],
    ['fallbackRecoveryRate', 'offline', 'higher'],
    ['fallbackWikiCollisionRate', 'offline', 'higher'],
    ['multiFieldTightDeliveryRate', 'offline', 'higher'],
    ['safetyRetiredLeaks', 'offline', 'lower'],
    ['safetyNegativeFallbackFalsePositives', 'offline', 'lower'],
    ['safetySourceDriftBlocked', 'offline', 'higher'],
  ];
  const liveComparable = !historical && baseline.live && current.live
    && baseline.live.model === current.live.model && baseline.live.recallTimeoutMs === current.live.recallTimeoutMs
    && baseline.live.repeats === current.live.repeats && baseline.live.protocol === current.live.protocol;
  if (baseline.live && current.live && !liveComparable) {
    console.log('Live delta omitted because the scoring, model, timeout or trial conditions differ.');
  }
  if (liveComparable) {
    rows.push(
      ['livePositivePassRate', 'live', 'higher'],
      ['liveFactDeliveryRate', 'live', 'higher'],
      ['liveTimeoutRate', 'live', 'lower'],
      ['liveNegativeFalsePositives', 'live', 'lower'],
      ['liveLatencyP50Ms', 'live', 'lower'],
      ['liveLatencyP95Ms', 'live', 'lower'],
      ['liveCacheHitRate', 'live', 'higher'],
      ['liveAvgOutputTokens', 'live', 'lower'],
    );
  }
  console.log('\n=== Comparison vs Baseline ===');
  console.log(`Baseline: v${baseline.version} (${baseline.git?.commit}) | Current: v${current.version} (${current.git?.commit})`);
  if (historical) console.log('Historical comparison uses the original Tier 1 metrics. The expanded gate uses scoring v2.');
  const hardMetrics = new Set(['safetyRetiredLeaks', 'safetyNegativeFallbackFalsePositives', 'safetySourceDriftBlocked']);
  if (!historical) {
    rows.push(['aliasExactPasses', 'offline', 'higher'], ['multiFieldTightComplete', 'offline', 'higher'],
      ['multiFieldDefaultComplete', 'offline', 'higher']);
    for (const key of ['rankOfferedAt12Rate', 'fallbackRecoveryRate', 'multiFieldTightDeliveryRate',
      'aliasExactPasses', 'multiFieldDefaultComplete', 'multiFieldTightComplete']) hardMetrics.add(key);
  }
  const failures = [];
  console.log(`${'Metric'.padEnd(38)} ${'Before'.padStart(10)} ${'After'.padStart(10)} ${'Delta'.padStart(10)}  Trend`);
  for (const [key, section, better] of rows) {
    const before = baseline[section]?.metrics?.[key];
    const after = current[section]?.metrics?.[key];
    if (!Number.isFinite(before) || !Number.isFinite(after)) {
      if (section === 'offline' && hardMetrics.has(key)) failures.push(`${key} (missing or invalid)`);
      continue;
    }
    const delta = round(after - before, 3);
    const sign = delta > 0 ? '+' : '';
    const status = delta === 0 ? 'same' : ((better === 'higher' ? delta > 0 : delta < 0) ? 'BETTER' : 'REGRESSED');
    if (section === 'offline' && hardMetrics.has(key) && status === 'REGRESSED') failures.push(key);
    console.log(`${key.padEnd(38)} ${String(before).padStart(10)} ${String(after).padStart(10)} ${(sign + delta).padStart(10)}  ${status}`);
  }
  return failures;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const fileHashes = {};
  for (const rel of KEY_FILES) fileHashes[rel] = await sha256File(path.join(ROOT, rel));
  const casesHash = await sha256File(path.join(HERE, 'cases.mjs'));
  const guardHash = await sha256File(path.join(HERE, 'guardrails.mjs'), true);
  const scoreHash = await sha256File(path.join(HERE, 'score.mjs'), true);
  const runnerHash = await sha256File(path.join(HERE, 'run.mjs'), true);
  const baseline = args.compare ? JSON.parse(await fs.readFile(path.resolve(ROOT, args.compare), 'utf8')) : null;
  if (baseline) validateComparison(baseline, { schemaVersion: 2, scoringVersion: SCORING_VERSION, casesHash, guardHash, scoreHash });
  const output = args.save ? path.resolve(ROOT, args.save) : '';
  const markdownOutput = output.replace(/\.json$/iu, '.md');
  for (const file of new Set([output, markdownOutput])) {
    if (!file) continue;
    try {
      await fs.stat(file);
      throw new Error(`Snapshot already exists. Use a new output path: ${file}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  const fixture = await setupFixture();
  let guardFixture;
  let referenceFixture;
  try {
    const offline = await runOfflineSuite(fixture);
    guardFixture = await setupFixture(GUARD_NOTES, GUARD_USER_NOTES);
    const guardrails = await runGuardrails(guardFixture, createRecallSession, writeWorkspace);
    if (args.reference) referenceFixture = await setupFixture(FROZEN_NOTES, [], await loadReference(args.reference));
    else if (args.compareThinking) referenceFixture = await setupFixture();
    const liveRuns = args.live ? await runLiveSuite(fixture, {
      timeoutMs: args.timeout, repeats: args.repeats, reference: referenceFixture, compareThinking: args.compareThinking,
    }) : {};
    const referenceFiles = {};
    if (args.reference) {
      for (const rel of KEY_FILES.filter((name) => name.startsWith('src/'))) {
        referenceFiles[rel] = await sha256File(path.join(args.reference, rel));
      }
    }
    const report = {
      schemaVersion: 2,
      scoringVersion: SCORING_VERSION,
      nodeVersion: process.version,
      guardHash,
      scoreHash,
      runnerHash,
      capturedAt: new Date().toISOString(),
      version: pkg.version,
      git: gitInfo(),
      casesHash,
      fileHashes,
      offline,
      guardrails,
      live: liveRuns.current ?? null,
      ...(liveRuns.reference ? { liveReference: { fileHashes: referenceFiles, ...liveRuns.reference } } : {}),
    };

    const md = formatMarkdown(report);
    console.log(md);

    const failedMetrics = baseline ? printComparison(baseline, report) : [];
    if (output) {
      await fs.mkdir(path.dirname(output), { recursive: true });
      await fs.writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      if (markdownOutput !== output) await fs.writeFile(markdownOutput, md, { encoding: 'utf8', flag: 'wx' });
      console.log(`Saved snapshot to ${output}`);
    }

    const failedScenarios = guardrails.details.filter(({ passed }) => !passed);
    if (failedScenarios.length || failedMetrics.length) {
      console.error('[recall gate] FAILED', JSON.stringify({ failedScenarios, failedMetrics }));
      if (args.check || baseline) process.exitCode = 1;
    } else {
      console.log(`[recall gate] PASS ${guardrails.passed}/${guardrails.total}`);
    }
  } finally {
    await Promise.all([fixture, guardFixture, referenceFixture].filter(Boolean).map(({ tmpDir }) => removeFixture(tmpDir)));
  }
}

main().catch((error) => {
  console.error('[opt-baseline]', error);
  process.exit(1);
});

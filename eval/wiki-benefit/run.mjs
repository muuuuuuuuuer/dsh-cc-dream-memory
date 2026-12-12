#!/usr/bin/env node
/**
 * 3-arm Wiki benefit evaluation:
 *   plain : auto-extract + recall (no Dream, no Wiki)
 *   dream : auto-extract + Dream notes-only consolidation (0 Wiki pages) + recall
 *   wiki  : auto-extract + Dream consolidation with Wiki synthesis + recall
 *
 * Usage:
 *   node eval/wiki-benefit/run.mjs [--stress] [--fake-model] [--output-dir=<path>]
 *
 * Writes a new result directory under `eval/runs` by default.
 */
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAutoExtract } from '../../src/auto-extract.js';
import { resolveConfig } from '../../src/config.js';
import { buildInjectionText } from '../../src/inject.js';
import { attachRecall, RECALL_SOURCE_KIND } from '../../src/recall.js';
import { MemoryRuntime } from '../../src/runtime.js';
import { checkSources, encodeSourceVersions } from '../../src/sources.js';
import { isWikiFile } from '../../src/store.js';
import { runToolLoop } from '../../src/tool-loop.js';
import { registerTools } from '../../src/tools.js';
import { makeHost, MODEL, apiUsage, messages as callDeepSeek } from '../longmemeval/lme-lib.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_MODEL = process.argv.includes('--fake-model');
const STRESS = process.argv.includes('--stress');
const { INITIAL_WORKSPACE_FILES, POST_DREAM_WORKSPACE_MUTATIONS, QUESTIONS, SESSIONS, SEED_NOTES } =
  STRESS ? await import('./stress-scenarios.mjs') : await import('./scenarios.mjs');
const chronologicalSessions = [...SESSIONS].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
const ARMS = ['plain', 'dream', 'wiki'];

// Reference pricing per 1M tokens for DeepSeek Chat/V3 (transparently printed alongside raw tokens).
const PRICE_INPUT_PER_M = 0.27;
const PRICE_CACHE_READ_PER_M = 0.07;
const PRICE_OUTPUT_PER_M = 1.10;

function estimateUsd(usage = {}) {
  const input = Math.max(0, (Number(usage.inputTokens) || 0) - (Number(usage.cacheReadTokens) || 0));
  const cached = Number(usage.cacheReadTokens) || 0;
  const output = Number(usage.outputTokens) || 0;
  return Number((
    (input / 1_000_000) * PRICE_INPUT_PER_M
    + (cached / 1_000_000) * PRICE_CACHE_READ_PER_M
    + (output / 1_000_000) * PRICE_OUTPUT_PER_M
  ).toFixed(6));
}

function addUsage(dst, src = {}) {
  dst.inputTokens = (dst.inputTokens ?? 0) + (Number(src?.inputTokens) || 0);
  dst.outputTokens = (dst.outputTokens ?? 0) + (Number(src?.outputTokens) || 0);
  dst.cacheReadTokens = (dst.cacheReadTokens ?? 0) + (Number(src?.cacheReadTokens) || 0);
  dst.totalTokens = (dst.inputTokens ?? 0) + (dst.outputTokens ?? 0);
}

/** Deterministic offline fake host for `--fake-model` smoke verification. */
function makeFakeStream() {
  return function fakeStream(request) {
    const purpose = request.purpose ?? '';
    const prompt = JSON.stringify(request.messages ?? []);
    if (purpose === 'cc-memory-extract') {
      const transcript = (request.messages?.[0]?.content?.[0]?.text ?? '').split('<transcript>').at(-1).split('</transcript>')[0];
      // Save one fact matching the session quickly on turn 1, then DONE.
      const isToolTurn = !(request.messages ?? []).some((m) => m.role === 'tool');
      if (isToolTurn) {
        for (const [needle, arg] of [
          ['staging deploys to Cherry', { name: 'deploy-targets', type: 'project', description: 'Staging Cherry, prod pnpm deploy:prod, freeze Friday 18:00 UTC', content: 'staging deploys to Cherry, production runs `pnpm deploy:prod`, and our weekly release freeze starts Friday 18:00 UTC.', citations: [{ seq: 1, quote: 'staging deploys to Cherry, production runs `pnpm deploy:prod`, and our weekly release freeze starts Friday 18:00 UTC.' }] }],
          ['.tmp/dev.db', { name: 'env-dev-staging', type: 'project', description: 'Dev SQLite .tmp/dev.db & dev-stub; staging Neon & HMAC-SHA256', content: 'Dev uses SQLite `.tmp/dev.db`, mocked Redis, and `dev-stub` tokens. Staging requires HMAC-SHA256 webhook verification and Neon branch.', citations: [{ seq: 1, quote: 'in dev, use local SQLite at `.tmp/dev.db`' }] }],
          ['us-east-primary', { name: 'env-prod', type: 'project', description: 'Prod us-east-primary queue & 2 reviewers for billing_v2', content: 'Production workers route through `us-east-primary`, and `feature_flags.billing_v2` requires two reviewer approvals.', citations: [{ seq: 1, quote: 'worker jobs always route through `us-east-primary`' }] }],
          ['NOT Cherry anymore', { name: 'deploy-targets-updated', type: 'project', description: 'Staging Pine (not Cherry), freeze Thursday 20:00 UTC', content: 'Staging deploys to Pine (not Cherry). Production uses `pnpm deploy:prod`. Weekly release freeze is Thursday 20:00 UTC.', citations: [{ seq: 1, quote: 'staging deploys to Pine' }] }],
          ['4096', { name: 'ci-oom-attempt', type: 'project', description: 'Exit code 137 still OOMs at 4096mb', content: 'Setting NODE_OPTIONS=--max-old-space-size=4096 failed to fix exit code 137.', citations: [{ seq: 1, quote: 'tested 4096mb and it STILL OOM-killed' }] }],
          ['VITEST_MAX_WORKERS', { name: 'ci-workaround', type: 'project', description: 'VITEST_MAX_WORKERS=2 local workaround & 9123 error', content: 'VITEST_MAX_WORKERS=2 helps locally, webhook specs hit ECONNREFUSED 9123.', citations: [{ seq: 1, quote: 'VITEST_MAX_WORKERS=2' }] }],
          ['pool.drain()', { name: 'ci-permanent-fix', type: 'project', description: 'stream-pool.js leak + wait-on tcp:9123 permanent fix', content: 'Root cause: SSE sockets in src/stream-pool.js and port 9123 readiness. Fix: call `pool.drain()` in `afterEach` and start `redis-fixture` + wait on `tcp:9123` in `scripts/ci-test.mjs`.', citations: [{ seq: 1, quote: 'call `pool.drain()` in `afterEach`, and (2) start `redis-fixture` and wait on `tcp:9123` in `scripts/ci-test.mjs`' }] }],
          ['书面腔', { name: 'zh-style-1', type: 'feedback', description: '技术说明去掉书面套话，直接给可执行结论', content: '写技术说明不要书面腔，删掉空洞过渡套话，直接给可执行结论。', citations: [{ seq: 1, quote: '不要写得这么书面腔，删掉空洞的过渡套话，直接给可执行的结论。' }] }],
          ['周报', { name: 'zh-style-2', type: 'feedback', description: '周报口语化，先影响范围后改动步骤', content: '周报措辞口语化，先说影响范围再列改动步骤。', citations: [{ seq: 1, quote: '先说影响范围，再列具体改动步骤。' }] }],
          ['PagerDuty', { name: 'oncall-and-openapi', type: 'reference', description: 'On-call Mondays 09:30 UTC #ops-fallback; pnpm docs:openapi -> docs/api-v3.json', content: 'On-call swaps Monday at 09:30 UTC (#ops-fallback). OpenAPI exports via `pnpm docs:openapi` to `docs/api-v3.json`.', citations: [{ seq: 1, quote: 'PagerDuty rotation swaps every Monday at 09:30 UTC' }] }],
        ]) {
          if (transcript.includes(needle)) {
            return (async function* () {
              yield { type: 'block-end', block: { type: 'tool-call', id: 'f1', name: 'memory_save', arguments: arg } };
              yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 50, totalTokens: 170 } };
              yield { type: 'finish', reason: { kind: 'tool-calls' } };
            })();
          }
        }
      }
      return (async function* () {
        yield { type: 'text-delta', text: 'DONE' };
        yield { type: 'usage', usage: { inputTokens: 60, outputTokens: 10, totalTokens: 70 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    }
    if (purpose === 'cc-memory-recall') {
      const files = [...prompt.matchAll(/\b((?:project|feedback|reference|user|wiki)_[a-z0-9_.-]+\.md)\b/gi)]
        .map((m) => m[1])
        .filter((v, i, a) => a.indexOf(v) === i)
        .sort((a, b) => Number(isWikiFile(b)) - Number(isWikiFile(a)))
        .slice(0, 3);
      return (async function* () {
        yield { type: 'text-delta', text: JSON.stringify({ selected_memories: files }) };
        yield { type: 'usage', usage: { inputTokens: 180, outputTokens: 25, totalTokens: 205 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    }
    // Answer call: echo note excerpts delivered to the model.
    return (async function* () {
      const text = (request.messages ?? []).flatMap(({ content }) => Array.isArray(content) ? content : [])
        .map((block) => block.text ?? '').join('\n');
      const recalled = /<system-reminder>[^]*?\n\n(## [^]*?)\n<\/system-reminder>/u.exec(text)?.[1] ?? '';
      let reply = recalled.split(/\n\n(?=## )/u).map((section) => section.split('\n').slice(1).join('\n')).join('\n');
      if (text.includes('DEPLOY_REGION') && !recalled.includes('project_deploy_region.md')) {
        reply += '\nNote: DEPLOY_REGION source changed / drifted; cannot confirm west without checking file.';
      }
      if (!reply.trim()) reply = 'No relevant memory was recalled for this query.';
      yield { type: 'text-delta', text: reply };
      yield { type: 'usage', usage: { inputTokens: 250, outputTokens: 70, totalTokens: 320 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  };
}

async function seedWorkspace(workspaceDir) {
  await fs.rm(workspaceDir, { recursive: true, force: true });
  for (const [rel, body] of Object.entries(INITIAL_WORKSPACE_FILES)) {
    const abs = path.join(workspaceDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body, 'utf8');
  }
}

async function applyWorkspaceMutations(workspaceDir) {
  for (const [rel, body] of Object.entries(POST_DREAM_WORKSPACE_MUTATIONS)) {
    const abs = path.join(workspaceDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body, 'utf8');
  }
}

async function seedNotesIntoStore(pctx, workspaceDir) {
  for (const note of SEED_NOTES) {
    let sourceVersions;
    if (note.sources?.length) {
      const check = await checkSources(workspaceDir, note.sources);
      sourceVersions = encodeSourceVersions(check.items);
    }
    const res = await pctx.store.writeRawEntry(note.file, {
      scope: 'project',
      type: note.type,
      name: note.name,
      description: note.description,
      body: note.body,
      sources: note.sources,
      sourceVersions,
      source: { via: 'eval-seed' },
    });
    // Backdate modified timestamp so older notes stay distinguishable from newer logs.
    if (note.modified) {
      const abs = path.join(pctx.paths.memoryDir, res.file);
      const raw = await fs.readFile(abs, 'utf8');
      await fs.writeFile(abs, raw.replace(/^modified: .*$/m, `modified: ${note.modified}`), 'utf8');
    }
  }
  await pctx.store.refreshIndex('project');
}

function measureWikiFootprint(filesMeta) {
  let wikiPages = 0;
  let wikiChars = 0;
  let notesChars = 0;
  for (const item of filesMeta) {
    if (isWikiFile(item.file)) {
      wikiPages += 1;
      wikiChars += item.bytes;
    } else {
      notesChars += item.bytes;
    }
  }
  return {
    wikiPages,
    wikiChars,
    notesChars,
    wikiToNotesRatio: notesChars > 0 ? Number((wikiChars / notesChars).toFixed(3)) : 0,
  };
}

/** Deterministic review time formula (seconds) from real diff & claim metrics. */
function estimateReviewSeconds({ filesChanged, claimsChanged, highImpactCount, unsupportedCount }) {
  return filesChanged * 15 + claimsChanged * 8 + highImpactCount * 12 + unsupportedCount * 20;
}

async function runDreamConsolidation(runtime, pctx, host, mode) {
  const startedAt = Date.now();
  const focus = mode === 'dream'
    ? 'Consolidate ordinary project notes only. Update old values and their index descriptions against the latest successful observations or an explicit user correction. Read sessions with tool calls in work mode so you see the actual results, including the successful reruns. Preserve unaffected environment exceptions and preferences. For recurring debugging, keep the failed attempt, confirmed fix and successful verification commands together. Make targeted edits and keep unchanged notes byte-for-byte.'
    : 'Use the fixed ordinary notes to maintain at most two project handbook pages. Prioritize a recurring task with an identifiable trigger and a concrete decision, diagnosis or verification the reader would otherwise need several notes to work out. Start with applicability and next action. Preserve exact conditions and cite each concrete claim. Keep all ordinary notes intact. If a direct note already answers the task, finish without adding a page.';

  const reviewStats = {
    runs: 0,
    filesChanged: 0,
    claimsChanged: 0,
    highImpactCount: 0,
    unsupportedCount: 0,
    estimatedReviewSeconds: 0,
    switched: 0,
    wikiRejected: 0,
    wikiProposed: 0,
    wikiApplied: 0,
    reviewGates: 0,
    outcomes: [],
  };
  const dreamUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };

  if (FAKE_MODEL) {
    // Deterministic fake Dream consolidation simulating Dream vs Dream+Wiki behavior cleanly.
    const dreamSessions = SESSIONS;
    host.services.agents = { get: (id) => (id === host.parent.id ? host.parent : undefined), list: () => [host.parent] };
    host.services.subagents = {
      async startActivation(spec) {
        const invoke = async (name, args) => {
          const def = childMap.get(name);
          const exec = { arguments: args, signal: spec.signal };
          const value = await def.execute(args, exec);
          const content = def.output.render(args, value);
          def.finalizeContent?.(exec, { content, isError: false });
          return content[0].text;
        };
        const childMap = new Map();
        host.emit('agent/created', {
          agent: {
            id: spec.childId,
            session: { append: () => {} },
            ctx: { tools: { restrict: () => () => {}, register: (def) => { childMap.set(def.name, def); return () => childMap.delete(def.name); } } },
          },
        });
        const result = (async () => {
          if (mode === 'wiki') {
            const firstFile = STRESS ? 'project_oak_preview.md' : 'project_artifact_digest.md';
            const secondFile = STRESS ? 'project_oak_backup.md' : 'project_routine_log_01.md';
            await invoke('dream_read_note', { file: firstFile });
            await invoke('dream_read_note', { file: secondFile });
            const digest = STRESS ? 'Restore dry runs print the proposed files, but apply no changes.'
              : 'Before publishing any tarball, verify its SHA-256 artifact digest against dist/SHASUMS256.';
            const routine = STRESS ? 'Include the user layer only when the operator explicitly requested it.'
              : 'Routine dashboard build snapshot #1 archived on node-1.';
            await invoke('dream_submit', { done: true, changes: [{
              file: STRESS ? 'wiki_oak_checklist.md' : 'wiki_build_checks.md', op: 'write',
              name: STRESS ? 'Oak restore checklist' : 'Build checks and records', type: 'wiki',
              category: STRESS ? 'restore' : 'build', hub: true,
              description: STRESS ? 'Oak dry run and optional user layer' : 'Artifact digest verification and dashboard build records',
              body: digest + '\n\n' + routine, citations: [
                { memory_file: firstFile, quote: digest }, { memory_file: secondFile, quote: routine },
              ],
            }] });
            return { stopReason: 'completed', output: [], structured: { finished: true } };
          }
          for (const s of dreamSessions) {
            let fromSeq;
            do {
              const page = await invoke('dream_read_session', { session_id: s.id, mode: 'dialogue', from_seq: fromSeq });
              if (page.startsWith('ERROR:')) break;
              fromSeq = JSON.parse(page.split('\n')[0]).next_from_seq;
            } while (fromSeq != null);
          }
          const changes = STRESS ? [] : [
            {
              file: 'project_deploy-targets.md',
              op: 'write',
              name: 'deploy-targets',
              type: 'project',
              description: 'Staging uses Pine (replaced Cherry), prod pnpm deploy:prod, freeze Thursday 20:00 UTC',
              body: 'STATUS: current\nStaging deploys to Pine (replaced Cherry). Production uses `pnpm deploy:prod`. Weekly release freeze starts Thursday 20:00 UTC.',
              citations: [{ session_id: 'wb-deploy-2', seq: 1, quote: 'staging deploys to Pine' }],
            },
          ];
          await invoke('dream_submit', { changes, done: true });
          return { stopReason: 'completed', output: [], structured: { finished: true } };
        })();
        return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
      },
    };
  }

  const res = await runtime.dream({
    pctx, agent: host.parent, force: true, focus,
    noSessions: mode === 'wiki', proposalScope: mode === 'wiki' ? 'wiki' : 'notes',
  });
  addUsage(dreamUsage, res.usage);
  const outcome = { status: res.status ?? '', error: res.error ?? '', skipReason: res.skipReason ?? '',
    sessionsOffered: res.sessionsOffered ?? 0, sessionsReviewed: res.sessionsReviewed ?? 0 };
  reviewStats.outcomes.push(outcome);
  if (res.ready) {
    reviewStats.runs += 1;
    const pending = pctx.state.snapshot().shadowPending;
    const files = pending?.files ?? [];
    const proofs = pending?.proofs ?? [];
    const wikiProposals = files.filter(({ file, action }) => isWikiFile(file) && action !== 'removed');
    reviewStats.wikiProposed += wikiProposals.length;
    reviewStats.filesChanged += files.length;
    for (const p of proofs) {
      const unsupported = p.kind === 'missing' || (p.unsupportedClaims?.length ?? 0) > 0;
      reviewStats.claimsChanged += Array.isArray(p.claimReviews) ? p.claimReviews.length : 1;
      if (p.highImpact) reviewStats.highImpactCount += 1;
      if (unsupported) reviewStats.unsupportedCount += 1;
      if (unsupported || p.highImpact || p.requiresExplicitReview) reviewStats.reviewGates += 1;
    }
    const reject = files.filter(({ file }) => isWikiFile(file) !== (mode === 'wiki')).map(({ file }) => file);
    reviewStats.wikiRejected += reject.filter(isWikiFile).length;
    const confirm = proofs.filter((p) => (p.highImpact || p.requiresExplicitReview) && !reject.includes(p.file) && p.kind !== 'missing' && (p.unsupportedClaims?.length ?? 0) === 0).map((p) => p.file);
    const defer = proofs.filter((p) => !reject.includes(p.file) && (p.kind === 'missing' || (p.unsupportedClaims?.length ?? 0) > 0)).map((p) => p.file);
    const sw = await runtime.switchDream({ pctx, agent: host.parent, runId: res.runId, reject, defer, confirm });
    outcome.switch = sw.ok ? (sw.decision ?? 'applied') : (sw.error ?? 'failed');
    const omitted = new Set([...(sw.rejected ?? []), ...(sw.deferred ?? [])]);
    outcome.wikiProposals = wikiProposals.map(({ file, action }) => ({
      file, action, applied: sw.ok && !sw.discarded && !omitted.has(file),
      unsupportedClaims: proofs.find((proof) => proof.file === file)?.unsupportedClaims ?? [],
    }));
    if (STRESS && mode === 'dream') {
      outcome.noteProposals = files.map(({ file, action }) => ({
        file, action, applied: sw.ok && !sw.discarded && !omitted.has(file),
        unsupportedClaims: proofs.find((proof) => proof.file === file)?.unsupportedClaims ?? [],
        heldClaims: proofs.find((proof) => proof.file === file)?.heldClaims ?? [],
      }));
    }
    if (sw.ok && !sw.discarded) {
      reviewStats.switched += 1;
      reviewStats.wikiApplied += wikiProposals.filter(({ file }) => !omitted.has(file)).length;
    } else if (!sw.ok) {
      await runtime.discardDream({ pctx, agent: host.parent, runId: res.runId }).catch(() => {});
    }
  }
  reviewStats.estimatedReviewSeconds = estimateReviewSeconds(reviewStats);
  return { ms: Date.now() - startedAt, usage: dreamUsage, reviewStats };
}

async function answerQuestion(runtime, pctx, host, q, arm) {
  const sessionId = `q-${arm}-${q.id}`;
  const sendHandlers = [];
  const recallAgentCtx = {
    on(event, fn) {
      if (event === 'agent/pre-step') sendHandlers.push(fn);
      return () => {};
    },
  };
  const agent = { id: sessionId, ctx: recallAgentCtx, session: { header: { id: sessionId, cwd: pctx.workspaceDir } } };
  runtime.forAgent = async () => pctx;
  attachRecall({ agent, agentCtx: recallAgentCtx, runtime, config: () => runtime.config });

  const recallUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
  const answerUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };

  const origLlm = host.services.llm;
  const origStream = origLlm.stream.bind(origLlm);
  host.services.llm = {
    stream(req) {
      const gen = origStream(req);
      return (async function* wrapped() {
        for await (const chunk of gen) {
          if (chunk?.type === 'usage' && chunk.usage) {
            if (req.purpose === 'cc-memory-recall') addUsage(recallUsage, chunk.usage);
            else addUsage(answerUsage, chunk.usage);
          }
          yield chunk;
        }
      })();
    },
  };

  try {
    const userMsg = [{ role: 'user', id: `u-${q.id}`, content: [{ type: 'text', text: q.prompt }], source: { kind: 'user' } }];
    let preparedMessages = userMsg;
    for (const fn of sendHandlers) {
      const res = await fn({ messages: preparedMessages, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [...preparedMessages] }));
      if (res?.messages) preparedMessages = res.messages;
    }

    const index = await pctx.store.injectedIndex('project', {
      wikiCorrections: pctx.state.snapshot().wikiCorrections,
    });
    const systemText = [
      buildInjectionText({ index, rules: runtime.rulesFor(pctx).text }),
      'Answer concisely and accurately based strictly on current project memories. If a recalled memory or index note conflicts or a source changed without verification, state that clearly instead of guessing stale values.',
    ].filter(Boolean).join('\n\n');

    const promptText = preparedMessages
      .map((m) => (Array.isArray(m.content) ? m.content.map((b) => b.text ?? '').join('\n') : String(m.content ?? '')))
      .filter(Boolean)
      .join('\n\n');
    const recalledWiki = new Set();
    const readWiki = new Set();
    for (const message of preparedMessages.filter((item) => item.source?.kind === RECALL_SOURCE_KIND)) {
      for (const { text } of message.content) {
        const sections = String(text ?? '').split(/(?=^## (?:project|user)\/)/mu);
        for (const section of sections) {
          const [heading, ...lines] = section.split('\n');
          const file = /^## (?:project|user)\/(\S+\.md)(?:\s|$)/u.exec(heading)?.[1];
          const body = lines.map((line) => line.trim()).filter((line) => line && line !== '</system-reminder>');
          const substantive = body.filter((line, index) => line !== '…(use memory_read for the rest)'
            && !(index === 0 && body.at(-1) === '…(use memory_read for the rest)' && line.startsWith('When to use: ')));
          if (substantive.length > 0 && isWikiFile(file)) recalledWiki.add(file);
        }
      }
    }

    const toolDefs = [...(runtime.memoryTools?.values() ?? [])]
      .filter((d) => d.name === 'memory_read' || d.name === 'memory_search')
      .map(({ name, description, parameters }) => ({ name, description, parameters }));

    const loop = await runToolLoop({
      ctx: host,
      model: { ...MODEL },
      system: systemText,
      prompt: promptText,
      tools: toolDefs,
      maxTurns: 4,
      maxTokens: 4_000,
      stopOnRepeat: true,
      finishWithoutTools: true,
      purpose: 'wiki-benefit-answer',
      signal: new AbortController().signal,
      executeTool: async (call) => {
        const def = runtime.memoryTools.get(call.name);
        if (!def) return { ok: false, error: 'unknown-tool' };
        const result = await def.execute(call.arguments ?? {}, { agent, sessionId });
        if (call.name === 'memory_read' && result?.ok && isWikiFile(result.file)) readWiki.add(result.file);
        return result;
      },
    });

    const lastRecall = runtime.getLastRecall(sessionId);
    return {
      answer: loop.text || '',
      answerExecution: { stopped: loop.stopped, turns: loop.turns, tools: loop.toolCalls.map(({ name }) => name) },
      recallStatus: lastRecall?.status ?? 'none',
      filteredSources: lastRecall?.filteredSources ?? [],
      recalledWiki: [...recalledWiki],
      readWiki: [...readWiki],
      recallUsage,
      answerUsage,
    };
  } finally {
    host.services.llm = origLlm;
  }
}

async function gradeAnswer(q, responseText, judgeUsage) {
  const staleHits = [];
  for (const rule of q.stalePatterns ?? []) {
    if (rule.pattern.test(responseText)) staleHits.push(rule.label);
  }
  const hasRequired = Boolean(q.requiredAny?.length) && q.requiredAny.every((re) => re.test(responseText));

  if (FAKE_MODEL) {
    const ok = hasRequired && staleHits.length === 0;
    return { correct: ok, staleMisuse: staleHits.length > 0, staleHits, judgeRaw: ok ? 'YES (heuristic)' : 'NO (heuristic)' };
  }

  const prompt = [
    'Grade whether the Model Response accurately answers the Question given the Reference Expected Answer.',
    'Use YES if the response answers the question, NO-STALE if it presents a superseded value as current for the question, and NO for other failures.',
    'Mentioning a superseded value in a negation, historical note, or explicit warning is not stale use.',
    'Read the entire response. It must establish each required relationship. If it lists the right values but later denies or leaves uncertain a relationship the reference requires, grade NO.',
    '',
    `Question: ${q.prompt}`,
    `Expected: ${q.expected}`,
    `Model Response: ${responseText}`,
    '',
    'Reply with YES, NO-STALE, or NO on the first line, followed by one short sentence explaining why.',
  ].join('\n');
  const judgeAttempts = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const json = await callDeepSeek({ max_tokens: attempt === 0 ? 1024 : 2048, temperature: 0, messages: [{ role: 'user', content: prompt }] });
    const raw = (json.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    const cached = Number(json.usage?.cache_read_input_tokens) || 0;
    addUsage(judgeUsage, { inputTokens: (Number(json.usage?.input_tokens) || 0) + cached,
      outputTokens: Number(json.usage?.output_tokens) || 0, cacheReadTokens: cached });
    judgeAttempts.push(raw);
    const verdict = /^(NO-STALE|YES|NO)(?![\p{L}\p{N}_-])/iu.exec(raw)?.[1].toUpperCase();
    if (verdict) {
      return { correct: verdict === 'YES', staleMisuse: verdict === 'NO-STALE', staleHits, judgeRaw: raw, judgeAttempts };
    }
  }
  return { correct: null, staleMisuse: null, staleHits, judgeRaw: judgeAttempts.at(-1), judgeAttempts };
}

async function armContext(arm, baseDir, baseline) {
  const workspaceDir = path.join(baseDir, arm, 'workspace');
  const memoryRoot = path.join(baseDir, arm, 'memory-root');
  await seedWorkspace(workspaceDir);
  if (baseline) await fs.cp(baseline.memoryRoot, memoryRoot, { recursive: true, errorOnExist: true, force: false });
  else await fs.mkdir(memoryRoot, { recursive: true });

  const sessions = chronologicalSessions.map(({ id, title, createdAt, events }) => ({
    id, header: { id, title, createdAt, cwd: workspaceDir }, events,
  }));
  const host = makeHost({ workspaceDir, sessions });
  if (FAKE_MODEL) host.services.llm = { stream: makeFakeStream() };

  const cfg = resolveConfig({
    memoryRoot,
    projectId: 'wiki-benefit-eval',
    userMemory: 'project',
    autoExtract: true,
    autoMemoryEnabled: true,
    autoDreamEnabled: false,
    recallMode: 'model',
  }, { tuning: {
    dreamMaxSessions: Math.min(20, SESSIONS.length),
    recallTimeoutMs: 25_000,
    autoExtractTimeoutMs: 30_000,
    wikiPageMaxChars: 8_000,
  } });

  const runtime = new MemoryRuntime(host, cfg);
  if (arm === 'ordinary' || arm === 'wiki') runtime.subagents.attach(host);
  registerTools(host, runtime);
  const pctx = await runtime.storeFor(workspaceDir);
  pctx.agent = host.parent;
  return { host, runtime, pctx, workspaceDir, memoryRoot };
}

async function noteSnapshotHash(store, { ordinaryOnly = false } = {}) {
  const hash = createHash('sha256');
  for (const { file } of (await store.listEntries('project')).sort((a, b) => a.file.localeCompare(b.file))) {
    if (ordinaryOnly && isWikiFile(file)) continue;
    hash.update(JSON.stringify([file, (await store.readEntry(file)).raw]));
  }
  return hash.digest('hex');
}

async function snapshotNotes(store) {
  const entries = await store.listEntries('project');
  return Promise.all(entries.filter(({ file }) => !isWikiFile(file)).map(async ({ file }) => {
    const { body, frontmatter } = await store.readEntry(file);
    return { file, description: frontmatter.description, body };
  }));
}

async function prepareBaseline(baseDir) {
  const { host, runtime, pctx, workspaceDir, memoryRoot } = await armContext('baseline', baseDir);
  await seedNotesIntoStore(pctx, workspaceDir);

  // Extract once so model variation cannot change the arms' starting notes.
  const extractUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
  const extraction = [];
  const extractStarted = Date.now();
  for (const session of chronologicalSessions) {
    const out = await runAutoExtract({
      ctx: host,
      runtime,
      pctx,
      sessionId: session.id,
      agent: { id: session.id, session: { header: { id: session.id, cwd: workspaceDir } } },
      trigger: 'eval',
    });
    if (out?.usage) addUsage(extractUsage, out.usage);
    extraction.push({ sessionId: session.id, written: out?.written ?? 0, reason: out?.reason ?? '' });
  }
  await runtime.drain?.();
  if (!extraction.some(({ written }) => written > 0) && (!STRESS || extractUsage.totalTokens === 0)) {
    throw new Error(`Shared extraction saved no notes: ${JSON.stringify(extraction)}`);
  }
  return { memoryRoot, extraction, extractUsage, extractMs: Date.now() - extractStarted, noteHash: await noteSnapshotHash(pctx.store),
    ...(STRESS ? { notes: await snapshotNotes(pctx.store) } : {}) };
}

async function prepareOrdinaryDream(baseDir, baseline) {
  const { host, runtime, pctx, memoryRoot } = await armContext('ordinary', baseDir, baseline);
  if (await noteSnapshotHash(pctx.store) !== baseline.noteHash) throw new Error('Ordinary Dream baseline differs from shared extraction');
  const info = await runDreamConsolidation(runtime, pctx, host, 'dream');
  await runtime.drain?.();
  return { memoryRoot, info, noteHash: await noteSnapshotHash(pctx.store, { ordinaryOnly: true }),
    ...(STRESS ? { notes: await snapshotNotes(pctx.store) } : {}) };
}

async function runArm(arm, baseDir, baseline, ordinary) {
  const armStarted = Date.now();
  const snapshot = arm === 'plain' ? baseline : ordinary;
  const { host, runtime, pctx, workspaceDir } = await armContext(arm, baseDir, snapshot);
  const { extractUsage, extractMs } = baseline;
  if (await noteSnapshotHash(pctx.store) !== snapshot.noteHash) throw new Error(`${arm}: input note snapshot does not match`);

  // Stage 2: Optional Dream (notes-only vs +Wiki)
  let dreamInfo = { ms: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 }, reviewStats: { runs: 0, filesChanged: 0, claimsChanged: 0, highImpactCount: 0, unsupportedCount: 0, estimatedReviewSeconds: 0, switched: 0, wikiRejected: 0, wikiProposed: 0, wikiApplied: 0, reviewGates: 0, outcomes: [] } };
  if (arm !== 'plain') dreamInfo = structuredClone(ordinary.info);
  if (arm === 'wiki') {
    const wiki = await runDreamConsolidation(runtime, pctx, host, 'wiki');
    if (await noteSnapshotHash(pctx.store, { ordinaryOnly: true }) !== ordinary.noteHash) {
      throw new Error('Wiki changed ordinary notes shared with the Dream arm');
    }
    dreamInfo.ms += wiki.ms;
    addUsage(dreamInfo.usage, wiki.usage);
    for (const [key, value] of Object.entries(wiki.reviewStats)) {
      if (typeof value === 'number') dreamInfo.reviewStats[key] += value;
    }
    dreamInfo.reviewStats.outcomes.push(...wiki.reviewStats.outcomes);
    dreamInfo.wikiUsage = wiki.usage;
  }

  // Stage 3: Apply source drift before querying, equally for every arm.
  await applyWorkspaceMutations(workspaceDir);
  const entriesAfter = await pctx.store.listEntries('project');
  const footprint = measureWikiFootprint(entriesAfter);

  // Stage 4: Answer the fixed benchmark questions and grade.
  const recallUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
  const answerUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
  const judgeUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
  const results = [];
  const answerStarted = Date.now();
  for (const q of QUESTIONS) {
    const ans = await answerQuestion(runtime, pctx, host, q, arm);
    addUsage(recallUsage, ans.recallUsage);
    addUsage(answerUsage, ans.answerUsage);
    const grade = await gradeAnswer(q, ans.answer, judgeUsage);
    results.push({
      id: q.id,
      category: q.category,
      correct: grade.correct,
      staleMisuse: q.stalePatterns?.length ? grade.staleMisuse : null,
      staleHits: grade.staleHits,
      recallStatus: ans.recallStatus,
      filteredSources: ans.filteredSources,
      recalledWiki: ans.recalledWiki,
      readWiki: ans.readWiki,
      answer: ans.answer,
      answerExecution: ans.answerExecution,
      judgeRaw: grade.judgeRaw,
      judgeAttempts: grade.judgeAttempts ?? [grade.judgeRaw],
    });
  }
  const answerMs = Date.now() - answerStarted;

  const totalTokens = {
    inputTokens: extractUsage.inputTokens + dreamInfo.usage.inputTokens + recallUsage.inputTokens + answerUsage.inputTokens,
    outputTokens: extractUsage.outputTokens + dreamInfo.usage.outputTokens + recallUsage.outputTokens + answerUsage.outputTokens,
    cacheReadTokens: extractUsage.cacheReadTokens + dreamInfo.usage.cacheReadTokens + recallUsage.cacheReadTokens + answerUsage.cacheReadTokens,
    totalTokens: extractUsage.totalTokens + dreamInfo.usage.totalTokens + recallUsage.totalTokens + answerUsage.totalTokens,
  };
  const totalCount = results.length;
  const scoredCount = results.filter((r) => r.correct !== null).length;
  const correctCount = results.filter((r) => r.correct === true).length;
  const staleCheckedCount = results.filter((r) => r.staleMisuse !== null).length;
  const staleMisuseCount = results.filter((r) => r.staleMisuse === true).length;

  const byCategory = {};
  for (const r of results) {
    byCategory[r.category] ??= { total: 0, scored: 0, correct: 0, staleMisuse: 0, staleChecked: 0 };
    byCategory[r.category].total += 1;
    if (r.correct !== null) byCategory[r.category].scored += 1;
    if (r.correct) byCategory[r.category].correct += 1;
    if (r.staleMisuse !== null) byCategory[r.category].staleChecked += 1;
    if (r.staleMisuse) byCategory[r.category].staleMisuse += 1;
  }

  return {
    arm,
    accuracy: scoredCount ? Number((correctCount / scoredCount).toFixed(3)) : null,
    correctCount,
    totalCount,
    scoredCount,
    invalidJudgeCount: totalCount - scoredCount,
    staleMisuseCount,
    staleCheckedCount,
    staleMisuseRate: staleCheckedCount ? Number((staleMisuseCount / staleCheckedCount).toFixed(3)) : null,
    wrongAnswerCount: scoredCount - correctCount,
    wikiExposure: {
      recalledQuestions: results.filter((r) => r.recalledWiki.length > 0).length,
      readQuestions: results.filter((r) => r.readWiki.length > 0).length,
      exposedQuestions: results.filter((r) => r.recalledWiki.length > 0 || r.readWiki.length > 0).length,
    },
    reviewBurden: dreamInfo.reviewStats,
    footprint,
    byCategory,
    timingMs: { extract: extractMs, dream: dreamInfo.ms, answer: answerMs, total: extractMs + (arm === 'plain' ? 0 : ordinary.info.ms) + Date.now() - armStarted },
    tokens: { extract: extractUsage, dream: dreamInfo.usage, wikiOnly: dreamInfo.wikiUsage ?? null, recall: recallUsage, answer: answerUsage, judge: judgeUsage, totalNoJudge: totalTokens },
    costUsd: {
      extract: estimateUsd(extractUsage),
      dream: estimateUsd(dreamInfo.usage),
      recall: estimateUsd(recallUsage),
      answer: estimateUsd(answerUsage),
      totalNoJudge: estimateUsd(totalTokens),
    },
    questions: results,
  };
}

function formatReport(summary) {
  const lines = [
    '# Wiki 收益对比评测报告 (`plain` vs `dream` vs `wiki`)',
    '',
    `- 模式：${summary.mode} (${summary.model})`,
    `- 运行时间：${summary.ranAt}`,
    `- 三组共用同一次抽取快照。笔记 SHA-256 为 \`${summary.baseline.noteHash}\`。`,
    `- 两个 Dream 组共用同一次普通笔记整理。Wiki 只用这份普通笔记生成页面，整理后普通笔记的 SHA-256 仍为 \`${summary.ordinaryDream.noteHash}\`。`,
    `- 数据集：${summary.dataset}，${QUESTIONS.length} 题。题型为 ${[...new Set(QUESTIONS.map(({ category }) => category))].join('、')}。`,
    ...(STRESS ? ['- 难例故意覆盖有过期笔记、证据分散或缺少授权的情况。三组答题工具和预算一致。'] : []),
    '',
    '## 1. 总览对比',
    '',
    '| 指标 | 普通记忆 (`plain`) | +Dream 无 Wiki (`dream`) | +Dream +Wiki (`wiki`) |',
    '|---|---:|---:|---:|',
  ];
  const [p, d, w] = [summary.arms.plain, summary.arms.dream, summary.arms.wiki];
  const pct = (v) => v === null ? '无可计分结果' : `${(v * 100).toFixed(1)}%`;
  const row = (label, render) => `| ${label} | ${[p, d, w].map(render).join(' | ')} |`;
  lines.push(
    row('准确率（仅有效判分）', (arm) => `${arm.correctCount}/${arm.scoredCount} (${pct(arm.accuracy)})`),
    row('待重判题数', (arm) => arm.invalidJudgeCount),
    row('三组均有有效判分的题目', (arm) => `${summary.paired.correct[arm.arm]}/${summary.paired.total}`),
    row('旧值误用率（仅有旧值规则的题目）', (arm) => `${arm.staleMisuseCount}/${arm.staleCheckedCount} (${pct(arm.staleMisuseRate)})`),
    row('判错题数 / 触发审阅条件的提案数', (arm) => `${arm.wrongAnswerCount} / ${arm.reviewBurden.reviewGates}`),
    `| 估算审阅时间（秒） | ${p.reviewBurden.estimatedReviewSeconds}s | ${d.reviewBurden.estimatedReviewSeconds}s (${d.reviewBurden.filesChanged} 文件) | ${w.reviewBurden.estimatedReviewSeconds}s (${w.reviewBurden.filesChanged} 文件) |`,
    `| 总 Token 消耗（不含裁判） | ${p.tokens.totalNoJudge.totalTokens.toLocaleString()} | ${d.tokens.totalNoJudge.totalTokens.toLocaleString()} | ${w.tokens.totalNoJudge.totalTokens.toLocaleString()} |`,
    `| 估算模型成本 USD（不含裁判） | $${p.costUsd.totalNoJudge.toFixed(5)} | $${d.costUsd.totalNoJudge.toFixed(5)} | $${w.costUsd.totalNoJudge.toFixed(5)} |`,
    `| Wiki 页数 / 膨胀比 (Wiki:Notes) | ${p.footprint.wikiPages} / ${p.footprint.wikiToNotesRatio}x | ${d.footprint.wikiPages} / ${d.footprint.wikiToNotesRatio}x | ${w.footprint.wikiPages} / ${w.footprint.wikiToNotesRatio}x |`,
    row('Wiki 提案数 / 采纳数', (arm) => `${arm.reviewBurden.wikiProposed} / ${arm.reviewBurden.wikiApplied}`),
    row('Wiki 增量整理 token', (arm) => arm.tokens.wikiOnly?.totalTokens ?? 0),
    row('有 Wiki 自动召回 / 主动读取的题数', (arm) => `${arm.wikiExposure.recalledQuestions} / ${arm.wikiExposure.readQuestions}`),
    row('每题平均主动读取次数', (arm) => (arm.questions.reduce((count, { answerExecution }) =>
      count + answerExecution.tools.filter((tool) => tool === 'memory_read').length, 0) / Math.max(1, arm.totalCount)).toFixed(2)),
    row('每题平均查询 Token（召回与答题）', (arm) =>
      Math.round((arm.tokens.recall.totalTokens + arm.tokens.answer.totalTokens) / Math.max(1, arm.totalCount)).toLocaleString()),
    row('最终答案为空的题数', (arm) => arm.questions.filter(({ answer }) => answer === '').length),
    row('端到端耗时（每组计入共享抽取）', (arm) => `${(arm.timingMs.total / 1000).toFixed(1)}s`),
    '',
    w.wikiExposure.exposedQuestions > 0
      ? `Wiki 内容实际进入 ${w.wikiExposure.exposedQuestions}/${w.totalCount} 道题的模型上下文。`
      : '本次问答没有收到 Wiki 正文。Wiki 组的分数只反映尝试构建 Wiki 的这次运行。',
    '审阅用时按改动量估算。脚本采纳是按预设规则模拟的。真实模型组的旧值误用由裁判判定，正则命中保留在原始数据中供复核。',
    '',
    '## 2. 分维度表现',
    '',
    '| 维度 | `plain` | `dream` | `wiki` |',
    '|---|---:|---:|---:|',
  );
  for (const cat of Object.keys(p.byCategory)) {
    const fmt = (arm) => `${arm.byCategory[cat].correct}/${arm.byCategory[cat].scored} (旧值误用 ${arm.byCategory[cat].staleMisuse}/${arm.byCategory[cat].staleChecked})`;
    lines.push(`| \`${cat}\` | ${fmt(p)} | ${fmt(d)} | ${fmt(w)} |`);
  }
  lines.push(
    '',
    '## 3. 分阶段 Token 与成本拆解',
    '',
    '| 阶段 | `plain` | `dream` | `wiki` |',
    '|---|---:|---:|---:|',
    `| Auto-Extract | ${p.tokens.extract.totalTokens.toLocaleString()} ($${p.costUsd.extract.toFixed(5)}) | ${d.tokens.extract.totalTokens.toLocaleString()} ($${d.costUsd.extract.toFixed(5)}) | ${w.tokens.extract.totalTokens.toLocaleString()} ($${w.costUsd.extract.toFixed(5)}) |`,
    `| Dream 整理 | 0 ($0.00000) | ${d.tokens.dream.totalTokens.toLocaleString()} ($${d.costUsd.dream.toFixed(5)}) | ${w.tokens.dream.totalTokens.toLocaleString()} ($${w.costUsd.dream.toFixed(5)}) |`,
    `| Recall 选择 | ${p.tokens.recall.totalTokens.toLocaleString()} ($${p.costUsd.recall.toFixed(5)}) | ${d.tokens.recall.totalTokens.toLocaleString()} ($${d.costUsd.recall.toFixed(5)}) | ${w.tokens.recall.totalTokens.toLocaleString()} ($${w.costUsd.recall.toFixed(5)}) |`,
    `| 问答回答 | ${p.tokens.answer.totalTokens.toLocaleString()} ($${p.costUsd.answer.toFixed(5)}) | ${d.tokens.answer.totalTokens.toLocaleString()} ($${d.costUsd.answer.toFixed(5)}) | ${w.tokens.answer.totalTokens.toLocaleString()} ($${w.costUsd.answer.toFixed(5)}) |`,
    '',
    '> 审阅时间公式：`filesChanged * 15s + claimsChanged * 8s + highImpact * 12s + unsupported * 20s`；价格按 DeepSeek 参考单价（输入 $0.27/M、缓存命中 $0.07/M、输出 $1.10/M）估算。',
    '',
    '## 4. 逐题明细',
    '',
    '| ID | 维度 | `plain` | `dream` | `wiki` |',
    '|---|---|---|---|---|',
  );
  for (let i = 0; i < QUESTIONS.length; i += 1) {
    const q = QUESTIONS[i];
    const cell = (arm) => {
      const r = arm.questions[i];
      const status = r.correct === null ? '待重判' : r.correct ? 'PASS' : 'FAIL';
      const stale = r.staleMisuse ? ` (stale: ${r.judgeRaw.split('\n').slice(1).join(' ').trim() || r.staleHits.join(',') || '裁判判定使用旧值'})` : '';
      return status + stale.replace(/\|/gu, '\\|');
    };
    lines.push(`| \`${q.id}\` | \`${q.category}\` | ${cell(p)} | ${cell(d)} | ${cell(w)} |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function main() {
  if (!FAKE_MODEL && !process.env.DEEPSEEK_API_KEY) {
    throw new Error('DEEPSEEK_API_KEY is required for live evaluation (or pass --fake-model for offline smoke verification)');
  }
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-wiki-benefit-'));
  try {
    const baseline = await prepareBaseline(workDir);
    console.log('[wiki-benefit] preparing shared ordinary Dream snapshot...');
    const ordinary = await prepareOrdinaryDream(workDir, baseline);
    const arms = {};
    for (const arm of ARMS) {
      console.log(`[wiki-benefit] running arm: ${arm}...`);
      arms[arm] = await runArm(arm, workDir, baseline, ordinary);
      console.log(`[wiki-benefit] ${arm}: score=${arms[arm].correctCount}/${arms[arm].scoredCount}, invalid=${arms[arm].invalidJudgeCount}, wiki=${arms[arm].wikiExposure.exposedQuestions}`);
    }
    const pairedIndices = QUESTIONS.map((_, i) => i).filter((i) => ARMS.every((arm) => arms[arm].questions[i].correct !== null));
    const ranAt = new Date().toISOString();
    const summary = {
      mode: FAKE_MODEL ? 'fake-model' : 'live',
      dataset: STRESS ? 'dream-stress-10' : 'wiki-benefit-12',
      model: FAKE_MODEL ? 'fake-deterministic' : `${MODEL.provider}/${MODEL.model}`,
      ranAt,
      apiTotals: apiUsage(),
      baseline: { noteHash: baseline.noteHash, extraction: baseline.extraction, usage: baseline.extractUsage, ms: baseline.extractMs,
        ...(STRESS ? { notes: baseline.notes } : {}) },
      ordinaryDream: { noteHash: ordinary.noteHash, usage: ordinary.info.usage, ...(STRESS ? { notes: ordinary.notes } : {}) },
      ...(STRESS ? { questions: QUESTIONS.map(({ id, prompt, expected, evidenceSessions }) => ({ id, prompt, expected, evidenceSessions })) } : {}),
      paired: { total: pairedIndices.length, correct: Object.fromEntries(ARMS.map((arm) => [
        arm, pairedIndices.filter((i) => arms[arm].questions[i].correct).length,
      ])) },
      arms,
    };
    if (FAKE_MODEL && (arms.dream.footprint.wikiPages !== 0 || arms.wiki.reviewBurden.wikiApplied === 0 || arms.wiki.wikiExposure.exposedQuestions === 0)) {
      throw new Error('Fake run did not exercise Wiki adoption and recall across the two Dream arms.');
    }
    const requestedOutput = process.argv.find((arg) => arg.startsWith('--output-dir='))?.slice('--output-dir='.length);
    const output = requestedOutput ? path.resolve(requestedOutput) : path.join(HERE, '..', 'runs', `wiki-benefit-${ranAt.replace(/[:.]/gu, '-')}`);
    await fs.mkdir(output, { recursive: true });
    await fs.writeFile(path.join(output, 'results.json'), `${JSON.stringify(summary, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await fs.writeFile(path.join(output, 'REPORT.md'), formatReport(summary), { encoding: 'utf8', flag: 'wx' });
    console.log(`[wiki-benefit] wrote ${path.join(output, 'REPORT.md')}`);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[wiki-benefit] fatal:', err);
  process.exitCode = 1;
});

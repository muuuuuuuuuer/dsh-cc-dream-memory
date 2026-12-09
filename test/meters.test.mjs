import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '../src/config.js';
import { buildPaths } from '../src/paths.js';
import { MemoryStore } from '../src/store.js';
import { citationProofs } from '../src/dream-evidence.js';
import { checkCitations } from '../src/citation.js';
import { runToolLoop } from '../src/tool-loop.js';
import { annotateTrust } from '../src/status.js';
import { isFailureRecall, parseRecall } from '../web/recall-row.js';
import { normalizeStatus } from '../web/normalize.js';
import { toolsEnv } from './v10-helpers.mjs';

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

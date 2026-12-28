/**
 * Tests for Audit Items 5, 6 & 7:
 * - Differently worded Chinese polishing corrections trigger shared Dream topic signal
 * - Separate `scanned` / `written` / `reviewed` coverage & correctionQueue blocking silent settlement
 * - legacy token-budget settings do not interrupt Dream
 * - Dream undo restores previous `.verification.json` entry
 * - Full backup export/import round-trips sources, source_versions, Wiki pages, verification ledger, rules & user layer
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';

import { detectImportFormat, exportMarkdownMemory, exportFullBackup, importMarkdownMemory, importFullBackup } from '../src/import-export.js';

import { checkSources, encodeSourceVersions } from '../src/sources.js';
import { mountDreamFixture, runtimeEnv, streamOf, toolsEnv } from './v10-helpers.mjs';

const userEvent = (seq, text, time = Date.UTC(2026, 11, 1, 10, seq)) => ({
  seq,
  type: 'user/message',
  time,
  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

const assistantEvent = (seq, text, time = Date.UTC(2026, 11, 1, 10, seq)) => ({
  seq,
  type: 'assistant/message',
  time,
  data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
});

test('Dream finishes past a removed token budget and still records actual usage', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: false, dreamTokenBudget: 150 });
  const sessions = {
    s1: [userEvent(0, 'Production deploys run pnpm deploy:prod.')],
    s2: [userEvent(0, 'Staging uses the Cherry cluster.')],
  };
  const usageByChild = new Map();
  env.host.services.sessionQuery = {
    filterSessions: async () => Object.keys(sessions).map((id, i) => ({
      header: { id, cwd: env.workspaceDir, createdAt: Date.UTC(2026, 11, 1 + i) },
    })),
    readSession: async (id) => {
      if (usageByChild.has(id)) return { events: [{ seq: 0, type: 'assistant/message', data: { usage: usageByChild.get(id) } }] };
      return { events: structuredClone(sessions[id] ?? []) };
    },
  };
  const parent = { id: 'lead-budget', session: { header: { id: 'lead-budget', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };

  let runCount = 0;
  env.host.services.subagents = {
    async startActivation(spec) {
      runCount += 1;
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await invoke('dream_read_session', { session_id: 's1' });
        await invoke('dream_submit', {
          changes: [{
            file: 'project_prod.md',
            op: 'write',
            name: 'prod-deploy',
            type: 'project',
            description: 'Production deploy uses pnpm deploy:prod',
            body: 'Production deploys run pnpm deploy:prod.',
            citations: [{ session_id: 's1', seq: 0, quote: 'Production deploys run pnpm deploy:prod.' }],
          }],
          done: false,
        });
        usageByChild.set(spec.childId, { inputTokens: 160, outputTokens: 40, totalTokens: 200 });
        await invoke('dream_read_session', { session_id: 's2' });
        await invoke('dream_submit', {
          changes: [{
            file: 'project_staging.md',
            op: 'write',
            name: 'staging-cluster',
            type: 'project',
            description: 'Staging uses Cherry cluster',
            body: 'Staging uses the Cherry cluster.',
            citations: [{ session_id: 's2', seq: 0, quote: 'Staging uses the Cherry cluster.' }],
          }],
          done: true,
        });
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };

  const result = await env.runtime.dream({ pctx: env.pctx, agent: parent, force: true, tokenBudget: 100 });
  assert.equal(result.ready, true, JSON.stringify(result));
  assert.equal(runCount, 1);
  const status = await env.runtime.dreamRun(env.pctx, result.runId);
  assert.equal(status.usage.totalTokens, 200);
  assert.equal(status.budget, undefined);
  const pending = env.pctx.state.snapshot().dreamPending[0];
  assert.ok(pending.files.some((f) => f.file === 'project_prod.md'));
  assert.ok(pending.files.some((f) => f.file === 'project_staging.md'));
});

test('reusing a backup directory restores only files in the newest snapshot', async (t) => {
  const src = await runtimeEnv(t);
  const dst = await runtimeEnv(t);
  const dir = path.join(src.tmp, 'full-backup');
  await src.pctx.store.writeRawEntry('project_retired.md', { type: 'project', body: 'Retired fact.' });
  await exportFullBackup({ ...src.pctx, targetDir: dir });
  await src.pctx.store.trashEntry('project_retired.md');
  await src.pctx.store.writeRawEntry('project_current.md', { type: 'project', body: 'Current fact.' });
  const latest = await exportFullBackup({ ...src.pctx, targetDir: dir });
  const restored = await importFullBackup({ ...dst.pctx, sourceDir: dir });
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.imported, latest.exported);
  assert.deepEqual(restored.imported, ['project_current.md']);
});

test('imports preserve same-name notes by default and clear absent source metadata on explicit replacement', async (t) => {
  const src = await runtimeEnv(t);
  const dst = await runtimeEnv(t);
  const incoming = process.platform === 'win32' ? 'project_Aurora.md' : 'project_aurora.md';
  const local = 'project_aurora.md';
  await src.pctx.store.writeRawEntry(incoming, { type: 'project', body: 'Incoming standalone fact.' });
  await dst.pctx.store.writeRawEntry(local, { type: 'project', body: 'Local note depends on repo.',
    sources: ['old-reference.js'], sourceVersions: ['old-reference.js=aaaaaaaaaaaaaaaa'] });
  const fullDir = path.join(src.tmp, 'full');
  const markdownDir = path.join(src.tmp, 'markdown');
  await exportFullBackup({ ...src.pctx, targetDir: fullDir });
  const markdown = await exportMarkdownMemory({ ...src.pctx, targetDir: markdownDir });
  for (const result of [
    await importFullBackup({ ...dst.pctx, sourceDir: fullDir }),
    await importMarkdownMemory({ ...dst.pctx, sourceDir: markdown.targetDir }),
  ]) {
    assert.deepEqual(result.imported, []);
    assert.ok(result.skipped.some(({ file, reason }) => file === incoming && reason === 'already exists'));
  }
  assert.equal((await dst.pctx.store.readEntry(local)).body, 'Local note depends on repo.');
  const replaced = await importFullBackup({ ...dst.pctx, sourceDir: fullDir, overwrite: true });
  assert.deepEqual(replaced.imported, [incoming]);
  const restored = await dst.pctx.store.readEntry(local);
  assert.equal(restored.body, 'Incoming standalone fact.');
  assert.equal(restored.frontmatter.sources, undefined);
  assert.equal(restored.frontmatter.source_versions, undefined);
});

/**
 * Tests for Audit Items 5, 6 & 7:
 * - Differently worded Chinese polishing corrections trigger shared Dream topic signal
 * - Separate `scanned` / `written` / `reviewed` coverage & correctionQueue blocking silent settlement
 * - `dreamTokenBudget` pauses Dream run cleanly and preserves checkpoint for resume
 * - Dream undo restores previous `.verification.json` entry
 * - Full backup export/import round-trips sources, source_versions, Wiki pages, verification ledger, rules & user layer
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { isLowSignalAutoExtracted } from '../src/dream-agent.js';
import { dreamTopicSignals, selectDreamTopic } from '../src/dream-topics.js';
import { detectImportFormat, exportClaudeMemory, exportFullBackup, importClaudeMemory, importFullBackup } from '../src/import-export.js';
import { runAutoExtract } from '../src/auto-extract.js';
import { readLedger, recordVerification } from '../src/verification-ledger.js';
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

test('two differently worded Chinese polishing sessions produce writing-style topic signal & Dream selection', () => {
  const s1 = {
    id: 'zh-style-1',
    createdAt: Date.UTC(2026, 11, 1, 8, 0),
    events: [userEvent(1, '不要写得这么书面腔，去掉空洞的过渡套话，直接说人话。')],
  };
  const s2 = {
    id: 'zh-style-2',
    createdAt: Date.UTC(2026, 11, 1, 9, 0),
    events: [userEvent(1, '这段还是太像机器总结了，请删掉总结性套话，句子再口语化一点。')],
  };
  const sig1 = dreamTopicSignals(s1.events);
  const sig2 = dreamTopicSignals(s2.events);
  assert.equal(sig1.has('topic:writing-style'), true);
  assert.equal(sig2.has('topic:writing-style'), true);
  const selection = selectDreamTopic([
    { id: s1.id, keys: sig1 },
    { id: s2.id, keys: sig2 },
  ], 5);
  assert.ok(selection !== null);
  assert.match(selection.focus, /topic.*"writing-style"/u);
  assert.deepEqual(selection.ids.sort(), ['zh-style-1', 'zh-style-2']);
});

test('auto-extract 0-write explicit correction enqueues into correctionQueue and blocks silent low-signal settlement', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project', autoExtract: true });
  const msg = '记住以后输出不要加这么多免责声明和套话，简洁一点。';
  const events = [userEvent(1, msg), assistantEvent(2, '好的。')];
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 's-corr-miss', cwd: env.workspaceDir, createdAt: Date.now() } }],
    readSession: async () => ({ events }),
  };
  // Extractor chooses not to write anything despite explicit correction.
  env.host.services.llm = {
    stream: () => streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]),
  };
  await runAutoExtract({
    runtime: env.runtime,
    pctx: env.pctx,
    sessionId: 's-corr-miss',
    agent: { id: 's-corr-miss' },
    trigger: 'test',
  });
  const snap = env.pctx.state.snapshot();
  assert.ok(snap.correctionQueue.some((item) => item.sessionId === 's-corr-miss'), JSON.stringify(snap.correctionQueue));

  const candidate = {
    id: 's-corr-miss',
    readSeq: null,
    bounds: {
      lastSeq: 2,
      dialogue: events,
      all: new Map(events.map((e) => [e.seq, e])),
    },
  };
  assert.equal(isLowSignalAutoExtracted(candidate, {
    extractSeq: 2,
    extractWritten: false,
    correctionQueue: snap.correctionQueue,
  }), false);

  const cov = await env.runtime.dreamCoverage(env.pctx);
  const row = cov.sessions.find((s) => s.id === 's-corr-miss');
  assert.equal(row.scanned, true);
  assert.equal(row.written, false);
  assert.equal(row.reviewed, false);
  assert.equal(cov.counts.scanned, 1);
  assert.equal(cov.counts.written, 0);
  assert.equal(cov.counts.reviewed, 0);
});

test('dreamTokenBudget pauses Dream run with checkpoint and resumes to completion', async (t) => {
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
        if (runCount === 1) {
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
          // Simulate host recording 200 tokens (> 150 budget) before second session is read
          usageByChild.set(spec.childId, { inputTokens: 160, outputTokens: 40, totalTokens: 200 });
          await invoke('dream_read_session', { session_id: 's2' });
          return { stopReason: 'completed', output: [], structured: { finished: true } };
        }
        // Resumed child finishes remaining session s2
        await invoke('dream_read_session', { session_id: 's2' });
        usageByChild.set(spec.childId, { inputTokens: 80, outputTokens: 20, totalTokens: 100 });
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

  const first = await env.runtime.dream({ pctx: env.pctx, agent: parent, force: true });
  assert.equal(first.status, 'paused');
  assert.equal(first.paused, true);
  assert.equal(first.resumable, true);
  assert.equal(first.skipReason, 'budget-reached');
  assert.equal(first.budget.limit, 150);

  const resumed = await env.runtime.dream({ pctx: env.pctx, agent: parent, runId: first.runId, resume: true, force: true });
  assert.equal(resumed.ready, true, JSON.stringify(resumed));
  const pending = env.pctx.state.snapshot().shadowPending;
  assert.ok(pending.files.some((f) => f.file === 'project_prod.md'));
  assert.ok(pending.files.some((f) => f.file === 'project_staging.md'));
});

test('Dream undo restores prior verification ledger entry for rewritten note', async (t) => {
  const env = await toolsEnv(t, { autoDreamEnabled: false });
  const initial = await env.pctx.store.saveEntry({
    name: 'release-note',
    type: 'project',
    description: 'Old release command',
    content: 'Staging uses Birch.',
  });
  await recordVerification({
    store: env.pctx.store,
    scope: 'project',
    file: initial.file,
    name: 'release-note',
    description: 'Old release command',
    body: 'Staging uses Birch.',
    date: '2026-10-01',
    source: 'user-explicit',
  });

  const newQuote = 'Staging uses Cherry from now on.';
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 's-undo', cwd: env.workspaceDir, createdAt: Date.now() } }],
    readSession: async () => ({ events: [userEvent(0, newQuote)] }),
  };
  const parent = { id: 'lead-undo', session: { header: { id: 'lead-undo', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: (id) => (id === parent.id ? parent : undefined), list: () => [parent] };
  env.host.services.subagents = {
    async startActivation(spec) {
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await invoke('dream_read_session', { session_id: 's-undo' });
        const readRaw = await invoke('dream_read_note', { file: initial.file });
        const read = JSON.parse(readRaw.split('\n')[0]);
        await invoke('dream_submit', {
          changes: [{
            file: initial.file,
            op: 'edit',
            old_text: 'Staging uses Birch.',
            body: 'Staging uses Cherry.',
            version: read.version,
            citations: [{ session_id: 's-undo', seq: 0, quote: newQuote }],
          }],
          done: true,
        });
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };

  const dreamRes = await env.runtime.dream({ pctx: env.pctx, agent: parent, force: true });
  assert.equal(dreamRes.ready, true, JSON.stringify(dreamRes));
  const [proof] = env.pctx.state.snapshot().shadowPending.proofs;
  assert.equal(proof.highImpact, true);
  assert.deepEqual(proof.unsupportedClaims, []);
  const options = { pctx: env.pctx, agent: parent, runId: dreamRes.runId };
  const blocked = await env.runtime.switchDream(options);
  assert.equal(blocked.error, 'evidence-required');
  assert.deepEqual(blocked.files, [initial.file]);
  assert.equal((await env.pctx.store.readEntry(initial.file)).body, 'Staging uses Birch.');

  const pending = env.pctx.state.snapshot().shadowPending;
  const { highImpact, impactKinds, claimReviews, requiresExplicitReview, ...legacyProof } = proof;
  await env.pctx.state.setShadowPending({ ...pending, proofs: [legacyProof] });
  const blockedLegacy = await env.runtime.switchDream(options);
  assert.equal(blockedLegacy.error, 'evidence-required');
  assert.deepEqual(blockedLegacy.files, [initial.file]);
  await env.pctx.state.setShadowPending(pending);

  const sw = await env.runtime.switchDream({ ...options, confirm: [initial.file] });
  assert.equal(sw.ok, true, JSON.stringify(sw));
  assert.deepEqual(sw.confirmedWithoutSource, []);

  const afterSwitchLedger = await readLedger(env.pctx.store, 'project');
  assert.equal(afterSwitchLedger.entries[initial.file].source, 'user-citation');

  const undone = await env.runtime.undoLastDream(env.pctx);
  assert.equal(undone.ok, true, JSON.stringify(undone));

  const restoredLedger = await readLedger(env.pctx.store, 'project');
  assert.ok(restoredLedger.entries[initial.file], 'prior verification record must be restored on Dream undo');
  assert.equal(restoredLedger.entries[initial.file].source, 'user-explicit');
  assert.equal(restoredLedger.entries[initial.file].date, '2026-10-01');
});

test('full backup preserves sources, source_versions, Wiki pages, cited_versions, ledger, rules, and user layer', async (t) => {
  const srcEnv = await runtimeEnv(t, { userMemory: 'global' });
  await fs.mkdir(path.join(srcEnv.workspaceDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(srcEnv.workspaceDir, 'src', 'cfg.js'), "export const PORT = 8080;\n", 'utf8');
  const check = await checkSources(srcEnv.workspaceDir, ['src/cfg.js#PORT']);
  const sourceVersions = encodeSourceVersions(check.items);

  const savedNote = await srcEnv.pctx.store.saveEntry({
    name: 'server-port',
    type: 'project',
    description: 'Server listens on 8080',
    content: 'STATUS: current\nPORT is 8080.',
    sources: ['src/cfg.js#PORT'],
    sourceVersions,
  });
  await recordVerification({
    store: srcEnv.pctx.store,
    scope: 'project',
    file: savedNote.file,
    name: 'server-port',
    description: 'Server listens on 8080',
    body: 'STATUS: current\nPORT is 8080.',
    date: '2026-11-15',
    source: 'user-explicit',
  });
  await srcEnv.pctx.store.writeRawEntry('wiki_server.md', {
    type: 'wiki',
    name: 'Server setup',
    description: 'Server ports and setup',
    body: 'Server runs on [[project_server-port]].',
    wiki: { category: 'ops', hub: true, verified: '2026-11-15', cited: [savedNote.file] },
  });
  await srcEnv.runtime.saveRules(srcEnv.pctx, 'project', '- Keep backups safe.');
  const srcUser = await srcEnv.runtime.userContext(srcEnv.pctx);
  await srcUser.store.saveEntry({
    name: 'user-pref',
    type: 'user',
    description: 'Concise replies',
    content: 'Keep answers concise.',
  });

  // Legacy Claude export still omits wiki & source metadata as before; full backup keeps everything.
  const fullDir = path.join(srcEnv.tmp, 'full-backup');
  const exported = await exportFullBackup({
    paths: srcEnv.pctx.paths,
    targetDir: fullDir,
    store: srcEnv.pctx.store,
    userStore: srcUser.store,
    state: srcEnv.pctx.state,
  });
  assert.equal(exported.ok, true);
  assert.ok(exported.wikiExported.includes('wiki_server.md'));
  assert.ok(exported.userExported.length === 1);
  assert.equal(await detectImportFormat(fullDir), 'full');

  const claudeDir = path.join(srcEnv.tmp, 'claude-export');
  await exportClaudeMemory({ paths: srcEnv.pctx.paths, targetDir: claudeDir, store: srcEnv.pctx.store });
  assert.equal(await detectImportFormat(claudeDir), 'claude');

  // Restore into a completely fresh workspace & memory root
  const dstEnv = await runtimeEnv(t, { userMemory: 'global' });
  const dstUser = await dstEnv.runtime.userContext(dstEnv.pctx);
  const imported = await importFullBackup({
    paths: dstEnv.pctx.paths,
    sourceDir: fullDir,
    store: dstEnv.pctx.store,
    userStore: dstUser.store,
    state: dstEnv.pctx.state,
  });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.ok(imported.wikiImported.includes('wiki_server.md'));
  assert.equal(imported.userImported.length, 1);
  assert.equal(imported.rulesRestored, true);

  const restoredNote = await dstEnv.pctx.store.readEntry(savedNote.file);
  assert.deepEqual(restoredNote.frontmatter.sources, ['src/cfg.js#PORT']);
  assert.deepEqual(restoredNote.frontmatter.source_versions, sourceVersions);

  const restoredWiki = await dstEnv.pctx.store.readEntry('wiki_server.md');
  assert.equal(restoredWiki.frontmatter.hub, true);
  assert.equal(restoredWiki.frontmatter.category, 'ops');
  assert.ok(Array.isArray(restoredWiki.frontmatter.cited_versions) && restoredWiki.frontmatter.cited_versions.length === 1);

  const restoredLedger = await readLedger(dstEnv.pctx.store, 'project');
  assert.equal(restoredLedger.entries[savedNote.file]?.source, 'user-explicit');
  assert.equal(restoredLedger.entries[savedNote.file]?.date, '2026-11-15');

  const restoredUserEntries = await dstUser.store.listEntries('project');
  assert.equal(restoredUserEntries.length, 1);
  assert.match(dstEnv.runtime.rulesFor(dstEnv.pctx).text, /Keep backups safe/);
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
  const claudeDir = path.join(src.tmp, 'claude');
  await exportFullBackup({ ...src.pctx, targetDir: fullDir });
  const claude = await exportClaudeMemory({ ...src.pctx, targetDir: claudeDir });
  for (const result of [
    await importFullBackup({ ...dst.pctx, sourceDir: fullDir }),
    await importClaudeMemory({ ...dst.pctx, sourceDir: claude.targetDir }),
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

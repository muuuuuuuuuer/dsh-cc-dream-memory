/**
 * Tests for Audit Items 1 & 2:
 * - Verification semantics & unsupported value substitution (Staging Cherry vs Pine)
 * - Dream high-impact / claim-vs-quote review gating
 * - Content-versioned sources (`DEPLOY_REGION` west -> central drift)
 * - Wiki `cited_versions` detecting direct disk edits of cited Markdown notes
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { runAutoExtract } from '../src/auto-extract.js';
import { citationProofs } from '../src/dream-evidence.js';
import { buildFocus } from '../src/dream-focus.js';
import { attachRecall } from '../src/recall.js';
import { checkSources, encodeSourceVersions } from '../src/sources.js';
import { createStatusService } from '../src/status.js';
import { readLedger } from '../src/verification-ledger.js';
import { wikiHealth, wikiOverview } from '../src/wiki.js';
import { normalizePendingSwitch } from '../web/normalize.js';
import { streamOf, toolsEnv, runtimeEnv } from './v10-helpers.mjs';

const userEvent = (seq, text, time = Date.UTC(2026, 11, 1, 9, seq)) => ({
  seq,
  type: 'user/message',
  time,
  data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

const assistantEvent = (seq, text, time = Date.UTC(2026, 11, 1, 9, seq)) => ({
  seq,
  type: 'assistant/message',
  time,
  data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
});

test('staging Cherry vs Pine: foreground tools reject the write and preserve the existing note', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const quote = 'In staging environment, deploy target is Cherry.';
  env.host.services.sessionQuery = {
    readSession: async () => ({
      events: [userEvent(1, quote), assistantEvent(2, 'Noted: staging deploys to Cherry.')],
    }),
  };
  const exec = { agent: { id: 'sess-staging' }, sessionId: 'sess-staging' };
  const save = env.definitions.get('memory_save');
  const res = await save.execute({
    name: 'staging-target',
    type: 'project',
    description: 'Staging deployment target',
    content: 'Staging uses Pine.',
    citations: [{ seq: 1, quote }],
  }, exec);

  assert.equal(res.ok, false);
  assert.equal(res.written, false);
  assert.equal(res.verification, 'quote-mismatch');
  assert.ok(Array.isArray(res.citationProblems) && res.citationProblems.length > 0);
  assert.deepEqual(await env.pctx.store.listEntries(), []);

  const first = await save.execute({ name: 'staging-target', type: 'project',
    description: 'Staging deployment target', content: quote, citations: [{ seq: 1, quote }] }, exec);
  assert.equal(first.written, true);
  const before = await env.pctx.store.readEntry(first.file);
  const read = await env.definitions.get('memory_read').execute({ file: first.file }, exec);
  const updated = await env.definitions.get('memory_update').execute({ file: first.file,
    expectedHash: read.hash, old_text: quote, content: 'Staging uses Pine.', citations: [{ seq: 1, quote }] }, exec);
  assert.equal(updated.verification, 'quote-mismatch');
  assert.equal(updated.written, false);
  assert.equal((await env.pctx.store.readEntry(first.file)).raw, before.raw);
  assert.equal((await readLedger(env.pctx.store, 'project')).entries[first.file].source, 'user-citation');
});

test('staging Cherry vs Pine: auto-extract rejects unsupported value substitution', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project', autoExtract: true });
  const quote = 'Staging always uses Cherry for preview builds.';
  const sessionEvents = [
    userEvent(1, quote),
    assistantEvent(2, 'Understood, staging uses Cherry.'),
  ];
  env.host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 's-extract-cherry', cwd: env.workspaceDir, createdAt: Date.now() } }],
    readSession: async () => ({ events: sessionEvents }),
  };

  let call = 0;
  env.host.services.llm = {
    stream: () => {
      call += 1;
      if (call === 1) {
        return streamOf([
          {
            type: 'block-end',
            block: {
              type: 'tool-call',
              id: 'call-1',
              name: 'memory_save',
              arguments: {
                name: 'staging-preview',
                type: 'project',
                description: 'Staging preview target',
                content: 'Staging uses Pine for preview builds.',
                citations: [{ seq: 1, quote }],
              },
            },
          },
          { type: 'finish', reason: { kind: 'tool-calls' } },
        ]);
      }
      return streamOf([{ type: 'text-delta', text: 'DONE' }, { type: 'finish', reason: { kind: 'stop' } }]);
    },
  };

  const out = await runAutoExtract({
    runtime: env.runtime,
    pctx: env.pctx,
    sessionId: 's-extract-cherry',
    agent: { id: 's-extract-cherry' },
    trigger: 'test',
  });
  assert.equal(out.written, 0);
  assert.deepEqual(await env.pctx.store.listEntries('project'), []);
});

test('Dream citationProofs flags Cherry -> Pine substitution as unsupported and high-impact', async (t) => {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const quote = 'Staging deploy target is Cherry.';
  const beforeNote = await env.pctx.store.saveEntry({
    name: 'staging-deploy',
    type: 'project',
    description: 'Staging deploy target',
    content: 'Staging deploy target is Cherry.',
  });
  const shadowDir = path.join(env.tmp, 'shadow-proofs');
  const shadowStore = new (await import('../src/store.js')).MemoryStore({
    paths: {
      memoryDir: shadowDir,
      indexFile: path.join(shadowDir, 'MEMORY.md'),
      trashRoot: path.join(shadowDir, '.trash'),
      historyRoot: path.join(shadowDir, '.history'),
      writeLockFile: path.join(shadowDir, '.write.lock'),
      changelogFile: path.join(shadowDir, 'CHANGELOG.md'),
    },
    getConfig: () => env.config,
  });
  await shadowStore.writeRawEntry(beforeNote.file, {
    type: 'project',
    name: 'staging-deploy',
    description: 'Staging deploy target',
    body: 'Staging deploy target is Pine.',
  });
  const afterEntry = await shadowStore.readEntry(beforeNote.file);
  const proofs = await citationProofs({
    diff: { files: [{ file: beforeNote.file, action: 'changed' }] },
    shadowStore,
    baseStore: env.pctx.store,
    links: {},
    evidence: [{
      file: beforeNote.file,
      sessionId: 's1',
      seq: 1,
      role: 'user',
      quote,
      verified: true,
    }],
  });

  assert.equal(proofs.length, 1);
  assert.ok(proofs[0].unsupportedClaims.length > 0, JSON.stringify(proofs[0]));
  assert.equal(proofs[0].highImpact, true);
  assert.ok(proofs[0].impactKinds.includes('default-change'), JSON.stringify(proofs[0].impactKinds));
  assert.equal(proofs[0].requiresExplicitReview, true);

  const normalized = normalizePendingSwitch({
    dir: shadowDir,
    runId: 'run-1',
    files: [{ file: beforeNote.file, action: 'changed' }],
    proofs,
    evidence: [{ file: beforeNote.file, sessionId: 's1', seq: 1, quote, verified: true }],
  });
  assert.ok(normalized.unsupported.includes(beforeNote.file));
  assert.ok(normalized.highImpact.includes(beforeNote.file));
  assert.ok(normalized.claimReviews[beforeNote.file].length > 0);
  assert.ok(normalized.claimReviews[beforeNote.file].some((row) => row.supported === false));
});

test('source content drift survives a normal edit, blocks stale recall and triggers Dream maintenance', async (t) => {
  const env = await toolsEnv(t, { recallMode: 'model', userMemory: 'project' });
  await fs.mkdir(path.join(env.workspaceDir, 'src'), { recursive: true });
  const deployFile = path.join(env.workspaceDir, 'src', 'deploy.js');
  await fs.writeFile(deployFile, "export const DEPLOY_REGION = 'west';\n", 'utf8');

  const initial = await checkSources(env.workspaceDir, ['src/deploy.js#DEPLOY_REGION']);
  assert.equal(initial.items[0].status, 'ok');
  const sourceVersions = encodeSourceVersions(initial.items);
  assert.equal(sourceVersions.length, 1);

  const note = await env.pctx.store.saveEntry({
    name: 'deploy-region',
    type: 'project',
    description: 'Default deployment region is west',
    content: 'Default DEPLOY_REGION is west.',
    sources: ['src/deploy.js#DEPLOY_REGION'],
    sourceVersions,
  });
  assert.match(await env.pctx.store.indexText('project'), /Default deployment region is west/u);
  const injected = (await env.pctx.store.injectedIndex('project')).text;
  assert.ok(injected.includes(`](${note.file})`));
  // The line stays, with a marker that the note is source-linked and must be checked before use.
  assert.match(injected, /Default deployment region is west \(source-linked: check the current source before use\)/u);

  // Mutate the value while keeping exact filename and symbol name.
  await fs.writeFile(deployFile, "export const DEPLOY_REGION = 'central';\n", 'utf8');

  const exec = { agent: { id: 'sess-edit' }, sessionId: 'sess-edit' };
  const read = await env.definitions.get('memory_read').execute({ file: note.file }, exec);
  const update = await env.definitions.get('memory_update').execute({ file: note.file,
    expectedHash: read.hash, old_text: 'Default DEPLOY_REGION is west.',
    content: 'Default DEPLOY_REGION is west. See the runbook.', sources: ['src/deploy.js#DEPLOY_REGION'] }, exec);
  assert.equal(update.written, true);

  const afterCheck = await checkSources(env.workspaceDir, ['src/deploy.js#DEPLOY_REGION'], {
    expectedVersions: (await env.pctx.store.readEntry(note.file)).frontmatter.source_versions,
  });
  assert.equal(afterCheck.items[0].status, 'changed');
  assert.equal(afterCheck.broken.length, 1);
  assert.equal((await buildFocus(env.pctx, { onUse: true })).bypassMinSessions, false);

  env.host.services.llm = {
    stream: () => streamOf([
      { type: 'text-delta', text: JSON.stringify({ selected_memories: [note.file] }) },
      { type: 'finish', reason: { kind: 'stop' } },
    ]),
  };
  const handlers = [];
  const agentCtx = { on: (_event, handler) => { handlers.push(handler); return () => {}; } };
  env.runtime.forAgent = async () => env.pctx;
  attachRecall({ agent: { id: 'sess-drift', ctx: agentCtx }, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  const messages = [{ role: 'user', id: 'u1', content: [{ type: 'text', text: 'What is DEPLOY_REGION?' }], source: { kind: 'user' } }];
  const decision = await handlers[0]({ messages, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [...messages] }));
  assert.equal(decision.messages.length, 2, 'the current turn receives a warning about the drifted note');
  assert.ok(decision.messages[1].content[0].text.includes(`Check memory sources: ${note.file}`));
  assert.doesNotMatch(decision.messages[1].content[0].text, /DEPLOY_REGION is west/u);
  const lastRecall = env.runtime.getLastRecall('sess-drift');
  assert.equal(lastRecall.status, 'filtered-out');
  assert.deepEqual(lastRecall.filteredSources, [note.file]);

  const focus = await buildFocus(env.pctx, { onUse: true });
  assert.equal(focus.bypassMinSessions, true);
  assert.match(focus.text, /src\/deploy\.js#DEPLOY_REGION" reported changed/u);

  const service = createStatusService(env.runtime);
  const expectedHash = (await service.file(env.pctx, note.file, 'project')).expectedHash;
  await service.writeFile(env.pctx, { file: note.file, expectedHash, recheckSources: true,
    content: 'Default DEPLOY_REGION is central.' });
  const rechecked = await env.pctx.store.readEntry(note.file);
  assert.match(rechecked.body, /DEPLOY_REGION is central/u);
  assert.deepEqual(rechecked.frontmatter.source_versions, encodeSourceVersions(afterCheck.items));
  const check = await checkSources(env.workspaceDir, rechecked.frontmatter.sources, {
    expectedVersions: rechecked.frontmatter.source_versions,
  });
  assert.equal(check.items[0].status, 'ok');
  assert.equal((await service.status(env.pctx)).entries.find(({ file }) => file === note.file).sourcesStatus, 'checked');
  assert.equal((await buildFocus(env.pctx, { onUse: true })).bypassMinSessions, false);
});

test('direct disk edit of a cited Markdown note flags Wiki page for review in wikiHealth and buildFocus', async (t) => {
  const env = await runtimeEnv(t, { userMemory: 'project' });
  const citedNote = await env.pctx.store.writeRawEntry('project_deploy.md', {
    type: 'project',
    name: 'Deploy target',
    description: 'Deploy target note',
    body: 'Deploy target is Cherry.',
  });
  await env.pctx.store.writeRawEntry('wiki_deploy.md', {
    type: 'wiki',
    name: 'Deployment guide',
    description: 'Overview of deployment targets',
    body: 'See [[project_deploy]] — current target is Cherry.',
    wiki: { category: 'ops', cited: [citedNote.file], verified: '2026-12-01' },
  });

  const beforeEntry = await env.pctx.store.readEntry('wiki_deploy.md');
  assert.ok(Array.isArray(beforeEntry.frontmatter.cited_versions) && beforeEntry.frontmatter.cited_versions.length === 1);

  const overviewBefore = await wikiOverview({ store: env.pctx.store, config: env.config });
  assert.equal(overviewBefore.health.some((h) => h.file === 'wiki_deploy.md' && h.kind === 'needs-review'), false);

  // Directly edit the cited Markdown note on disk with an external editor.
  const rawCited = await fs.readFile(path.join(env.pctx.paths.memoryDir, citedNote.file), 'utf8');
  await fs.writeFile(path.join(env.pctx.paths.memoryDir, citedNote.file), rawCited.replace('Cherry', 'Pine'), 'utf8');

  const modifiedSources = await env.pctx.store.wikiModifiedSources(
    beforeEntry.frontmatter.cited,
    beforeEntry.frontmatter.cited_versions,
  );
  assert.deepEqual(modifiedSources, [citedNote.file]);

  const overviewAfter = await wikiOverview({ store: env.pctx.store, config: env.config });
  assert.equal(
    overviewAfter.health.some((h) => h.file === 'wiki_deploy.md' && h.kind === 'needs-review'),
    true,
    JSON.stringify(overviewAfter.health),
  );

  const focus = await buildFocus(env.pctx, env.config);
  assert.equal(focus.bypassMinSessions, true);
  assert.match(focus.text, /wiki_deploy\.md/u);
});

test('a cited note that changed but still holds the quoted sentence is not flagged; losing the sentence is', async (t) => {
  const env = await runtimeEnv(t, { userMemory: 'project' });
  const note = await env.pctx.store.writeRawEntry('project_deploy.md', { type: 'project', name: 'Deploy target', description: 'Deploy target note',
    body: 'Intro text.\nDeploy target is Cherry.\nTypo: teh end.' });
  await env.pctx.store.writeRawEntry('wiki_deploy.md', { type: 'wiki', name: 'Deployment guide', description: 'Overview of deployment targets',
    body: 'See [[project_deploy]] — current target is Cherry.',
    wiki: { category: 'ops', cited: [note.file], verified: '2026-12-01', citedQuotes: [`${note.file}=Deploy target is Cherry.`] } });
  const page = async () => (await env.pctx.store.readEntry('wiki_deploy.md')).frontmatter;
  assert.equal((await page()).cited_quotes.length, 1);
  const file = path.join(env.pctx.paths.memoryDir, note.file);
  const raw = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, raw.replace('teh end', 'the end'), 'utf8');
  const check = async () => env.pctx.store.wikiModifiedSources((await page()).cited, (await page()).cited_versions, undefined, (await page()).cited_quotes);
  assert.deepEqual(await check(), []);
  await fs.writeFile(file, raw.replace('Cherry', 'Pine'), 'utf8');
  assert.deepEqual(await check(), [note.file]);
});

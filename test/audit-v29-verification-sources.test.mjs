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

import { checkSources, encodeSourceVersions } from '../src/sources.js';
import { createStatusService } from '../src/status.js';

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

/**
 * 2026-12-05: a shared user note's detail shows the project it was first saved in.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { createStatusService } from '../src/status.js';
import { normalizeFile } from '../web/normalize.js';
import { toolsEnv } from './v10-helpers.mjs';

const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };

test('the /file payload of a shared note carries its origin project into the page model', async (t) => {
  const env = await toolsEnv(t);
  const saved = await env.definitions.get('memory_save').execute({ name: 'role', type: 'user', description: 'who I am', content: 'Backend engineer.' }, exec);
  assert.equal(saved.ok, true);
  const payload = await createStatusService(env.runtime).file(env.pctx, `user/${saved.file}`);
  assert.match(payload.frontmatter.origin_project, /workspace/u);
  assert.equal(normalizeFile(payload).originProject, payload.frontmatter.origin_project);
  // A project note has none.
  assert.equal(normalizeFile({ file: 'a.md', frontmatter: { name: 'a' } }).originProject, '');
});

test('the detail view and both locales name the origin project', () => {
  const tab = fs.readFileSync(new URL('../web/memories-tab.js', import.meta.url), 'utf8');
  assert.match(tab, /t\('detail\.origin'/u);
  for (const locale of ['en', 'zh']) {
    const strings = JSON.parse(fs.readFileSync(new URL(`../locale/${locale}.json`, import.meta.url), 'utf8'));
    assert.match(strings['detail.origin'], /\{project\}/u);
  }
});

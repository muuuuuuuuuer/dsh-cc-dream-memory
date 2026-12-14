/**
 * v23: an explicit user statement is visible to the next session.
 *
 * Saving through a tool or `/remember` now records the host verification ledger
 * and marks the body `STATUS: current`, so the navigation index can show the
 * summary from the note itself. Every note's summary reaches the first turn
 * (v24, Claude Code parity); a hand-edited `MEMORY.md` line still cannot.
 *
 * Also covers the continuation hints: a clipped auto-recall says how to read
 * the rest, the search limit is capped at 100, and the hot set reports how many
 * notes were left out.
 *
 * os.tmpdir(); no LLM.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { buildInjectionText } from '../src/inject.js';

import { commandEnv, seedUserMessages, toolsEnv } from './v10-helpers.mjs';

const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };
const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function saveTool(env) {
  return env.definitions.get('memory_save');
}

function updateTool(env) {
  return env.definitions.get('memory_update');
}

async function navigationIndex(env) {
  // Claude Code parity: the prompt gets MEMORY.md verbatim, so the store's
  // truncated index head is the thing under test.
  return env.pctx.store.injectedIndex('project');
}

test('v23 first turn: a project of 11 notes keeps every note findable with its summaries', async (t) => {
  const env = await toolsEnv(t);
  for (let index = 1; index <= 11; index += 1) {
    await env.pctx.store.saveEntry({
      name: `旧笔记 ${index}`,
      type: 'project',
      description: `第 ${index} 条的简介`,
      content: `旧事实 ${index}。`,
    });
  }
  const nav = await navigationIndex(env);
  const lines = nav.text.trimEnd().split('\n');
  assert.equal(lines.length, 11, 'every note is still listed');
  for (const line of lines) assert.match(line, /^- \[旧笔记 \d+\]\(project_[^)]+\.md\) — 第 \d+ 条的简介$/);
});

test('v23 first turn: an explicit summary change or rename keeps a verified note verified', async (t) => {
  const env = await toolsEnv(t);
  seedUserMessages(env, '部署用 make release。', '把部署这条的摘要改成 发布命令是 make release', '把这条改名为 release command');
  const saved = await saveTool(env).execute(
    { name: 'deploy', type: 'project', description: '部署', content: '部署用 make release。', citations: [{ quote: '部署用 make release。' }] },
    exec,
  );
  assert.equal(saved.written, true, JSON.stringify(saved));

  const described = await updateTool(env).execute(
    { file: saved.file, description: '发布命令是 make release', citations: [{ quote: '把部署这条的摘要改成 发布命令是 make release' }] },
    exec,
  );
  assert.equal(described.written, true, JSON.stringify(described));
  let index = await navigationIndex(env);
  assert.match(index.text, /— 发布命令是 make release/, 'the confirmed summary stays in the first turn');

  const renamed = await updateTool(env).execute(
    { file: saved.file, name: 'release command', citations: [{ quote: '把这条改名为 release command' }] },
    exec,
  );
  assert.equal(renamed.written, true, JSON.stringify(renamed));
  index = await navigationIndex(env);
  assert.match(index.text, /\[release command\]\([^)]+\) — 发布命令是 make release/);
});

test('v23 first turn: a bracketed name stays a valid index line and hand-written lines pass through', async (t) => {
  const env = await toolsEnv(t);
  const wip = await env.pctx.store.saveEntry({
    name: '[WIP] release steps',
    type: 'project',
    description: 'release steps',
    content: 'Release steps.',
  });
  const indexText = await env.pctx.store.indexText('project');
  await env.pctx.store.writeIndex(`# Memory\n\n## project\n\n${indexText}- always deploy on Fridays, the user said so\n`);
  const index = await navigationIndex(env);
  assert.match(index.text, new RegExp(`- \\[\\[WIP\\] release steps\\]\\(${escapeRe(wip.file)}\\) — release steps`), index.text);
  // Claude Code injects MEMORY.md as written, so a hand-added line reaches the
  // prompt too — the plugin no longer filters it out.
  assert.match(index.text, /Fridays/, 'hand-written lines are injected verbatim');
  assert.match(index.text, /^## project$/m, 'headings stay');
});

test('v23 first turn: a hand-edited index line reaches the prompt verbatim', async (t) => {
  const env = await toolsEnv(t);
  seedUserMessages(env, '部署用 make release。');
  const saved = await saveTool(env).execute(
    {
      name: 'deploy',
      type: 'project',
      description: '部署命令',
      content: '部署用 make release。',
      citations: [{ quote: '部署用 make release。' }],
    },
    exec,
  );
  assert.equal(saved.written, true, JSON.stringify(saved));

  // Someone rewrites the note's line in MEMORY.md by hand.
  const indexText = await env.pctx.store.indexText('project');
  const tampered = indexText.replace(/— .*$/m, '— 部署用 make ship');
  assert.match(tampered, /make ship/, 'the tamper really landed');
  await env.pctx.store.writeIndex(`# Memory\n\n## project\n\n${tampered}`);

  const index = await navigationIndex(env);
  assert.match(index.text, /make ship/, 'MEMORY.md is injected as written (Claude Code parity)');
  assert.doesNotMatch(index.text, /— 部署命令/, 'the hand-edited line replaced the generated one');
});

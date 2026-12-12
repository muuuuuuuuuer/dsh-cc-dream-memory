/**
 * 2026-12-05: the recording rule for verified fixes, and documentation claims
 * that can be checked against the code.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { MEMORY_INSTRUCTIONS } from '../src/inject.js';
import { MEMORY_SELECTION } from '../src/rules.js';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

test('the main agent is asked for a procedure note after a verified fix; the extractor is not', () => {
  assert.match(MEMORY_INSTRUCTIONS, /After a fix is verified/u);
  assert.match(MEMORY_INSTRUCTIONS, /failure signature/u);
  assert.match(MEMORY_INSTRUCTIONS, /how it was verified/u);
  assert.match(MEMORY_INSTRUCTIONS, /only attempted or only claimed is not a procedure/u);
  // The extractor may cite only the user's words and leaves troubleshooting lessons to Dream.
  assert.doesNotMatch(MEMORY_SELECTION, /After a fix is verified/u);
  assert.doesNotMatch(read('src/auto-extract.js'), /VERIFIED_FIX_RULE/u);
});

test('README says what remembers the fix that worked and what needs Dream', () => {
  const readme = read('README.md');
  const answer = readme.slice(readme.indexOf('**What remembers'), readme.indexOf('## Try your first recall'));
  assert.match(answer, /`memory_save`/u);
  assert.match(answer, /autoDreamEnabled/u);
  assert.match(answer, /Dream is separate and off unless you start it/u);
});

test('the API token comment matches the persisted token file', () => {
  const http = read('src/http.js');
  assert.doesNotMatch(http, /per-process random token/u);
  assert.match(http, /persisted in\s+\* `<memoryRoot>\/\.api-token`/u);
});

test('ARCHITECTURE.md no longer states what the code contradicts', () => {
  const doc = read('docs/ARCHITECTURE.md');
  assert.doesNotMatch(doc, /\*\*0\.11\.0\*\*；语义化/u);
  assert.doesNotMatch(doc, /601 条断言|80 个文件/u);
  assert.doesNotMatch(doc, /best-effort 跨进程锁/u);
  assert.doesNotMatch(doc, /最多 200 个会话/u);
  assert.doesNotMatch(doc, /`session_search\/read`/u);
  assert.doesNotMatch(doc, /\| `ctx\.llm\.stream` \| 单元分析/u);
  assert.ok(doc.includes('`package.json` **' + JSON.parse(read('package.json')).version + '**'));
  assert.match(doc, /不再降级为无锁运行/u);
  for (const topic of ['`.session-flags.json`', '`recallWaitMs`', '`recheckSources`', '`user-layer--<file>`', 'stateRecovery']) {
    assert.ok(doc.includes(topic), `documented: ${topic}`);
  }
  // The removed Knowledge Wiki is history; the doc says where Wiki lives now.
  assert.match(doc, /Wiki 以另一种形态回到了插件里/u);
  // The package version in the doc matches package.json.
  const { version } = JSON.parse(read('package.json'));
  assert.ok(doc.includes(`**${version}**`));
});

test('the 0.33.0 changelog preserves the behavior changes and distinguishes its comparisons', () => {
  const log = read('CHANGELOG.md');
  const release = log.split(/^## /mu).find((section) => section.startsWith('0.33.0 ('));
  assert.ok(release, 'a 0.33.0 release section exists');
  for (const topic of ['.session-flags.json', 'recallWaitMs', 'recheckSources', 'user-layer--', 'origin_project', 'evidence_sessions',
    'reserved file names', 'drops the oldest lines', 're-baseline', 'disables thinking for DeepSeek', 'verified use', 'c51a7a7', 'held-out']) {
    assert.ok(release.includes(topic), `0.33.0 mentions ${topic}`);
  }
});

/**
 * The public identity of the package. npm's `dsh-cc-memory` belongs to another
 * publisher. Keep package, catalog and interface labels consistent.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
const pkg = JSON.parse(await read('package.json'));
const en = JSON.parse(await read('locale/en.json'));
const zh = JSON.parse(await read('locale/zh.json'));

test('package.json carries the public identity', async () => {
  assert.equal(pkg.name, 'dsh-cc-dream-memory');
  assert.equal(pkg.version, '0.39.0');
  const lock = JSON.parse(await read('package-lock.json'));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.equal(
    pkg.description,
    'Long-term memory for DeepSeek Harness. Recall decisions and verified fixes across chats, trace them to tool results and review Dream’s Wiki drafts. Import and export local Markdown notes.',
  );
  for (const keyword of ['dsh-plugin', 'deepseek-harness', 'markdown', 'long-term-memory', 'dream']) {
    assert.ok(pkg.keywords.includes(keyword), keyword);
  }
  assert.equal(pkg.repository.url, 'git+https://github.com/muuuuuuuuuer/dsh-cc-dream-memory.git');
  assert.equal(pkg.homepage, 'https://github.com/muuuuuuuuuer/dsh-cc-dream-memory#readme');
  assert.equal(pkg.bugs.url, 'https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/issues');
});

test('the shop catalog entry is complete', () => {
  assert.ok(pkg.dsh.bundle.patch);
  assert.ok(pkg.dsh.catalog.category);
  assert.ok(pkg.dsh.catalog.summary.en && pkg.dsh.catalog.summary.zh);
});

test('the pack holds only what a user needs', () => {
  for (const file of ['README.md', 'README.zh.md', 'CHANGELOG.md', 'LICENSE', 'index.js', 'client.js', 'src/*.js']) {
    assert.ok(pkg.files.includes(file), file);
  }
  for (const file of pkg.files) assert.doesNotMatch(file, /FIXES|INTERFACES|ARCHITECTURE|\.github/);
});

test('the bundle row id does not collide with the unrelated dsh-cc-memory plugin', async () => {
  const patch = await read('cordis.patch.yml');
  assert.match(patch, /id: cc-dream-memory/);
  assert.match(patch, /name: dsh-cc-dream-memory/);
});

test('the client module id and locale namespace follow the package name', async () => {
  const client = await read('client.js');
  const entry = await read('web/entry.js');
  const i18n = await read('web/i18n.js');
  assert.match(i18n, /const NS = 'dsh-cc-dream-memory'/);
  assert.match(entry, /id:\s*NS\b/);
  assert.match(client, /"dsh-cc-dream-memory"|'dsh-cc-dream-memory'/);
  assert.doesNotMatch(client, /dsh-cc-memory/);
});

test('the interface uses Dream and explains custom memory rules', () => {
  assert.equal(en['tidy.reviewReady'], 'A Dream result is ready');
  assert.equal(zh['tidy.reviewReady'], 'Dream 结果已就绪');
  assert.equal(en['rules.hint'], 'Your instructions follow the built-in rules below. Leave this field empty to use only the built-in rules.');
  assert.equal(zh['rules.hint'], '你写的补充说明会附在下方的内置规则之后。留空时只使用内置规则。');
});

test('the old package name is gone from code', async () => {
  for (const file of ['index.js', 'src/config.js', 'src/status.js', 'scripts/verify.mjs', 'eval/run.mjs']) {
    assert.doesNotMatch(await read(file), /dsh-cc-memory/, file);
  }
});

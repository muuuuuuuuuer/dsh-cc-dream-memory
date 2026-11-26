import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv } from './v10-helpers.mjs';

const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };

test('memory_save names a similar note from the entry list without reading any note body', async (t) => {
  const e = await toolsEnv(t);
  const existing = await e.pctx.store.saveEntry({
    name: 'release checklist',
    type: 'project',
    description: 'Steps for the production release',
    content: 'Run make release, then tag the commit.',
  });
  await e.pctx.store.saveEntry({ name: 'editor font', type: 'user', description: 'Preferred font', content: 'Use a monospace font.' });
  let reads = 0;
  const readEntry = e.pctx.store.readEntry.bind(e.pctx.store);
  e.pctx.store.readEntry = (...args) => {
    reads += 1;
    return readEntry(...args);
  };
  const result = await e.definitions.get('memory_save').execute(
    { name: 'release checklist steps', type: 'project', description: 'Steps for the production release', content: 'Tag first, then run make release.' },
    exec,
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.written, true);
  assert.equal(result.advisory, true);
  assert.equal(result.candidates[0].file, existing.file);
  assert.match(result.hint, new RegExp(existing.file));
  assert.equal(result.conflicts, undefined);
  assert.equal(reads, 0, 'the advisory must not read note bodies');
});

test('memory_search finds notes with Chinese and English queries', async (t) => {
  const e = await toolsEnv(t);
  const zh = await e.pctx.store.saveEntry({ name: '部署流程', type: 'project', description: '生产环境的发布步骤', content: '先打标签,再执行发布脚本。' });
  const en = await e.pctx.store.saveEntry({ name: 'deploy process', type: 'project', description: 'Production release steps', content: 'Tag first, then run the release script.' });
  const search = e.definitions.get('memory_search');
  const files = async (query) => (await search.execute({ query }, exec)).items.map((hit) => hit.file);
  assert.ok((await files('发布步骤')).includes(zh.file));
  assert.ok((await files('标签')).includes(zh.file));
  assert.ok((await files('release script')).includes(en.file));
  assert.ok((await files('Production')).includes(en.file));
  assert.deepEqual(await files('完全无关的词语'), []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv } from './v10-helpers.mjs';
import { polarityOf } from '../src/policy.js';

const exec = { agent: { id: 'agent-1' }, sessionId: 'sess-1' };
const examples = [
  {
    topic: 'deployment',
    original: { name: 'deployment policy', description: 'Release commands', content: 'Never run legacy-deploy.sh. Deploy with make release for production.' },
    addition: { name: 'staging deployment', description: 'Staging release command', content: 'Staging deploy uses make release-staging for preview environments.' },
  },
  {
    topic: 'exports',
    original: { name: 'export policy', description: 'TypeScript export conventions', content: 'Avoid default exports. Use named exports for TypeScript modules.' },
    addition: { name: 'module checks', description: 'TypeScript compiler and lint rules', content: 'TypeScript modules use strict mode; lint checks named exports.' },
  },
];

// Restoring whole-text negative dominance or substring polarity would reject
// these complementary facts. Exercise the actual tool and persisted files.
for (const example of examples) {
  for (const operation of ['save', 'update']) {
    test(`${operation} accepts complementary ${example.topic} clauses without changing the existing rule`, async (t) => {
      const e = await toolsEnv(t);
      const original = await e.pctx.store.saveEntry({ type: 'project', ...example.original });
      const before = await e.pctx.store.readEntry(original.file);
      let target;
      if (operation === 'update') {
        target = await e.pctx.store.saveEntry({ name: 'working note', type: 'project', description: 'Unrelated placeholder', content: 'A fact awaiting details.' });
        await e.definitions.get('memory_read').execute({ file: target.file }, exec);
      }
      const args = operation === 'save'
        ? { type: 'project', ...example.addition }
        : { file: target.file, ...example.addition };
      const result = await e.definitions.get(`memory_${operation}`).execute(args, exec);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.notEqual(result.written, false, JSON.stringify(result));
      assert.equal((await e.pctx.store.readEntry(result.file ?? target.file)).body, example.addition.content);
      assert.equal((await e.pctx.store.readEntry(original.file)).raw, before.raw);
    });
  }
}

test('English polarity words do not match inside user or identifiers', () => {
  assert.equal(polarityOf('The user and username fields describe reusable values.'), null);
  assert.equal(polarityOf('The disabled_flag and enablement fields are documented.'), null);
  assert.equal(polarityOf('Use named exports.'), 'positive');
  assert.equal(polarityOf('Avoid default exports.'), 'negative');
  assert.equal(polarityOf('Never use legacy-deploy.sh. Use make release.'), null);
});

test('complementary clauses write directly, and a legacy confidence argument is ignored', async (t) => {
  const e = await toolsEnv(t);
  await e.pctx.store.saveEntry({ type: 'project', ...examples[0].original });
  const result = await e.definitions.get('memory_save').execute({ type: 'project', ...examples[0].addition, confidence: 'low' }, exec);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.written, true);
  assert.equal((await e.pctx.store.listEntries()).length, 2);
});

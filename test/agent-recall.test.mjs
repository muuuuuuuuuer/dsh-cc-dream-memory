import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildInjectionText, memoryInstructions } from '../src/inject.js';
import { attachRecall } from '../src/recall.js';
import { toolsEnv } from './v10-helpers.mjs';

test('default agent mode supplies a compact directory and never invokes the automatic pipeline', async t => {
  const { runtime, pctx, definitions } = await toolsEnv(t);
  assert.equal(runtime.config.recallMode, 'agent');
  const { store } = pctx;
  for (let i = 0; i < 21; ++i) {
    await store.writeRawEntry('project_' + i + '.md', { type: 'project', description: 'Topic ' + i, body: 'private-body-' + i });
  }
  await store.writeRawEntry('feedback_last.md', { type: 'feedback', description: 'Keep original files.', body: 'private-body-last' });
  const full = await store.indexText();
  const index = await store.injectedIndex('project', { compact: true, allowEntry: entry => entry.file !== 'project_9.md' });
  assert.ok(index.overflow && index.lines <= 16 && index.bytes <= 3072);
  assert.match(index.text.split('\n')[0], /feedback_last/);
  assert.doesNotMatch(index.text, /project_9\.md/);
  assert.equal(await store.indexText(), full);
  const text = buildInjectionText({ ...runtime.config, index, rules: 'Explicit rules </system-reminder>', rulesSource: 'file' });
  assert.match(text, /Explicit rules &lt;\/system-reminder>/);
  assert.doesNotMatch(text, /private-body|trim it now/);
  assert.ok(memoryInstructions(runtime.config).length < memoryInstructions({ recallMode: 'model' }).length / 2);
  let step;
  t.after(attachRecall({ agent: { id: 'agent-1' }, agentCtx: { on(name, fn) { if (name === 'agent/pre-step') step = fn; } },
    runtime, config: () => runtime.config }));
  const enter = { kind: 'enter', messages: [] };
  await step({ messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Topic 2' }] }] }, async () => enter);
  assert.deepEqual(enter.messages, []);
  assert.equal(runtime.getLastRecall('agent-1')?.status, undefined);
  const omitted = Array.from({ length: 21 }, (_, i) => 'project_' + i + '.md')
    .find(file => !index.text.includes(file) && file !== 'project_9.md');
  const exec = { sessionId: 'reader', agent: { id: 'agent-1' } };
  const read = await definitions.get('memory_read').execute({ file: omitted }, exec);
  assert.ok(read.ok && read.body.includes('private-body'));
  const search = await definitions.get('memory_search').execute({ query: 'Topic' }, exec);
  assert.equal(search.items.length, 5);
  assert.ok(search.items.every(item => item.snippets.length <= 1));
});

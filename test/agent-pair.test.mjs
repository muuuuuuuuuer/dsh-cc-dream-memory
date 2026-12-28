import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { grade, score } from '../eval/agent-pair/score.mjs';
import { prepareTrial } from '../eval/agent-pair/relay.mjs';
import { tasks, trials, arms, maxSteps, tools } from '../eval/agent-pair/plan.mjs';
import { memoryInstructions } from '../src/opening.js';

test('trial blocks rotate arm order with the same questions for each version', () => {
  for (const arm of arms) {
    const runs = trials.filter(t => t.arm === arm);
    assert.deepEqual(runs.map(t => t.block), [0, 1, 2]);
    assert.equal(new Set(runs.map(run => trials.indexOf(run) % arms.length)).size, arms.length);
  }
  const cases = arms.flatMap((_, i) => tasks(i));
  assert.ok(cases.length > 0);
  assert.equal(new Set(cases.map(t => t.query)).size, cases.length);
});

test('the saved live experiment reconciles all host receipts and cached usage', () => {
  const dir = new URL('../eval/agent-pair/live-2026-12-26/', import.meta.url);
  const { summary } = score(fileURLToPath(new URL('recording.json', dir)));
  assert.deepEqual(summary, JSON.parse(readFileSync(new URL('metrics.json', dir), 'utf8')));
  for (const { all, multi, single, missing } of Object.values(summary)) {
    assert.equal(all.tokens, all.uncached + all.cached + all.written + all.output);
    assert.equal(all.tokens, multi.tokens + single.tokens + missing.tokens);
    assert.equal(all.questions, multi.questions + single.questions + missing.questions);
  }
});

test('agent scoring requires complete observed sources, and timeouts cannot pass as abstentions', () => {
  const row = { end: 'completed', tools: [], calls: [{ finish: 'stop', usage: { totalTokens: 17 } }],
    outputs: [{ file: 'project_x.md' }, { hits: ['project_y.md'] }],
    answer: '{"answer":"12 km","sources":["project_x.md","project_y.md"]}' };
  const key = ['12', 'x', 'y'];
  assert.equal(grade(row, key).supported, true);
  assert.equal(grade(row, key).exact, false);
  assert.equal(grade(row, key).readAll, false);
  assert.equal(grade({ ...row, outputs: [{ file: 'project_x.md', links: ['project_y.md'] }] }, key).supported, false);
  assert.equal(grade({ ...row, answer: 'bad JSON' }, null).correct, false);
  const abstain = { ...row, answer: '{"answer":null,"sources":[]}' };
  assert.equal(grade(abstain, null).supported, true);
  assert.equal(grade({ ...abstain, end: 'timeout' }, null).correct, false);
});

test('the autonomous relay keeps the note title, native calls and memory policy but drops unrelated reminders', () => {
  const relay = prepareTrial('local', 0, false);
  const target = tasks(0)[0];
  const call = { role: 'assistant', content: [{ type: 'tool_use', name: 'memory_read', id: 'read', input: { file: 'project_x.md' } }] };
  const body = {
    tools: tools.map(name => ({ name })), max_tokens: 200000, system: 'private-marker\n' + memoryInstructions({ userMemory: 'project' }),
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'private-marker<memory-context>project_x.md</memory-context>' }, { type: 'text', text: target.query }] },
      call,
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read', content: '{"frontmatter":{"name":"Accessible title"}}' },
        { type: 'text', text: 'private-marker' }] },
    ],
  };
  const { payload, dryTool } = relay(body);
  assert.equal(dryTool, undefined);
  assert.ok(payload.system.includes('Current instructions'));
  assert.deepEqual(payload.messages[1], call);
  assert.match(JSON.stringify(payload), /Accessible title/);
  assert.doesNotMatch(JSON.stringify(payload), /private-marker/);
  assert.equal(payload.max_tokens, 2048);
  assert.throws(() => relay({ ...body, tools: [{ name: 'memory_save' }] }));
  assert.throws(() => relay({ ...body, tools: undefined }));
  for (let step = 1; step < maxSteps; step++) relay(body);
  assert.throws(() => relay(body));
});

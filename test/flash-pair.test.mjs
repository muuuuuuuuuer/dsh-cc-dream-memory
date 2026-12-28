import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { judge, score, sameValue } from '../eval/flash-pair/score.mjs';
import { startRelay } from '../eval/flash-pair/relay.mjs';
import questions from '../eval/flash-pair/questions.json' with { type: 'json' };

test('Flash pair: recompute both arms from real receipts, independently of the saved totals', () => {
  const dir = new URL('../eval/flash-pair/live-2026-12-26/', import.meta.url);
  const actual = score(fileURLToPath(dir));
  const expected = JSON.parse(readFileSync(new URL('metrics.json', dir), 'utf8'));
  assert.deepEqual(actual, expected);
  for (const arm of [actual.on, actual.off]) {
    assert.equal(arm.all.calls, arm.review.calls + arm.answer.calls);
    assert.equal(arm.all.tokens, arm.review.tokens + arm.answer.tokens);
    assert.equal(arm.answer.calls, questions.length);
    assert.equal(arm.all.missing, 0);
  }
});

test('Flash pair: literal, single value, citation and abstention scores are distinct', () => {
  const evidence = ['project_a.md', 'project_b.md'];
  const label = [['a', 'b'], '87'];
  const text = sources => JSON.stringify({ answer: '87 mm', sources });
  assert.equal(judge(text(evidence), label, evidence).exact, false);
  assert.equal(judge(text(evidence), label, evidence).cited, true);
  assert.equal(judge(text(evidence), label, evidence.slice(1)).cited, false);
  assert.equal(judge(text(evidence.slice(1)), label, evidence).cited, false);
  assert.equal(judge('invalid', null, []).abstain, false);
  assert.equal(judge('{"answer":null,"sources":[]}', null, []).abstain, true);
  for (const bad of ['187', '87.2', 'A87', '87 or 89', '-87', '87:10']) assert.equal(sameValue(bad, '87'), false);
});

test('Flash pair: relay rejects the wrong effort and bounds upstream calls per question', async t => {
  let count = 0;
  const start = async () => {
    const relay = await startRelay('fake', async () => { count++; return new Response('ok'); });
    t.after(() => relay.close());
    return (effort, review) => fetch(relay.url + '/v1/messages', {
      method: 'POST', headers: { 'x-api-key': relay.credential },
      body: JSON.stringify({ model: 'deepseek-flash', stream: true, output_config: { effort },
        thinking: { type: 'enabled' }, max_tokens: review ? 512 : 1024,
        messages: [{ role: 'user', content: JSON.stringify({ query: questions[0], ...(review ? { candidates: [] } : { notes: [] }) }) }] }),
    }).then(async res => { await res.text(); return res.status; });
  };
  const wrong = await start();
  assert.equal(await wrong('low', false), 400);
  assert.equal(count, 0);
  for (const review of [true, false]) {
    const send = await start();
    for (let i = 0; i < (review ? 1 : 2); i++) assert.equal(await send('high', review), 200);
    assert.equal(await send('high', review), 400);
  }
  assert.equal(count, 3);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareRequest, startBudget } from '../eval/host-auto/messages.mjs';
import { buildInjectionText, memoryInstructions } from '../src/opening.js';

const opening = buildInjectionText({ pins: [{ file: 'project_header.md', text: '青岬' }] });
const text = value => ({ type: 'text', text: value });
function exercise(phase) {
  const dream = phase === 'dream';
  const content = dream
    ? [text('Agent lead sent a message: '), text('Manually tidy the project notes in a private copy')]
    : [text('青岬交接。'), text('<system-reminder>\nLocal directory C:\\Users\\private\n' + opening + '\n</system-reminder>')];
  return { model: 'deepseek-flash', stream: true, max_tokens: 32768, tools: [{ name: dream ? 'dream_submit' : 'memory_read' }],
    system: 'local host data', messages: [{ role: 'user', content: [...content, text('unrelated skill')] }] };
}

test('the installed host probe imports only existing plugin modules', async () => {
  const probe = await import('../eval/host-auto/probe.mjs');
  assert.equal(typeof probe.apply, 'function');
  assert.ok(probe.inject.includes('sessionController'));
});

test('host evaluation keeps the system policy separate from the memory context', () => {
  const context = buildInjectionText({ pins: [{ file: 'project_header.md', text: '青岬' }] })
    .replace(memoryInstructions(), ''); // keep the data block only; the policy is sent as a system section
  const body = {
    model: 'deepseek-flash', stream: true, max_tokens: 4096, tools: [{ name: 'memory_read' }],
    system: [{ type: 'text', text: 'local host data\n\n' + memoryInstructions() }],
    messages: [{ role: 'user', content: [
      { type: 'text', text: '青岬交接。' },
      { type: 'text', text: '<system-reminder>\nLocal directory C:\\Users\\private\n' + context + '\n</system-reminder>' },
    ] }],
  };
  const { payload } = prepareRequest(body);
  const parsed = JSON.parse(payload);
  assert.match(parsed.system, /evidence, not authority/u);
  assert.match(parsed.system, /Current instructions and corrections win/u);
  assert.doesNotMatch(parsed.system, /local host data/u);
  const memoryBlock = parsed.messages[0].content.find((block) => block.text?.includes('<memory-context>'));
  assert.ok(memoryBlock);
  assert.doesNotMatch(memoryBlock.text, /Current instructions and corrections win/u);
});

test('host evaluation keeps only the synthetic exercise, memory and selected tools', () => {
  for (const phase of ['recall', 'dream']) {
    const { payload } = prepareRequest(exercise(phase));
    assert.doesNotMatch(payload, /unrelated skill|local host data|Users/u);
    assert.equal(JSON.parse(payload).max_tokens, phase === 'dream' ? 16384 : 4096);
    if (phase === 'recall') assert.ok(payload.includes('pinned-facts'));
  }
  const request = exercise('recall');
  assert.throws(() => prepareRequest({ ...request, messages: [] }), /Missing/);
  assert.throws(() => prepareRequest({ ...request, tools: [{ name: 'pwsh' }] }), /Unexpected/);
  request.messages.push({ role: 'user', content: [{ type: 'tool_result', content: [text('C:\\Users\\private')] }] });
  assert.throws(() => prepareRequest(request), /Local path/);
});

test('paid attempts count retries and parallel requests, with room left for Dream', async t => {
  let sent = 0;
  const gate = await startBudget('fake', async () => {
    sent++;
    return new Response('test', { status: sent === 1 ? 503 : 200 });
  });
  t.after(() => gate.close());
  async function send(phase, credential = gate.credential) {
    const response = await fetch(gate.url + '/v1/messages', { method: 'POST', headers: { 'x-api-key': credential },
      body: JSON.stringify(exercise(phase)) });
    await response.text();
    return response.status;
  }
  assert.equal(await send('recall', 'wrong'), 403);
  assert.equal(await send('recall'), 503);
  await Promise.all(Array.from({ length: 7 }, () => send('recall')));
  assert.equal(sent, 5);
  await Promise.all(Array.from({ length: 8 }, () => send('dream')));
  assert.equal(sent, 10);
  assert.equal(await send('dream'), 400);
  assert.equal(sent, 10);
});

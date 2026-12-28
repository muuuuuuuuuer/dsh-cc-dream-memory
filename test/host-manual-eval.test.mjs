import assert from 'node:assert/strict';
import test from 'node:test';
import { messages } from '../eval/longmemeval/lme-lib.mjs';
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
    if (sent === 1) return new Response('busy', { status: 503 });
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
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

test('host proxy translates native streamed tool arguments and usage for DSH', async t => {
  let sent;
  const gate = await startBudget('fake', async (url, options) => {
    sent = { url, ...options, body: JSON.parse(options.body) };
    const chunks = [
      { choices: [{ delta: { reasoning_content: 'check' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'memory_read', arguments: '{"q":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ok"}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 11, prompt_cache_hit_tokens: 7, completion_tokens: 3 } },
    ];
    return new Response(chunks.map(c => 'data: ' + JSON.stringify(c) + '\r\n\r\n').join('') + 'data: [DONE]\n\n');
  });
  t.after(() => gate.close());
  const response = await fetch(gate.url + '/v1/messages', {
    method: 'POST', headers: { 'x-api-key': gate.credential }, body: JSON.stringify(exercise('recall')),
  });
  const events = (await response.text()).split('\n').filter(s => s.startsWith('data: ')).map(s => JSON.parse(s.slice(6)));
  assert.equal(sent.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(sent.headers.authorization, 'Bearer fake');
  assert.equal(sent.body.messages[0].role, 'system');
  assert.equal(sent.body.tools[0].function.name, 'memory_read');
  assert.equal(sent.body.stream_options.include_usage, true);
  assert.equal(events[0].type, 'message_start');
  assert.equal(events.find(e => e.content_block?.type === 'tool_use').content_block.id, 'c1');
  assert.equal(events.map(e => e.delta?.partial_json).join(''), '{"q":"ok"}');
  assert.equal(events.at(-2).delta.stop_reason, 'tool_use');
  assert.deepEqual(events.at(-2).usage, { input_tokens: 4, cache_read_input_tokens: 7, output_tokens: 3 });
  assert.equal(events.at(-1).type, 'message_stop');
});

test('standalone evaluation preserves tool history and separates cached prompt tokens', async t => {
  let sent;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent = { url, body: JSON.parse(options.body) };
    return Response.json({ model: 'deepseek-flash', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, prompt_cache_hit_tokens: 5, completion_tokens: 2 } });
  });
  const result = await messages({ system: 'rules', messages: [
    { role: 'user', content: 'check' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'test' }, { type: 'tool_use', id: 'a', name: 'read', input: { n: 1 } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'done' }] },
  ], tools: [{ name: 'read', input_schema: { type: 'object' } }], tool_choice: { type: 'tool', name: 'read' } });
  assert.equal(sent.url, 'https://api.deepseek.com/chat/completions');
  assert.deepEqual(sent.body.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool']);
  assert.equal(sent.body.messages[2].reasoning_content, 'test');
  assert.equal(sent.body.messages[2].tool_calls[0].function.arguments, '{"n":1}');
  assert.equal(sent.body.messages[3].tool_call_id, 'a');
  assert.equal(sent.body.tool_choice.function.name, 'read');
  assert.deepEqual(result.content, [{ type: 'text', text: 'ok' }]);
  assert.deepEqual(result.usage, { input_tokens: 7, cache_read_input_tokens: 5, output_tokens: 2 });
});

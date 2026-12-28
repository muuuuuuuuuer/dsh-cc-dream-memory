import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolsEnv } from './v10-helpers.mjs';

const input = 'What time does the workshop close?';
const quote = 'The workshop closes at 21:30.';
const selection = { provider: 'fixture', model: 'test-model' };
const match = { matches: [{ id: 0, quote }] };

async function setup(t, enabled = true) {
  const env = await toolsEnv(t, { semanticReview: enabled, userMemory: 'project' });
  const { host, definitions, pctx } = env;
  const agent = { id: 'reader', model: { current: () => selection } };
  const requests = [];
  let reply = () => match;
  host.services.llm.stream = async function* (options) {
    requests.push(options);
    const answer = await reply(options);
    const text = JSON.stringify(answer);
    yield { type: 'text-delta', text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const add = (file, body, extra) => pctx.store.writeRawEntry(file, { type: 'project', name: 'Workshop close', body, ...extra });
  await add('project_hours.md', quote + '\n## History\nPreviously 19:00.');
  const search = (query = input, exec = {}, args = {}) => definitions.get('memory_search').execute(
    { query, ...args }, { agent, sessionId: agent.id, ...exec });
  return { ...env, add, search, agent, requests, respond: fn => { reply = fn; } };
}

test('review is opt-in and never runs for history, internal callers, delegates or a missing route', async t => {
  const off = await setup(t, false);
  assert.equal((await off.search()).count, 1);
  assert.equal(off.requests.length, 0);
  const { search, requests, agent } = await setup(t);
  await search(input, { internal: true });
  await search(input, {}, { history: true });
  await search(input, { agent: { id: agent.id } });
  await search(input, { agent: { ...agent, origin: 'subagent' } });
  await search('password: hidden-example workshop close');
  assert.equal(requests.length, 0);
});

test('one bounded tool-free host call sees authorized current passages and can abstain', async t => {
  const { search, requests, add, pctx, respond } = await setup(t);
  await add('project_hidden.md', 'PrivateMarker workshop close', { source: { sessionId: 'revoked' } });
  await pctx.state.setSessionFlag('revoked', 'isolate', true);
  const result = await search();
  assert.equal(result.review, 'model');
  assert.equal(result.status, 'supported');
  assert.equal(result.items[0].file, 'project_hours.md');
  assert.ok(result.items[0].snippets.includes(quote));
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.purpose, 'cc-memory-search');
  assert.equal(request.provider, selection.provider);
  assert.equal(request.model, selection.model);
  assert.equal(request.tools, undefined);
  assert.equal(request.maxTokens, 512);
  assert.ok(request.signal instanceof AbortSignal);
  assert.doesNotMatch(JSON.stringify(request), /PrivateMarker|revoked|project_hours.md|19:00/);
  const payload = JSON.parse(request.messages[0].content[0].text);
  assert.deepEqual(payload.candidates.map(item => item.id), [0]);
  assert.match(payload.candidates[0].text, /21:30/);
  respond(() => ({ matches: [] }));
  const missing = await search('Who approved the workshop close time?');
  assert.equal(missing.review, 'model');
  assert.equal(missing.status, 'insufficient');
  assert.deepEqual(missing.items, []);
});

test('a failed or invalid review cannot invent evidence, reorder by unknown IDs or claim an empty answer', async t => {
  const { search, respond } = await setup(t);
  for (const value of [{ matches: [{ id: 1, quote }] }, { matches: [{ id: 0, quote: 'invented' }] },
    { matches: [{ id: 0, quote }, { id: 0, quote }] }, {}, null]) {
    respond(() => value);
    const fallback = await search();
    assert.equal(fallback.review, 'unavailable');
    assert.equal(fallback.status, 'candidates');
    assert.equal(fallback.count, 1);
    assert.doesNotMatch(JSON.stringify(fallback), /invented/);
  }
  respond(() => { throw Error('internal private failure'); });
  assert.equal((await search()).review, 'unavailable');
});

test('changed notes, revoked sources and newly isolated callers are rechecked after review', async t => {
  const { search, respond, add, pctx } = await setup(t);
  respond(async () => {
    await add('project_hours.md', 'Different content.', { source: { sessionId: 'prior' } });
    return match;
  });
  assert.equal((await search()).count, 0);
  await add('project_hours.md', quote, { source: { sessionId: 'prior' } });
  respond(async () => {
    await pctx.state.setSessionFlag('prior', 'learn', false);
    return match;
  });
  assert.equal((await search()).count, 0);
  await pctx.state.setSessionFlag('prior', 'learn', true);
  respond(async () => {
    await pctx.state.setSessionFlag('reader', 'isolate', true);
    return match;
  });
  assert.equal((await search()).error, 'session-isolated');
});

test('review requests stay bounded and suppress invalid or stale sources', async t => {
  const { search, requests, add, respond } = await setup(t);
  for (let i = 0; i < 12; i++) await add('project_card' + i + '.md', quote.repeat(150));
  await add('project_stale.md', 'StaleMarker workshop close', { sources: ['missing-anchor.js'] });
  respond(() => ({ matches: [] }));
  const result = await search();
  assert.equal(result.status, 'insufficient');
  assert.equal(requests.length, 1);
  const payload = requests[0].messages[0].content[0].text;
  assert.ok(payload.length <= 10000);
  assert.ok(JSON.parse(payload).candidates.length <= 8);
  assert.doesNotMatch(payload, /StaleMarker|History/);
});

test('zero-lexical-overlap queries fall back to a bounded compact catalog when semanticReview is enabled', async t => {
  const { search, requests, add, pctx, respond } = await setup(t);
  await add('project_cedar.md', 'Cedar CI workers must await queue.drain() before shutdown.\n## History\nOld sync exit.', {
    name: 'Cedar worker exit',
    description: 'Prevent dropped jobs during worker termination',
    use: { env: ['staging'] },
  });
  await add('project_prod_only.md', 'Production cluster scaling.', {
    name: 'Prod scaling',
    use: { env: ['production'] },
  });
  await add('project_hidden.md', 'Private shutdown note.', {
    name: 'Private',
    source: { sessionId: 'revoked' },
  });
  await add('project_stale.md', 'Stale shutdown note.', {
    name: 'Stale',
    sources: ['missing-anchor.js'],
  });
  await pctx.state.setSessionFlag('revoked', 'learn', false);

  const query = 'How do we avoid losing in-flight tasks in staging?';
  respond(req => {
    const payload = JSON.parse(req.messages[0].content[0].text);
    const cedar = payload.candidates.find(item => item.text.includes('queue.drain()'));
    assert.ok(cedar, 'catalog payload should include authorized matching-scope note');
    return { matches: [{ id: cedar.id, quote: 'Cedar CI workers must await queue.drain() before shutdown.' }] };
  });
  const found = await search(query);
  assert.equal(found.review, 'catalog');
  assert.equal(found.status, 'candidates');
  assert.equal(found.count, 1);
  assert.equal(found.items[0].file, 'project_cedar.md');
  assert.deepEqual(found.items[0].snippets, ['Cedar CI workers must await queue.drain() before shutdown.']);
  assert.equal(requests.length, 1);
  const rawPayload = requests[0].messages[0].content[0].text;
  assert.doesNotMatch(rawPayload, /project_cedar\.md|Private shutdown|Stale shutdown|Production cluster|Old sync exit/);

  // Exact identifier lookups and explicit concepts must never trigger catalog fallback.
  assert.equal((await search('AZ-999')).review, undefined);
  assert.equal((await search('losing tasks', {}, { concepts: [['nonexistent']] })).review, undefined);
  assert.equal(requests.length, 1);

  // Valid abstention returns no_match; fabricated quote falls back to unavailable.
  respond(() => ({ matches: [] }));
  const abstained = await search('How do we bake sourdough bread?');
  assert.equal(abstained.review, 'catalog');
  assert.equal(abstained.status, 'no_match');
  assert.deepEqual(abstained.items, []);

  respond(() => ({ matches: [{ id: 0, quote: 'fabricated summary' }] }));
  const bad = await search('How do we bake sourdough bread?');
  assert.equal(bad.review, 'unavailable');
  assert.deepEqual(bad.items, []);

  // Post-call TOCTOU check drops a note modified or withdrawn while catalog review ran.
  respond(async req => {
    const payload = JSON.parse(req.messages[0].content[0].text);
    const cedar = payload.candidates.find(item => item.text.includes('queue.drain()'));
    await add('project_cedar.md', 'Rewritten mid-flight.', { name: 'Cedar worker exit' });
    return { matches: [{ id: cedar.id, quote: 'Cedar CI workers must await queue.drain() before shutdown.' }] };
  });
  const staleAfterEdit = await search(query);
  assert.equal(staleAfterEdit.review, 'catalog');
  assert.equal(staleAfterEdit.count, 0);
});

test('catalog fallback stays within 32 notes and 10,000 chars and flags truncation', async t => {
  const { search, requests, add, respond } = await setup(t);
  for (let i = 0; i < 36; i++) {
    await add(`project_item_${String(i).padStart(2, '0')}.md`, `Procedure detail number ${i}.`, {
      name: `Item ${i}`,
      description: `Summary ${i}`,
    });
  }
  respond(() => ({ matches: [] }));
  const result = await search('completely unrelated vocabulary?');
  assert.equal(result.review, 'catalog');
  assert.equal(result.catalogTruncated, true);
  assert.equal(requests.length, 1);
  const text = requests[0].messages[0].content[0].text;
  assert.ok(text.length <= 10000);
  assert.ok(JSON.parse(text).candidates.length <= 32);
});

test('a noisy weak lexical lead does not shadow a zero-overlap answer note in semanticReview', async t => {
  const { search, requests, add, respond } = await setup(t);
  await add('project_noise.md', 'Weekly tasks standup notes on Monday.', {
    name: 'Weekly standup',
    description: 'General tasks sync',
  });
  await add('project_cedar.md', 'Cedar CI workers must await queue.drain() before exit.', {
    name: 'Cedar CI shutdown',
    description: 'Clean process exit',
  });

  // "tasks" weakly hits project_noise.md, while the real answer has zero lexical overlap.
  let seenNoise = false;
  let seenCedar = false;
  respond(req => {
    const payload = JSON.parse(req.messages[0].content[0].text);
    const noise = payload.candidates.find(item => item.text.includes('Weekly tasks standup'));
    const cedar = payload.candidates.find(item => item.text.includes('queue.drain()'));
    seenNoise = Boolean(noise);
    seenCedar = Boolean(cedar);
    return cedar ? { matches: [{ id: cedar.id, quote: 'Cedar CI workers must await queue.drain() before exit.' }] } : { matches: [] };
  });

  const result = await search('How do we prevent dropping active tasks during teardown?');
  assert.equal(requests.length, 1);
  assert.equal(seenNoise, true, 'weak lexical lead is included');
  assert.equal(seenCedar, true, 'unseen zero-overlap catalog entry is fused in the same review call');
  assert.equal(result.review, 'catalog');
  assert.equal(result.status, 'candidates');
  assert.equal(result.count, 1);
  assert.equal(result.items[0].file, 'project_cedar.md');
});

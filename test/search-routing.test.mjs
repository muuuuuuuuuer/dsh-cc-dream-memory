import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { openingDirectories } from '../src/opening.js';
import { selectCatalog } from '../src/search-passages.js';
import { memoryFile, toolsEnv } from './v10-helpers.mjs';

async function setup(t) {
  const env = await toolsEnv(t, { semanticReview: true, userMemory: 'project' });
  const requests = [];
  let review = () => [];
  env.host.services.llm.stream = async function* (request) {
    const text = request.messages[0].content[0].text;
    const { candidates } = JSON.parse(text);
    requests.push({ candidates, text });
    const matches = await review(candidates);
    yield { type: 'block-end', block: { type: 'text', text: JSON.stringify({ matches }) } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const exec = { sessionId: 'reader', agent: { id: 'reader', model: { current: () => ({ provider: 'fixture', model: 'fixture' }) } } };
  const search = (query, options) => env.definitions.get('memory_search').execute({ query, ...options }, exec);
  const add = (id, name, body, extras) => env.pctx.store.writeRawEntry('project_' + id + '.md', {
    type: 'project', name, body, ...extras,
  });
  return { ...env, add, search, requests, respond: fn => { review = fn; } };
}

test('compact opening keeps an informative title on an opaque link without injecting the body', async t => {
  const { pctx, runtime, add } = await setup(t);
  await add('071', '星渡排班表', 'BodyOnlyMarker', { use: { env: ['local'] } });
  await add('072', '冬季交接', 'BodyOnlyMarker', { description: '冬季交接日志' });
  const original = await pctx.store.indexText();
  const { index } = await openingDirectories(runtime, pctx, 'agent');
  assert.match(index.text, /project_071\.md .*星渡排班表/u);
  assert.match(index.text, /\[local\]/u);
  assert.equal(index.text.split('冬季交接').length, 2);
  assert.doesNotMatch(index.text, /BodyOnlyMarker/u);
  assert.equal(await pctx.store.indexText(), original);
});

test('review follows the actual match past clipped lines, repeated headings and caveats', async t => {
  const { add, search, requests, respond } = await setup(t);
  const fact = 'Copper shuttle leaves at 05:40.';
  const query = 'When does the copper shuttle leave on weekdays?';
  respond(() => [{ id: 0, quote: fact }]);
  for (const [index, body] of [
    'filler '.repeat(250) + fact + ' filler'.repeat(240),
    '## Departures\n' + 'unrelated\n'.repeat(200) + '## Departures\n' + fact + '\nException: holidays.',
  ].entries()) {
    await add('route', 'Departures', body + '\n## History\nOldMarker');
    const result = await search(query);
    assert.ok(requests[index]?.candidates[0].text.includes(fact), 'missing evidence on pass ' + index);
    assert.doesNotMatch(requests[index].text, /OldMarker/u);
    assert.deepEqual(result.items[0]?.snippets, [fact]);
    assert.equal(result.status, 'supported');
  }
});

test('a fabricated join between metadata and body cannot become a verified quote', async t => {
  const { add, search, respond } = await setup(t);
  await add('clock', 'Evening ferry', 'Departure is 20:10.', { description: 'Weekends' });
  respond(() => [{ id: 0, quote: 'Weekends\nDeparture is 20:10.' }]);
  const result = await search('Which evening ferry departure serves the south pier?');
  assert.equal(result.review, 'unavailable');
  assert.equal(result.status, 'candidates');
  respond(() => [{ id: 0, quote: 'Departure is 20:10.' }]);
  assert.equal((await search('Which evening ferry departure serves the south pier?')).status, 'supported');
});

test('an older distinct summary survives a burst of similar notes on a catalog miss and a weak hit', async t => {
  const { add, search, requests, respond } = await setup(t);
  const quote = 'Keep the last train running until everyone has boarded.';
  await add('z', 'Night transport', quote);
  for (let i = 0; i < 38; i++) {
    await add('a' + i, 'Inventory record ' + i, 'Toolbox audit number ' + i + '.', { description: 'Inventory details' });
  }
  respond(candidates => candidates.filter(row => row.text.includes(quote)).map(({ id }) => ({ id, quote })));
  for (const query of ['Do passengers get stranded?', 'Do passengers get stranded after the audit?']) {
    const result = await search(query);
    assert.equal(result.review, 'catalog');
    assert.equal(result.catalogTruncated, true);
    assert.equal(result.status, 'candidates');
    assert.deepEqual(result.items.map(row => row.file), ['project_z.md']);
    const { text, candidates } = requests.at(-1);
    assert.ok(candidates.length <= 32 && text.length <= 10000);
    assert.equal(new Set(candidates.map(row => row.text)).size, candidates.length);
  }
  assert.equal(requests.length, 2);
});

test('the secret check precedes clipping of both long passages and compact summaries', async t => {
  const { pctx, add, search, requests } = await setup(t);
  const value = 'sk-' + 'z'.repeat(40);
  // A token split by the 260-character summary boundary no longer looks
  // like a token. The reviewer must see neither that prefix nor any suffix.
  // Simulate hand-edited Markdown. The normal write tool rejects the fixture.
  await writeFile(path.join(pctx.paths.memoryDir, 'project_buried.md'),
    memoryFile({ name: 'Vault', type: 'project' }, 'x '.repeat(124) + value + ' ' + 'y '.repeat(400) + 'Quartz crossing conditions.'));
  await search('no matching vocabulary');
  assert.equal(requests.length, 0);
  await add('safe', 'Public', 'The quartz crossing operates on Mondays.');
  await search('completely different wording');
  await search('Where is the quartz crossing today?');
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.match(request.text, /Public/u);
    assert.doesNotMatch(request.text, /Vault|zzzzz/u);
  }
});

test('a complete bilingual lookup avoids a redundant model call, partial vocabulary can still be reviewed', async t => {
  const { add, search, requests } = await setup(t);
  await add('drill', 'Response', 'Verify the backup after every rotation.');
  const local = await search('验证备份');
  assert.equal(local.review, undefined);
  assert.equal(local.items[0]?.file, 'project_drill.md');
  assert.equal(requests.length, 0);
  await search('验证备份的操作人是哪个小组？');
  assert.equal(requests.length, 1);
});

test('a large catalog of distinct topics keeps recent entries and samples older periods deterministically', () => {
  const entries = Array.from({ length: 120 }, (_, index) => ({
    name: 'Subject ' + String.fromCodePoint(0x5100 + index),
    file: 'project_' + index + '.md', description: '', modified: new Date(2025, 0, index + 1).toISOString(),
  }));
  const page = selectCatalog(entries);
  assert.equal(page.length, 32);
  assert.deepEqual(selectCatalog([...entries].reverse()), page);
  assert.equal(new Set(page.map(entry => entry.file)).size, 32);
  for (const entry of entries.slice(-12)) assert.ok(page.includes(entry));
  for (let i = 0; i < 120; i += 20) {
    assert.ok(entries.slice(i, i + 20).some(entry => page.includes(entry)), 'omitted period starting at ' + i);
  }
});

test('a less specific sibling cannot suppress review by reappearing through shared boilerplate', async t => {
  const { add, search, requests } = await setup(t);
  await add('orchid', 'Windmill orchid bench', 'During inspection check the soil.');
  await add('rose', 'Windmill rose bench', 'During inspection check the leaves.');
  const result = await search('Who signs the Windmill orchid bench inspection?');
  assert.equal(requests.length, 1);
  assert.equal(result.review, 'model');
  assert.equal(result.status, 'insufficient');
  assert.deepEqual(result.items, []);
});

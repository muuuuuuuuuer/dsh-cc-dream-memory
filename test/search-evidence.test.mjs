import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv } from './v10-helpers.mjs';

async function fixture(t) {
  const env = await toolsEnv(t, { userMemory: 'project' });
  const add = (name, body, more = {}) => env.pctx.store.writeRawEntry('project_' + name + '.md',
    { type: 'project', name, body, ...more });
  const search = (query, options = {}) => env.definitions.get('memory_search').execute(
    { query, ...options }, { sessionId: 'reader', agent: { id: 'reader' } });
  return { ...env, add, search };
}

test('a code, symbol or path in a sentence remains a lookup constraint', async t => {
  const { add, search } = await fixture(t);
  await add('repair', 'Reset the counter for AZ-407 in scripts/align.py using packLabels.');
  for (const query of ['repair AZ-408', 'Reset scripts/align.ts', 'Reset tools/align.py', 'How to reset stripLabels?']) {
    const response = await search(query);
    assert.equal(response.count, 0, query);
    assert.equal(response.status, 'insufficient');
  }
  for (const query of ['repair AZ-407', 'reset scripts/align.py', 'reset align.py', 'packLabels']) {
    assert.equal((await search(query)).items[0]?.name, 'repair', query);
  }
});

test('a repeated topic, a lone translation and overlapping aliases cannot stand in for the missing subject', async t => {
  const { add, search } = await fixture(t);
  await add('approval', 'Approval steps for canoe rentals.', { description: 'Approval' });
  await add('timer', '徽章过期。');
  for (const query of ['How to obtain copper quarry approval?', '森林防火的审批怎么走？', 'engine ttl']) {
    assert.equal((await search(query)).count, 0, query);
  }
  assert.equal((await search('审批')).items[0]?.name, 'approval');
  assert.equal((await search('bioluminescence')).status, 'no_match');
});

test('a scoped detail outranks repeated environment mentions and excludes explicit scope mismatches', async t => {
  const { add, search } = await fixture(t);
  await add('staging', 'Staging launch instructions.', { description: 'Staging environment' });
  await add('archive', 'Staging stores the previous copy for six days.', { description: '备份政策' });
  await add('restricted', 'Staging archive retention.', { use: { env: ['production'] } });
  const answer = await search('staging archive retention');
  assert.deepEqual(answer.items.map(row => row.name), ['archive']);
  assert.equal(answer.status, 'candidates');
  assert.equal((await search('staging')).items[0]?.name, 'staging');
});

test('the host model can specify required concepts with bilingual alternatives in one call', async t => {
  const { add, search, pctx } = await fixture(t);
  await add('ceramics', 'Unrelated lead sentence.\nFired clay is shipped in padded cases.');
  await add('handle', 'This padded case holds glass.');
  await add('fired', 'Fired clay needs a kiln.');
  await add('retired', 'Current packing.\n## History\nFired clay in padded cases.');
  await add('blocked', 'Fired clay in padded cases.', { source: { sessionId: 'opt-out' } });
  await pctx.state.setSessionFlag('opt-out', 'learn', false);
  const concepts = [['陶器', 'fired clay'], ['缓冲箱', 'padded cases']];
  const response = await search('陶器如何装运', { concepts, limit: 1 });
  assert.deepEqual(response.items.map(row => row.name), ['ceramics']);
  assert.match(response.items[0].snippets[0], /Fired clay/);
  assert.equal((await search('陶器如何装运', { concepts: [concepts[0], ['metal crate']] })).count, 0);
  assert.equal((await search('AZ-407 packing', { concepts })).count, 0);
  assert.equal((await search('陶器如何装运', { concepts: [['clay'], ['lay']] })).count, 0);
});

test('a current guide can support its own matching sources but cannot lift a scope or concept exclusion', async t => {
  const { add, search, pctx } = await fixture(t);
  await add('safety', 'Kiln vent must stay open.');
  await add('restricted', 'Kiln vent must stay closed.', { use: { not_env: ['local'] } });
  await add('unrelated', 'Other pottery.');
  await add('noise', 'Kiln on loan.');
  const query = 'local kiln procedure';
  assert.equal((await search(query)).count, 0);
  await pctx.store.writeRawEntry('wiki_procedure.md', {
    name: 'Local kiln procedure', type: 'wiki', body: 'Check the vent before starting the kiln.',
    wiki: { cited: ['project_safety.md', 'project_restricted.md', 'project_unrelated.md'] },
  });
  const names = async options => (await search(query, options)).items.map(item => item.file);
  assert.deepEqual(await names(), ['wiki_procedure.md', 'project_safety.md']);
  assert.equal((await search(query)).items[1].citedBy, 'wiki_procedure.md');
  assert.deepEqual(await names({ concepts: [['kiln'], ['starting']] }), ['wiki_procedure.md']);
});

test('the same expression cannot supply two requested concepts and strings are literal', async t => {
  const { add, search } = await fixture(t);
  await add('notes', 'Match a[b] and a+b literally. A few unrelated words follow.');
  assert.equal((await search('only brackets', { concepts: [['a[b]'], ['a+b']] })).count, 1);
  assert.equal((await search('pattern', { concepts: [['a.*b']] })).count, 0);
  assert.equal((await search('repeat', { concepts: [['First', 'literal'], ['LITERAL', 'Second']] })).error, 'INVALID_ARGUMENT');
  assert.equal((await search('symbol', { concepts: [['a[b]'], ['a+b']], limit: 1 })).items[0]?.name, 'notes');
});

test('a partial topic can lead to a linked source when both bodies contain evidence', async t => {
  const { add, search, pctx } = await fixture(t);
  await add('shelter', 'Bring climbing gear to the ranger station.');
  await add('noise', 'Climbing gym hours on Sundays.');
  const query = 'climbing checklist for beginners';
  assert.equal((await search(query)).count, 0);
  await pctx.store.writeRawEntry('wiki_climbing.md', {
    type: 'wiki', name: 'Climbing', body: 'Climbing equipment is inspected by the ranger.',
    wiki: { cited: ['project_shelter.md'] },
  });
  assert.deepEqual((await search(query)).items.map(row => row.file), ['wiki_climbing.md', 'project_shelter.md']);
  assert.equal((await search(query, { concepts: [['climbing'], ['beginners']] })).count, 0);
});

test('weak leads survive paraphrasing without asserting a match or exposing the body', async t => {
  const { add, search, pctx } = await fixture(t);
  await add('Marzipan', 'Marzipan costs £14 per box.');
  await add('rental', 'The rental price varies.');
  await add('revoked', 'Marzipan price', { source: { sessionId: 'hidden' } });
  await pctx.state.setSessionFlag('hidden', 'learn', false);
  for (const query of ['Marzipan price?', 'Price of Marzipan?']) {
    const result = await search(query, { limit: 1 });
    assert.equal(result.status, 'insufficient');
    assert.equal(result.count, 0);
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.related, [{ file: 'project_Marzipan.md', name: 'Marzipan' }]);
    assert.doesNotMatch(JSON.stringify(result), /revoked|£14/);
  }
  const filtered = await search('Marzipan price?', { concepts: [['Marzipan'], ['invoice']] });
  assert.equal(filtered.count, 0);
  assert.equal(filtered.related, undefined);
  assert.equal((await search('Marzipan AZ-409')).related, undefined);
  assert.equal((await search('Marzipan')).related, undefined);
});

test('rc.5 tool schemas stay expressible in PTC and limits are enforced in the execution path', async t => {
  const { definitions, search } = await fixture(t);
  for (const tool of definitions.values()) {
    assert.doesNotMatch(JSON.stringify(tool.parameters), /"(?:maxItems|minimum|maximum)":/u);
  }
  assert.equal(definitions.get('memory_search').parameters.properties.concepts.items.items.type, 'string');
  for (const args of [{ limit: 0 }, { limit: 101 }, { limit: 2.5 }, { concepts: [] }, { concepts: [['  ']] },
    { concepts: [['a'.repeat(121)]] }, { concepts: ['abc'] }, { concepts: [['yes']], history: true },
    { concepts: Array(7).fill(['abc']) }, { concepts: [Array(6).fill('abc')] }]) {
    assert.equal((await search('query', args)).error, 'INVALID_ARGUMENT', JSON.stringify(args));
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolsEnv } from './v10-helpers.mjs';

async function setup(t, options = {}) {
  const env = await toolsEnv(t, { userMemory: 'project', ...options });
  const add = (id, name, body, extra) => env.pctx.store.writeRawEntry('project_' + id + '.md', {
    type: 'project', name, body, ...extra,
  });
  const exec = { agent: { id: 'reader', model: { current: () => ({ provider: 'fixture', model: 'fixture' }) } }, sessionId: 'reader' };
  const search = (query, options) => env.definitions.get('memory_search').execute({ query, ...options }, exec);
  const names = async (query, options) => (await search(query, options)).items.map(row => row.name);
  return { ...env, names, add, search };
}

test('nested environment words do not mix production with preproduction in either direction', async t => {
  const { names, add } = await setup(t);
  await add('west', 'West', '预生产路由使用西区。');
  await add('east', 'East', '生产路由使用东区。');
  await add('north', 'North', 'The pre-production route uses north.');
  for (const q of ['生产路由', 'production route']) assert.deepEqual(await names(q), ['East'], q);
  assert.deepEqual((await names('预生产路由')).sort(), ['North', 'West']);
  await add('south', 'South', 'The production route uses south.');
  for (const q of ['pre-production route', 'pre production route']) {
    assert.deepEqual((await names(q)).sort(), ['North', 'West'], q);
  }
});

test('multi-word aliases are one expression even when keywords have broader meanings', async t => {
  const { names, add } = await setup(t);
  await add('limit', 'Memory diagnostics', 'The worker ran out of memory.');
  await add('book', 'Memory settings', 'Worker memory is recorded here.');
  await add('side', 'Logs', 'The worker is out today.');
  assert.deepEqual(await names('out of memory'), ['Memory diagnostics']);
  assert.deepEqual(await names('worker out of memory'), ['Memory diagnostics']);
});

test('English noun and verb variants and bilingual inflections contribute without relaxing explicit concepts', async t => {
  const { names, add } = await setup(t);
  await add('drop', 'Pool', 'Aurora evicted the idle connection.');
  await add('cache', '原理', '构建完成后先验证缓存。');
  assert.deepEqual(await names('Aurora eviction'), ['Pool']);
  assert.deepEqual(await names('validating caches'), ['原理']);
  assert.deepEqual(await names('Aurora eviction', { concepts: [['eviction']] }), []);
});

test('short inventory codes constrain natural language search and cannot trigger catalog review', async t => {
  const { host, add, search, names } = await setup(t, { semanticReview: true });
  let calls = 0;
  host.services.llm.stream = async function* () { calls++; };
  await add('sensor', 'Remote sensor', 'Inspect sensor Q5 every week.');
  await add('neighbor', 'Backup sensor', 'Inspect sensor Q50 daily.');
  assert.deepEqual(await names('When should I inspect sensor Q5?'), ['Remote sensor']);
  assert.equal((await search('inspect sensor Q6')).count, 0);
  assert.equal((await search('Q6')).review, undefined);
  assert.equal(calls, 0);
});

test('a bare short code cannot connect different records via a generic shared sentence', async t => {
  const { add, search } = await setup(t);
  await add('north', 'North counter', '长廊尽头的机器编号为 P3。');
  await add('south', 'South counter', '长廊尽头的机器编号为 P4。');
  const result = await search('P3');
  assert.equal(result.items[0]?.name, 'North counter');
  assert.equal(result.items[0].followUps, undefined);
});

test('a short code still leads to a new name or an explicit connection', async t => {
  const { add, search } = await setup(t);
  await add('plant', 'Plant identifier', 'P3 种植的是紫云萝。另见 [[project_manual]]。');
  await add('planting', '紫云萝养护', '紫云萝喜欢日照。');
  await add('manual', 'Other manual', 'P4 is an adjacent bed.');
  const result = await search('P3');
  assert.deepEqual(result.items[0]?.followUps.map(link => link.name).sort(), ['Other manual', '紫云萝养护']);
});

test('capitalized instructions and generic technical terms are not names for cross-note navigation', async t => {
  const { add, search } = await setup(t);
  await add('tap', 'Orchard console', 'Never display tokens. Login uses the Sundial gateway.');
  await add('rule', 'Never ship on Friday', 'Never ship on Friday.');
  await add('logins', 'Login test case', 'Login requires a test account.');
  await add('real', 'Sundial hours', 'Sundial is offline at night.');
  const result = await search('display tokens');
  assert.deepEqual(result.items[0].followUps, [{ name: 'Sundial hours', file: 'project_real.md', via: 'Sundial' }]);
});

test('same-topic distractors yield to a more specific sibling without hiding complementary facts', async t => {
  const { names, add } = await setup(t);
  await add('blue', 'Osmanthus Books blue branch', 'Deliver parcels to the side door.');
  await add('green', 'Osmanthus Books green branch', 'Deliver parcels to the front door.');
  await add('green_shift', 'Osmanthus Books green branch', 'Evening parcels go to the gate.');
  const results = await names('Where do I deliver parcels at the green branch of Osmanthus Books?');
  assert.deepEqual(results.sort(), ['Osmanthus Books green branch', 'Osmanthus Books green branch']);
  assert.equal((await names('Osmanthus Books branch')).length, 3);
  assert.equal((await names('Osmanthus Books green blue branch')).length, 3);
});

test('an exact title without the requested detail remains a lead, not multiple independent facts', async t => {
  const { add, search } = await setup(t);
  await add('games', '湖畔乐团夏令营', '报名表交到楼下接待处。');
  await add('workshop', 'Harbor violin workshop', 'Submit applications at the front desk.');
  for (const query of ['湖畔乐团夏令营的住宿费用是多少？', 'What is the entry fee for the Harbor violin workshop?']) {
    const result = await search(query);
    assert.equal(result.status, 'insufficient', query);
    assert.equal(result.related.length, 1);
    assert.equal(result.items.length, 0);
  }
  assert.equal((await search('湖畔乐团夏令营')).count, 1);
  assert.equal((await search('where do I submit applications for the Harbor violin workshop?')).count, 1);
});

test('one ambiguous translation cannot fulfill both halves of a question', async t => {
  const { add, names } = await setup(t);
  await add('connection', 'Cache', 'Cache location is the north rack.');
  await add('tickets', 'Ticket TTL', 'Tickets expire after 20 minutes.');
  await add('both', 'Caches', 'Cache TTL is 30 minutes.');
  assert.deepEqual(await names('缓存过期'), ['Caches']);
  assert.deepEqual(await names('cache ttl'), ['Caches']);
});

test('a single body-only translation is a navigable lead, never a direct answer', async t => {
  const { add, search } = await setup(t);
  await add('ramp', 'North ramp', 'Use the rollback switch on failure.');
  const result = await search('回滚');
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.related, [{ file: 'project_ramp.md', name: 'North ramp' }]);
  assert.doesNotMatch(JSON.stringify(result), /switch/u);
  assert.equal((await search('回滚', { concepts: [['回滚']] })).related, undefined);
});

test('a matching heading and the nearest fact travel together, with an adjacent exception', async t => {
  const { add, search } = await setup(t);
  await add('slots', 'Operating hours', '## Fog ferry\n\nBoard by 08:15.\nException: Fridays at 08:30.\n## Night ferry\nBoard by 18:15.');
  const result = await search('Fog ferry');
  assert.match(result.items[0].snippets[0], /Fog ferry.*08:15.*08:30/su);
  assert.doesNotMatch(result.items[0].snippets[0], /18:15/u);
});

test('literal components can only corroborate a cited note while conditions and required groups still hold', async t => {
  const { add, pctx, names } = await setup(t);
  await add('boot', 'Start', 'Spin up all workers.');
  await add('extra', 'Unrelated', 'Spin up the desk lamp.');
  await add('other', 'Wrong scope', 'Spin up all workers.', { use: { not_env: ['local'] } });
  await pctx.store.writeRawEntry('wiki_local.md', {
    type: 'wiki', name: 'Local setup', body: 'Local setup checklist.',
    wiki: { cited: ['project_boot.md', 'project_other.md'] },
  });
  assert.deepEqual(await names('local set up'), ['Local setup', 'Start']);
  assert.deepEqual(await names('local set up', { concepts: [['setup']] }), ['Local setup']);
});

test('a unique one-edit title spelling can suggest a read only after a miss', async t => {
  const { add, search, pctx } = await setup(t);
  await add('guide', 'Nightshade operations', 'DoNotShowThisBody');
  await add('other', 'Nightshard operations', 'Different subject.');
  for (const typo of ['nightshde', 'nihgtshade', 'nightsshade', 'nightshadq']) {
    const result = await search(typo);
    assert.equal(result.status, 'insufficient', typo);
    assert.deepEqual(result.related, [{ file: 'project_guide.md', name: 'Nightshade operations' }], typo);
    assert.deepEqual(result.items, []);
    assert.doesNotMatch(JSON.stringify(result), /DoNotShowThisBody/u);
  }
  // "nightshadr" is one swap from nightshard and one substitution from nightshade.
  for (const query of ['nightshadr', 'nightshade9', 'NightShde', 'nightshde.js', 'nightshde AZ-003', 'NIGHTSHDE']) {
    const result = await search(query);
    assert.equal(result.related, undefined, query);
    assert.equal(result.count, 0, query);
  }
  assert.equal((await search('nightshde', { concepts: [['nightshde']] })).related, undefined);
  await add('miss', 'Nightshde', 'An exact spelling.');
  const exact = await search('nightshde');
  assert.equal(exact.items[0].file, 'project_miss.md');
  assert.equal(exact.related, undefined);
  await add('miss', 'Nightshde', 'An exact spelling.', { source: { sessionId: 'past' } });
  await add('guide', 'Nightshade operations', 'DoNotShowThisBody', { source: { sessionId: 'past' } });
  await pctx.state.setSessionFlag('past', 'learn', false);
  assert.equal((await search('nightshde')).related, undefined);
});

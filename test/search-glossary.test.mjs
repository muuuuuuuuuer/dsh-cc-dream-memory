import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolsEnv } from './v10-helpers.mjs';

async function setup(t) {
  const env = await toolsEnv(t, { userMemory: 'global' });
  const put = (file, name, body, extra) => env.pctx.store.writeRawEntry(file, { type: 'project', name, body, ...extra });
  const search = (query, options) => env.definitions.get('memory_search').execute({ query, ...options },
    { agent: { id: 'reader' }, sessionId: 'reader' });
  return { ...env, put, search, files: async (...args) => (await search(...args)).items.map(hit => hit.file) };
}

test('explicit project terminology connects Chinese names, English phrases and verified initials in both directions', async t => {
  const { put, search, files } = await setup(t);
  await put('project_terms.md', 'Vocabulary', [
    '## 折光台（Prism Bench）',
    'Lunar Transit Window (LTW) is our handover interval.',
  ].join('\n'));
  await put('project_bench.md', '配置', 'Prism Bench 校准使用蓝片。');
  await put('project_room.md', 'Location', '折光台 is in room 16.');
  await put('project_window.md', 'Shift', 'LTW opens at noon.');
  await put('project_finish.md', 'Deadline', 'The Lunar Transit Window closes at two.');
  for (const [query, file, text] of [
    ['折光台怎么校准', 'project_bench.md', '蓝片'],
    ['Prism Bench room', 'project_room.md', 'room 16'],
    ['Lunar Transit Window opens', 'project_window.md', 'noon'],
    ['LTW closes', 'project_finish.md', 'at two'],
  ]) {
    const result = await search(query);
    assert.equal(result.status, 'candidates', query);
    assert.equal(result.items[0]?.file, file, query);
    assert.ok(result.items[0].snippets[0].includes(text), query);
  }
  assert.ok((await files('LTW')).includes('project_finish.md'));
  assert.ok(!(await files('LTW closes', { concepts: [['LTW'], ['closes']] })).includes('project_finish.md'));
  assert.deepEqual(await files('LTW closes P-700'), []);
});

test('ambiguous, guessed, chained and withdrawn definitions cannot authorize an expansion', async t => {
  const { put, files, pctx } = await setup(t);
  await put('project_target.md', 'Delivery', 'Lumen Cargo Facility closes at five.');
  const target = 'project_target.md';
  const definition = 'Lumen Cargo Facility (LCF)';
  const lookup = async () => (await files('LCF closes')).includes(target);
  const define = (body, extra) => put('project_terms.md', 'Vocabulary', body, extra);
  await define(definition);
  assert.equal(await lookup(), true);
  await put('project_other.md', 'Another meaning', 'Local Cache Flush (LCF)');
  assert.equal(await lookup(), false);
  await put('project_schedule.md', 'Calendar', 'LCF opens on Mondays.');
  assert.ok(!(await files('Lumen Cargo Facility opens')).includes('project_schedule.md'));
  await put('project_other.md', 'Revised', 'No abbreviation.');
  assert.equal(await lookup(), true);
  for (const body of ['Lumen Cargo Facility (TBD)', 'See also LCF and Lumen Cargo Facility.',
    '新港（LCF）\n新港（Lumen Cargo Facility）', 'Old.\n## History\n' + definition,
    'Old.\n## Observed Evidence\n' + definition, '```\n' + definition + '\n```']) {
    await define(body);
    assert.equal(await lookup(), false, body);
  }
  await define(definition, { source: { sessionId: 'author' } });
  assert.equal(await lookup(), true);
  await pctx.state.setSessionFlag('author', 'learn', false);
  assert.equal(await lookup(), false);
});

test('glossary visibility follows layer, type, current source and environment, without embedding any alias in the result', async t => {
  const { runtime, pctx, put, search, files } = await setup(t);
  await put('project_delivery.md', 'Hours', 'Silver Dock closes at 22:00.');
  const definition = '银湾（Silver Dock）';
  const find = async (query = '银湾 closes', options) => (await files(query, options)).includes('project_delivery.md');
  const user = await runtime.userContext(pctx);
  await user.store.writeRawEntry('user_terms.md', { type: 'user', name: 'Vocabulary', body: definition });
  assert.equal(await find(), false);
  const define = (id, extras) => put('project_' + id + '.md', 'Vocabulary', definition, extras);
  await define('invalid', { sources: ['unavailable.js'] });
  assert.equal(await find(), false);
  await define('retired', { lifecycle: { status: 'retired' } });
  assert.equal(await find(), false);
  await define('scoped', { use: { env: ['staging'] } });
  assert.equal(await find('production 银湾 closes'), false);
  assert.equal(await find('staging 银湾 closes'), true);
  assert.equal(await find(), false);
  await define('reference', { type: 'reference' });
  assert.equal(await find(), true);
  assert.equal(await find(undefined, { type: 'project' }), false);
  assert.doesNotMatch(JSON.stringify((await search('staging 银湾 closes')).items[0]), /quoteFields|aliasSources|passage/u);
});

test('a local name adds to an established translation without erasing it or redefining an environment', async t => {
  const { put, files } = await setup(t);
  await put('project_labels.md', 'Terminology', '数据库（Bluebell）\n生产（Staging）');
  await put('project_alias.md', 'Bluebell', 'Bluebell migration needs a dry run.');
  await put('project_canonical.md', 'Handbook', 'Database migration requires a backup.');
  await put('project_staging.md', 'Staging', 'Staging route runs in the lab.');
  const hits = await files('数据库迁移');
  assert.ok(hits.includes('project_alias.md'));
  assert.ok(hits.includes('project_canonical.md'));
  assert.ok(!(await files('生产路由')).includes('project_staging.md'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { toolsEnv } from './v10-helpers.mjs';

async function setup(t) {
  const { pctx, definitions, host } = await toolsEnv(t, { userMemory: 'project', semanticReview: true });
  const requests = [];
  host.services.llm.stream = async function* (request) {
    requests.push(request);
    yield { type: 'block-end', block: { type: 'text', text: '{"matches":[]}' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
  const exec = { sessionId: 'run', agent: { id: 'run', model: { current: () => ({ provider: 'test', model: 'test' }) } } };
  const add = (id, name, body, fields = {}) => pctx.store.writeRawEntry('project_' + id + '.md',
    { name, type: 'project', body, ...fields });
  const search = (query, options) => definitions.get('memory_search').execute({ query, ...options }, exec);
  return { pctx, requests, search, add, read: definitions.get('memory_read'), exec };
}

test('a discovered code can lead to another search, with bounded pointers outside the answer set', async t => {
  const { add, search, requests } = await setup(t);
  await add('ship', 'Incoming manifests', 'Shipment YY-36 is in locker TG-74.');
  await add('bin', 'Locker table', 'TG-74 is in the Helicon building.');
  await add('time', 'Helicon hours', 'Helicon closes at midnight.');
  await add('wrong', 'Other locker', 'TG-740 belongs to a separate zone.');
  const first = await search('Where can I collect YY-36?', { limit: 1 });
  assert.deepEqual(first.items.map(i => i.file), ['project_ship.md']);
  assert.deepEqual(first.items[0].followUps, [{ file: 'project_bin.md', name: 'Locker table', via: 'TG-74' }]);
  assert.doesNotMatch(JSON.stringify(first), /Helicon|TG-740|midnight/);
  const second = await search('TG-74');
  assert.ok(second.items.find(i => i.name === 'Locker table').followUps.some(x => x.file === 'project_time.md'));
  assert.equal(requests.length, 0);
});

test('a shared Han phrase can bridge a code lookup, within source, type and environment constraints', async t => {
  const { add, search, pctx } = await setup(t);
  await add('plant', '试栽', 'JM-71 栽种的是紫云萝。');
  await add('care', '养护时间', '紫云萝每周三浇水。');
  await add('prev', '旧规', '待定。\n## History\n紫云萝每周一浇水。');
  await add('scope', '错环境', '紫云萝在室外。', { use: { not_env: ['local'] } });
  await add('revoked', '撤回', '紫云萝。', { source: { sessionId: 'withdraw' } });
  await add('stale', '失效', '紫云萝。', { sources: ['unavailable.md'] });
  await add('different', '类别', '紫云萝。', { type: 'reference' });
  await pctx.state.setSessionFlag('withdraw', 'learn', false);
  const result = await search('local JM-71 哪天浇水', { type: 'project' });
  assert.deepEqual(result.items[0]?.followUps, [{ file: 'project_care.md', name: '养护时间', via: '紫云萝' }]);
  assert.equal((await search('JM-71', { concepts: [['栽种']] })).items[0].followUps, undefined);
});

test('a read and a snippet retain title, scope and immediately surrounding conditions', async t => {
  const { add, search, read, exec } = await setup(t);
  await add('hours', 'Fountain service', '## Weekdays\nFlush every six hours.\nException: suspend during frost.', {
    description: 'Valve care', use: { env: ['staging'] },
  });
  const found = await search('flush');
  const item = found.items[0];
  assert.deepEqual(item.conditions, { env: ['staging'] });
  assert.match(item.snippets[0], /Weekdays.*Flush.*frost/su);
  const note = await read.execute({ file: item.file }, exec);
  assert.equal(note.name, 'Fountain service');
  assert.equal(note.description, 'Valve care');
  const wire = JSON.parse(read.output.render({}, note)[0].text);
  assert.equal(wire.frontmatter.name, note.name);
  assert.deepEqual(wire.frontmatter.env, ['staging']);
  assert.equal(wire.body, note.body);
});

test('review skips navigation and complete lookups but can abstain when a fact is missing', async t => {
  const { add, search, requests } = await setup(t);
  await add('oak', 'Oak gate hours', 'The oak gate opens at noon.');
  for (const q of ['oak', 'oak gate', 'project_oak.md']) {
    const result = await search(q);
    assert.equal(result.count, 1);
    assert.equal(result.review, undefined);
  }
  assert.equal(requests.length, 0);
  const missing = await search('Who inspects the oak gate?');
  assert.equal(requests.length, 1);
  assert.equal(missing.review, 'model');
  assert.equal(missing.status, 'insufficient');
});

test('competing evidence can trigger only one review in a parallel model step', async t => {
  const { add, search, requests, exec } = await setup(t);
  await add('old', 'Cup material', 'The cup material is clay.');
  await add('new', 'Cup material', 'The cup material is glass.');
  exec.toolStep = Symbol('batch');
  const pair = await Promise.all([search('cup material'), search('cup material')]);
  assert.equal(requests.length, 1);
  assert.deepEqual(pair.map(r => r.status).sort(), ['candidates', 'insufficient']);
  exec.toolStep = Symbol('later');
  assert.equal((await search('cup material')).review, 'model');
  assert.equal(requests.length, 2);
});

test('navigation keeps user prefixes and cannot jump from a private project note to the shared layer', async t => {
  const { runtime, pctx, definitions } = await toolsEnv(t, { userMemory: 'global' });
  const { store } = await runtime.userContext(pctx);
  const exec = { sessionId: 'reader', agent: { id: 'reader' } };
  const search = query => definitions.get('memory_search').execute({ query }, exec);
  await pctx.store.writeRawEntry('project_order.md', { type: 'project', body: 'DR-124 uses station RT-412.' });
  await store.writeRawEntry('user_link.md', { type: 'user', name: 'Schedule', body: 'RT-412 is closed tomorrow.' });
  await store.writeRawEntry('user_order.md', { type: 'user', name: 'Booking', body: 'TM-351 uses station RT-412.' });
  assert.equal((await search('DR-124')).items[0].followUps, undefined);
  const pointer = (await search('TM-351')).items[0].followUps[0];
  assert.equal(pointer.file, 'user/user_link.md');
  const read = await definitions.get('memory_read').execute({ file: pointer.file }, exec);
  assert.equal(read.name, pointer.name);
  assert.equal(read.scope, 'user');
});

test('a link cannot escape the results cap, expose a removed reference or return the seed itself', async t => {
  const { add, search } = await setup(t);
  await add('first', 'Route', 'SV-308 [[project_first]] [[project_next]] [[project_gone]]\n## History\n[[project_past]]');
  await add('next', 'Transfer', 'Next steps.');
  await add('past', 'Old', 'Outdated.');
  const hit = (await search('SV-308')).items[0];
  assert.deepEqual(hit.followUps.map(i => i.file), ['project_next.md']);
});

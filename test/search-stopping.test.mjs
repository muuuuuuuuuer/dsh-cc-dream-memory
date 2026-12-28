import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryInstructions } from '../src/opening.js';
import { toolsEnv } from './v10-helpers.mjs';

test('memory_search reports authorized searchedNotes and total without leaking withdrawn entries', async t => {
  const { pctx, definitions } = await toolsEnv(t, { userMemory: 'project' });
  const exec = { agent: { id: 'reader' }, sessionId: 'reader' };
  const search = (query, extra = {}) => definitions.get('memory_search').execute({ query, ...extra }, exec);

  const empty = await search('cedar');
  assert.equal(empty.status, 'no_match');
  assert.equal(empty.total, 0);
  assert.equal(empty.searchedNotes, 0);
  assert.equal(empty.allHitsRead, undefined);

  await pctx.store.writeRawEntry('project_a.md', { type: 'project', name: 'Cedar A', body: 'Cedar queue drain step A.' });
  await pctx.store.writeRawEntry('project_b.md', { type: 'project', name: 'Cedar B', body: 'Cedar queue drain step B.' });
  await pctx.store.writeRawEntry('project_hidden.md', {
    type: 'project', name: 'Hidden', body: 'Cedar private entry.', source: { sessionId: 'revoked' },
  });
  await pctx.store.writeRawEntry('project_retired.md', {
    type: 'project', name: 'Old', body: 'Cedar retired entry.', lifecycle: { status: 'retired' },
  });
  await pctx.state.setSessionFlag('revoked', 'learn', false);

  const paged = await search('cedar', { limit: 1 });
  assert.equal(paged.count, 1);
  assert.equal(paged.total, 2);
  assert.equal(paged.searchedNotes, 2);
  assert.equal(paged.allHitsRead, undefined);
});

test('alreadyRead and allHitsRead track exact revisions across search, read, followUps and updates', async t => {
  const { pctx, definitions } = await toolsEnv(t, { userMemory: 'project' });
  const exec = { agent: { id: 'reader' }, sessionId: 'reader' };
  const search = (query, extra = {}) => definitions.get('memory_search').execute({ query, ...extra }, exec);
  const read = file => definitions.get('memory_read').execute({ file }, exec);
  const update = args => definitions.get('memory_update').execute(args, exec);

  await pctx.store.writeRawEntry('project_ship.md', { type: 'project', name: 'Manifest', body: 'Shipment YY-36 uses locker TG-74.' });
  await pctx.store.writeRawEntry('project_bin.md', { type: 'project', name: 'Locker', body: 'TG-74 is in the Helicon building.' });

  const before = await search('YY-36');
  assert.equal(before.count, 1);
  assert.equal(before.total, 1);
  assert.equal(before.searchedNotes, 2);
  assert.equal(before.items[0].alreadyRead, undefined);
  assert.equal(before.items[0].followUps?.[0].file, 'project_bin.md');
  assert.equal(before.items[0].followUps?.[0].alreadyRead, undefined);
  assert.equal(before.allHitsRead, undefined);

  const firstRead = await read('project_ship.md');
  assert.equal(firstRead.alreadyRead, undefined);
  const repeatRead = await read('project_ship.md');
  assert.equal(repeatRead.alreadyRead, true);
  assert.equal(repeatRead.hash, firstRead.hash);

  // Hit is read, but followUp is still unread -> allHitsRead stays unset.
  const partial = await search('YY-36');
  assert.equal(partial.items[0].alreadyRead, true);
  assert.equal(partial.items[0].followUps?.[0].alreadyRead, undefined);
  assert.equal(partial.allHitsRead, undefined);

  // Reading the followUp completes coverage -> allHitsRead becomes true.
  await read('project_bin.md');
  const complete = await search('YY-36');
  assert.equal(complete.items[0].alreadyRead, true);
  assert.equal(complete.items[0].followUps?.[0].alreadyRead, true);
  assert.equal(complete.allHitsRead, true);

  // Self-updating in the same session keeps the new revision known (no redundant read-after-write).
  const edited = await update({
    file: 'project_ship.md',
    expectedHash: firstRead.hash,
    content: 'Shipment YY-36 now uses locker TG-74 after verification.',
  });
  assert.equal(edited.ok, true);
  assert.equal((await search('YY-36')).allHitsRead, true);

  // An external edit changes the revision -> alreadyRead & allHitsRead immediately clear.
  await pctx.store.writeRawEntry('project_ship.md', {
    type: 'project',
    name: 'Manifest',
    body: 'Shipment YY-36 moved to locker TG-74 after external update.',
  });
  const afterExternalEdit = await search('YY-36');
  assert.equal(afterExternalEdit.items[0].alreadyRead, undefined);
  assert.equal(afterExternalEdit.allHitsRead, undefined);
  const reread = await read('project_ship.md');
  assert.equal(reread.alreadyRead, undefined);
});

test('allHitsRead stays unset when limit truncates unread matches', async t => {
  const { pctx, definitions } = await toolsEnv(t, { userMemory: 'project' });
  const exec = { agent: { id: 'reader' }, sessionId: 'reader' };
  await pctx.store.writeRawEntry('project_one.md', { type: 'project', name: 'One', body: 'Quartz build step one.' });
  await pctx.store.writeRawEntry('project_two.md', { type: 'project', name: 'Two', body: 'Quartz build step two.' });

  const first = await definitions.get('memory_search').execute({ query: 'Quartz', limit: 1 }, exec);
  await definitions.get('memory_read').execute({ file: first.items[0].file }, exec);
  const second = await definitions.get('memory_search').execute({ query: 'Quartz', limit: 1 }, exec);
  assert.equal(second.count, 1);
  assert.equal(second.total, 2);
  assert.equal(second.items[0].alreadyRead, true);
  assert.equal(second.allHitsRead, undefined);
});

test('opening instructions clarify tool boundaries, overrides and alreadyRead without banned heuristics', () => {
  const prompt = memoryInstructions({ recallMode: 'agent' });
  assert.match(prompt, /not for repository source files/i);
  assert.match(prompt, /current-turn override does not need archive confirmation/i);
  assert.match(prompt, /alreadyRead\/allHitsRead/);
  assert.doesNotMatch(prompt, /stop searching|Skip external lookup|Use applicable facts directly|Name the fact and a source|another tool/i);
});

test('repeatedQuery flags identical unchanged note and history searches and resets when data changes', async t => {
  const { pctx, definitions, host, workspaceDir } = await toolsEnv(t, { userMemory: 'project' });
  const exec = { agent: { id: 'reader' }, sessionId: 'reader' };
  const search = (query, extra = {}) => definitions.get('memory_search').execute({ query, ...extra }, exec);

  // Repeated zero-hit note search.
  const miss1 = await search('nonexistent token');
  assert.equal(miss1.repeatedQuery, undefined);
  const miss2 = await search('nonexistent token');
  assert.equal(miss2.repeatedQuery, true);

  // Adding a matching note changes the result fingerprint -> repeatedQuery clears.
  await pctx.store.writeRawEntry('project_found.md', { type: 'project', name: 'Found', body: 'nonexistent token now present.' });
  const hit1 = await search('nonexistent token');
  assert.equal(hit1.count, 1);
  assert.equal(hit1.repeatedQuery, undefined);
  const hit2 = await search('nonexistent token');
  assert.equal(hit2.repeatedQuery, true);

  // Repeated history search also flags unchanged results.
  const events = [
    { type: 'tool/call', seq: 0, time: 1000, data: { name: 'shell', callId: 'c1', arguments: '{"command":"npm test"}' } },
    { type: 'tool/result', seq: 1, time: 1001, data: { message: { toolCallId: 'c1', content: 'PASS\n[exit code: 0]' } } },
  ];
  host.services.sessionQuery = {
    filterSessions: async () => [{ header: { id: 'past', cwd: workspaceDir, createdAt: 1000 } }],
    readSession: async () => ({ session: { id: 'past', cwd: workspaceDir }, events }),
  };
  const h1 = await search('npm test', { history: true });
  assert.equal(h1.repeatedQuery, undefined);
  const h2 = await search('npm test', { history: true });
  assert.equal(h2.repeatedQuery, true);
});

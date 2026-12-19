import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDriver, requestLimit, extended } from './model.mjs';
import { sandbox } from './archive.mjs';
import { materials } from './materials.mjs';

test('the permission boundary covers both write tools and a fresh follow-up', async t => {
  const env = await sandbox(materials('08', 'A'));
  t.after(() => env.close());
  assert.doesNotMatch(await env.openingFor(true, 'first', true), /Memory is read-only/);
  for (const id of ['fresh', 'reader']) {
    assert.match(await env.openingFor(true, id, false), /Memory is read-only/);
    const defs = env.reader(true, id);
    const write = async (name, args) => JSON.parse(await defs.find(d=>d.name===name).run(args));
    assert.equal((await write('memory_update', { file:'project_mail.md', delete:true })).error, 'learn-off');
    assert.equal((await write('memory_save', { name:'test', content:'do not save' })).error, 'learn-off');
    assert.ok((await write('memory_search', {query:'青禾'})).ok);
  }
  assert.deepEqual(await env.snapshot(),env.initial);
});

test('a missing or invalid trial budget cannot dispatch', () => {
  for (const arg of [undefined, true, '0', '-2', '2.5', '1e4', '9007199254740992']) {
    assert.throws(() => requestLimit(arg), /max-requests/);
  }
  assert.equal(requestLimit('2'), 2);
});

test('concurrent tasks, failed calls and reviewed runs share one request limit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-budget-'));
  const ledger = join(dir, 'attempts.ndjson');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(ledger, '');
  const apiKey = process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (apiKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = apiKey;
  });
  const http = t.mock.method(globalThis, 'fetch', async () => { throw Error('simulated network failure'); });
  process.env.DEEPSEEK_API_KEY = 'fake-offline-key';
  const run = (driver, key) => driver.model({}, key, 'synthetic', '', []);
  const first = makeDriver(dir, 3);
  await assert.rejects(run(first, 'first'), /simulated network failure/);
  assert.throws(() => makeDriver(dir, 3, 0), /ledger mismatch/);
  const second = makeDriver(dir, 3, first.tally.calls);
  const results = await Promise.allSettled(Array.from({length: 8}, (_, i) => run(second, 'reviewed-' + i)));
  assert.equal(results.filter(r => r.reason?.message.includes('budget exhausted')).length, 6);
  assert.equal(second.exhausted(), true);
  assert.equal(http.mock.callCount(), 3);
  assert.equal(readFileSync(ledger, 'utf8').trim().split('\n').length, 3);
  assert.throws(() => makeDriver(dir, 3, 3), /budget exhausted/);
});

test('extended trajectories can finish beyond the old request, tool and output cutoffs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-extended-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'attempts.ndjson'), '');
  const old = process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (old === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = old;
  });
  let n = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    const next = ++n < 12;
    const tool_calls = Array.from({length:4}, (_,i) => ({ id: String(i), function: {name:'read', arguments:'{}'} }));
    return { ok:true, status:200, json: async () => ({
      usage:{prompt_tokens:900000,completion_tokens:4000},
      choices:[{finish_reason:next?'tool_calls':'stop',message:next ? {tool_calls} : {content:'done'}}],
    }) };
  });
  process.env.DEEPSEEK_API_KEY = 'fake-offline-key';
  const trace = {};
  await makeDriver(dir, 12, 0, extended).model(trace, 'sample', 'prompt', '', [{name:'read',run:async ()=>'item'}]);
  assert.equal(trace.answer,'done');
  assert.equal(trace.steps.length,12);
});

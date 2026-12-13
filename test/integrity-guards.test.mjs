
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { toolsEnv } from './v10-helpers.mjs';
import { readMetrics, recordRead } from '../src/metrics.js';
import { writeJsonAtomic } from '../src/atomic-file.js';
import { withFileLock } from '../src/lock.js';
import { untilAborted } from '../src/async-io.js';
import { currentBody } from '../src/memory-body.js';
import { normalizeUse } from '../src/memory-applicability.js';
import { singleUseOnly } from '../src/citation.js';
import { extractValueTokens } from '../src/claim-support.js';
import { buildInjectionText } from '../src/opening.js';

function busy(t, op, target, code) {
  const real = fs[op];
  let hits = 0;
  t.mock.method(fs, op, async (file, ...args) => {
    if (file === target && !hits++) throw Object.assign(new Error(code), { code });
    return real(file, ...args);
  });
  return () => hits;
}

test('busy note and metrics reads preserve the entry and counts', async t => {
  const { pctx: { store, paths } } = await toolsEnv(t);
  const file = 'project_busy.md';
  await store.writeRawEntry(file, { type: 'project', body: 'Hello world' });
  const target = path.join(paths.memoryDir, file);
  const read = busy(t, 'readFile', target, 'EBUSY');
  const stat = busy(t, 'lstat', target, 'EACCES');
  assert.ok((await store.listEntries()).some(x => x.file === file));
  assert.ok(stat() >= 2);
  assert.match((await store.readEntry(file)).body, /Hello/);
  assert.ok(read() >= 2);
  await recordRead(paths, file);
  const metrics = busy(t, 'readFile', paths.metricsFile, 'EPERM');
  assert.equal((await readMetrics(paths)).entries[file].reads, 1);
  assert.equal(metrics(), 2);
});

test('JSON sync precedes rename and busy unlink retries', async t => {
  const { workspaceDir } = await toolsEnv(t);
  const file = path.join(workspaceDir, 'counts.json');
  const real = fs.open;
  let synced = false;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await real(...args);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { await sync(); synced = true; };
    return handle;
  });
  await writeJsonAtomic(file, { n: 1 });
  assert.ok(synced);
  const lock = file + '.lock';
  const unlink = busy(t, 'unlink', lock, 'EBUSY');
  await withFileLock(lock, async () => {}, { strict: true });
  assert.equal(unlink(), 2);
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('a pre-aborted wait rejects even if the operation is ready, and observes late failures', async () => {
  const signal = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(untilAborted(Promise.resolve(42), signal), /cancelled/);
  await assert.rejects(untilAborted(new Promise((_, reject) => setImmediate(reject, Error('late'))), signal), /cancelled/);
  await new Promise(resolve => setImmediate(resolve));
});

test('metadata finds trailing applicability beyond a multi-byte head', async t => {
  const { pctx: { store } } = await toolsEnv(t);
  await store.writeRawEntry('project_large.md', { type: 'project', body: '茶'.repeat(3100) + '\nApplies when: staging' });
  assert.equal((await store.listEntries()).find(x => x.file === 'project_large.md').appliesWhen, 'staging');
});

test('bilingual history and scope retain unrelated statements and negations', () => {
  for (const header of ['History','历史','历史记录']) assert.equal(currentBody('A\n## ' + header + '\nB'), 'A');
  for (const sample of ['Just for this request, use indigo.', '仅限此次任务使用靛蓝。']) assert.equal(singleUseOnly(sample), true, sample);
  for (const sample of ['Not just for this request, use it permanently.', '不只本单生效', '仅本单位执行', 'This is not only for this run.']) assert.equal(singleUseOnly(sample), false, sample);
  assert.deepEqual(extractValueTokens('See section 2.4, count 17.'), ['17']);
  assert.deepEqual(extractValueTokens('见第 4 节点，阈值 12。'), ['4','12']);
  assert.throws(() => normalizeUse({ run: ['May read atlas'], lookup: ['Check atlas for missing entries'] }), /lookup/);
  assert.throws(() => normalizeUse({ run: ['可查 atlas'], lookup: ['查 atlas 获取缺失项'] }), /lookup/);
  assert.deepEqual(normalizeUse({ run: ['atlas send'], lookup: ['Check atlas for missing entries'] }).run, ['atlas send']);
});

test('explicit one-off writes cannot change durable notes, with or without a quote', async t => {
  const { definitions, pctx } = await toolsEnv(t);
  const exec = { sessionId: 's1', agent: { id: 's1' } };
  const input = { type: 'project', name: 'oneoff', duration: 'once', content: 'Use purple.' };
  const save = definitions.get('memory_save');
  const update = definitions.get('memory_update');
  assert.equal((await save.execute(input, exec)).error, 'SINGLE_USE');
  const file = 'project_runbook.md';
  await pctx.store.writeRawEntry(file, { type: 'project', body: 'Use green.', use: { kind: 'procedure' } });
  await definitions.get('memory_read').execute({ file }, exec);
  assert.equal((await update.execute({ file, duration: 'once', content: 'Use purple.', why: 'Requested' }, exec)).error, 'SINGLE_USE');
  assert.equal((await pctx.store.readEntry(file)).body, 'Use green.');
  for (const tool of [save, update]) assert.deepEqual(tool.parameters.properties.duration.enum, ['lasting','once','historical']);
});

test('opening clarifies direct use and action notation within the tool budget', async t => {
  const { definitions } = await toolsEnv(t);
  const text = buildInjectionText({ recallMode: 'agent', pins: [{ file: 'a.md', fact: 'Use green.' }] });
  assert.match(text, /use pinned facts directly/i);
  assert.match(text, /skip external lookup/i);
  assert.match(text, /skip external lookup[^.]*usable (?:notes|memory)/i);
  assert.match(definitions.get('memory_save').parameters.properties.use.description, /<tool> <action>/);
});

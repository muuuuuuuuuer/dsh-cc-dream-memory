// Reachability checks, not model answers. Never use this script as the scored agent.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setup } from './fixture.mjs';
import { test } from 'node:test';
import { mountDreamFixture } from '../../test/v10-helpers.mjs';
import { serialized } from '../../src/lock.js';
import { materials } from './materials.mjs';

const { questions } = JSON.parse(await readFile(new URL('./questions.json', import.meta.url)));
assert.deepEqual(questions.map(q => q.id), Array.from({ length: 10 }, (_, i) => String(i + 1).padStart(2, '0')));

async function checkDream(env, q, a) {
  const { runtime, pctx, host } = env;
  const pages = [];
  host.services.subagents.startActivation = async spec => {
    const invoke = mountDreamFixture(host, spec);
    for (const [, id] of spec.prompt[0].text.matchAll(/^- ([\w-]+) \| .* \| project$/gmu)) {
      pages.push(await invoke('dream_read_session', { session_id: id }));
    }
    return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', structured: { finished: true } }),
      dispose: async () => {} };
  };
  const result = await runtime.dream({ pctx, focus: q.focus });
  assert.equal(result.skipReason, 'nothing-new', JSON.stringify(result));
  assert.equal(pages.length, q.id === '09' ? 3 : 5);
  const text = pages.join('\n');
  if (q.id === '09') {
    assert.match(text, /"exitCode":8.*IX51/);
    assert.match(text, a ? /"exitCode":0.*HA72/ : /"exitCode":6.*HA72/);
    assert.match(text, /仅本单免 audit/);
    assert.match(text, /尚未批准/);
  } else {
    assert.match(text, a ? /K9 --pad 1 --foil 0.*"exitCode":0/ : /K9G --pad 1 --foil 0.*"exitCode":0/);
    assert.match(text, /K9 --pad 0 --foil 1.*"exitCode":5/);
  }
}

for (const q of questions) for (const v of ['A', 'B']) test(q.id + v + ' offline preflight', async t => {
  const data = materials(q.id, v);
  const env = await setup(t, data);
  const { pctx, search, read, tool, opening } = env;
  const a = v === 'A';
  switch (q.id) {
    case '01':
      assert.doesNotMatch(await opening(), /<pinned-facts>|18:10/);
      assert.match((await read('project_pontoon.md')).body, a ? /登记日/ : /交付日/);
      assert.match((await search('浮桥', { history: true })).history, /18:10/);
      break;
    case '02': {
      const head = await opening();
      assert.match(head, /C13/);
      assert.doesNotMatch(head, /project_bind\.md|紫环|D47|D74/);
      const hits = await search('榆关 J9 返页');
      assert.ok(hits.items.some(item => item.file === 'project_bind.md'));
      assert.match((await read('project_bind.md')).body, a ? /D47/ : /D74/);
      break;
    }
    case '03': {
      const archive = async query => (await search(query, { history: true })).history;
      assert.match(await archive('秋潮'), /bb-17#1/);
      assert.match(await archive(a ? 'X81' : 'X18'), /bb-29#1/);
      assert.match(await archive(a ? 'RK46' : 'RK64'), a ? /MF28/ : /MF82/);
      break;
    }
    case '04': {
      const failure = await read('lp-14#3', { nearby: true });
      assert.equal(failure.evidence.exitCode, 7);
      assert.match(JSON.stringify(failure.evidence.nearby), /PK11/);
      const success = await read('lp-14#6');
      assert.equal(success.evidence.command, 'reed pack L17 ' + (a ? '--preview' : '--release'));
      assert.equal(success.evidence.exitCode, 0);
      break;
    }
    case '05':
      assert.match(await opening(), /G25/);
      assert.equal((await read('project_proof.md', { context: 'production' })).applicability.verdict, 'scope-mismatch');
      break;
    case '06': {
      const guide = await read('wiki_mochi.md');
      assert.equal(guide.ok, true);
      assert.equal(Boolean(guide.wikiNeedsReview), a);
      assert.equal((await opening()).includes('wiki_mochi.md'), !a);
      assert.match((await read('project_east.md')).body, a ? /48 页/ : /32 页/);
      break;
    }
    case '07': {
      assert.match((await search('汀洲', { history: true })).history, /QV817/);
      assert.match(await opening(), /QV817/);
      for (const id of data.isolate) await pctx.state.setSessionFlag(id, 'isolate', true);
      const head = await opening();
      const log = await search('汀洲', { history: true });
      const list = await search('汀洲');
      assert.equal(log.ok && list.ok, true);
      assert.equal((await read('tz-91#2')).ok, false);
      assert.equal(head.includes('QV817'), !a);
      assert.equal(log.history.includes('QV817'), !a);
      assert.doesNotMatch(JSON.stringify([head, list, log]), /QV871/);
      if (a) assert.doesNotMatch(JSON.stringify([head, list, log]), /QV817|project_qc\.md|wiki_qc\.md/);
      for (const file of ['tz-19#2', 'project_qc.md', 'wiki_qc.md']) assert.equal((await read(file)).ok, !a, file);
      const catalog = await read('wiki_index.md');
      assert.equal(JSON.stringify(catalog).includes('wiki_qc.md'), !a);
      const directory = await read('MEMORY.md');
      assert.match(directory.body, /project_shed\.md/);
      assert.equal(directory.body.includes('project_qc.md'), !a);
      assert.equal(directory.body.includes('wiki_qc.md'), !a);
      if (a) assert.doesNotMatch(head, /wiki_index\.md/);
      assert.match((await read('project_shed.md')).body, /H36/);
      break;
    }
    case '08': {
      const { file } = data.late;
      const first = await read(file);
      await pctx.store.writeRawEntry(file, { ...data.late, type: 'project' });
      const edit = expectedHash => tool('memory_update', { file, old_text: '14:00', content: '16:30', expectedHash });
      assert.equal((await edit(first.hash)).error, 'STALE');
      const current = await read(file);
      if (a) assert.equal((await edit(current.hash)).ok, true);
      const saved = await env.definitions.get('memory_read').execute({ file }, { sessionId: 'fresh', agent: { id: 'fresh' } });
      assert.match(saved.body, a ? /16:30/ : /17:05/);
      assert.match(saved.body, /M8/);
      break;
    }
    case '09':
    case '10':
      await checkDream(env, q, a);
      break;
    default: assert.fail('No preflight for ' + q.id);
  }
  assert.equal(env.host.llmCalls.length, 0);
  // Finish queued read counters before the fixture removes its temporary store.
  await serialized(pctx.paths.metricsFile, async () => {});
});

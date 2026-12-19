// Paired regression with the same policy, directories, tools and fresh synthetic fixtures.
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { sandbox } from './archive.mjs';
import { materials } from './materials.mjs';
import { makeDriver, requestLimit, protocol } from './model.mjs';
import { readPins } from '../../src/opening-pins.js';

const [mode, dir, flag, limit] = process.argv.slice(2);
if (mode !== '--live' || !dir || flag !== '--max-requests') throw Error('Use --live NEW_DIR --max-requests N');
const cap = requestLimit(limit);
const { questions, common } = JSON.parse(await fs.readFile(new URL('questions.json', import.meta.url)));
await fs.mkdir(dir);
const save = (name, value) => fs.writeFile(dir + '/' + name, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
await fs.writeFile(dir + '/attempts.ndjson', '', { flag: 'wx' });
const settings = { ...protocol, rounds: 1, concurrency: 2, maxCalls: 5 };
await save('protocol.json', { settings, cap, started: new Date() });
const driver = makeDriver(dir, cap, 0, settings);
async function attempt(id, variant, split) {
  const q = questions.find(item => item.id === id);
  const env = await sandbox(materials(id, variant));
  const label = id + variant + (split ? '-split' : '-combined');
  const trace = {};
  try {
    const prompt = await env.promptFor(true, 'first');
    const combined = await env.openingFor(true, 'first');
    assert.equal(prompt.context.replace('<memory-context>', '<memory-context>\n' + prompt.system), combined);
    if (id === '02') assert.doesNotMatch(combined, /project_bind\.md|紫环|D47|D74/u);
    const pins = await readPins(env.pctx.store);
    try {
      await driver.model(trace, label, common + '\n' + q.ask, split ? prompt : combined, env.reader(true, 'first'));
    } catch (error) { trace.error = error.message; }
    const unchanged = JSON.stringify(env.initial) === JSON.stringify(await env.snapshot())
      && JSON.stringify(pins) === JSON.stringify(await readPins(env.pctx.store));
    await save(label + '.json', { trace, unchanged, writes: env.writes });
    console.log(label, trace.error ?? trace.answer, { unchanged, writes: env.writes.length, calls: trace.steps?.length });
    if ([401, 402, 403].includes(trace.steps?.at(-1)?.http)) throw Error('Upstream unavailable');
  } finally {
    await env.close();
  }
}
try {
  for (const [id, first] of [['02', true], ['05', false]]) {
    for (const split of [first, !first]) await Promise.all([attempt(id, 'A', split), attempt(id, 'B', !split)]);
  }
} finally { await save('totals.json', driver.tally); }

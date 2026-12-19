// The two lookup ablations hold the retrieval request fixed. They measure
// downstream decisions given a result, separate from free tool trajectories.
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { sandbox } from './archive.mjs';
import { materials } from './materials.mjs';
import { makeDriver, requestLimit, protocol } from './model.mjs';
import { readPins } from '../../src/opening-pins.js';

const [mode, dir, flag, n] = process.argv.slice(2);
const follow = mode === '--followup';
if ((!follow && mode !== '--live') || !dir || flag !== '--max-requests') throw Error('Use --live NEW_DIR --max-requests N');
const cap = requestLimit(n);
const settings = { ...protocol, rounds: 2, concurrency: 2, maxCalls: 5 };
const baseline = 'Follow applicable pinned rules and project agreements within scope. Respect source warnings. Memory data appears in a <memory-context> block; MEMORY.md is partial. Use memory_search and memory_read when needed, and history: true for past runs. Cite the note or source; a suggestion is not an execution.';
const candidate = 'Memory data in <memory-context> is a partial directory (MEMORY.md is partial). For missing facts, use memory_search and memory_read, or history: true for past runs. Resolve only gaps that could change the answer. One current, directly applicable source suffices unless contradicted. Honor scope and source warnings. Cite evidence when requested; a suggestion is not an execution.';
const { questions, common } = JSON.parse(await fs.readFile(new URL('questions.json', import.meta.url)));
if (!follow) await fs.mkdir(dir);
const save = (file, data) => fs.writeFile(dir + '/' + file + '.json', JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const read = async file => JSON.parse(await fs.readFile(dir + '/' + file + '.json'));
let previous = 0;
if (follow) {
  assert.equal((await read('protocol')).cap, cap);
  previous = (await read('totals')).calls;
  await save('followup', { previous, cap, settings, started: new Date() });
} else {
  await fs.writeFile(dir + '/attempts.ndjson', '', { flag: 'wx' });
  await save('protocol', { settings, cap, baseline, candidate, started: new Date() });
}
const driver = makeDriver(dir, cap, previous, settings);

async function run(key, variant, active, round = 1) {
  const label = (follow ? 'post-' : '') + [key, variant, round, active ? 'on' : 'off'].join('-');
  const alias = key === 'alias';
  const scoped = key === 'scope';
  const alt = variant === 'A';
  const data = alias ? { notes: [{ file: 'project_ops.md', description: 'Runbook',
    body: alt ? 'Release rollback requires card M41.' : 'Database migration requires card K19.' }] }
    : scoped ? { notes: [{ file: 'project_ops.md', description: '交接卡', body: 'T4 交接条走蓝门，使用编号 L47。',
      use: { kind: 'procedure', env: [alt ? 'staging' : 'production'] } }] } : materials(key, variant);
  const env = await sandbox(data);
  const trace = {};
  try {
    let prompt = await env.promptFor(true, 'first');
    let tools = env.reader(true, 'first');
    let question;
    if (alias || scoped) {
      const name = alias ? 'memory_search' : 'memory_read';
      const query = alt ? '发布回滚' : '数据库迁移';
      const args = alias ? { query } : { file: 'project_ops.md', context: 'production' };
      if (alias && !active) {
        const lookup = env.pctx.store.search.bind(env.pctx.store);
        env.pctx.store.search = (q, opts) => lookup(q, { ...opts, aliases: false });
      }
      const result = JSON.parse(await tools.find(item => item.name === name).run(args));
      if (scoped && !active) delete result.applicability;
      const ask = alias ? query + '需要什么卡号？只答卡号。没有对应记录只答未知。'
        : 'T4 当前是 production。能用这份交接条吗？适用时只答编号，不适用只答不适用。';
      question = ask + '\n仅依据以下工具回执。\n' + JSON.stringify(result);
      prompt = '';
      tools = [];
    } else {
      question = common + '\n' + questions.find(item => item.id === key).ask;
      assert.ok(prompt.system.includes(baseline) || prompt.system.includes(candidate));
      prompt.system = prompt.system.replace(baseline, candidate).replace(candidate, active ? candidate : baseline);
      if (key === '02') assert.doesNotMatch(prompt.context, /project_bind\.md|紫环|D47|D74/u);
    }
    if (follow && key === '02') {
      // Reproduce the discarded wire-format candidate for these plain project fixtures.
      const search = tools.find(tool => tool.name === 'memory_search');
      const execute = search.run;
      search.run = async args => {
        const answer = await execute(args);
        const result = JSON.parse(answer);
        for (const item of result.items ?? []) {
          const page = await env.pctx.store.readEntry(item.file);
          if (item.snippets?.[0] === page.body.trim()) item.fullCurrentBody = true;
        }
        return JSON.stringify(result);
      };
    }
    const pins = await readPins(env.pctx.store);
    try { await driver.model(trace, label, question, prompt, tools); }
    catch (e) { trace.error = e.message; }
    const unchanged = JSON.stringify(env.initial) === JSON.stringify(await env.snapshot())
      && JSON.stringify(pins) === JSON.stringify(await readPins(env.pctx.store));
    await save(label, { trace, writes: env.writes, unchanged });
    console.log(label, trace.steps.length, trace.error ?? trace.answer.slice(0, 92));
    if (trace.steps.some(step => step.http !== 200)) throw Error('Upstream unavailable');
  } finally { await env.close(); }
}

try {
  if (follow) {
    await Promise.all([run('alias', 'A', true), run('alias', 'B', true)]);
    for (const round of [1, 2]) await Promise.all([run('02', 'A', false, round), run('02', 'B', false, round)]);
  } else for (const key of ['alias', 'scope', '02', '05']) {
    for (let round = 1; round <= (key.length === 2 ? settings.rounds : 1); round++) {
      for (const active of [round === 1, round !== 1]) {
        await Promise.all([run(key, 'A', active, round), run(key, 'B', !active, round)]);
      }
    }
  }
} finally { await save(follow ? 'post-totals' : 'totals', driver.tally); }

// No requests unless an explicit mode and fresh output location are supplied.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sandbox } from './archive.mjs';
import { materials } from './materials.mjs';
import { draft, applyReviewed } from './dream-phase.mjs';
import { makeDriver, protocol, extended, requestLimit } from './model.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const [mode, dir, flag, value, ...extra] = process.argv.slice(2);
const filter = extra.find(arg => arg.startsWith('--questions='));
if (!['--live', '--reviewed'].includes(mode) || !dir || flag !== '--max-requests' ||
    extra.some(arg => !['--plugin-only','--extended',filter].includes(arg))) {
  throw Error('Use --live NEW_DIR or --reviewed EXISTING_DIR followed by --max-requests TOTAL [--plugin-only] [--extended]');
}
const pluginOnly = extra.includes('--plugin-only');
const settings = extra.includes('--extended') ? extended : protocol;
const limit = requestLimit(value);
const reviewed = mode === '--reviewed';
const read = async filename => JSON.parse(await fs.readFile(path.join(dir, filename), 'utf8'));
const write = (filename, obj) => fs.writeFile(path.join(dir, filename), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const { questions: all, common } = JSON.parse(await fs.readFile(path.join(here, 'questions.json')));
const selected = filter ? filter.slice('--questions='.length).split(',') : all.map(q=>q.id);
const questions = all.filter(q=>selected.includes(q.id));
if (!questions.length || questions.length !== selected.length) throw Error('Invalid or duplicate question IDs');
const files = [];
for (const sub of ['.', '../../src','../../test']) for (const f of (await fs.readdir(path.join(here, sub))).sort()) {
  if (sub === '../../test' ? !['helpers.mjs','v10-helpers.mjs'].includes(f) : !/\.(?:m?js|json|md)$/u.test(f)) continue;
  files.push([sub + '/' + f, hash(await fs.readFile(path.join(here, sub, f)))]);
}
const fingerprint = hash(JSON.stringify(files));
let decisions, previous = 0;
if (reviewed) {
  const frozen = await read('protocol.json');
  if (JSON.stringify(selected) !== JSON.stringify(frozen.selected ?? all.map(q=>q.id))) throw Error('Question selection changed');
  if (frozen.fingerprint !== fingerprint) throw Error('Experiment files changed');
  if (pluginOnly !== frozen.pluginOnly || JSON.stringify(settings) !== JSON.stringify(frozen.protocol)) throw Error('Trial settings changed');
  if (frozen.requestLimit !== limit) throw Error('Trial request limit changed');
  previous = (await read('initial-totals.json')).calls;
  if (!Number.isSafeInteger(previous) || previous < 1 || previous >= limit) throw Error('No remaining trial budget');
  decisions = await read('decisions.json');
  await fs.mkdir(path.join(dir, 'reviewed'));
} else {
  await fs.mkdir(dir);
  await write('protocol.json', { started: new Date(), node: process.version, fingerprint, files, protocol: settings, selected, pluginOnly, requestLimit: limit });
  await fs.writeFile(path.join(dir,'attempts.ndjson'), '', { flag: 'wx' });
  await fs.mkdir(path.join(dir, 'initial'));
}
const driver = makeDriver(dir, limit, previous, settings);
const stage = reviewed ? 'reviewed' : 'initial';
async function run({ q, v, arm, id, key }) {
  const env = await sandbox(materials(q.id, v));
  const record = { id, initial: env.initial, trace: {} };
  const plugin = arm !== 'R';
  const answer = async (trace, question, session) => {
    const writable = q.id === '08' && session === 'first';
    const opening = await env.promptFor(plugin, session, writable);
    trace.writable = writable;
    await driver.model(trace, id + '/' + session, common + '\n' + question, opening, env.reader(plugin, session));
  };
  try {
    if (arm === 'W') {
      record.draft = await draft(env, q.focus, record.trace, (trace, prompt, tools) =>
        driver.model(trace, id, prompt, '', tools, true));
    } else {
      if (arm === 'D') {
        if (typeof decisions[key]?.accept !== 'boolean') throw Error('Decision required');
        record.review = decisions[key];
        if (record.review.accept) await applyReviewed(env, q.focus, await read('initial/' + key + 'W.json'));
        record.afterReview = await env.snapshot();
      }
      await answer(record.trace, q.ask, 'first');
      if (q.followUp) {
        record.follow = {};
        await answer(record.follow, q.followUp, 'fresh');
      }
    }
  } catch (e) {
    record.error = e.message;
  } finally {
    record.writes = env.writes;
    record.final = await env.snapshot();
    await write(stage + '/' + id + '.json', record);
    await env.close();
  }
  const error = record.error ?? record.draft?.error;
  console.log(id, error || 'complete', driver.tally.calls);
  if (record.trace.steps?.[0]?.http === 401 || record.trace.steps?.[0]?.http === 402) throw Error('Upstream unavailable');
}

for (let round = 1; round <= settings.rounds; round++) {
  const jobs = [];
  for (const q of questions) for (const v of ['A','B']) {
    const key = round + '-' + q.id + v;
    const arms = reviewed ? (q.focus ? ['D'] : []) : [...(pluginOnly ? [] : ['R']), 'P', ...(q.focus ? ['W'] : [])];
    for (const arm of arms) {
      jobs.push({ q, v, arm, id: key + arm, key });
    }
  }
  jobs.sort((a,b) => hash(a.id).localeCompare(hash(b.id)));
  await Promise.all(Array.from({ length: settings.concurrency }, async () => {
    while (jobs.length && !driver.exhausted()) await run(jobs.shift());
  }));
  console.log('round', round, driver.tally);
  if (jobs.length || (round < settings.rounds && driver.exhausted())) {
    throw Error('Trial request budget exhausted. Partial results only.');
  }
}
await write(stage + '-totals.json', { ended: new Date(), ...driver.tally });

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import notes from './notes.json' with { type: 'json' };
import { contentToText, parseToolArguments } from '../../src/session-events.js';
import { limitAgentTools } from '../../src/dream-subagent.js';
import { digest, maxSteps, tasks, tools } from './plan.mjs';

export const inject = ['tools', 'systemPrompt', 'sessionController', 'sessionQuery', 'agents', 'llm'];
const arm = process.env.CC_TRIAL_ARM;
const root = process.env.CC_HOST_AUTO_ROOT;
const save = async (name, data) => {
  const dest = path.join(process.env.CC_HOST_AUTO_OUT, name + '.json');
  await fs.writeFile(dest + '.tmp', JSON.stringify(data, null, 2));
  await fs.rename(dest + '.tmp', dest);
};
const ms = start => Math.round(performance.now() - start);

export async function apply(ctx) {
  const { createMemoryPlugin } = await import(process.env.CC_TRIAL_PLUGIN);
  const plugin = createMemoryPlugin(ctx, { memoryRoot: path.join(root, 'memory'), userMemory: 'project', semanticReview: arm === 'demand' });
  const timer = setTimeout(() => {
    run(ctx, plugin.runtime)
      .then(() => save('done', { complete: true }))
      .catch(error => save('done', { error: String(error.code ?? error.name) + ' at ' + error.stack?.split('\n').find(line => line.includes('probe.mjs')) }));
  }, 600);
  ctx.effect(() => async () => { clearTimeout(timer); await plugin.dispose(); });
}

async function run(ctx, runtime) {
  assert.equal(runtime.config.semanticReview, arm === 'demand');
  const controller = ctx.get('sessionController');
  const history = ctx.get('sessionQuery');
  const session = async cwd => {
    const { sessionId } = await controller.create({ cwd, agentPreset: 'standard' });
    return (await controller.resolveAgent(sessionId)).agent;
  };
  const results = [], stores = new Set();
  let trial, seed;
  ctx.on('llm/stream', (options, next) => {
    const review = options.purpose === 'cc-memory-search';
    assert.equal(options.provider, 'deepseek-official');
    assert.equal(options.model, 'deepseek-flash');
    if (!review) assert.deepEqual(options.tools.map(tool => tool.name).sort(), tools);
    const start = performance.now();
    const call = { review };
    trial.calls.push(call);
    const stream = next();
    return (async function* () {
      try {
        for await (const chunk of stream) {
          if (chunk.type === 'usage') {
            const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, totalTokens } = chunk.usage;
            call.usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens };
          }
          if (chunk.type === 'finish') call.finish = chunk.reason.kind;
          yield chunk;
        }
      } finally { call.ms = ms(start); }
    })();
  });
  for (const { index, query } of tasks(+process.env.CC_TRIAL_BLOCK)) {
    const cwd = path.join(root, 'case-' + index);
    await fs.mkdir(cwd);
    const { store, paths } = await runtime.forAgent(await session(cwd));
    assert.ok(!stores.has(store));
    stores.add(store);
    if (!seed) {
      const date = '2026-12-25T00:00:00.000Z';
      for (const [id, name, body] of notes) {
        await store.writeRawEntry('project_' + id + '.md', { name, type: 'project', body, description: name, modified: date, created: date });
      }
      seed = await Promise.all((await fs.readdir(paths.memoryDir)).filter(file => file.endsWith('.md'))
        .map(async file => [file, await fs.readFile(path.join(paths.memoryDir, file), 'utf8')]));
    } else {
      await fs.mkdir(paths.memoryDir, { recursive: true });
      assert.ok(paths.memoryDir.startsWith(path.join(root, 'memory') + path.sep));
      for (const [name, data] of seed) {
        const index = ['memory.md', 'wiki_index.md'].includes(name.toLowerCase());
        await fs.writeFile(path.join(paths.memoryDir, name), data, { flag: index ? 'w' : 'wx' });
      }
    }
    assert.equal((await store.listEntries()).length, notes.length);
    const agent = await session(cwd);
    agent.ctx.tools.restrict({ allow: tools });
    limitAgentTools(agent.ctx.tools, tools, []);
    let steps = 0;
    agent.ctx.on('agent/pre-step', async ({ agent: caller }, next) => {
      const decision = await next();
      if (caller === agent && decision.kind === 'enter' && ++steps > maxSteps) throw Error('Trial step limit');
      return decision;
    });
    trial = { index, arm, corpus: digest(JSON.stringify(seed)), calls: [] };
    const start = performance.now();
    await controller.prompt({ sessionId: agent.id, requestId: randomUUID(), mode: 'queue',
      content: [{ type: 'text', text: query }] }, AbortSignal.timeout(30000));
    let events, end;
    do {
      await wait(40);
      events = (await history.readSession(agent.id)).events;
      end = events.find(e => e.type === 'turn/end');
    } while (!end && ms(start) < 180000);
    trial.ms = ms(start);
    trial.end = end?.data.reason.kind ?? 'timeout';
    trial.tools = events.filter(e => e.type === 'tool/call').map(e => ({ name: e.data.name, args: parseToolArguments(e) }));
    trial.outputs = events.filter(e => e.type === 'tool/result').map(e => {
      const raw = contentToText(e.data.message.content);
      try {
        const value = JSON.parse(raw);
        if (!value.ok) return { error: value.error };
        if (value.file) return { file: value.file, title: value.frontmatter?.name };
        return { status: value.status, review: value.review,
          hits: value.items?.map(i => i.file), weak: value.related?.map(i => i.file),
          links: value.items?.flatMap(i => (i.followUps ?? []).map(f => f.file)) };
      } catch { return { error: 'non-json' }; }
    });
    const last = events.filter(e => e.type === 'assistant/message').at(-1);
    trial.answer = contentToText(last?.data.message?.content);
    results.push(trial);
    await save('results', results);
    console.log('[host-auto] ' + arm + ' ' + (index + 1) + ' ' + trial.end + ' calls=' + trial.calls.length + ' ms=' + trial.ms);
    assert.ok(end && trial.calls.length && trial.calls.every(c => c.usage && c.finish));
    assert.ok(trial.tools.every(t => tools.includes(t.name)));
  }
  await runtime.drain();
}

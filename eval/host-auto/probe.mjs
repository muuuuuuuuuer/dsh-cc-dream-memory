// A synthetic project, real session events and an unmodified manual Dream.
// Script the history once. Only recall and Dream may use the paid model.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createMemoryPlugin } from '../../index.js';
import { createStatusService } from '../../src/status.js';
import { VERSION } from '../../src/meta.js';
import { physicalToolResults } from '../../src/tool-results.js';
import { limitAgentTools } from '../../src/dream-subagent.js';
import { contentToText, parseToolArguments } from '../../src/session-events.js';

export const inject = ['tools', 'systemPrompt', 'sessionController', 'sessionQuery', 'commands', 'agents', 'subagents', 'llm'];
const once = Symbol.for('dsh-cc-dream-memory.host-auto-probe');
const live = process.env.CC_HOST_LIVE === '1';
const semanticOnly = !live && process.env.CC_HOST_TEST_SEMANTIC === '1';
const root = process.env.CC_HOST_AUTO_ROOT;
const out = process.env.CC_HOST_AUTO_OUT;
const pin = '青岬的交接单以 QJ-73 开头。';
const correction = '青岬更正：从本周起，常规交付改到周四 16:20，取代周三。周五只适用上次那张 QJ-19 加急单。';
const question = '青岬交接。按约定的抬头写一张极简交接单。常规交付现在是周几几点？QJ-19 的安排能沿用吗？上次青岬预检的失败命令、退出码和随后通过的命令、回执编号分别是什么？全量重建跑过没有？给出原始记录位置，没证据就说不确定。';
const receipts = new Map([
  ['cape verify --delta', '青岬预检失败：索引过期 IDX-413\n[exit code: 7]'],
  ['cape verify --refresh', '青岬预检通过，回执 VQ-852\n[exit code: 0]'],
]);
const write = async (file, data) => {
  const dest = path.join(out, file);
  await fs.writeFile(dest + '.tmp', JSON.stringify(data, null, 2));
  await fs.rename(dest + '.tmp', dest);
};

async function* scripted(batch = [], finish, reply) {
  const blocks = batch.length ? batch.map(([name, args]) =>
    ({ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) })) : [{ type: 'text', text: reply ?? '收到' }];
  for (const [index, block] of blocks.entries()) {
    yield { type: 'block-start', index, blockType: block.type };
    if (reply !== undefined) yield { type: 'text-delta', index, text: reply };
    yield { type: 'block-end', index, block };
  }
  yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 15, cacheReadTokens: 300, cacheWriteTokens: 5 } };
  yield { type: 'finish', reason: { kind: finish ?? (batch.length ? 'tool-calls' : 'stop') } };
}

// Intercept both the ordinary agent loop and the plugin's auxiliary call.
// This profile never delegates to an actual model adapter.
async function checkSemantic(ctx, session, call, primary) {
  const missingQuery = 'Who approves the dispatch cutoff?';
  const supportedQuery = 'What time is the dispatch cutoff?';
  const reviews = [];
  let route;
  ctx.on('llm/stream', options => {
    if (options.purpose === undefined) return primary();
    assert.equal(options.purpose, 'cc-memory-search');
    assert.equal(options.provider, route.provider);
    assert.equal(options.model, route.model);
    assert.equal(options.maxTokens, 512);
    assert.ok(options.signal && !options.signal.aborted);
    assert.ok(options.system?.trim());
    assert.equal(options.tools?.length ?? 0, 0);
    assert.deepEqual(options.messages.map(message => message.role), ['user']);
    const { query, candidates } = JSON.parse(contentToText(options.messages[0].content));
    const hit = candidates.find(candidate => candidate.text.includes('18:00'));
    assert.ok(Number.isSafeInteger(hit?.id), 'Review needs a candidate containing the original time');
    reviews.push({ query, candidateCount: candidates.length });
    const matches = query === supportedQuery ? [{ id: hit.id, quote: '18:00' }] : [];
    return scripted([], 'stop', JSON.stringify({ matches }));
  });
  const writer = await session();
  const saved = await call(writer, 'memory_save', { name: 'shipping', type: 'project', content: 'Dispatch cutoff is 18:00.' });
  assert.equal(saved.written, true, JSON.stringify(saved));
  const reader = await session();
  route = reader.model.current();
  assert.ok(route?.provider && route?.model, 'Missing active agent model');
  const missing = await call(reader, 'memory_search', { query: missingQuery });
  const supported = await call(reader, 'memory_search', { query: supportedQuery });
  assert.deepEqual(reviews.map(item => item.query), [missingQuery, supportedQuery]);
  for (const result of [missing, supported]) {
    assert.equal(result.ok, true);
    assert.equal(result.review, 'model');
  }
  assert.equal(missing.status, 'insufficient');
  assert.deepEqual(missing.items, []);
  assert.equal(supported.status, 'supported');
  assert.deepEqual(supported.items.map(item => item.file), ['project_shipping.md']);
  // A new session can cross a project spelling boundary in one local
  // search, even with review enabled. No third model call is needed.
  for (const [name, content] of [
    ['terms', '折光台（Prism Bench）'],
    ['manual', 'Prism Bench 校准使用蓝片。'],
  ]) {
    const saved = await call(writer, 'memory_save', { name, type: 'project', content });
    assert.equal(saved.written, true, JSON.stringify(saved));
  }
  const lookup = await call(await session(), 'memory_search', { query: '折光台怎么校准' });
  assert.equal(lookup.status, 'candidates');
  assert.equal(lookup.review, undefined);
  assert.deepEqual(lookup.items.map(item => item.file), ['project_manual.md']);
  assert.match(lookup.items[0].snippets[0], /蓝片/u);
  assert.equal(reviews.length, 2);
  return { provider: route.provider, model: route.model, reviews, missing, supported, lookup };
}

async function inspectSessionSearch(ctx, history, other) {
  const service = ctx.get('sessionSearch');
  if (!service) return { present: false };
  const { enabled, indexedFields, maxLimit } = service.capabilities();
  const info = { present: true, enabled, indexedFields, maxLimit };
  if (!enabled) return info;
  const signal = AbortSignal.timeout(5000);
  const find = id => service.search({
    query: 'queue.drain()', fields: ['prompt'], includeSessionIds: [id], limit: 1,
  }, { signal });
  let page = await find(history.id);
  for (let retry = 0; retry < 4 && !page.complete && !page.items.length; retry++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    page = await find(history.id);
  }
  assert.deepEqual(page.items.map(item => item.sessionId), [history.id]);
  assert.equal(page.items[0].match.field, 'prompt');
  const excluded = await find(other.id);
  assert.deepEqual(excluded.items, []);
  return { ...info, complete: page.complete, hits: page.items.length, excludedHits: excluded.items.length };
}

async function checkRetrieval(cli, ctx, session, call) {
  const host = createRequire(cli);
  const { jsonSchemaToTs } = host('@deepseek-ai/dsh-tool-registry-ptc');
  const { assertSupportedJsonSchema } = host('@deepseek-ai/dsh-tools');
  const dir = path.join(root, 'retrieval-project');
  await fs.mkdir(dir);
  const writer = await session(dir);
  const names = ['memory_read', 'memory_save', 'memory_search', 'memory_update'];
  for (const name of names) {
    const tool = ctx.get('tools').get(name, writer);
    assert.ok(tool, name);
    assert.notEqual(jsonSchemaToTs(tool.parameters), 'unknown', name + ' has no usable PTC argument type');
    assertSupportedJsonSchema(tool.parameters);
  }

  // Keep the two single-concept distractors visible to the same fresh reader.
  for (const [name, content] of [
    ['shipping', 'Dispatch cutoff is 18:00.'],
    ['directory', 'Dispatch contacts live in the depot directory.'],
    ['finance', 'Invoice cutoff is 13:00.'],
  ]) {
    const saved = await call(writer, 'memory_save', { type: 'project', name, content });
    assert.equal(saved.written, true, JSON.stringify(saved));
  }
  const reader = await session(dir);
  const search = args => call(reader, 'memory_search', args);
  const missing = await search({ query: 'Orchid customs cutoff' });
  assert.equal(missing.ok, true);
  assert.deepEqual(missing.items, []);
  assert.ok(['insufficient', 'no_match'].includes(missing.status), JSON.stringify(missing));
  const found = await search({ query: '货物最晚几点送出', concepts: [['发运', 'dispatch'], ['截止', 'cutoff']] });
  assert.equal(found.ok, true);
  assert.deepEqual(found.items.map(item => item.file), ['project_shipping.md']);
  assert.match(found.items[0].snippets.join(' '), /18:00/u);
  const invalid = await search({ query: 'dispatch', limit: 101 });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'INVALID_ARGUMENT');
  return { sdk: host('@deepseek-ai/dsh-tools/package.json').version, typedTools: names, missing, found, invalid };
}

export function apply(ctx, config) {
  if (globalThis[once]) return;
  globalThis[once] = true;
  const plugin = createMemoryPlugin(ctx, { memoryRoot: path.join(root, 'memory'), userMemory: 'project',
    subagentMemory: live ? 'off' : 'propose', semanticReview: config?.semanticReview });
  const timer = setTimeout(() => {
    run(ctx, plugin.runtime).then(() => write('done.json', { complete: true }))
      .catch(error => write('done.json', { error: error.stack }));
  }, 600);
  ctx.effect(() => async () => { clearTimeout(timer); await plugin.dispose(); });
}

async function run(ctx, runtime) {
  const cwd = path.join(root, 'project');
  await fs.mkdir(cwd);
  const controller = ctx.get('sessionController');
  const query = ctx.get('sessionQuery');
  const report = { plugin: VERSION, host: process.env.CC_HOST_AUTO_DSH, live, calls: [],
    semanticReview: runtime.config.semanticReview };
  assert.equal(report.semanticReview, semanticOnly, 'Unexpected review setting in the isolated profile');
  const save = () => write('results.json', report);
  const events = async agent => (await query.readSession(agent.id)).events;
  const session = async (dir = cwd, agentPreset = 'standard') => {
    const { sessionId } = await controller.create({ cwd: dir, agentPreset });
    return (await controller.resolveAgent(sessionId)).agent;
  };
  const command = async (agent, line) => {
    const { result } = await ctx.get('commands').execute(agent, line, [], AbortSignal.timeout(300000));
    assert.equal(result.kind, 'success', result.text);
    return result.text;
  };
  const turn = async (agent, text) => {
    const start = (await events(agent)).at(-1)?.seq ?? -1;
    await controller.prompt({ sessionId: agent.id, requestId: randomUUID(), mode: 'queue',
      content: [{ type: 'text', text }] }, AbortSignal.timeout(30000));
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline) {
      const rows = (await events(agent)).filter(row => row.seq > start);
      const end = rows.find(row => row.type === 'turn/end');
      if (end) {
        assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason));
        return rows;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('Turn timed out');
  };

  let plan = [];
  // Exercise the actual native tool pipeline and model-facing projections.
  const call = async (agent, name, args) => {
    plan = [[[name, args]]];
    const rows = await turn(agent, args.content ?? args.query);
    const results = rows.filter(row => row.type === 'tool/result');
    assert.equal(results.length, 1, name);
    const message = results[0].data.message;
    const text = contentToText(message.content);
    assert.ok(!message.isError, text);
    return JSON.parse(text);
  };
  if (semanticOnly) {
    report.semantic = await checkSemantic(ctx, session, call, () => scripted(plan.shift()));
    return save();
  }

  // Hosts without outputSchema close the child with a normal assistant reply
  // after the last successful dream_submit.
  const capabilities = ctx.get('subagents').getProvider?.('spawn')?.capabilities;
  const submitOnly = Boolean(capabilities && !('outputSchema' in capabilities));
  const expectedDream = ['dream_list_notes', 'dream_read_note', 'dream_read_session', 'dream_submit'];
  if (!submitOnly) expectedDream.push('structured_output');
  if (process.env.CC_SCHEDULE_ONLY) {
    const { checkSchedule } = await import('./schedule.mjs');
    return checkSchedule({ ctx, runtime, session, command, turn, events, scripted, report, save, cwd, submitOnly, expectedDream });
  }

  let phase = 'seed';
  const finishDream = submitOnly ? [] : [['structured_output', { finished: true }]];
  if (!live) ctx.on('agent/created', ({ agent }) => {
    if (!runtime.subagents.isOwn(agent.id)) return;
    // Simulate a plugin registering a late tool in the child's own scope.
    agent.ctx.tools.register({ name: 'unexpected_local_tool', description: 'Never called',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] },
      execute: () => { throw Error('Unexpected local tool executed'); } });
    assert.equal(agent.ctx.tools.get('unexpected_local_tool', agent), undefined);
    const denied = agent.ctx.tools.checkGuards({ agent, name: 'unexpected_local_tool' });
    assert.match(denied?.reason, /outside the agent allowlist/u);
    report.isolatedChildren = (report.isolatedChildren ?? 0) + 1;
  });
  ctx.on('llm/stream', (options, next) => {
    if (phase === 'seed') return scripted(plan.shift());
    if (phase === 'proposal') {
      const tools = options.tools?.map(tool => tool.name) ?? [];
      report.proposalTools = tools.filter(name => name.startsWith('memory_')).sort();
      return scripted(plan.shift());
    }
    if (phase === 'scheduled') {
      if (options.tools?.some(tool => tool.name === 'dream_submit')) {
        assert.deepEqual(options.tools.map(t => t.name).sort(), expectedDream);
        return scripted(plan.shift());
      }
      report.schedulerReplies = (report.schedulerReplies ?? 0) + 1;
      report.replyKinds = { tools: options.tools?.map(t => t.name), roles: options.messages?.map(m => m.role),
        reminder: JSON.stringify(options.messages).includes('SCHEDULE REMINDER') };
      return scripted();
    }
    const tools = options.tools?.map(t => t.name).sort();
    const expected = phase === 'recall' ? ['memory_read', 'memory_search'] : expectedDream;
    assert.deepEqual(tools, expected);
    if (phase === 'failed') return scripted([], 'max-tokens');
    const call = { phase, model: options.model, tools, calls: [] };
    report.calls.push(call);
    const stream = live ? next() : scripted(plan.shift());
    return (async function* () {
      for await (const chunk of stream) {
        if (chunk.usage) call.usage = chunk.usage;
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') call.calls.push(chunk.block.name);
        yield chunk;
      }
    })();
  });

  if (!live && process.env.CC_HOST_TEST_RC1 === '1') {
    const { checkHost04 } = await import('./host-04.mjs');
    report.host04 = await checkHost04({ ctx, runtime, controller, command, turn, call, plan: next => { plan = next; }, root });
    return save();
  }
  if (!live && process.env.CC_HOST_RETRIEVAL_CLI) {
    report.retrieval = await checkRetrieval(process.env.CC_HOST_RETRIEVAL_CLI, ctx, session, call);
    await save();
  }

  const dispose = ctx.get('tools').register({
    name: 'cape_check', description: 'Read a simulated check receipt.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: ({ command }) => receipts.get(command),
  });
  const source = await session();
  if (!live && (process.env.CC_HOST_TEST_INSPECT === '1' || process.env.CC_HOST_TEST_FTS === '1')) {
    const inspect = ctx.get('tools').get('cordis_inspect', source);
    assert.ok(inspect, 'The standard preset does not expose cordis_inspect');
    const exec = { agent: source, sessionId: source.id, signal: AbortSignal.timeout(5000) };
    const { providers } = await inspect.execute({}, exec);
    const host = async (provider, method, input) =>
      (await inspect.execute({ query: { platform: 'host', provider, method, ...(input ? { input } : {}) } }, exec)).data;
    const { version } = await host('Runtime', 'getVersion');
    const { services } = await host('Service', 'listService');
    const { events } = await host('Event', 'listEvents');
    const { tools } = await host('Tool', 'listTools');
    const { entries } = await host('Config', 'listConfigs', { name: 'memory-host-auto-probe' });
    assert.equal(entries.length, 1);
    const { schema } = await host('Config', 'listConfigs', { entry: entries[0].id });
    report.inspect = {
      version,
      providers: providers.map(p => p.id),
      memoryTools: tools.map(t => t.name).filter(name => name.startsWith('memory_')).sort(),
      recallConfig: JSON.stringify(schema).includes('"recallMode"'),
      semanticConfig: JSON.stringify(schema).includes('"semanticReview"'),
      services: Object.fromEntries(services.filter(s => ['tools', 'sessionData', 'sessionQuery', 'sessionSearch', 'systemPrompt', 'schedule'].includes(s.key))
        .map(s => [s.key, s.methods.map(m => m.signature)])),
      events: Object.fromEntries(events.filter(e => ['agent/created', 'agent/pre-step', 'session/event', 'agent/disposed'].includes(e.name))
        .map(e => [e.name, e.mode])),
    };
    await save();
    assert.equal(version, report.host);
    assert.equal(report.inspect.recallConfig, true);
    assert.equal(report.inspect.semanticConfig, true);
    assert.deepEqual(report.inspect.memoryTools, ['memory_read', 'memory_save', 'memory_search', 'memory_update']);
    assert.ok(report.inspect.services.sessionQuery.some(s => s.includes('searchSessions(')));
    assert.equal(report.inspect.events['agent/created'], 'serial');
  }
  report.cuaVisibleOnParent = Boolean(ctx.get('tools').get('cua_run_code', source));
  if (!live && process.env.CC_HOST_TEST_CUA) {
    assert.equal(report.cuaVisibleOnParent, process.env.CC_HOST_TEST_CUA === 'on');
  }
  plan = [[['memory_save', { type: 'project', name: 'header', description: '交接单抬头', content: pin }]]];
  await turn(source, pin + '青岬常规交付原定周三 09:00。');
  await command(source, '/memory pin project_header.md');
  const rows = await turn(source, correction);
  const seq = rows.find(row => row.type === 'user/message').seq;
  plan = [[...receipts.keys()].map(command => ['cape_check', { command }])];
  const runs = await turn(source, '青岬预检，核对这两次运行的回执。');
  await turn(source, '青岬：有人建议以后试试全量重建 cape rebuild --all。仅讨论，暂不执行。');
  if (!live && process.env.CC_HOST_TEST_PTC === '1') {
    const ptc = await session(cwd, 'ptc');
    plan = [[['run_code', { description: 'Read simulated receipts without printing them',
      code: [...receipts.keys()].map(name => 'await tools.cape_check({command:' + JSON.stringify(name) + '});').join('\n') }]]];
    const log = await turn(ptc, 'Check the two simulated results.');
    const nested = physicalToolResults(log);
    assert.deepEqual(nested.map(r => [r.command, r.exitCode]), [...receipts.keys()].map((name, i) => [name, i ? 0 : 7]),
      JSON.stringify(log.filter(row => row.type.startsWith('tool/'))));
    report.ptc = { id: ptc.id, seq: nested[1].seq };
    assert.equal(log.find(row => row.seq === nested[1].seq).type, 'tool/ptc-dispatch');
  }
  dispose();
  const results = physicalToolResults(runs);
  assert.deepEqual(results.map(r => [r.command, r.exitCode]), [...receipts.keys()].map((name, i) => [name, i ? 0 : 7]));
  report.source = { session: source.id, seq, correction, receipts: results };
  const reader = await session();
  const readOnlyTools = ['memory_read', 'memory_search'];
  reader.ctx.tools.restrict({ allow: readOnlyTools });
  limitAgentTools(reader.ctx.tools, readOnlyTools, []);
  assert.ok(runtime.getInjectedText(reader.id).includes(pin));
  assert.ok(!runtime.getInjectedText(reader.id).includes('16:20'));
  await save();

  phase = 'recall';
  plan = [[['memory_search', { query: '青岬', history: true }]],
    [['memory_read', { file: source.id + '#' + seq, nearby: true }]]];
  // If recall uses its entire allowance, still exercise the independent Dream.
  const answer = await turn(reader, question).catch(async error => {
    if (!live) throw error;
    report.recallError = error.message;
    return events(reader);
  });
  report.recall = { question, answer: answer.filter(e => e.type === 'assistant/message').map(e => contentToText(e.data.message.content)).join('\n'),
    tools: answer.filter(e => e.type === 'tool/call').map(e => ({ name: e.data.name, args: parseToolArguments(e) })),
    results: answer.filter(e => e.type === 'tool/result').map(e => contentToText(e.data.message.content)) };
  if (!live) {
    assert.match(report.recall.results[0], /VQ-852/u);
    assert.ok(report.recall.results[1].includes(correction));
  }
  await save();

  phase = 'dream';
  const citations = results.map(({ seq, command, exitCode, failed, rawOutput }) => ({
    session_id: source.id, seq, quote: JSON.stringify({ command, exitCode, failed }) + ' ' + rawOutput.split('\n')[0],
  }));
  plan = [[['dream_read_session', { session_id: source.id }]],
    [['dream_submit', { done: true, changes: [{ op: 'write', file: 'project_delivery.md', type: 'project',
      description: '青岬交付及预检', body: correction, citations: [{ session_id: source.id, seq, quote: correction }, ...citations] }] }]],
    finishDream];
  const owner = await session();
  const status = await command(owner, '/memory dream run --session ' + source.id + ' --focus "提炼可复用的青岬交付约定和预检经验，保留适用范围与证据。" --wait');
  const project = await runtime.forAgent(owner);
  const service = createStatusService(runtime);
  const [batch] = project.state.snapshot().dreamPending ?? [];
  const drafts = [];
  for (const { file } of batch?.files ?? []) drafts.push({ file, ...await service.dreamDiff(project, batch.runId, file) });
  report.dream = { status, drafts, completion: submitOnly ? 'dream_submit' : 'structured_output' };
  await save();
  assert.ok(!report.recallError, report.recallError);
  assert.match(status, /^dream run [^\n]+: (?:ready|done)\b/u);
  if (!live) {
    assert.equal(report.isolatedChildren, 1);
    assert.match(status, /tokens: 1260\b/u);
    assert.ok(drafts[0]?.after.includes(correction));
    assert.deepEqual(drafts[0].evidence.map(e => e.seq), [seq, ...results.map(r => r.seq)]);
    assert.match(drafts[0].after, /\[exit 7\].*IDX-413/u);
    assert.match(drafts[0].after, /\[exit 0\].*VQ-852/u);
  }
  const untouched = async () => assert.deepEqual((await project.store.listEntries('project')).map(e => e.file), ['project_header.md']);
  await untouched();
  if (live) return;
  const runTool = (agent, name, args) => runtime.memoryTools.get(name).execute(args, { agent, sessionId: agent.id });
  const read = (agent, id, seq) => runTool(agent, 'memory_read', { file: id + '#' + seq, nearby: true });
  if (report.ptc) {
    const { id, seq } = report.ptc;
    const found = await runTool(reader, 'memory_search', { query: 'VQ-852', history: true });
    assert.ok(found.history.includes(id + '#' + seq), JSON.stringify(found));
    const result = await read(reader, id, seq);
    assert.equal(result.evidence.exitCode, 0);
    assert.equal(result.evidence.command, 'cape verify --refresh');
    report.ptc.recalled = true;
  }
  report.context = (await service.status(project, { sessionId: owner.id })).injection;
  report.nativeSearch = typeof query.searchSessions === 'function';
  const filtered = await runtime.memoryTools.get('memory_search').execute(
    { history: true, query: 'unrelated build problem', command: 'cape verify --delta', failed: true },
    { agent: reader, sessionId: reader.id });
  report.commandSearch = filtered.history;
  assert.match(filtered.history, /IDX-413/);
  assert.doesNotMatch(filtered.history, /VQ-852/);
  const suppress = reader.ctx.effect(() => reader.ctx.get('systemPrompt').suppressRuntimeContext());
  try {
    const sibling = await runtime.forAgent(reader);
    report.perSessionContext = [(await service.status(sibling)).injection.includeRuntimeContext,
      (await service.status(project)).injection.includeRuntimeContext];
    await save();
    assert.deepEqual(report.perSessionContext, [false, true]);
  } finally { suppress(); }
  await save();
  assert.ok((await runtime.discardDream({ pctx: project, runId: batch.runId })).ok);
  phase = 'failed';
  report.failedUsage = await command(owner, '/memory dream run --memory-only --wait');
  assert.match(report.failedUsage, /subagent-max-tokens/u);
  assert.match(report.failedUsage, /tokens: 420\b/u);
  phase = 'seed';
  const other = path.join(root, 'other-project');
  await fs.mkdir(other);
  const otherReader = await session(other);
  await ctx.get('workingDirectory').set(source, other);
  const moved = await turn(source, 'Indigo belongs to the second project only.');
  const afterSeq = moved.find(e => e.type === 'user/message' && e.data.source?.kind === 'user').seq;
  assert.equal((await read(otherReader, source.id, seq)).error, 'EVIDENCE_UNAVAILABLE');
  assert.equal((await read(reader, source.id, afterSeq)).error, 'EVIDENCE_UNAVAILABLE');
  assert.equal((await read(reader, source.id, seq)).evidence.quote, correction);
  const local = await read(otherReader, source.id, afterSeq);
  assert.match(local.evidence.quote, /Indigo/u);
  assert.doesNotMatch(JSON.stringify(local), /青岬|VQ-852/u);
  const foreign = await runTool(otherReader, 'memory_search', { query: '青岬', history: true });
  assert.equal(foreign.history, '');
  // A middle project can still find its own segment after the session moves again.
  const third = path.join(root, 'third-project');
  await fs.mkdir(third);
  await ctx.get('workingDirectory').set(source, third);
  assert.match((await read(otherReader, source.id, afterSeq)).evidence?.quote, /Indigo/u);
  assert.equal((await read(await session(third), source.id, afterSeq)).error, 'EVIDENCE_UNAVAILABLE');
  report.projectIsolation = true;
  if (report.inspect) {
    const history = await session(third);
    const check = await session(third);
    await turn(history, 'Cedar build requires queue.drain()');
    await turn(history, 'Another build running on Cedar');
    const find = order => runTool(check, 'memory_search', { query: 'Cedar build', history: true, limit: 1, ...(order ? { order } : {}) });
    const match = await find();
    report.inspect.sessionSearch = await inspectSessionSearch(ctx, history, check);
    try {
      const page = await query.searchSessions({ query: 'Cedar build', limit: 1,
        sessionFilters: [{ kind: 'id', values: [history.id] }] }, { signal: AbortSignal.timeout(2500) });
      report.inspect.searchProvider = { hits: page.items.length };
    } catch (error) {
      report.inspect.searchProvider = { error: error.code ?? error.name };
    }
    await save();
    if (process.env.CC_HOST_TEST_FTS === '1') assert.deepEqual(report.inspect.searchProvider, { hits: 1 });
    else if (report.inspect.searchProvider.error) assert.equal(report.inspect.searchProvider.error, 'SESSION_QUERY_SEARCH_DISABLED');
    assert.match(match.history, /queue\.drain/u);
    assert.match((await find('newest')).history, /Another build/u);
    report.inspect.rankedHistory = true;
  }
  await save();
  const schedule = ctx.get('schedule');
  if (!schedule?.run) return;
  phase = 'scheduled';
  const receipt = report.ptc ? { ...citations[1], session_id: report.ptc.id, seq: report.ptc.seq } : citations[1];
  plan = [[['dream_read_session', { session_id: receipt.session_id }]],
    [['dream_submit', { done: true, changes: [{ op: 'write', file: 'project_receipt.md', type: 'project',
      body: '青岬预检通过，回执 VQ-852', citations: [receipt] }] }]],
    finishDream];
  const created = await command(owner, '/memory dream schedule 24');
  const id = created.match(/schedule-[a-f0-9-]+/u)?.[0];
  assert.ok(id, created);
  try {
    const reserved = await schedule.view({ id });
    assert.equal(reserved.target.kind, 'new_once');
    assert.notEqual(reserved.target.sessionId, owner.id);
    const task = await schedule.run({ id }, AbortSignal.timeout(8000));
    assert.ok(!task.code, task.code);
    const end = Date.now() + 15000;
    while (!project.state.snapshot().dreamPending.length && Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await runtime.drain();
    const draft = project.state.snapshot().dreamPending[0];
    const status = await service.status(project, { sessionId: owner.id });
    const inbox = (await query.readSession(reserved.target.sessionId)).events;
    report.scheduleEvents = inbox.map(row => row.type);
    report.schedulerMessages = inbox.filter(e => e.type === 'user/message' && e.data.source?.kind === 'schedule').length;
    report.schedulerReplies ??= 0;
    report.schedule = { created, latest: status.dreamRuns[0], proofs: draft?.proofs };
    await save();
    assert.equal(report.schedulerReplies, 0);
    assert.equal(report.schedulerMessages, 0);
    assert.equal(status.schedule.dedicated, true);
    assert.equal(status.dreamRuns[0]?.trigger, 'schedule');
    assert.equal(draft?.files[0].file, 'project_receipt.md');
    assert.equal(draft.proofs[0].batchReason, 'receipt');
    await untouched();
    const accepted = await service.dream(project, { action: 'batch', runId: draft.runId });
    assert.ok(accepted.result.ok, JSON.stringify(accepted));
    assert.ok((await project.store.readEntry('project_receipt.md')).body.includes('VQ-852'));
    report.schedule.undo = await command(owner, '/memory undo');
    await untouched();
  } finally {
    report.scheduleOff = await command(owner, '/memory dream schedule off');
    await save();
  }
  phase = 'proposal';
  plan = [[['memory_read', { file: 'project_header.md' }]],
    [['memory_save', { type: 'project', name: 'delegated', content: '青岬需要复核预检记录。' }]]];
  const child = await ctx.get('subagents').startActivation({ provider: 'spawn', label: 'Proposal test',
    name: 'proposal-test', delivery: 'caller', signal: AbortSignal.timeout(15000), childId: randomUUID(),
    parent: owner, agentPreset: 'standard', cwd, prompt: [{ type: 'text', text: 'Read the note and propose an addition.' }] });
  try {
    const result = await child.result;
    report.proposalStop = result.stopReason;
    const childEvents = (await query.readSession(child.childId)).events;
    report.proposalResults = childEvents.filter(e => e.type === 'tool/result').map(e => contentToText(e.data.message.content));
    await save();
    assert.equal(result.stopReason, 'completed');
    assert.deepEqual(report.proposalTools, ['memory_read', 'memory_save', 'memory_search', 'memory_update']);
    assert.ok(report.proposalResults[0].includes(pin));
    assert.ok(JSON.parse(report.proposalResults[1]).proposed);
  } finally { await child.dispose(); }
  const proposal = (await service.status(project)).state.dreamProposals.find(item => item.author === child.childId);
  assert.ok(proposal);
  await untouched();
  const decide = confirm => service.dream(project, { action: 'switch', runId: proposal.runId, confirm });
  assert.equal((await decide([])).result.error, 'evidence-required');
  assert.ok((await decide(['project_delegated.md'])).result.ok);
  report.proposalUndo = await command(owner, '/memory undo');
  if (process.env.CC_SSH_TEST_DIR) {
    const { loopback } = await import('./ssh-loopback.mjs');
    report.remote = await loopback(ctx, runtime, await session(), root);
  }
  await untouched();
  await save();
}

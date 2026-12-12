/**
 * Model-backed recall (v23): a cheap selector call chooses up to five topic
 * files from the manifest. Strong literal matches survive a selector failure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { attachRecall, RECALL_SOURCE_KIND } from '../src/recall.js';
import { stringifyFrontmatter } from '../src/frontmatter.js';
import { createStatusService } from '../src/status.js';
import { runtimeEnv, streamOf } from './v10-helpers.mjs';

const userMessage = (text) => ({ role: 'user', id: 'u1', content: [{ type: 'text', text }], source: { kind: 'user' } });

function fakeAgentCtx() {
  const handlers = [];
  const events = new Set();
  return {
    on(event, handler) {
      if (event === 'session/event') {
        events.add(handler);
        return () => events.delete(handler);
      }
      assert.equal(event, 'agent/pre-step');
      handlers.push(handler);
      return () => handlers.splice(handlers.indexOf(handler), 1);
    },
    emit(sessionId, event) {
      for (const handler of events) handler({ id: sessionId }, event);
    },
    async preStep(messages, base = { kind: 'enter', messages: [...messages] }, signal = new AbortController().signal, position = {}) {
      const run = (index) => (index < handlers.length
        ? handlers[index]({ messages, signal, ...position }, () => run(index + 1))
        : Promise.resolve(base));
      return run(0);
    },
  };
}

test('one later recall follows an actual new failure in the same native turn', async (t) => {
  const { env, agentCtx, calls } = await modelRecallEnv(t, { __reply: '{"selected_memories":[]}' });
  await env.pctx.store.saveEntry({ name: 'Heron staging recovery', type: 'project',
    content: '## Staging\n\nHERON-503: refresh the manifest before retrying.\nException: use only in staging.' });
  const step = (step, messages = [], turn = 3) => agentCtx.preStep(messages, undefined, undefined, { turn, step });
  const deliver = (id, text, { tool = 'pwsh', turn = 3, session = 'session-1' } = {}) => {
    agentCtx.emit(session, { type: 'tool/call', data: { callId: id, name: tool, turn } });
    agentCtx.emit(session, { type: 'tool/result', data: { turn, message: { toolCallId: id, role: 'tool',
      content: [{ type: 'text', text }] } } });
  };
  await step(9, [userMessage('Diagnose the deployment in staging.')]);
  deliver('ok', 'HERON-503 appears in the checklist.\n[exit code: 0]');
  deliver('old', 'HERON-503\n[exit code: 17]', { turn: 2 });
  deliver('elsewhere', 'HERON-503\n[exit code: 17]', { session: 'other-session' });
  deliver('memory', 'HERON-503\n[exit code: 17]', { tool: 'memory_read' });
  assert.equal((await step(10)).messages.length, 0);
  assert.equal(calls.length, 1);
  deliver('new', 'Environment: staging\nError: HERON-503\nPrivate raw diagnostic detail.\n[exit code: 17]');
  const next = await step(11);
  assert.equal(next.messages.length, 1);
  assert.equal(next.messages[0].source.kind, RECALL_SOURCE_KIND);
  assert.match(next.messages[0].content[0].text, /Recent tool failure.*\n[\s\S]*refresh the manifest/u);
  assert.match(next.messages[0].content[0].text, /use only in staging/u);
  assert.doesNotMatch(next.messages[0].content[0].text, /use memory_read for the rest/u);
  assert.equal(env.runtime.getLastRecall('session-1').trigger, 'tool-failure');
  assert.equal(calls.length, 2);
  const prompt = calls[1].messages.flatMap((message) => message.content).map((block) => block.text).join('\n');
  assert.match(prompt, /Recent tool failure \(observed data\):\nHERON-503 exit code 17 pwsh staging/u);
  assert.doesNotMatch(prompt, /Private raw diagnostic detail/u);

  deliver('repeated', 'ERROR: HERON-504\n[exit code: 18]');
  assert.equal((await step(12)).messages.length, 0);
  assert.equal(calls.length, 2);
  await step(13, [{ ...userMessage('Diagnose the production deployment.'), id: 'u2' }], 4);
  deliver('prod', 'Environment: production\nHERON-503\n[exit code: 17]', { turn: 4 });
  assert.equal((await step(14, [], 4)).messages.length, 0, 'a staging-only remedy stays out of production');
  assert.equal(calls.length, 3, 'the known out-of-scope candidate does not reach the selector');
  await env.runtime.drain();
});

test('an exit status without a diagnostic identifier requires a matching memory passage', async (t) => {
  const { env, agentCtx, calls } = await modelRecallEnv(t, { __reply: '{"selected_memories":[]}' });
  const note = await env.pctx.store.saveEntry({ name: 'Queue worker verification', type: 'project',
    content: 'When the worker check reports exit code 42, reconnect the queue before verifying again.' });
  const emitFailure = (turn, exitCode) => {
    const id = `tool-${turn}`;
    agentCtx.emit('session-1', { type: 'tool/call', data: { callId: id, turn, name: 'pwsh' } });
    agentCtx.emit('session-1', { type: 'tool/result', data: { turn, message: { toolCallId: id,
      content: [{ type: 'text', text: `[exit code: ${exitCode}]` }] } } });
  };
  const preStep = (messages, turn, step) => agentCtx.preStep(messages, undefined, undefined, { turn, step });
  await preStep([userMessage('Check the worker.')], 1, 1);
  emitFailure(1, 2);
  assert.equal((await preStep([], 1, 2)).messages.length, 0);
  assert.equal(calls.length, 1);
  await preStep([{ ...userMessage('Check the worker again.'), id: 'u2' }], 2, 3);
  env.host.services.llm.stream = (options) => {
    calls.push(options);
    return reply(JSON.stringify({ selected_memories: [note.file] }));
  };
  emitFailure(2, 42);
  const supported = await preStep([], 2, 4);
  assert.match(supported.messages[0]?.content[0].text, /reconnect the queue/u);
  assert.equal(calls.length, 3);
  await env.runtime.drain();
});

test('a tight failure reminder delivers the full matching procedure instead of spending its room on repeated headers', async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t, { __reply: '{"selected_memories":[]}' });
  const procedure = [
    '## Heron staging manifest cache recovery',
    '',
    'Memory kind: procedure',
    'Observation: HERON-503 is a stale staging manifest. Run `heron release --env staging --rebuild-manifest`. '
      + 'The staging audit recorded that the manifest was rebuilt in the same workspace. '.repeat(8).trimEnd(),
    'Applies when: staging returns HERON-503.',
    'Verify with: `heron release --env staging --check`.',
  ].join('\n');
  const note = await env.pctx.store.saveEntry({ name: 'Heron staging manifest cache recovery', type: 'project', content: procedure });
  await agentCtx.preStep([userMessage('Check the staging release.')], undefined, undefined, { turn: 1, step: 1 });
  env.host.services.llm.stream = () => reply(JSON.stringify({ selected_memories: [note.file] }));
  agentCtx.emit('session-1', { type: 'tool/call', data: { callId: 'heron-check', name: 'pwsh', turn: 1 } });
  agentCtx.emit('session-1', { type: 'tool/result', data: { turn: 1, message: {
    toolCallId: 'heron-check', content: [{ type: 'text', text: 'Error: HERON-503\n[exit code: 17]' }],
  } } });
  const result = await agentCtx.preStep([], undefined, undefined, { turn: 1, step: 2 });
  const text = result.messages[0]?.content[0]?.text ?? '';
  assert.ok(text.length <= 2000);
  assert.match(text, /Recent tool failure/u, JSON.stringify(env.runtime.getLastRecall('session-1')));
  assert.match(text, /--rebuild-manifest/u);
  assert.match(text, /Applies when: staging returns HERON-503/u);
  assert.match(text, /Verify with: `heron release --env staging --check`/u);
  await env.runtime.drain();
});

function reply(text) {
  return streamOf([{ type: 'text-delta', text }, { type: 'finish', reason: { kind: 'stop' } }]);
}

async function modelRecallEnv(t, config = {}) {
  // These tests exercise the selector, so a small store must not bypass it.
  const env = await runtimeEnv(t, { recallMode: 'model', autoRecallWholeStore: false, ...config });
  await env.pctx.store.saveEntry({
    name: 'deployment',
    type: 'project',
    description: '项目部署平台：GCP Cloud Run，AWS 已不再使用',
    content: '部署走 GCP Cloud Run，生产发布用 make release。',
  });
  const file = (await env.pctx.store.listEntries('project'))[0].file;
  const calls = [];
  env.host.services.llm = {
    stream(options) {
      calls.push(options);
      return reply(config.__reply ?? JSON.stringify({ selected_memories: [file] }));
    },
  };
  const agentCtx = fakeAgentCtx();
  const agent = { id: 'session-1', ctx: agentCtx };
  env.runtime.forAgent = async () => env.pctx;
  const dispose = attachRecall({ agent, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  return { env, agentCtx, dispose, calls, file };
}

test('model recall selects a memory the query does not lexically match', async (t) => {
  const { agentCtx, calls, file } = await modelRecallEnv(t);
  const decision = await agentCtx.preStep([userMessage('上线前要检查什么')]);
  assert.equal(decision.messages.length, 2);
  const text = decision.messages[1].content[0].text;
  assert.equal(decision.messages[1].source.kind, RECALL_SOURCE_KIND);
  assert.match(text, /部署走 GCP Cloud Run/);
  assert.equal(calls.length, 1, 'one selector call per user turn');
  const prompt = calls[0].messages.map((message) => message.content).flat().map((block) => block.text).join('\n');
  assert.match(prompt, /上线前要检查什么/);
  assert.match(prompt, new RegExp(file.replace(/\./g, '\\.')));
});

test('the selector sees recent tool use so tool docs do not crowd out the answer', async (t) => {
  const { agentCtx, calls } = await modelRecallEnv(t);
  await agentCtx.preStep([
    userMessage('上线前要检查什么'),
    { role: 'assistant', id: 'a1', content: [{ type: 'tool-call', id: 'c1', name: 'memory_read', arguments: '{}' }], source: { kind: 'model', provider: 'fake', model: 'fake' } },
  ]);
  const prompt = calls[0].messages.map((message) => message.content).flat().map((block) => block.text).join('\n');
  assert.match(prompt, /memory_read/);
});

test('an invalid selector reply with only a broad topic match attaches nothing', async (t) => {
  const { agentCtx } = await modelRecallEnv(t, { __reply: 'not json at all' });
  const decision = await agentCtx.preStep([userMessage('把服务部署到 cloud run 要注意什么')]);
  assert.equal(decision.messages.length, 1);
});

test('a timed-out recall attaches the unique current diagnostic match', async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t, { recallTimeoutMs: 100 });
  await env.pctx.store.saveEntry({ name: 'old worker diagnosis', type: 'project',
    content: 'DRAIN-417: close before drain.', lifecycle: { status: 'historical' } });
  await env.pctx.store.saveEntry({ name: 'worker diagnosis', type: 'project',
    content: 'DRAIN-417: wait for queue.drain() before closing the worker.' });
  env.host.services.llm.stream = async function* ({ signal }) {
    await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  };
  const { messages } = await agentCtx.preStep([userMessage('Juniper CI 再次出现 DRAIN-417，怎么修？')]);
  assert.equal(messages.length, 2);
  assert.match(messages[1].content[0].text, /wait for queue\.drain/u);
  assert.doesNotMatch(messages[1].content[0].text, /close before drain/u);
  assert.equal(env.runtime.getLastRecall('session-1').reason, 'timeout');
  await env.runtime.drain();
});

test('fallback abstains when an identifier matches two equally relevant notes', async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t, { __reply: 'malformed reply' });
  await env.pctx.store.saveEntry({ name: 'staging diagnosis', type: 'project', content: 'DRAIN-417 in staging: run the staging check.' });
  await env.pctx.store.saveEntry({ name: 'production diagnosis', type: 'project', content: 'DRAIN-417 in production: ask the operator.' });
  const { messages } = await agentCtx.preStep([userMessage('DRAIN-417 怎么处理？')]);
  assert.equal(messages.length, 1);
  assert.equal(env.runtime.getLastRecall('session-1').status, 'invalid-reply');
  await env.runtime.drain();
});

test('an empty selector result can recover a unique exact identifier without broad recall', async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t, { __reply: '{"selected_memories":[]}' });
  await env.pctx.store.saveEntry({ name: 'worker diagnosis', type: 'project', content: 'DRAIN-417: drain the queue before closing the worker.' });
  const exact = await agentCtx.preStep([userMessage('DRAIN-417 怎么处理？')]);
  assert.match(exact.messages[1]?.content[0].text, /drain the queue/u);
  const broad = await agentCtx.preStep([{ ...userMessage('Worker problem'), id: 'u2' }]);
  assert.equal(broad.messages.length, 1);
  await env.runtime.drain();
});

test('recall uses the latest typed message even after a long earlier request', async (t) => {
  const { agentCtx, calls } = await modelRecallEnv(t);
  await agentCtx.preStep([
    userMessage('old request '.repeat(500)),
    { ...userMessage('How do I deploy to Cloud Run?'), id: 'u2' },
  ]);
  const prompt = calls[0].messages[0].content[0].text;
  assert.match(prompt, /^User message:\nHow do I deploy to Cloud Run\?\n/u);
  assert.doesNotMatch(prompt, /old request/u);
});

test('concurrent steps for the same user message share a selector attempt', async (t) => {
  const { agentCtx, calls } = await modelRecallEnv(t);
  const messages = [userMessage('Cloud Run')];
  const decisions = await Promise.all([agentCtx.preStep(messages), agentCtx.preStep(messages)]);
  assert.equal(calls.length, 1);
  assert.deepEqual(decisions.map(({ messages }) => messages.length).sort(), [1, 2]);
});

test('a truncated selector reply is discarded after one bounded retry', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t);
  let calls = 0;
  env.host.services.llm.stream = () => {
    calls++;
    return streamOf([
      { type: 'text-delta', text: JSON.stringify({ selected_memories: [file] }) },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]);
  };
  assert.equal((await agentCtx.preStep([userMessage('Cloud Run')])).messages.length, 1);
  assert.equal(calls, 2);
});

test('a complete retry can recover a truncated selection', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t);
  const budgets = [];
  env.host.services.llm.stream = ({ maxTokens }) => {
    budgets.push(maxTokens);
    return budgets.length === 1
      ? streamOf([{ type: 'text-delta', text: '{"selected_memories":[' }, { type: 'finish', reason: { kind: 'length' } }])
      : reply(JSON.stringify({ selected_memories: [file] }));
  };
  const { messages } = await agentCtx.preStep([userMessage('Cloud Run')]);
  assert.equal(messages.length, 2);
  assert.deepEqual(budgets, [700, 1800]);
});

test('the recall deadline releases the turn even when the stream ignores abort', { timeout: 2000 }, async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t, { recallTimeoutMs: 100 });
  const { promise, resolve } = Promise.withResolvers();
  let signal;
  let timer;
  env.host.services.llm.stream = async function* (options) {
    signal = options.signal;
    await promise;
    yield* reply('{"selected_memories":[]}');
  };
  try {
    const watchdog = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('recall blocked on an uncooperative stream')), 750);
    });
    const decision = await Promise.race([agentCtx.preStep([userMessage('Cloud Run')]), watchdog]);
    assert.equal(decision.messages.length, 1);
    assert.equal(signal?.aborted, true);
    await env.runtime.drain();
  } finally {
    clearTimeout(timer);
    resolve();
  }
});

test('recall selector omits heavy reasoningEffort inherited from the main conversation model', async (t) => {
  const { env, agentCtx, calls } = await modelRecallEnv(t);
  env.host.services.agentDefaultModel = {
    currentSelection: () => ({ provider: 'fake', model: 'reasoning-model', reasoningEffort: 'high' }),
  };
  await agentCtx.preStep([userMessage('上线前要检查什么')]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reasoningEffort, undefined);
});

test('cancelling a turn aborts its selector without waiting for the recall deadline', { timeout: 2000 }, async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t);
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  env.host.services.llm.stream = async function* ({ signal }) {
    started.resolve(signal);
    await release.promise;
    yield* reply('{"selected_memories":[]}');
  };
  const pending = agentCtx.preStep([userMessage('Cloud Run')], undefined, controller.signal);
  try {
    const signal = await started.promise;
    controller.abort();
    assert.equal((await pending).messages.length, 1);
    assert.equal(signal.aborted, true);
  } finally {
    release.resolve();
  }
});

test('a selector transport error attaches nothing', async (t) => {
  const env = await runtimeEnv(t, { recallMode: 'model', autoRecallWholeStore: false });
  await env.pctx.store.saveEntry({
    name: 'deployment',
    type: 'project',
    description: '项目部署平台：GCP Cloud Run',
    content: '部署走 GCP Cloud Run。',
  });
  env.host.services.llm = { stream() { throw new Error('transport failed'); } };
  const agentCtx = fakeAgentCtx();
  env.runtime.forAgent = async () => env.pctx;
  attachRecall({ agent: { id: 's1', ctx: agentCtx }, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  const decision = await agentCtx.preStep([userMessage('把服务部署到 cloud run 要注意什么')]);
  assert.equal(decision.messages.length, 1);
});

test('a selected file is attached once per session', async (t) => {
  const { agentCtx, calls } = await modelRecallEnv(t);
  assert.equal((await agentCtx.preStep([userMessage('上线前要检查什么')])).messages.length, 2);
  assert.equal((await agentCtx.preStep([userMessage('上线前要检查什么')])).messages.length, 1);
  assert.equal(calls.length, 1, 'the same user turn does not call the selector again');
});

test('steps without newly failed tools do not repeat the opening selector', async (t) => {
  const { agentCtx, calls } = await modelRecallEnv(t);
  const assistant = {
    role: 'assistant',
    id: 'a1',
    content: [{ type: 'text', text: '先检查部署配置。' }],
    source: { kind: 'model', provider: 'fake', model: 'fake' },
  };
  const first = await agentCtx.preStep([userMessage('上线前要检查什么')]);
  assert.equal(first.messages.length, 2);
  assert.equal(calls.length, 1);

  // A second model step in the same user turn must not call the selector.
  const second = await agentCtx.preStep([userMessage('上线前要检查什么'), assistant]);
  assert.equal(second.messages.length, 2);
  assert.equal(calls.length, 1);

  // A new user message with every candidate already shown sends no new files
  // and does not spend another selector call.
  const nextUser = { ...userMessage('上线前要检查什么'), id: 'u2' };
  const third = await agentCtx.preStep([nextUser]);
  assert.equal(calls.length, 1);
  assert.equal(third.messages.length, 1);
});

test('recall reuses candidate status and notices a hand-edited retirement', async (t) => {
  const { env, agentCtx, calls, file } = await modelRecallEnv(t);
  const { store, paths } = env.pctx;
  const other = await store.saveEntry({ name: 'Recovery notes', type: 'project', content: 'Use a backup.' });
  const target = path.join(paths.memoryDir, other.file);
  const read = store.readEntry.bind(store);
  const reads = [];
  store.readEntry = async (file, ...args) => {
    reads.push(file);
    return read(file, ...args);
  };
  const turn = (id) => agentCtx.preStep([{ ...userMessage('上线前要检查什么'), id }]);
  await turn('u1');
  assert.ok(calls[0].messages[0].content[0].text.includes(other.file));

  await store.saveEntry({ name: 'Archived deployment', type: 'project', content: 'Old approach.', lifecycle: { status: 'retired' } });
  const priorContentReads = store.contentReads;
  reads.length = 0;
  await turn('u2');
  assert.deepEqual(reads, [], 'current candidates and the already shown page need no body read');
  assert.equal(store.contentReads - priorContentReads, 1, 'only the newly added page needs classification');
  assert.equal(calls.length, 2);

  await fs.writeFile(target, (await fs.readFile(target, 'utf8')).replace(/^---\n/u, '---\nstatus: retired\n'));
  await turn('u3');
  assert.equal(calls.length, 2, 'the only unseen page was retired by the edit');
  assert.ok(!reads.includes(file));
});

test('the default selector budget includes an old note matched only by its current body', async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t);
  const dir = env.pctx.paths.memoryDir;
  const file = 'project_recovery.md';
  await fs.writeFile(path.join(dir, file), stringifyFrontmatter({
    name: 'Recovery', description: 'Observations from maintenance', type: 'project', modified: '2001-01-01',
  }, '## Windows staging\n\nFlush the DNS cache after EALIAS.\nApplies when: corporate VPN is connected.\n\n## History\n\nEOLDALIAS used a reboot.'));
  for (let index = 0; index < 90; index++) {
    await fs.writeFile(path.join(dir, `project_noise_${index}.md`), stringifyFrontmatter({
      name: `Operations note ${index}`, type: 'project', modified: '2025-01-01',
      description: 'Review team handoff and approval procedures when preparing the monthly planning documents, interview feedback, and onboarding invitations.',
    }, 'Internal administrative tasks.'));
  }
  const prompts = [];
  env.host.services.llm.stream = (options) => {
    const prompt = options.messages[0].content[0].text;
    prompts.push(prompt);
    return reply(JSON.stringify({ selected_memories: prompt.includes(file) ? [file] : [] }));
  };
  const decision = await agentCtx.preStep([userMessage('EALIAS')]);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /project_recovery\.md[^\n]*Windows staging[^\n]*Flush the DNS cache after EALIAS/);
  assert.match(prompts[0], /corporate VPN/);
  assert.doesNotMatch(prompts[0], /EOLDALIAS/);
  assert.equal(decision.messages.length, 2);
  assert.match(decision.messages[1].content[0].text, /Flush the DNS cache after EALIAS/);
  assert.doesNotMatch(decision.messages[1].content[0].text, /EOLDALIAS/);
});

test('body and description hits share the manifest and an unlisted filename cannot be selected', async (t) => {
  const { env, agentCtx, file: unlisted } = await modelRecallEnv(t, { recallMaxCandidates: 2 });
  const save = (name, description, content) => env.pctx.store.writeRawEntry(name, { type: 'project', description, body: content });
  const bodyHit = 'project_body_hit.md';
  const descriptionHit = 'project_description_hit.md';
  await save(bodyHit, 'Maintenance', 'Refresh the resolver for EALIAS.');
  await save(descriptionHit, 'EALIAS deployment guidance', 'Use the staging playbook.');
  let prompt;
  env.host.services.llm.stream = (options) => {
    prompt = options.messages[0].content[0].text;
    return reply(JSON.stringify({ selected_memories: [unlisted] }));
  };
  const decision = await agentCtx.preStep([userMessage('EALIAS')]);
  assert.ok(prompt.includes(bodyHit));
  assert.ok(prompt.includes(descriptionHit));
  assert.ok(!prompt.includes(unlisted));
  assert.equal(decision.messages.length, 1);
});

test('history and credential-bearing bodies are omitted from candidate matching', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t, { recallMaxCandidates: 1 });
  const dir = env.pctx.paths.memoryDir;
  const write = (name, body) => fs.writeFile(path.join(dir, name), stringifyFrontmatter({
    name: 'Operations', type: 'project', modified: '2000-01-01',
  }, body));
  await write('project_history.md', 'Use the current approach.\n\n## History\n\nEOLDALIAS once required a reboot.');
  await write('project_credential.md', 'EOLDALIAS diagnostics.\n\npassword: synthetic-credential-123');
  let prompt;
  env.host.services.llm.stream = (options) => {
    prompt = options.messages[0].content[0].text;
    return reply('{"selected_memories":[]}');
  };
  const decision = await agentCtx.preStep([userMessage('EOLDALIAS')]);
  assert.ok(prompt.includes(file));
  assert.doesNotMatch(prompt, /project_history|project_credential|synthetic-credential/);
  assert.equal(decision.messages.length, 1);
});

test('recall does not attach bytes edited after the selector saw a candidate', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t);
  const target = path.join(env.pctx.paths.memoryDir, file);
  env.host.services.llm.stream = async function* () {
    await fs.appendFile(target, '\nThis now describes a different procedure.');
    yield* reply(JSON.stringify({ selected_memories: [file] }));
  };
  const decision = await agentCtx.preStep([userMessage('Cloud Run')]);
  assert.equal(decision.messages.length, 1);
});

test('dismissing a note during selection keeps it out of that turn', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  env.host.services.llm.stream = async function* () {
    started.resolve();
    await release.promise;
    yield* reply(JSON.stringify({ selected_memories: [file] }));
  };
  const step = agentCtx.preStep([userMessage('Cloud Run')]);
  await started.promise;
  try {
    await createStatusService(env.runtime).dismissRecall(env.pctx, { sessionId: 'session-1', file });
  } finally {
    release.resolve();
  }
  assert.equal((await step).messages.length, 1);
});

test('handwritten credentials in active bodies or descriptions stay out of automatic recall', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t);
  const bodyFile = 'project_private_body.md';
  const descriptionFile = 'project_private_description.md';
  const credential = 'password: synthetic-credential-123';
  const write = (name, description, body) => fs.writeFile(path.join(env.pctx.paths.memoryDir, name),
    stringifyFrontmatter({ name: 'Operations', type: 'project', description }, body));
  await write(bodyFile, 'Deployment instructions', 'Deploy the service.\n' + credential);
  await write(descriptionFile, credential, 'Deploy the service.');
  let prompt;
  env.host.services.llm.stream = (options) => {
    prompt = options.messages[0].content[0].text;
    return reply(JSON.stringify({ selected_memories: [bodyFile, descriptionFile, file] }));
  };
  const decision = await agentCtx.preStep([userMessage('Cloud Run deployment')]);
  assert.equal(decision.messages.length, 2);
  assert.doesNotMatch(prompt, /project_private_|synthetic-credential/u);
  assert.doesNotMatch(decision.messages[1].content[0].text, /project_private_|synthetic-credential/u);
});

test('a selected long note that does not fit is a pointer, never a matched slice', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t, { autoRecallMaxChars: 620 });
  await env.pctx.store.updateEntry(file, { content: [
    '## Background', '', 'Administrative context. '.repeat(180), '',
    '## Windows staging', '', 'For EALIAS use resolver-fix-v7.', 'Applies when: corporate VPN is connected.',
    'Exception: leave production untouched.', '',
    '## Linux production', '', 'For a different symptom use reboot-v1.', 'Applies when: VPN is disconnected.',
    '', '## History', '', 'An earlier EALIAS fix used retired-v2.',
  ].join('\n') });
  const decision = await agentCtx.preStep([userMessage('EALIAS on Windows staging')]);
  const text = decision.messages[1]?.content[0].text ?? '';
  assert.match(text, /use memory_read for the rest/);
  assert.doesNotMatch(text, /resolver-fix-v7|reboot-v1|retired-v2/);
  assert.ok(text.length <= 620);
});

test('recall keeps a localized exception with its procedure by attaching the whole note', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t);
  await env.pctx.store.updateEntry(file, { content: [
    '## Background', '', 'Administrative context. '.repeat(180), '',
    '## Procedure', '', 'For EALIAS in shared mode run amber-bolt-76.', '',
    '**例外：**On shared resolvers use violet-fan-93 instead.',
  ].join('\n') });
  const decision = await agentCtx.preStep([userMessage('EALIAS in shared mode')]);
  assert.match(decision.messages[1]?.content[0].text ?? '', /Administrative context[\s\S]*amber-bolt-76[\s\S]*例外：[\s\S]*violet-fan-93/u);
});

test('a note mixing environments is attached whole for a scoped question', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t);
  await env.pctx.store.updateEntry(file, { content: [
    '## Staging', '', 'KST-1205 with job report-export holding the lock: run `kestrel jobs pause report-export --env staging`.',
    'After the sync finishes, run `kestrel jobs resume report-export --env staging`.', '',
    '## Failed attempts', '', 'In staging, vacuum with bloat 6% -> 5% did not clear KST-1205 held by report-export.', '',
    '## Production', '', 'Pausing report-export in production is only an idea, not decided.',
  ].join('\n') });
  const decision = await agentCtx.preStep([userMessage('Staging KST-1205, bloat 5%, report-export holds the lock. What do I run first and after the sync?')]);
  const text = decision.messages[1]?.content[0].text ?? '';
  assert.match(text, /jobs pause report-export[\s\S]*jobs resume report-export[\s\S]*did not clear[\s\S]*only an idea/u);
  assert.doesNotMatch(text, /use memory_read for the rest/u);
});

test('a small memory is attached whole without a selector call, except notes for only the other environment', async (t) => {
  const env = await runtimeEnv(t, { recallMode: 'model' });
  const store = env.pctx.store;
  await store.saveEntry({ name: 'Kestrel conventions', type: 'project', content: 'Nightly sync starts at 03:15 UTC; alerts go to #kestrel-alerts.' });
  await store.saveEntry({ name: 'Kestrel staging lock', type: 'project', content: 'In staging, KST-1205 held by report-export: pause the job, sync, then resume it.', use: { env: ['staging'] } });
  await store.saveEntry({ name: 'Kestrel production vacuum', type: 'project', content: 'In production, vacuum only with --online after dba-duty approval.', use: { env: ['production'] } });
  await fs.writeFile(path.join(env.pctx.paths.memoryDir, 'project_secret.md'),
    '---\nname: Secret note\ndescription: API token note\ntype: project\n---\n\nToken sk-1234567890abcdef1234567890abcdef for the staging sync.\n');
  const calls = [];
  env.host.services.llm = { stream(options) { calls.push(options); return reply('{"selected_memories":[]}'); } };
  const agentCtx = fakeAgentCtx();
  env.runtime.forAgent = async () => env.pctx;
  attachRecall({ agent: { id: 'session-1', ctx: agentCtx }, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  const text = (await agentCtx.preStep([userMessage('Is the staging sync healthy?')])).messages[1]?.content[0].text ?? '';
  assert.equal(calls.length, 0, 'the selector is skipped');
  assert.match(text, /03:15 UTC/u);
  assert.match(text, /pause the job, sync, then resume it/u);
  assert.doesNotMatch(text, /dba-duty/u, 'a production-only note stays out of a staging question');
  assert.doesNotMatch(text, /sk-1234567890/u, 'a credential-bearing note stays out');
  assert.equal(env.runtime.getLastRecall('session-1').selectorReason, 'small-store');
  const again = await agentCtx.preStep([{ ...userMessage('And the staging alerts channel?'), id: 'u2' }]);
  assert.equal(again.messages.length, 1, 'notes already attached in this session are not repeated');
  assert.equal(calls.length, 0);

  const prodCtx = fakeAgentCtx();
  attachRecall({ agent: { id: 'session-2', ctx: prodCtx }, agentCtx: prodCtx, runtime: env.runtime, config: () => env.runtime.config });
  const prod = (await prodCtx.preStep([userMessage('Can the production release proceed after KST-1205?')])).messages[1]?.content[0].text ?? '';
  assert.match(prod, /dba-duty/u);
  assert.doesNotMatch(prod, /pause the job/u, 'a staging-only remedy stays out of a production session');
  assert.equal(calls.length, 0);
});

test('small-store recall defers a scoped feedback note until the task matches', async (t) => {
  const env = await runtimeEnv(t, { recallMode: 'model', recallWaitMs: 0 });
  await env.pctx.store.writeRawEntry('feedback_writing.md', { type: 'feedback', body: 'Keep explanations short.' });
  await env.pctx.store.writeRawEntry('feedback_release.md', { type: 'feedback', body: [
    'Applies when: manifest failures', '', 'Use the stage rebuild command.',
  ].join('\n'), use: { kind: 'procedure', env: ['staging'] } });
  const calls = [];
  env.host.services.llm = { stream(options) { calls.push(options); return reply('{"selected_memories":[]}'); } };
  const agentCtx = fakeAgentCtx();
  env.runtime.forAgent = async () => env.pctx;
  t.after(attachRecall({ agent: { id: 'small-store-scope', ctx: agentCtx }, agentCtx, runtime: env.runtime, config: () => env.runtime.config }));
  const text = async (query, id) => (await agentCtx.preStep([{ ...userMessage(query), id }])).messages[1]?.content[0].text ?? '';
  assert.match(await text('Please edit this introduction.', 'one'), /Keep explanations short/u);
  assert.doesNotMatch(await text('Check the staging health report.', 'two'), /stage rebuild/u);
  assert.doesNotMatch(await text('Investigate a manifest failure.', 'three'), /stage rebuild/u);
  assert.match(await text('Investigate the staging manifest failure.', 'four'), /Use the stage rebuild command/u);
  assert.equal(calls.length, 0);
});

test('recall keeps a short multi-section note in source order', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t);
  await env.pctx.store.updateEntry(file, { content: [
    '## Windows', 'Run win-fix.', 'Applies when: Windows node.', '',
    '## Linux', 'Run linux-fix.', 'Applies when: Linux node.',
  ].join('\n') });
  const decision = await agentCtx.preStep([userMessage('Compare the Windows and Linux commands')]);
  const text = decision.messages[1]?.content[0].text ?? '';
  assert.match(text, /## Windows\nRun win-fix\.\nApplies when: Windows node\.[\s\S]*## Linux\nRun linux-fix\.\nApplies when: Linux node\./);
});

test('a tight budget does not detach a recommendation from its long exception', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t, { autoRecallMaxChars: 430 });
  await env.pctx.store.updateEntry(file, { content: [
    'Use resolver-fix-v7 for EALIAS.',
    'Exception: ' + 'Do not use this if the host is acting as the shared resolver. '.repeat(8),
  ].join('\n') });
  const decision = await agentCtx.preStep([userMessage('EALIAS')]);
  const text = decision.messages[1]?.content[0].text ?? '';
  assert.match(text, /use memory_read for the rest/);
  assert.doesNotMatch(text, /resolver-fix-v7/);
  assert.ok(text.length <= 430);
});

test('a tight multi-file budget keeps a usable read pointer instead of bare file headers', async (t) => {
  const { env, agentCtx, file } = await modelRecallEnv(t, { autoRecallMaxChars: 430 });
  const store = env.pctx.store;
  await store.updateEntry(file, { content: 'Use resolver-fix-v7 for EALIAS.\nException: ' + 'Never use on shared resolvers. '.repeat(20) });
  const files = [file, 'project_maintenance_guidance.md', 'project_other_recovery_notes.md'];
  for (const name of files.slice(1)) {
    await store.writeRawEntry(name, { type: 'project', body: 'Unrelated maintenance information. '.repeat(30) });
  }
  env.host.services.llm.stream = () => reply(JSON.stringify({ selected_memories: files }));
  const decision = await agentCtx.preStep([userMessage('EALIAS')]);
  const text = decision.messages[1]?.content[0].text ?? '';
  assert.match(text, /project_deployment\.md[^\n]*\n…\(use memory_read for the rest\)/);
  assert.doesNotMatch(text, /resolver-fix-v7/);
  assert.ok(text.length <= 430);
});

test('recallMode off disables the selector', async (t) => {
  const env = await runtimeEnv(t, { recallMode: 'off' });
  await env.pctx.store.saveEntry({ name: 'deployment', type: 'project', description: 'cloud run', content: '部署走 GCP Cloud Run。' });
  const calls = [];
  env.host.services.llm = { stream() { calls.push(true); return reply('{}'); } };
  const agentCtx = fakeAgentCtx();
  env.runtime.forAgent = async () => env.pctx;
  attachRecall({ agent: { id: 's1', ctx: agentCtx }, agentCtx, runtime: env.runtime, config: () => env.runtime.config });
  const decision = await agentCtx.preStep([userMessage('把服务部署到 cloud run')]);
  assert.equal(decision.messages.length, 1);
  assert.equal(calls.length, 0);
});

test('a failed command the note lists in run brings the note without a matching error text', async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t, { __reply: '{"selected_memories":[]}' });
  const note = await env.pctx.store.saveEntry({ name: 'Schema migration', type: 'project',
    content: 'Apply the migration from the schema folder, then recheck.', use: { run: ['npm run migrate'], verify: ['npm run check'] } });
  const run = async (id, command, exitCode, turn, step) => {
    agentCtx.emit('session-1', { type: 'tool/call', data: { callId: id, turn, name: 'pwsh', arguments: { command } } });
    agentCtx.emit('session-1', { type: 'tool/result', data: { turn, message: { toolCallId: id,
      content: [{ type: 'text', text: `[exit code: ${exitCode}]` }] } } });
    return agentCtx.preStep([], undefined, undefined, { turn, step });
  };
  await agentCtx.preStep([userMessage('Ship the schema.')], undefined, undefined, { turn: 1, step: 1 });
  env.host.services.llm.stream = () => reply(JSON.stringify({ selected_memories: [note.file] }));
  assert.equal((await run('other', 'npm run lint', 8, 1, 2)).messages.length, 0);
  const next = await run('fail', 'cd app && npm run migrate --verbose', 9, 1, 3);
  assert.match(next.messages[0]?.content[0].text, /Apply the migration/u);
  await env.runtime.drain();
});

test('each new, different failure of one turn brings its own note and its own feedback record, up to three recalls', async (t) => {
  const { env, agentCtx } = await modelRecallEnv(t, { __reply: '{"selected_memories":[]}' });
  for (const id of ['HERON-501', 'HERON-502', 'HERON-503', 'HERON-504']) {
    await env.pctx.store.saveEntry({ name: `Fix ${id}`, type: 'project', content: `${id}: apply the ${id.toLowerCase()} patch.` });
  }
  let seq = 0;
  const fail = (id) => {
    agentCtx.emit('session-1', { type: 'tool/call', seq: ++seq, data: { callId: `c-${id}`, name: 'pwsh', turn: 3 } });
    agentCtx.emit('session-1', { type: 'tool/result', seq: ++seq, data: { turn: 3, message: { toolCallId: `c-${id}`,
      content: [{ type: 'text', text: `Error: ${id}\n[exit code: 9]` }] } } });
  };
  const step = (n, messages = []) => agentCtx.preStep(messages, undefined, undefined, { turn: 3, step: n });
  await step(1, [userMessage('Run the release.')]);
  const delivered = [];
  for (const [index, id] of ['HERON-501', 'HERON-502', 'HERON-503', 'HERON-504'].entries()) {
    fail(id);
    delivered.push((await step(2 + index)).messages.map((m) => m.content[0].text).join('\n'));
  }
  assert.match(delivered[0], /heron-501 patch/u);
  assert.match(delivered[1], /heron-502 patch/u);
  assert.match(delivered[2], /heron-503 patch/u);
  assert.equal(delivered[3], '', 'the fourth recall of a turn is not made');
  const failures = env.runtime.recallFeedback('session-1', env.pctx).filter(({ failure }) => failure).map(({ failure }) => failure.seq);
  assert.equal(new Set(failures).size, 3);
  await env.runtime.drain();
});

// Offline DSH 0.4 regression. Only the model is scripted. Use real forks,
// workspace membership, tool events, model selection and permanent deletion.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dreamModelOptions } from '../../src/model-slot.js';
import { createStatusService } from '../../src/status.js';
import { indexToolEvidence, readToolEvidenceIndex } from '../../src/tool-evidence.js';

export async function checkHost04({ ctx, runtime, controller, command, turn, call, plan, root }) {
  const registry = ctx.get('workspaceRegistry');
  const dirs = ['north', 'south'].map(name => path.join(root, name));
  for (const dir of dirs) await fs.mkdir(dir);
  const ws = await registry.create(dirs[0], 'Orchard');
  const agent = async ({ sessionId }) => (await controller.resolveAgent(sessionId)).agent;
  const start = async () => agent(await controller.create({ workspaceId: ws.id, agentPreset: 'standard' }));
  const setRoot = async list => registry.environments.setResources(ws.defaultEnvironmentId,
    list.map(path => ({ kind: 'dir', path })));
  const tool = (agent, name, args) => runtime.memoryTools.get(name).execute(args, { agent, sessionId: agent.id });
  const search = async (agent, query) => (await tool(agent, 'memory_search', { history: true, query })).history;
  await setRoot(dirs);
  const writer = await start();
  await command(writer, '/remember --workspace Pineapple SHARED-271 cross-repository rule');
  await call(writer, 'memory_save', { name: 'north', type: 'project', content: 'Quince ALPHA-893' });
  await setRoot(dirs.toReversed());
  const reader = await start();
  await turn(reader, 'Start the second project');
  const project = await runtime.forAgent(reader);
  assert.notEqual((await runtime.forAgent(writer)).paths.projectDir, project.paths.projectDir);
  assert.equal((await tool(reader, 'memory_search', { query: 'ALPHA-893' })).count, 0);
  const [hit] = (await tool(reader, 'memory_search', { query: 'SHARED-271' })).items;
  assert.equal(hit.scope, 'workspace');
  assert.match((await tool(reader, 'memory_read', { file: hit.file })).body, /SHARED-271/);
  assert.match(await command(reader, '/memory workspace list'), /SHARED-271/);
  await command(writer, '/memory session isolate on');
  assert.equal((await tool(reader, 'memory_search', { query: 'SHARED-271' })).count, 0);
  await command(writer, '/memory session isolate off');
  await command(reader, '/memory workspace remove ' + hit.file);
  assert.equal((await tool(reader, 'memory_search', { query: 'SHARED-271' })).count, 0);

  const parent = await start();
  await command(parent, '/memory session isolate on');
  await turn(parent, 'Parent GUAVA-739');
  const child = await agent(await controller.fork({ sessionId: parent.id }));
  const flags = async () => runtime.sessionFlags(await runtime.forAgent(child), child.id, child);
  assert.equal((await flags()).isolate, true);
  assert.equal(runtime.getInjectedText(child.id), '');
  await turn(child, 'Child CHERRY-840');
  const save = () => tool(child, 'memory_save', { type: 'project', name: 'fork', content: 'Fork note' });
  assert.equal((await save()).error, 'session-isolated');
  assert.doesNotMatch(await search(reader, 'CHERRY-840'), /CHERRY-840/);
  const sidebar = () => createStatusService(runtime).sidebar([parent.id, child.id, reader.id]);
  assert.equal((await sidebar())[child.id], 'isolated');
  await command(parent, '/memory session learn off');
  await command(parent, '/memory session isolate off');
  assert.equal((await sidebar())[child.id], 'private');
  assert.equal((await flags()).learn, false);
  await command(parent, '/memory session learn on');
  assert.equal((await flags()).learn, true);
  assert.match(await search(reader, 'CHERRY-840'), /CHERRY-840/);

  const aux = ctx.get('auxiliaryModel');
  const slots = aux.list().map(t => t.id);
  for (const name of ['cc-memory-dream', 'cc-memory-review']) assert.ok(slots.includes(name));
  const off = aux.registerPreference('cc-memory-dream', () => ({ model: 'primary', reasoningEffort: 'high' }));
  try {
    const options = await dreamModelOptions(runtime, reader, runtime.config, AbortSignal.timeout(5000));
    assert.equal(options.reasoningEffort, 'high');
    assert.equal(options.model, reader.model.current().model);
  } finally { off(); }

  // The controller keeps its writer for the life of the host. Own this
  // fixture's handle so we can close it before asking DSH for deletion.
  const owned = await ctx.get('agents').create({
    meta: { cwd: dirs[1], agentPreset: 'standard' }, agentOptions: reader.model.current(),
    setup: async scope => { await ctx.get('agentPresets').mount(scope, 'standard'); },
  });
  const source = owned.agent;
  await ws.attachSession(source.id);
  const unregister = ctx.get('tools').register({
    name: 'check_log', description: 'Read an offline synthetic log',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    execute: () => 'progress running step\n'.repeat(240) + 'error TAIL-729\n[exit code: 7]',
  });
  try {
    plan([[['check_log', { command: 'inspect synthetic' }]]]);
    await turn(source, 'Read the log');
  } finally { unregister(); }
  const service = ctx.get('sessionSearch');
  assert.ok(service.capabilities().indexedFields.includes('tool-result'));
  let page;
  for (let i = 0; i < 20; i++) {
    page = await service.search({ query: 'TAIL-729', fields: ['tool-result'], includeSessionIds: [source.id], limit: 1 });
    if (page.complete) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(page.complete, true);
  assert.equal(page.items.length, 0);
  assert.match(await search(reader, 'TAIL-729'), /TAIL-729/);
  await indexToolEvidence({ ctx, pctx: project, sessionId: source.id });
  assert.ok(await readToolEvidenceIndex(project, source.id));
  await owned.dispose();
  assert.ok(await readToolEvidenceIndex(project, source.id));
  const removed = await registry.deleteSession(source.id);
  assert.ok(removed.includes(source.id));
  await runtime.drain();
  assert.equal(await readToolEvidenceIndex(project, source.id), null);
  assert.equal((await runtime.readEvidenceFlags(project))[source.id].learn, false);
  assert.doesNotMatch(await search(reader, 'TAIL-729'), /TAIL-729/);
  return { fork: true, workspace: true, sidebar: true, nativeTail: page.items.length, recoveredTail: true, deletion: true, modelSlots: true };
}

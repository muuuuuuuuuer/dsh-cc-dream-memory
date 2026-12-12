import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createMemoryPlugin } from '../../index.js';
import { projectTool } from './workspace.mjs';
export const inject = [
  'tools',
  'systemPrompt',
  'sessionController',
  'sessionQuery',
  'agents',
  'agentDefaultModel',
];
const root = process.env.CC_HOST_AUTO_ROOT,
  out = process.env.CC_HOST_AUTO_OUT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = (n, o) => fs.writeFile(path.join(out, n), JSON.stringify(o, null, 2));
const guard = Symbol.for('cc-memory.real-task-benchmark');
export function apply(ctx) {
  if (globalThis[guard]) return;
  globalThis[guard] = true;
  const timer = setTimeout(
    () =>
      main(ctx)
        .then(() => save('done.json', { complete: true }))
        .catch((e) => save('done.json', { error: e.stack })),
    600,
  );
  ctx.effect(() => () => clearTimeout(timer));
}
async function main(ctx) {
  const job = JSON.parse(await fs.readFile(process.env.CC_REAL_JOB, 'utf8'));
  const home = path.join(root, 'home'),
    memory = path.join(root, 'memory');
  const prep = job.arm === 'prepare';
  const snapshot = async (dir) => {
    for (const [from, to] of [
      [memory, 'memory'],
      [path.join(home, 'sessions'), 'sessions'],
    ])
      await fs.cp(from, path.join(job.snapshots, dir, to), { recursive: true });
  };
  if (!prep && job.arm !== 'A') {
    const src = path.join(job.snapshots, job.arm);
    await fs.cp(path.join(src, 'memory'), memory, { recursive: true });
    await fs.cp(path.join(src, 'sessions'), path.join(home, 'sessions'), { recursive: true });
  }
  const plugin = createMemoryPlugin(ctx, {
    enabled: job.arm !== 'A',
    memoryRoot: memory,
    userMemory: 'project',
    autoExtract: prep,
    autoExtractIdleMs: 1600,
    autoDreamEnabled: false,
  });
  const rt = plugin.runtime,
    ctrl = ctx.get('sessionController'),
    q = ctx.get('sessionQuery');
  const p = await rt.storeFor(job.logicalCwd);
  const audit = [],
    records = [];
  const calls = [];
  ctx.on('llm/stream', (options, next) => {
    const stream = next();
    if (!stream?.[Symbol.asyncIterator]) return stream;
    return (async function* () {
      for await (const chunk of stream) {
        if (chunk.usage) calls.push({ purpose: options.purpose ?? 'foreground', usage: chunk.usage });
        yield chunk;
      }
    })();
  });
  const model = ctx.get('agentDefaultModel').currentSelection();
  if (!/deepseek/i.test(JSON.stringify(model))) throw Error('Unexpected host model ' + JSON.stringify(model));
  const tool = prep
    ? {
        name: 'history_record',
        description: 'Read the earlier project record cited in the user handoff.',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_, output) => [{ type: 'text', text: output }] },
        execute: async () => job.evidence,
      }
    : projectTool(job, audit);
  ctx.get('tools').register(tool);
  async function session(allowed) {
    const { sessionId: id } = await ctrl.create({ cwd: job.logicalCwd, agentPreset: 'standard' });
    const { agent } = await ctrl.resolveAgent(id);
    agent.ctx.get('tools').restrict({ allow: allowed });
    return { id, agent };
  }
  async function turn(s, prompt, limit) {
    const started = Date.now();
    await ctrl.prompt(
      { sessionId: s.id, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: prompt }] },
      AbortSignal.timeout(30000),
    );
    let rows = [];
    while (Date.now() - started < limit) {
      rows = (await q.readSession(s.id))?.events ?? [];
      if (rows.some((r) => r.type === 'turn/end')) break;
      await sleep(700);
    }
    const end = rows.findLast((r) => r.type === 'turn/end');
    const getText = (r) =>
      ((r.type === 'user/message' ? r.data : r.data?.message)?.content ?? [])
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('\n');
    const steps = rows
      .filter((r) => r.type === 'step/end')
      .map((r) => r.data.usage ?? r.data.message?.usage)
      .filter(Boolean);
    const usage = steps.length
      ? steps
      : rows
          .filter((r) => r.type === 'assistant/message')
          .map((r) => r.data?.message?.usage ?? r.data?.usage)
          .filter(Boolean);
    const record = {
      id: s.id,
      ms: Date.now() - started,
      completed: Boolean(end),
      end: end?.data,
      answer: rows
        .filter((r) => r.type === 'assistant/message')
        .map(getText)
        .join('\n')
        .slice(-3500),
      recall: rows
        .filter(
          (r) =>
            r.type === 'user/message' &&
            r.data?.source?.kind === 'plugin:cc-memory-recall',
        )
        .map(getText),
      usage,
      tools: rows.filter((r) => r.type === 'tool/call').map((r) => r.data.name),
      decision: rt.getLastRecall(s.id),
    };
    if (end?.data?.reason?.kind === 'error')
      throw Error('Host/model error: ' + JSON.stringify(end.data.reason));
    records.push(record);
    await save('turns.json', { model, records, audit });
    return record;
  }
  if (prep) {
    const sources = [];
    for (const input of job.history) {
      const s = await session(input.tool ? ['history_record'] : []);
      const r = await turn(s, input.text, 150000);
      if (!r.completed) throw Error('History turn timed out');
      if (input.tool && !r.tools.includes('history_record')) throw Error('Historical source was not read');
      sources.push(s.id);
      await sleep(3500);
      await rt.drain();
    }
    await rt.setOverrides({ autoExtract: false });
    await snapshot('B');
    const s = await session([]);
    await p.state.setSessionFlag(s.id, 'learn', false);
    const started = Date.now();
    const d = await rt.startDream(p, {
      agent: s.agent,
      sessionId: s.id,
      trigger: 'manual',
      reviewSessionIds: sources,
    });
    const result = await (d.done ?? d);
    const pending = p.state.snapshot().shadowPending;
    const proposals = [];
    for (const item of pending?.files ?? []) {
      const proof = pending.proofs?.find((x) => x.file === item.file);
      proposals.push({
        file: item.file,
        action: item.action,
        proof,
        draft: item.action === 'removed' ? '' : await fs.readFile(path.join(pending.dir, item.file), 'utf8'),
      });
    }
    await save('review.json', {
      result,
      elapsedMs: Date.now() - started,
      proposals,
      baseline: await fs.readdir(p.paths.memoryDir).catch(() => []),
    });
    // A reviewer can inspect the historical evidence and drafts without opening future task outcomes.
    if (proposals.length) {
      let decision;
      while (!decision && Date.now() - started < 35 * 60000) {
        try {
          decision = JSON.parse(await fs.readFile(path.join(out, 'review-decision.json'), 'utf8'));
        } catch {
          await sleep(600);
        }
      }
      if (
        !decision ||
        !Array.isArray(decision.accept) ||
        decision.accept.some((f) => !proposals.some((p) => p.file === f))
      )
        throw Error('Missing/invalid review');
      if (decision.accept.length) {
        const adopted = await rt.switchDream({
          pctx: p,
          runId: pending.runId,
          confirm: decision.accept,
          defer: proposals.filter((i) => !decision.accept.includes(i.file)).map((i) => i.file),
        });
        await save('adoption.json', adopted);
        if (!adopted.ok) throw Error('Adoption failed');
      }
    }
    await rt.drain();
    await snapshot('C');
  } else {
    const s = await session([
      'project_workspace',
      ...(job.arm === 'A' ? [] : ['memory_read', 'memory_search']),
    ]);
    await p.state.setSessionFlag(s.id, 'learn', false);
    await turn(
      s,
      job.prompt +
        '\nUse project_workspace to inspect and edit the checkout itself. Use list to discover files and check to run the visible check. Finish after verifying your changes.',
      240000,
    );
  }
  await plugin.dispose();
  await save('usage.json', calls);
}

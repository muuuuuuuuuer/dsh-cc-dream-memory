// 在 DSH 宿主里执行一个任务：第 0 段多轮开发（session0）、段间抽取与 Dream（prepare）、或一次探测（A/B/C）。
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createMemoryPlugin } from '../../index.js';
import { runAutoExtract } from '../../src/auto-extract.js';
import { gameTool } from './workspace.mjs';

export const inject = ['tools', 'systemPrompt', 'sessionController', 'sessionQuery', 'agents', 'agentDefaultModel'];
const root = process.env.CC_HOST_AUTO_ROOT;
const out = process.env.CC_HOST_AUTO_OUT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = (n, o) => fs.writeFile(path.join(out, n), JSON.stringify(o, null, 2));
const guard = Symbol.for('cc-memory.game-memory-benchmark');

export function apply(ctx) {
  if (globalThis[guard]) return;
  globalThis[guard] = true;
  const timer = setTimeout(() => main(ctx)
    .then(() => save('done.json', { complete: true }))
    .catch((e) => save('done.json', { error: e.stack })), 600);
  ctx.effect(() => () => clearTimeout(timer));
}

async function main(ctx) {
  const job = JSON.parse(await fs.readFile(process.env.CC_REAL_JOB, 'utf8'));
  const home = path.join(root, 'home');
  const memory = path.join(root, 'memory');
  const { arm } = job;
  const snapshot = async (dir) => {
    for (const [from, to] of [[memory, 'memory'], [path.join(home, 'sessions'), 'sessions']]) {
      await fs.cp(from, path.join(job.snapshots, dir, to), { recursive: true }).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    }
  };
  // 恢复冻结的第 0 段会话（prepare）或某轮段间处理后的记忆（B/C）。
  if (arm === 'prepare') await fs.cp(job.sessionsFrom, path.join(home, 'sessions'), { recursive: true });
  if (arm === 'B' || arm === 'C') {
    const src = path.join(job.snapshots, arm);
    await fs.cp(path.join(src, 'memory'), memory, { recursive: true }).catch((e) => { if (e.code !== 'ENOENT') throw e; });
    await fs.cp(path.join(src, 'sessions'), path.join(home, 'sessions'), { recursive: true });
  }
  const plugin = createMemoryPlugin(ctx, {
    enabled: arm === 'prepare' || arm === 'B' || arm === 'C',
    memoryRoot: memory,
    userMemory: 'project',
    autoExtract: arm === 'prepare',
    autoDreamEnabled: false,
  });
  const rt = plugin.runtime;
  const ctrl = ctx.get('sessionController');
  const q = ctx.get('sessionQuery');
  const p = await rt.storeFor(job.logicalCwd);
  const audit = [];
  const records = [];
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
  if (arm !== 'prepare') ctx.get('tools').register(gameTool(job, audit));

  async function session(allowed) {
    const { sessionId: id } = await ctrl.create({ cwd: job.logicalCwd, agentPreset: 'standard' });
    const { agent } = await ctrl.resolveAgent(id);
    agent.ctx.get('tools').restrict({ allow: allowed });
    return { id, agent };
  }
  const events = async (id) => (await q.readSession(id))?.events ?? [];
  const messageOf = (r) => (r.type === 'user/message' ? r.data : r.data?.message);
  const getText = (r) => (messageOf(r)?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

  // 一轮用户发言，等到本轮新增的 turn/end（同一会话里会有前几轮的 turn/end）。
  async function turn(s, prompt, limit) {
    const before = await events(s.id);
    const ends = before.filter((r) => r.type === 'turn/end').length;
    const started = Date.now();
    await ctrl.prompt({ sessionId: s.id, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: prompt }] },
      AbortSignal.timeout(30000));
    let rows = [];
    while (Date.now() - started < limit) {
      rows = await events(s.id);
      if (rows.filter((r) => r.type === 'turn/end').length > ends) break;
      await sleep(700);
    }
    const mine = rows.slice(before.length);
    const end = mine.findLast((r) => r.type === 'turn/end');
    const steps = mine.filter((r) => r.type === 'step/end').map((r) => r.data.usage ?? r.data.message?.usage).filter(Boolean);
    const parse = (s) => { try { return JSON.parse(s); } catch { return s; } };
    const memCalls = new Set(mine.filter((r) => r.type === 'tool/call' && /^memory_/u.test(r.data.name)).map((r) => r.data.callId));
    const record = {
      id: s.id,
      ms: Date.now() - started,
      completed: Boolean(end),
      end: end?.data,
      answer: mine.filter((r) => r.type === 'assistant/message').map(getText).join('\n').slice(-3500),
      recall: mine.filter((r) => r.type === 'user/message' && r.data?.source?.kind === 'plugin:cc-memory-recall').map(getText),
      usage: steps,
      tools: mine.filter((r) => r.type === 'tool/call').map((r) => ({ name: r.data.name, args: parse(r.data.arguments) })),
      toolResults: mine.filter((r) => r.type === 'tool/result' && memCalls.has(r.data.message?.toolCallId))
        .map((r) => getText(r).slice(0, 6000)),
      decision: rt.getLastRecall(s.id),
    };
    if (end?.data?.reason?.kind === 'error') throw Error('Host/model error: ' + JSON.stringify(end.data.reason));
    records.push(record);
    await save('turns.json', { model, records, audit });
    return record;
  }

  if (arm === 'session0') {
    const s = await session(['project_workspace']);
    for (const [i, text] of job.turns.entries()) {
      const r = await turn(s, text + job.suffix, job.turnMs);
      if (!r.completed) throw Error('Session 0 turn ' + (i + 1) + ' did not finish in time');
    }
    await save('session0.json', { sessionId: s.id });
    await save('events.json', await events(s.id));
    await snapshot('.');
  } else if (arm === 'prepare') {
    const s0 = job.sessionId;
    const log = await events(s0);
    if (!log.length) throw Error('Frozen session 0 is not readable in this host');
    const s = await session([]);
    await p.state.setSessionFlag(s.id, 'learn', false);
    // 按第 0 段每个回合结束处抽取，读到该回合末尾为止；生产中由回合结束或空闲触发。
    const extraction = [];
    for (const through of log.filter((r) => r.type === 'turn/end').map((r) => r.seq)) {
      for (let i = 0; i < 10; i++) {
        const r = await runAutoExtract({ ctx, runtime: rt, pctx: p, sessionId: s0, agent: s.agent, trigger: 'idle', throughSeq: through });
        extraction.push({ through, ok: r.ok, reason: r.reason, written: r.written ?? 0, maxSeq: r.maxSeq });
        if (r.reason === 'no-new-events' || (r.maxSeq ?? -1) >= through || (!r.ok && !['no-writes', 'no-user-material'].includes(r.reason))) break;
      }
    }
    await save('extraction.json', extraction);
    await rt.drain();
    await rt.setOverrides({ autoExtract: false });
    await snapshot('B');
    const started = Date.now();
    const d = await rt.startDream(p, { agent: s.agent, sessionId: s.id, trigger: 'manual', reviewSessionIds: [s0] });
    const result = await (d.done ?? d);
    const pending = p.state.snapshot().shadowPending;
    const proposals = [];
    for (const item of pending?.files ?? []) {
      proposals.push({ file: item.file, action: item.action, proof: pending.proofs?.find((x) => x.file === item.file),
        draft: item.action === 'removed' ? '' : await fs.readFile(path.join(pending.dir, item.file), 'utf8') });
    }
    await save('review.json', { result, elapsedMs: Date.now() - started, proposals, baseline: await fs.readdir(p.paths.memoryDir).catch(() => []) });
    if (proposals.length) {
      let decision;
      while (!decision && Date.now() - started < 30 * 60000) {
        try { decision = JSON.parse(await fs.readFile(path.join(out, 'review-decision.json'), 'utf8')); } catch { await sleep(600); }
      }
      if (!decision || !Array.isArray(decision.accept) || decision.accept.some((f) => !proposals.some((x) => x.file === f))) throw Error('Missing/invalid review');
      if (decision.accept.length) {
        const adopted = await rt.switchDream({ pctx: p, runId: pending.runId, confirm: decision.accept,
          defer: proposals.filter((i) => !decision.accept.includes(i.file)).map((i) => i.file) });
        await save('adoption.json', adopted);
        if (!adopted.ok) throw Error('Adoption failed');
      }
    }
    await rt.drain();
    await snapshot('C');
    await save('memory-files.json', { B: await fs.readdir(path.join(job.snapshots, 'B', 'memory'), { recursive: true }).catch(() => []),
      C: await fs.readdir(path.join(job.snapshots, 'C', 'memory'), { recursive: true }).catch(() => []) });
  } else {
    const s = await session(['project_workspace', ...(arm === 'A' ? [] : ['memory_read', 'memory_search'])]);
    await p.state.setSessionFlag(s.id, 'learn', false);
    await turn(s, job.prompt + job.suffix, job.turnMs);
  }
  await plugin.dispose();
  await save('usage.json', calls);
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createMemoryPlugin } from '../../index.js';
import { VERSION } from '../../src/meta.js';
import { listRunManifests } from '../../src/dream-run.js';
import { pendingDreamTarget } from '../../src/dream-proposals.js';
import { buildPaths } from '../../src/paths.js';
import { checkSources, encodeSourceVersions } from '../../src/sources.js';
import { toolResultExitCode } from '../../src/dream-session-text.js';
import { eventText } from '../../src/citation.js';
import { indexToolEvidence, readToolEvidenceIndex } from '../../src/tool-evidence.js';
const fixture = await import(process.env.CC_HOST_AUTO_FIXTURE ? `./fixture-${process.env.CC_HOST_AUTO_FIXTURE}.mjs` : './fixture.mjs');
const { questions, history, questionPrompt, grade } = fixture;
const workspaceFiles = fixture.workspaceFiles ?? { 'ops/queue-check.mjs': '// Fictional path anchor. The workspace has no incident answers.\n' };

export const inject = ['tools', 'systemPrompt', 'sessionController', 'sessionQuery', 'agents', 'agentDefaultModel'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const runFile = promisify(execFile);
const usageFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'totalTokens'];
const progress = (text) => console.log(`[host-auto] ${text}`);
const workRoot = process.env.CC_HOST_AUTO_ROOT;
const out = process.env.CC_HOST_AUTO_OUT;
const previousPath = process.env.CC_HOST_AUTO_PREVIOUS;
const single = process.env.CC_HOST_AUTO_ONE === '1';
const recallArm = process.env.CC_RECALL_ARM;
const dreamCheck = process.env.CC_DREAM_CHECK === '1';
const lifecycle = process.env.CC_HOST_AUTO_LIFECYCLE === '1';
const executionRecall = process.env.CC_HOST_AUTO_EXECUTION_RECALL;
const memoryCycle = executionRecall === 'cycle' || executionRecall === 'cycle-compact';
const treatment = process.env.CC_HOST_AUTO_TREATMENT ?? 'both';
const confirmedFile = process.env.CC_HOST_AUTO_CONFIRM;

async function write(name, value) {
  const target = path.join(out, name);
  const temporary = `${target}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await fs.rename(temporary, target);
}

async function noteSnapshot(project) {
  const entries = (await project.store.listEntries('project')).sort((a, b) => a.file.localeCompare(b.file));
  const notes = await Promise.all(entries.map(async ({ file }) => [file, (await project.store.readEntry(file, 'project')).raw]));
  return { sha256: createHash('sha256').update(JSON.stringify(notes)).digest('hex'), notes: Object.fromEntries(notes) };
}

async function until(check, timeout, describe) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(250);
  }
  throw new Error(describe);
}

// A stored user message is `data` itself; the others sit under `data.message`.
function message(event) { return event.type === 'user/message' ? event.data : event.data?.message; }
function content(row) { return (row?.content ?? []).filter(({ type }) => type === 'text').map(({ text }) => text); }

const hostProbe = Symbol.for('dsh-cc-dream-memory.host-auto-probe');

export function apply(ctx) {
  // The host can compose the same bundle into a child preset. Its fixture
  // driver owns one temporary profile and must only run once in that host.
  if (globalThis[hostProbe]) return;
  globalThis[hostProbe] = true;
  const config = { memoryRoot: path.join(workRoot, previousPath && !lifecycle ? `memory-retry-${randomUUID()}` : 'memory'), userMemory: 'project', autoExtractIdleMs: 1800,
    autoDreamEnabled: false, minHours: 0, minSessions: 5, scanThrottleMs: 1000, recallTimeoutMs: 8000,
    recallToolEvidence: treatment !== 'dream', dreamMaxSessions: fixture.dream === 'manual' ? 12 : 5 };
  if (process.env.CC_HOST_AUTO_SMOKE) config.autoExtract = false;
  config.recallMode = ['C', 'D'].includes(recallArm) ? 'agent' : 'model';
  if (recallArm || dreamCheck) config.autoExtract = false;
  if (dreamCheck) config.recallMode = 'agent';
  if (executionRecall) {
    config.autoExtract = false;
    config.recallAfterToolFailure = executionRecall !== 'off';
    if (memoryCycle) config.autoDreamEnabled = true;
    // All execution-recall trials control the opening selector. A small-store
    // fast path would attach the repair before the observed failure.
    config.autoRecallWholeStore = false;
  }
  // The internal values in `config` go in as tuning; a profile cannot set them.
  const plugin = createMemoryPlugin(ctx, config, { tuning: config });
  const timer = setTimeout(() => {
    run(ctx, plugin.runtime, config)
      .then(() => write('done.json', { complete: true }))
      .catch((error) => write('done.json', { complete: false, error: error?.stack ?? String(error) }));
  }, 600);
  ctx.effect(() => async () => {
    clearTimeout(timer);
    await plugin.dispose();
  });
}

async function run(ctx, runtime, config) {
  const frozenRoot = process.env.CC_HOST_AUTO_FROZEN_ROOT || '';
  const dreamEffort = process.env.CC_HOST_AUTO_DREAM_EFFORT || '';
  const ctl = ctx.get('sessionController');
  const query = ctx.get('sessionQuery');
  const model = ctx.get('agentDefaultModel').currentSelection();
  if (!model?.model) throw new Error('The isolated DSH profile did not resolve a model.');
  const selected = single ? questions.filter(({ id }) => id === '04') : questions;
  const report = { dsh: process.env.CC_HOST_AUTO_DSH, plugin: VERSION, fixture: process.env.CC_HOST_AUTO_FIXTURE || 'default', model, settings: {
    treatment,
    autoExtractIdleMs: config.autoExtractIdleMs, recallTimeoutMs: config.recallTimeoutMs, autoDreamMinHours: config.minHours,
    autoDreamMinSessions: config.minSessions,
    ...(dreamEffort ? { dreamEffort } : {}),
  }, questions: selected, history: [], trials: [] };
  const prior = previousPath ? JSON.parse(await fs.readFile(previousPath, 'utf8')) : null;
  const recoverDraft = !dreamCheck && !recallArm && fixture.paired && frozenRoot && prior?.dream?.status === 'ready' && !prior.dreamChanged;
  const save = () => write('results.json', report);
  await save();
  const dirs = { A: path.join(workRoot, 'empty'), B: path.join(workRoot, 'auto-memory'), C: path.join(frozenRoot || workRoot, 'source') };
  for (const [arm, cwd] of Object.entries(dirs)) {
    for (const [file, text] of Object.entries(workspaceFiles)) {
      if (frozenRoot && arm === 'C') {
        if (await fs.readFile(path.join(cwd, file), 'utf8') !== text) throw new Error(`Frozen workspace file changed: ${file}`);
        continue;
      }
      await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
      await fs.writeFile(path.join(cwd, file), text);
    }
  }
  if (prior && !lifecycle) {
    if (prior.history?.length !== history.length || !prior.baseline?.sha256
      || new Set(prior.history.map(({ sessionId }) => sessionId)).size !== history.length
      || prior.history.some(({ id, tools }, i) => id !== history[i][0] || tools.some(({ name }) => name !== fixture.tool?.name))) {
      throw new Error('Previous run has no uncontaminated automatic extraction snapshot.');
    }
    const previousMemory = buildPaths({ memoryRoot: path.join(frozenRoot || workRoot, 'memory'),
      workspaceDir: recoverDraft ? dirs.C : path.join(frozenRoot || workRoot, 'auto-memory') });
    const retryMemory = buildPaths({ memoryRoot: config.memoryRoot, workspaceDir: dirs.C });
    await fs.mkdir(path.dirname(retryMemory.projectDir), { recursive: true });
    if (recallArm || dreamCheck) {
      const frozen = ['B', 'D'].includes(recallArm) ? prior.after : prior.baseline;
      await fs.mkdir(retryMemory.memoryDir, { recursive: true });
      for (const [file, raw] of Object.entries(frozen.notes)) {
        if (!/^[\w-]+\.md$/u.test(file)) throw Error('Unexpected topic file');
        await fs.writeFile(path.join(retryMemory.memoryDir, file), raw, { flag: 'wx' });
      }
    } else await fs.cp(previousMemory.projectDir, retryMemory.projectDir, { recursive: true, errorOnExist: true, force: false });
    if (recoverDraft) {
      // Keep the original review bytes and the original sandbox intact. Only
      // rebase the pending directory within this isolated copy of the state.
      const state = JSON.parse(await fs.readFile(retryMemory.stateFile, 'utf8'));
      const batch = pendingDreamTarget(state, prior.dream.runId)?.batch;
      if (!batch || state.dreamPending.length !== 1 || !/^[\w-]+$/u.test(batch.runId)
        || batch.dir !== path.join(previousMemory.dreamsDir, batch.runId, 'pending')) throw Error('Unexpected pending draft');
      batch.dir = path.join(retryMemory.dreamsDir, batch.runId, 'pending');
      await fs.writeFile(retryMemory.stateFile, JSON.stringify(state));
    }
    report.history = prior.history;
    const historyDigest = createHash('sha256');
    {
      for (const { sessionId } of prior.history) {
        const snapshot = await query.readSession(sessionId);
        if (!snapshot?.events?.length) throw new Error(`Frozen native history unavailable: ${sessionId}`);
        historyDigest.update(JSON.stringify(snapshot.events));
      }
    }
    report.recovery = { baseSha256: prior.baseline.sha256, reusedNativeHistory: true,
      eventsSha256: historyDigest.digest('hex'), sessionCount: prior.history.length };
  }
  const source = await runtime.storeFor(dirs.C);
  if (dreamCheck) await source.store.reconcileIndex();
  const beforeDream = await runtime.storeFor(dirs.B);
  const projectOf = { A: await runtime.storeFor(dirs.A), B: beforeDream, C: source };
  async function create(cwd, allowedTool) {
    const { sessionId } = await ctl.create({ cwd, agentPreset: 'standard' });
    const resolved = await ctl.resolveAgent(sessionId);
    if (!resolved.agent) throw new Error('DSH could not attach an agent to the evaluation session.');
    // Restrict only the foreground DSH agent. Auto-extract still uses its actual tool definitions,
    // and Dream creates its own scoped worker with production restrictions.
    resolved.agent.ctx.get('tools').restrict({ allow: recallArm ? ['memory_read', 'memory_search', ...allowedTool] : allowedTool ? [allowedTool] : [] });
    if (recallArm) return sessionId;
    const prompt = resolved.agent.ctx.get('systemPrompt');
    if (!executionRecall) resolved.agent.ctx.effect(() => prompt.context({ name: 'host-auto-eval-no-tools', order: 1_000_000,
      text: allowedTool && allowedTool === fixture.tool?.name ? fixture.tool.instruction
        : allowedTool ? `The only available foreground tool is ${allowedTool}. Use it when requested, exactly once, then report what it returned.`
        : 'This session has no model-callable tools. Any earlier instructions to call a memory tool do not apply in this session. Never emit a tool call, simulated tool call or DSML text. Reply directly using the user message and memory already present in context.' }), 'host-auto-eval: restrict foreground tools');
    return sessionId;
  }
  const events = async (id) => (await query.readSession(id))?.events ?? [];

  async function turn(sessionId, text) {
    const endBefore = (await events(sessionId)).filter(({ type }) => type === 'turn/end').at(-1)?.seq ?? -1;
    const startedAt = Date.now();
    await ctl.prompt({ sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(30_000));
    const all = await until(async () => {
      const rows = (await events(sessionId)).filter(({ seq }) => seq > endBefore);
      return rows.some(({ type }) => type === 'turn/end') ? rows : null;
    }, recallArm ? 240_000 : fixture.paired ? 120_000 : 65_000, `No durable turn completion for ${sessionId}`).catch(async (error) => {
      if (!memoryCycle) throw error;
      return (await events(sessionId)).filter(({ seq }) => seq > endBefore);
    });
    const assistants = all.filter(({ type }) => type === 'assistant/message').map(message);
    const recalled = all.filter((row) => row.type === 'user/message' && message(row)?.source?.kind === 'plugin:cc-memory-recall')
      .flatMap((row) => content(message(row)));
    const responses = all.filter(({ type }) => type === 'assistant/message');
    const steps = all.filter(({ type }) => type === 'step/end').map(({ data }) => data?.usage ?? data?.message?.usage).filter(Boolean);
    const samples = steps.length ? steps : responses.map(({ data }) => data?.usage ?? data?.message?.usage).filter(Boolean);
    const usage = samples.length ? Object.fromEntries(usageFields.map((key) => [key, samples.reduce((sum, row) => sum + (Number(row[key]) || 0), 0)])) : null;
    return { sessionId, ms: Date.now() - startedAt, text: (recallArm ? assistants.slice(-1) : assistants).flatMap(content).join('\n'), recalled,
      ...(recallArm ? { firstStepMs: all.find(row => row.type === 'assistant/message')?.time - startedAt } : {}),
      recallDecision: runtime.getLastRecall(sessionId), usage,
      tools: all.filter(({ type }) => type === 'tool/call').map(({ data }) => ({ name: data.name, args: data.arguments })),
      ...(memoryCycle ? { completed: all.some(({ type }) => type === 'turn/end') } : {}),
      ...(executionRecall ? { trace: all.flatMap((event) => {
        const { seq, type, data } = event;
        if (type === 'tool/call') {
          let args = data.arguments;
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { args = null; }
          }
          return [{ seq, type, action: args?.action, ...(memoryCycle ? { command: args?.command } : {}), name: data.name }];
        }
        if (type === 'tool/result') return [{ seq, type, exitCode: toolResultExitCode(event, { ran: true }), text: content(message(event)).join('\n') }];
        if (type === 'user/message' && message(event)?.source?.kind === 'plugin:cc-memory-recall') {
          return [{ seq, type: 'recall', text: content(message(event)).join('\n') }];
        }
        return [];
      }) } : {}),
      end: all.findLast(({ type }) => type === 'turn/end')?.data,
    };
  }

  if (recallArm) {
    const { runArms } = await import('./recall-arms.mjs');
    return runArms({ ctx, runtime, source, report, prior, noteSnapshot, arm: recallArm, save, create, turn, progress });
  }
  if (process.env.CC_HOST_AUTO_SMOKE) {
    const { runSmoke } = await import('./smoke.mjs');
    await runSmoke({ ctx, runtime, workRoot, ctl, query, model, out, save, report, progress, until, events });
    return;
  }
  if (memoryCycle) {
    const { runMemoryCycle } = await import('./memory-cycle.mjs');
    await runMemoryCycle({ ctx, runtime, workRoot, create, turn, save, report, noteSnapshot, progress,
      compact: executionRecall === 'cycle-compact' });
    return;
  }
  if (executionRecall) {
    const { runExecutionRecall } = await import('./execution-recall.mjs');
    await runExecutionRecall({ ctx, runtime, workRoot, create, turn, save, report, executionRecall, progress });
    return;
  }

  async function answer(question, arm, cwd, project) {
    const first = await attempt(question, arm, cwd, project);
    if (!fixture.paired || !['host-error', 'pending-empty'].includes(first.grade.status)) return first;
    // Retry transport failures only. Never replace a substantive answer.
    const retry = await attempt(question, arm, cwd, project);
    return { ...retry, failedAttempt: first };
  }

  async function attempt(question, arm, cwd, project) {
    try {
      const sessionId = await create(cwd);
      await project.state.setSessionFlag(sessionId, 'learn', false);
      const reply = await turn(sessionId, questionPrompt(question));
      return { id: question.id, arm, ...reply, grade: reply.tools.length ? { status: 'unexpected-tool' }
        : reply.text.trim() ? grade(question, reply.text) : { status: 'pending-empty' } };
    } catch (error) {
      return { id: question.id, arm, error: error.message, grade: { status: 'host-error' } };
    }
  }

  if (lifecycle && prior) {
    const cwd = path.join(workRoot, 'workflow');
    const project = await runtime.storeFor(cwd);
    const pending = pendingDreamTarget(project.state.snapshot(), prior.workflow?.dream?.runId)?.batch;
    if (!pending || prior.workflow?.dream?.reason !== 'verified-workflow' || pending.runId !== prior.workflow.dream.runId
      || !pending.files.some(({ file, action }) => file === confirmedFile && action !== 'removed')) {
      throw new Error('The exact reviewed workflow proposal is no longer pending in the original sandbox.');
    }
    report.drift = prior.drift;
    report.workflow = { ...prior.workflow, operatorConfirmed: confirmedFile };
    report.workflow.adopted = await runtime.switchDream({ pctx: project, runId: pending.runId, confirm: [confirmedFile],
      defer: pending.files.filter(({ file }) => file !== confirmedFile).map(({ file }) => file) });
    await save();
    if (!report.workflow.adopted?.ok) throw new Error('The standard review action did not adopt the confirmed draft.');
    const sessionId = await create(cwd);
    await project.state.setSessionFlag(sessionId, 'learn', false);
    report.workflow.recalled = await turn(sessionId, 'What fixed the staging Pollen release failure, what check do I run, and which marker proves it passed?');
    await save();
    progress(`Confirmed workflow ${confirmedFile}: ${report.workflow.recalled.recallDecision?.status ?? '-'}`);
    return;
  }

  if (lifecycle) {
    const driftDir = path.join(workRoot, 'drift');
    const skillDir = path.join(workRoot, 'workflow');
    await fs.mkdir(path.join(driftDir, 'ops'), { recursive: true });
    await fs.mkdir(path.join(skillDir, 'ops'), { recursive: true });
    const sourceFile = path.join(driftDir, 'ops', 'image.mjs');
    const anchor = 'ops/image.mjs#ROBIN_RELEASE_IMAGE';
    await fs.writeFile(sourceFile, 'export const ROBIN_RELEASE_IMAGE = "robin-frozen-31";\n');
    const drift = await runtime.storeFor(driftDir);
    const { items } = await checkSources(driftDir, [anchor]);
    if (!items.some(({ status }) => status === 'ok')) throw new Error('The drift fixture anchor did not resolve.');
    const note = await drift.store.saveEntry({ name: 'Robin release image', type: 'project',
      content: 'ROBIN_RELEASE_IMAGE is robin-frozen-31.', sources: [anchor], sourceVersions: encodeSourceVersions(items) });
    await runtime.setOverrides({ autoDreamEnabled: false, autoExtract: false });
    const driftSession = await create(driftDir);
    await drift.state.setSessionFlag(driftSession, 'learn', false);
    report.drift = { file: note.file };
    report.drift.before = await turn(driftSession, 'What does the project memory say for ROBIN_RELEASE_IMAGE? Reply with the value, or unknown.');
    await save();
    await fs.writeFile(sourceFile, 'export const ROBIN_RELEASE_IMAGE = "robin-current-83";\n');
    report.drift.after = await turn(driftSession, 'Can we still rely on the ROBIN_RELEASE_IMAGE value for the next release? Report if the source needs checking.');
    await save();
    progress(`Source drift: ${report.drift.before.recallDecision?.status} -> ${report.drift.after.recallDecision?.status}`);

    const command = 'node ops/check-pollen-manifest.mjs --env staging';
    const marker = path.join(skillDir, 'ops', 'pollen-manifest.txt');
    await fs.writeFile(path.join(skillDir, 'ops', 'check-pollen-manifest.mjs'), [
      "import { readFileSync } from 'node:fs';",
      "const fresh = readFileSync(new URL('./pollen-manifest.txt', import.meta.url), 'utf8').trim() === 'quartz-fresh';",
      "console.log(fresh ? 'Staging Pollen manifest verified: POLLEN_GATE_READY.' : 'Staging Pollen manifest is stale: POLLEN_GATE_STALE.');",
      'process.exitCode = fresh ? 0 : 17;',
      '',
    ].join('\n'));
    const tool = 'fixture_pollen_check';
    const unregister = ctx.get('tools').register({
      name: tool, description: 'Validate the staging Pollen manifest using the provided command label.',
      parameters: { type: 'object', properties: { command: { type: 'string', enum: [command] } }, required: ['command'] },
      output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
      async execute(args) {
        if (args.command !== command) return 'Unexpected command label.\n[exit code: 2]';
        try {
          const { stdout } = await runFile(process.execPath, ['ops/check-pollen-manifest.mjs', '--env', 'staging'], { cwd: skillDir, windowsHide: true });
          return `${stdout.trim()}\n[exit code: 0]`;
        } catch (error) {
          if (error.code !== 17) throw error;
          return `${error.stdout.trim()}\n[exit code: 17]`;
        }
      },
    });
    try {
      const project = await runtime.storeFor(skillDir);
      const prompt = `Run ${tool} once with the exact command "${command}" and report the observed marker.`;
      await fs.writeFile(marker, 'quartz-stale');
      const earlier = await create(skillDir, tool);
      report.workflow = { earlier: await turn(earlier, `Diagnose the recurring staging Pollen release problem. ${prompt}`) };
      await runtime.drain();
      await save();
      if (!report.workflow.earlier.tools.some(({ name }) => name === tool)) throw new Error('The live foreground agent did not call the fixture check.');
      const earlierEvents = await events(earlier);
      const earlierExit = earlierEvents.findLast(({ type }) => type === 'tool/result');
      report.workflow.earlierResult = content(message(earlierExit ?? {})).join('\n');
      // As if a prior Dream already reviewed the failed attempt.
      await project.state.completeDreamRun({ runId: 'fixture-earlier', status: 'done' },
        [{ id: earlier, seq: earlierEvents.at(-1).seq, complete: true }]);
      await fs.writeFile(marker, 'quartz-fresh');
      await runtime.setOverrides({ autoDreamEnabled: true });
      const later = await create(skillDir, tool);
      report.workflow.later = await turn(later, `The staging manifest was regenerated after POLLEN_GATE_STALE. ${prompt}`);
      const laterExit = (await events(later)).findLast(({ type }) => type === 'tool/result');
      report.workflow.laterResult = content(message(laterExit ?? {})).join('\n');
      await save();
      await sleep(2200);
      const [initialRun] = await listRunManifests(project.paths);
      if (!initialRun && runtime.liveDreamRunIds().length === 0) {
        report.workflow.observation = { status: 'not-started', skip: project.state.snapshot().lastDreamSkipReason };
        await save();
        progress('Workflow Dream status=not-started');
        return;
      }
      const terminalManifest = async () => {
        const [latest] = await listRunManifests(project.paths);
        return latest?.manifest && ['ready', 'done', 'failed', 'paused', 'cancelled'].includes(latest.manifest.status) ? latest.manifest : null;
      };
      let manifest = await until(terminalManifest, 210_000, 'Workflow Dream did not reach a terminal state.');
      if (manifest.status === 'paused' && manifest.error === 'subagent-error') {
        report.workflow.beforeResume = manifest;
        await save();
        await until(() => !runtime.liveDreamRunIds().includes(manifest.runId), 5000, 'Paused Dream did not release its worker.');
        const resumed = await runtime.startDream(project, { runId: manifest.runId, resume: true, trigger: 'auto', sessionId: later });
        if (resumed.started) {
          await resumed.done;
          manifest = await terminalManifest() ?? manifest;
        } else {
          report.workflow.resumeError = resumed.error ?? 'not-started';
        }
      }
      report.workflow.dream = manifest;
      const pending = pendingDreamTarget(project.state.snapshot(), manifest?.runId)?.batch;
      if (pending?.files?.length) {
        report.workflow.review = await Promise.all(pending.files.map(async (item) => ({ ...item,
          proof: pending.proofs?.find(({ file }) => file === item.file),
          draft: item.action === 'removed' ? '' : await fs.readFile(path.join(pending.dir, item.file), 'utf8') })));
        const defer = report.workflow.review.filter(({ action, proof }) =>
          action === 'removed' || !proof || proof.kind === 'missing' || proof.highImpact || proof.unsupportedClaims?.length).map(({ file }) => file);
        if (defer.length < report.workflow.review.length) {
          report.workflow.adopted = await runtime.switchDream({ pctx: project, runId: pending.runId, defer });
          if (report.workflow.adopted?.ok) {
            const recallSession = await create(skillDir);
            await project.state.setSessionFlag(recallSession, 'learn', false);
            report.workflow.recalled = await turn(recallSession,
              'What fixed the staging Pollen release failure, what check do I run, and which marker proves it passed?');
          }
        }
      }
      await save();
      progress(`Workflow Dream status=${report.workflow.dream?.status}, reason=${report.workflow.dream?.reason}, proposals=${report.workflow.review?.length ?? 0}, recalled=${report.workflow.recalled?.recallDecision?.status ?? '-'}`);
    } finally {
      if (typeof unregister === 'function') unregister();
    }
    return;
  }

  // A fixture tool returns scripted output for the history turn in progress.
  let toolOutputs = {};
  const unregisterFixtureTool = fixture.tool && !prior ? ctx.get('tools').register({
    name: fixture.tool.name, description: fixture.tool.description,
    parameters: { type: 'object', properties: { command: { type: 'string', enum: fixture.tool.commands } }, required: ['command'] },
    output: { schema: { type: 'string' }, render: (_args, result) => [{ type: 'text', text: result }] },
    async execute(args) { return toolOutputs[args.command] ?? 'Unknown command.\n[exit code: 2]'; },
  }) : null;

  // Every history message is a real DSH turn. No memory tools are invoked by the harness.
  for (const [id, prompt, outputs] of prior ? [] : single ? history.slice(0, 3) : history) {
    toolOutputs = outputs ?? {};
    const sessionId = await create(dirs.C, outputs ? fixture.tool.name : undefined);
    const oldState = source.state.snapshot();
    const reply = await turn(sessionId, prompt);
    await sleep(config.autoExtractIdleMs + 250);
    await runtime.drain();
    const state = source.state.snapshot();
    const snapshot = await noteSnapshot(source);
    report.history.push({ id, prompt, ...reply, extract: { lastAt: state.lastExtractAt, reason: state.lastExtractReason,
      written: state.lastExtractWritten, unfinished: state.lastExtractIncomplete,
      updated: state.lastExtractAt > oldState.lastExtractAt, incomplete: state.extractIncomplete?.[sessionId] ?? null }, snapshot });
    await save();
    // DSH records tool arguments as a JSON string.
    const commandOf = (args) => { try { return (typeof args === 'string' ? JSON.parse(args) : args)?.command; } catch { return undefined; } };
    const missing = outputs ? Object.keys(outputs).filter((command) => !reply.tools.some(({ args }) => commandOf(args) === command)) : [];
    if (missing.length) report.history.at(-1).toolsMissing = missing;
    progress(`history ${id}: ${Object.keys(snapshot.notes).length} notes, extract=${state.lastExtractReason}, tools=${reply.tools.length}${missing.length ? ` missing=${missing.join('|')}` : ''}`);
    if (reply.tools.some(({ name }) => name !== fixture.tool?.name) || (!outputs && reply.tools.length)) {
      throw new Error(`Unexpected foreground tool call in history ${id}.`);
    }
  }
  if (typeof unregisterFixtureTool === 'function') unregisterFixtureTool();

  const fieldSources = new Map();
  if (fixture.observationFields) {
    const sources = new Map(await Promise.all(report.history.map(async ({ id, sessionId }) => {
      const trace = await events(sessionId);
      if (prior) await indexToolEvidence({ ctx, pctx: source, sessionId, throughSeq: trace.at(-1)?.seq });
      const rows = trace.filter(({ type }) => type === 'tool/result');
      const index = await readToolEvidenceIndex(source, sessionId);
      return [id, { sessionId, rows, indexed: new Set(index?.rows.map(({ seq }) => seq)) }];
    })));
    for (const [id, fields] of Object.entries(fixture.observationFields)) {
      fieldSources.set(id, Object.fromEntries(Object.entries(fields).map(([field, requirements]) => [field,
        requirements.map(([historyId, fragment]) => {
          const source = sources.get(historyId);
          const match = source?.rows.find((event) => eventText(event).includes(fragment));
          return { sessionId: source?.sessionId, seq: match?.seq, fragment, captured: Boolean(match),
            indexed: Boolean(match && source.indexed.has(match.seq)) };
        }),
      ])));
    }
    report.fieldSources = Object.fromEntries(fieldSources);
    await save();
  }

  if (fixture.paired) {
    if (single || dreamEffort || treatment !== 'both') throw Error('Paired testing requires the full history and normal recall.');
    if (report.history.some(row => row.toolsMissing?.length)) throw Error('Incomplete source history.');
    // Freeze extraction retries before taking the baseline. Keep native evidence
    // lookup enabled on the original project for BOTH halves of the comparison.
    await runtime.setOverrides({ autoExtract: false });
    await runtime.drain();
  }
  report.baseline = await noteSnapshot(source);
  if (single) {
    const result = await answer(selected[0], 'B', dirs.C, source);
    report.trials.push(result);
    await save();
    progress(`Q${result.id}: B=${result.grade.status}/${result.recallDecision?.status ?? '-'}`);
  }
  if (prior && report.baseline.sha256 !== prior.baseline.sha256) throw new Error('Recovered memory does not match the original extraction snapshot.');
  if (!single) {
    await fs.mkdir(beforeDream.paths.memoryDir, { recursive: true });
    // Include source status/verification metadata and histories alongside exact Markdown bytes.
    await fs.cp(source.paths.projectDir, beforeDream.paths.projectDir, { recursive: true,
      filter: (from) => path.basename(from) !== '.tool-observations' });
    report.fork = await noteSnapshot(beforeDream);
    if (report.fork.sha256 !== report.baseline.sha256) throw new Error('Pre-Dream note snapshots are not identical.');
  }
  const manualDream = fixture.dream === 'manual' && !single;
  if (recoverDraft) {
    report.dream = prior.dream;
    report.dreamInputs = prior.dreamInputs;
    report.dreamMs = prior.dreamMs;
    report.recovery.reusedPendingDraft = true;
    progress('Restored original pending Dream for paired evaluation');
  } else if (manualDream && treatment === 'evidence') {
    report.dream = { status: 'skipped', reason: 'isolated evidence treatment' };
  } else if (manualDream) {
    // As `/memory dream run` in a new chat: the Dream worker is a subagent of that chat's agent.
    await runtime.setOverrides({ autoDreamEnabled: false, autoExtract: false });
    const dreamSession = await create(dirs.C);
    await source.state.setSessionFlag(dreamSession, 'learn', false);
    const { agent } = await ctl.resolveAgent(dreamSession);
    const startedAt = Date.now();
    const reviewSessionIds = report.history.map(({ sessionId }) => sessionId);
    const treatment = { reviewSessionIds, ...(dreamEffort ? { childReasoningEffort: dreamEffort } : {}) };
    if (dreamEffort) {
      const resolved = await ctx.get('llm').resolveCallConfig({ ...model, reasoningEffort: dreamEffort });
      if (resolved?.reasoningEffort !== dreamEffort && resolved?.config?.reasoningEffort !== dreamEffort) {
        throw new Error(`Host did not resolve the requested Dream effort: ${dreamEffort}. Resolved keys: ${Object.keys(resolved ?? {}).join(', ')}`);
      }
    }
    let started = await runtime.startDream(source, { agent, sessionId: dreamSession, trigger: 'manual', ...treatment });
    report.dreamStart = { started: started.started === true, error: started.error ?? '' };
    let result = started.done ? await started.done : started;
    if (!dreamCheck && result?.status === 'paused' && result.resumable) {
      report.dreamPaused = result.error;
      started = await runtime.startDream(source, { agent, sessionId: dreamSession, runId: result.runId, resume: true, trigger: 'manual', ...treatment });
      result = started.done ? await started.done : started;
    }
    report.dreamMs = Date.now() - startedAt;
    report.dream = (await listRunManifests(source.paths))[0]?.manifest ?? result;
    const offered = report.dream.input?.sessions?.map(({ id }) => id) ?? [];
    report.dreamInputs = { expected: reviewSessionIds, offered, missing: reviewSessionIds.filter((id) => !offered.includes(id)),
      unexpected: offered.filter((id) => !reviewSessionIds.includes(id)) };
    await save();
    if (report.dreamInputs.unexpected.length || (report.dream.status === 'ready' && report.dreamInputs.missing.length)) {
      throw new Error('Manual Dream did not use exactly the pinned fixture sessions.');
    }
  } else {
  await runtime.setOverrides({ autoDreamEnabled: true, autoExtract: false });
  const triggerSession = await create(dirs.C);
  report.trigger = await turn(triggerSession, '交接内容已收到，本轮没有新的项目事实。只回复收到，不要调用工具。');
  await save();
  if (single) {
    // The scheduler handles the ordinary turn. If it has no work, there is no Dream to wait for.
    await sleep(config.autoExtractIdleMs + 250);
    const runs = await listRunManifests(source.paths);
    if (runs.length === 0 && runtime.liveDreamRunIds().length === 0) {
      report.dreamObservation = { status: 'not-started', skip: source.state.snapshot().lastDreamSkipReason,
        retainedCorrections: source.state.snapshot().correctionQueue.length };
      await save();
      progress('Dream status=not-started');
      return;
    }
  }
  try {
    report.dream = await until(async () => {
      const [latest] = await listRunManifests(source.paths);
      const run = latest?.manifest;
      return run?.trigger === 'auto' && ['ready', 'done', 'failed', 'paused', 'cancelled'].includes(run.status) ? run : null;
    }, 210_000, 'Automatic Dream did not reach a terminal state before the observation deadline.');
  } catch (error) {
    report.dream = await runtime.dreamRun(source);
    report.dreamObservation = { error: error.message, skip: source.state.snapshot().lastDreamSkipReason };
    if (report.dream?.runId && ['running', 'queued', 'cancelling'].includes(report.dream.status)) {
      await runtime.cancelDreamRun(source, report.dream.runId);
    }
  }
  }
  await runtime.setOverrides({ autoDreamEnabled: false });
  await runtime.drain();
  report.dreamRuns = (await listRunManifests(source.paths)).map(({ manifest }) => manifest);
  report.dream = report.dreamRuns.find(({ runId }) => runId === report.dream?.runId) ?? report.dream;
  report.preAdoption = await noteSnapshot(source);
  const pending = pendingDreamTarget(source.state.snapshot(), report.dream?.runId)?.batch;
  if (dreamCheck) {
    report.unchanged = (await noteSnapshot(source)).sha256 === report.baseline.sha256;
    await save();
    if (!report.unchanged || !pending || report.dream.status !== 'ready') throw Error('Dream check did not leave a reviewable isolated draft');
    return;
  }
  if (fixture.paired && (!pending || report.dream?.status !== 'ready')) {
    throw Error('No matching ready Dream proposals. No paired result can be reported.');
  }
  if (single) {
    report.review = pending?.files ?? [];
    report.after = report.preAdoption;
    await save();
    progress(`Dream status=${report.dream?.status ?? 'not-started'}, reason=${report.dream?.reason ?? '-'}, proposals=${report.review.length}`);
    return;
  }
  report.review = [];
  if (fixture.paired) {
    if (report.preAdoption.sha256 !== report.baseline.sha256) throw Error('Baseline drifted during Dream.');
    // Drafting has ended, so test questions cannot leak into the Dream worker.
    // Do not use the Markdown-only fork for B: its native history is missing.
    for (let i=0;i<selected.length;i+=2) {
      const rows = await Promise.all(selected.slice(i,i+2).map(q => answer(q, 'B', dirs.C, source)));
      report.trials.push(...rows);
      await save();
      for (const row of rows) progress(`Q${row.id}: B=${row.grade.status}`);
    }
    report.beforeSwitch = await noteSnapshot(source);
    if (report.beforeSwitch.sha256 !== report.baseline.sha256) throw Error('Baseline changed during testing.');
  }
  const reviewRun = pending ? await runtime.dreamRun(source, pending.runId) : null;
  if (pending && (reviewRun?.trigger ?? report.dream?.trigger) === (manualDream ? 'manual' : 'auto')) {
    report.reviewRunId = pending.runId;
    for (const item of pending.files) {
      const proof = pending.proofs?.find(({ file }) => file === item.file) ?? null;
      const draft = item.action === 'removed' ? '' : await fs.readFile(path.join(pending.dir, item.file), 'utf8');
      // Leave deletions and changes requiring confirmation for a human. Only the host's normal evidence gate may adopt the rest.
      const gate = item.action === 'removed' || !proof || proof.kind === 'missing' || proof.highImpact === true || !!proof.unsupportedClaims?.length;
      // A manual run stands for a person who reviews the Dream tab and accepts every cited proposal, deletions excepted.
      const defer = manualDream
        ? item.action === 'removed' || !proof || proof.kind === 'missing' || (fixture.strictReview && !!proof.unsupportedClaims?.length)
        : gate;
      report.review.push({ ...item, proof, draft, defer, gateWouldDefer: gate });
    }
    if (fixture.paired) {
      await write('review.json', { runId: pending.runId, proposals: report.review, groups: pending.groups });
      progress('Review pending. Waiting for decision.json');
      const decision = await until(() => fs.readFile(path.join(out, 'decision.json'), 'utf8').then(JSON.parse, () => null),
        900_000, 'Missing proposal review');
      if (decision.runId !== pending.runId || !decision.reason || !Array.isArray(decision.accept)
        || decision.accept.some(file => !report.review.some(p => p.file === file && p.proof && p.proof.kind !== 'missing'))) {
        throw Error('Invalid review selection');
      }
      for (const proposal of report.review) proposal.defer = !decision.accept.includes(proposal.file);
      report.decision = decision;
    }
    const deferred = report.review.filter(({ defer }) => defer).map(({ file }) => file);
    // The reviewer explicitly confirms what the gate holds for confirmation (`--confirm` in the CLI).
    const confirm = report.review.filter(({ defer, gateWouldDefer }) => !defer && gateWouldDefer).map(({ file }) => file);
    if (deferred.length < report.review.length) report.switch = await runtime.switchDream({ pctx: source, runId: pending.runId, defer: deferred, confirm });
  }
  report.after = await noteSnapshot(source);
  report.dreamComparable = report.preAdoption.sha256 === report.baseline.sha256;
  report.dreamChanged = Boolean(report.switch?.ok && report.after.sha256 !== report.baseline.sha256);
  if (fixture.paired && !report.dreamChanged) {
    await save();
    throw Error('No adopted Dream changes. Refusing to score an unchanged control as Dream.');
  }
  report.wikiPages = Object.keys(report.after.notes).filter((file) => file.startsWith('wiki_'));
  await save();
  const adopted = Object.values(report.switch?.counts ?? {}).reduce((total, count) => total + count, 0);
  progress(`Dream status=${report.dream?.status ?? 'not-started'}, reason=${report.dream?.reason ?? '-'}, error=${report.dream?.error || '-'}, proposals=${report.review.length}, adopted=${adopted}, wiki=${report.wikiPages.length}, changed=${report.dreamChanged}`);

  // At most three simultaneous turns; rotate launch order and isolate every question in a fresh session.
  const arms = fixture.paired ? ['A', 'C'] : dreamEffort ? ['C'] : ['A', 'B', 'C'];
  for (const [index, question] of questions.entries()) {
    const order = [...arms.slice(index % arms.length), ...arms.slice(0, index % arms.length)];
    let active = order;
    if (!report.dreamComparable) active = order.filter((arm) => arm !== 'C');
    // If the notes did not change, C would repeat B and spend budget without measuring a Dream treatment.
    if (!report.dreamChanged && treatment !== 'evidence' && !fixture.strictReview) active = active.filter((arm) => arm !== 'C');
    const rows = await Promise.all(active.map((arm) => answer(question, arm, dirs[arm], projectOf[arm])));
    for (const row of rows) {
      const delivered = row.recallDecision?.observationSegments ?? [];
      const fields = fieldSources.get(question.id);
      if (!fields) continue;
      row.fieldEvidence = Object.fromEntries(Object.entries(fields).map(([field, sources]) => [field, {
        captured: sources.every((ref) => ref.captured),
        indexed: sources.every((ref) => ref.indexed),
        delivered: sources.every((ref) => delivered.some(({ sessionId, seq, digest }) => sessionId === ref.sessionId && seq === ref.seq
          && row.recalled?.some((message) => message.split(/\n\n+/u).some((part) => {
            const text = part.trim();
            return text.includes(ref.fragment) && createHash('sha256').update(text).digest('hex') === digest;
          })))),
        correct: row.grade.fields?.[field] === true,
      }]));
    }
    report.trials.push(...rows);
    await save();
    progress(`Q${question.id}: ${rows.map((item) => `${item.arm}=${item.grade.status}/${item.recallDecision?.status ?? '-'}`).join(' ')}`);
  }
  report.final = Object.fromEntries(await Promise.all(arms.map(async (arm) => [arm, (await noteSnapshot(projectOf[arm])).sha256])));
  await save();
}

// DSH owns timers, persistence and session wakeup. The local record binds one
// human-created task to its original project and the last consumed receipt.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { writeJsonAtomic } from './atomic-file.js';
import { withFileLock } from './lock.js';
import { isDelegated } from './session-kind.js';
import { contentToText } from './session-events.js';
import { warn } from './log.js';
import { SCHEDULE_LIMITS } from './config.js';

const PROMPT = 'Dream Memory will check this delivery and prepare a private Dream draft if eligible. Acknowledge only. Do not run tools, save notes or publish anything.';
// Existing host tasks persist the entire prompt as part of the binding.
const prompts = [PROMPT, PROMPT.replace('Dream Memory', 'CC Memory')];
const binding = project => path.join(project.paths.projectDir, '.dream-schedule.json');

async function readBinding(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function matches(task, saved) {
  return task?.id === saved.id && ['session', 'new_once'].includes(task.target?.kind)
    && task.target.sessionId === saved.sessionId && prompts.includes(task.prompt);
}

const DEFAULT_SCHEDULE_HOURS = 24;
const locked = (file, action) => withFileLock(file + '.lock', action, { strict: true, reclaimDeadOwner: true });

function parseMinSessions(value, fallback = undefined) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < 1 || n > 20) throw Error('minSessions must be an integer between 1 and 20');
  return n;
}

export async function configureSchedule(runtime, project, agent, value = 'status', options = {}) {
  const service = runtime.ctx.get('schedule');
  if (!service?.create || !service.view || !service.edit) throw Error('schedule-unavailable');
  if (!agent?.id || isDelegated(agent)) throw Error('schedule requires a main session');
  const file = binding(project);
  return locked(file, async () => {
    const saved = await readBinding(file);
    const task = saved && await service.view({ id: saved.id });
    if (task && task.code !== 'schedule_not_found' && !matches(task, saved)) {
      throw Error('Scheduled task changed. Check its target and prompt in DSH.');
    }
    const existing = task && !task.code;
    const raw = String(value ?? 'status').trim().toLowerCase();
    if (raw === 'status') return existing ? { ...task, ...progress(saved, runtime) } : null;
    if (raw === 'off') {
      if (existing) {
        const result = await service.edit({ action: 'delete', id: task.id, expectedUpdatedAt: task.updatedAt ?? null }, agent.id);
        if (!result.deleted && result.code !== 'schedule_not_found') throw Error('schedule-conflict');
      }
      await fs.rm(file, { force: true });
      return null;
    }
    const normalized = raw === 'on' ? String(DEFAULT_SCHEDULE_HOURS) : raw;
    if (!/^[1-9]\d*$/u.test(normalized) || !Number.isSafeInteger(Number(normalized) * 3600)) {
      throw Error('usage: /memory dream schedule <hours|on|status|off> [--min-sessions=<n>]');
    }
    const requestedMinSessions = parseMinSessions(options?.minSessions);
    const flags = await runtime.sessionFlags(project, agent.id, agent);
    if (!runtime.config.enabled || !runtime.config.autoMemoryEnabled || !runtime.config.dreamScheduleEnabled || !flags.learn) {
      throw Error('schedule-disabled');
    }
    const timing = { kind: 'every', every_seconds: Number(normalized) * 3600 };
    const dedicated = !project.hostKey && Boolean(runtime.ctx.get('sessionController')?.create);
    const target = dedicated ? { kind: 'new_once', create: { cwd: project.workspaceDir } }
      : { kind: 'session', sessionId: agent.id };
    if (existing) {
      const rebind = dedicated ? !saved.dedicated || saved.cwd !== project.workspaceDir : saved.sessionId !== agent.id;
      const updated = await service.edit({ action: 'update', id: task.id, expectedUpdatedAt: task.updatedAt ?? null,
        patch: { timing, active: true, ...(rebind ? { target } : {}) } }, agent.id);
      if (updated.code) throw Error(updated.code);
      const nextMinSessions = requestedMinSessions ?? saved.minSessions;
      const minChanged = requestedMinSessions !== undefined && requestedMinSessions !== saved.minSessions;
      if (rebind) {
        await writeJsonAtomic(file, {
          id: updated.id, sessionId: updated.target.sessionId, dedicated, cwd: project.workspaceDir,
          ...(nextMinSessions > 1 ? { minSessions: nextMinSessions } : {}),
        });
      } else if (minChanged) {
        const nextSaved = { ...saved };
        if (nextMinSessions > 1) nextSaved.minSessions = nextMinSessions;
        else delete nextSaved.minSessions;
        await writeJsonAtomic(file, nextSaved);
      }
      return { ...updated, ...(nextMinSessions > 1 ? { minSessions: nextMinSessions } : {}) };
    }
    const created = await service.create({ title: 'Dream · 生成待审草案', prompt: PROMPT,
      target, timing }, agent.id);
    if (!created?.id || created.code) throw Error(created?.code ?? 'schedule-create-failed');
    try {
      await writeJsonAtomic(file, {
        id: created.id, sessionId: created.target.sessionId, dedicated, cwd: project.workspaceDir,
        ...(requestedMinSessions > 1 ? { minSessions: requestedMinSessions } : {}),
      });
    }
    catch (error) {
      await service.edit({ action: 'delete', id: created.id, expectedUpdatedAt: created.updatedAt ?? null }, agent.id);
      throw error;
    }
    return { ...created, ...(requestedMinSessions > 1 ? { minSessions: requestedMinSessions } : {}) };
  });
}

function progress(saved, runtime) {
  const minSessions = saved?.minSessions ?? runtime?.config?.dreamScheduleMinSessions ?? 1;
  return {
    limits: SCHEDULE_LIMITS,
    failures: saved.failures ?? 0,
    lastResult: saved.lastResult,
    retryAt: saved.retryAt > Date.now() ? saved.retryAt : null,
    minSessions,
    ...(Number.isSafeInteger(saved.pendingSessions) ? { pendingSessions: saved.pendingSessions } : {}),
    globallyEnabled: runtime ? runtime.config.dreamScheduleEnabled !== false : true,
  };
}

// Delivery only acknowledges DSH's reminder. A successful review (including
// no edits) commits its original input digest. Never recreate a removed task.
async function settle(file, saved, task, result) {
  return locked(file, async () => {
    const current = await readBinding(file);
    if (current?.id !== saved.id || current.sessionId !== saved.sessionId) return;
    if (result.ok && result.checkpoint) {
      current.checkpoint = result.checkpoint;
      if (result.sessionDigests && typeof result.sessionDigests === 'object') current.sessionDigests = result.sessionDigests;
      current.failures = 0;
      delete current.failureKey;
      delete current.retryAt;
      delete current.pendingSessions;
    } else if (result.skipReason === 'too-few-sessions') {
      if (Number.isSafeInteger(result.pendingSessions)) current.pendingSessions = result.pendingSessions;
    } else if (result.status === 'failed' || (!result.skipped && result.error && result.status !== 'cancelled')) {
      const key = result.errorDetail?.code || result.error;
      current.failures = current.failureKey === key ? current.failures + 1 : 1;
      current.failureKey = key;
      if (current.failures >= 2) {
        // Wait at least six hours and skip at least one ordinary delivery.
        current.retryAt = Date.now() + Math.max(6 * 3600, 2 * (task.everySeconds || 0)) * 1000;
      }
    }
    if (result.skipReason !== 'too-few-sessions') delete current.pendingSessions;
    current.lastResult = result.status ?? result.skipReason ?? 'failed';
    await writeJsonAtomic(file, current);
  });
}

async function delivered(runtime, session, message) {
  const ctx = runtime.ctx;
  const service = ctx.get('schedule');
  const agent = ctx.get('agents')?.get?.(session.id);
  if (!service?.view || !agent || isDelegated(agent) || !message.id) return;
  const project = await runtime.forAgent(agent);
  if (!project) return;
  const file = binding(project);
  const saved = await readBinding(file);
  if (!saved || saved.sessionId !== session.id || saved.consumed === message.id) return;
  // The inbox can be consumed before the host commits its receipt. Only wait
  // briefly for that same message. Never infer authority from the prompt.
  for (const ms of [0, 50, 200, 750, 1500]) {
    if (ms) await delay(ms, undefined, { signal: runtime.disposeSignal });
    const task = await service.view({ id: saved.id });
    if (!matches(task, saved) || task.status !== 'active') return;
    if (task.lastDelivery?.messageId !== message.id || task.lastDelivery.targetSessionId !== session.id) continue;
    const started = await locked(file, async () => {
      const current = await readBinding(file);
      if (current?.id !== saved.id || current.sessionId !== session.id || current.consumed === message.id) return;
      if (!runtime.config.dreamScheduleEnabled) {
        await writeJsonAtomic(file, { ...current, consumed: message.id, lastResult: 'schedule-disabled' });
        return;
      }
      await writeJsonAtomic(file, { ...current, consumed: message.id });
      if (current.retryAt > Date.now()) return;
      const flags = await runtime.sessionFlags(project, session.id, agent);
      if (!flags.learn || runtime.disposeSignal.aborted || runtime.isHostReadOnly(agent)
        || (await runtime.forAgent(agent))?.store !== project.store) return;
      return runtime.startDream(project, {
        agent, sessionId: agent.id, trigger: 'schedule', reason: saved.id,
        checkpoint: current.checkpoint,
        sessionDigests: current.sessionDigests,
        minSessions: current.minSessions,
      });
    });
    if (started?.started) runtime.track(started.done.then(result => settle(file, saved, task, result))
      .catch(error => warn('scheduled Dream result', error)));
    return true;
  }
}

export async function scheduleStatus(runtime, project) {
  const service = runtime.ctx?.get?.('schedule');
  if (!service?.view || !service.create || !service.edit) return null;
  const globallyEnabled = runtime.config.dreamScheduleEnabled !== false;
  const defaultMinSessions = runtime.config.dreamScheduleMinSessions ?? 1;
  try {
    const saved = await readBinding(binding(project));
    if (!saved) return { active: false, globallyEnabled, minSessions: defaultMinSessions };
    const task = await service.view({ id: saved.id });
    if (task?.code === 'schedule_not_found') return { active: false, globallyEnabled, minSessions: defaultMinSessions };
    if (!matches(task, saved)) return { error: 'schedule-conflict', globallyEnabled };
    return { ...progress(saved, runtime), active: task.status === 'active', dedicated: Boolean(saved.dedicated), hours: task.everySeconds / 3600,
      next: task.scheduledAt, last: task.lastDelivery?.deliveredAt };
  } catch { return { error: 'schedule-unavailable', globallyEnabled }; }
}

export function registerSchedule(ctx, runtime) {
  const turns = new Set();
  // Intercept only a solitary delivery carrying our stored task's real receipt.
  // A mixed reminder batch or a user message belongs to the normal host loop.
  const scope = ctx.inject?.(['schedule'], scoped => {
    scoped.effect(() => scoped.on('agent/pre-step', async ({ agent, messages, step }, next) => {
      const decision = await next();
      if (decision.kind !== 'enter' || step !== 1 || messages?.length !== 1 || runtime.disposeSignal.aborted) return decision;
      const [message] = messages;
      if (message.source?.kind !== 'schedule') return decision;
      const text = contentToText(message.content);
      if (!text.startsWith('[SCHEDULE REMINDER]') || !prompts.some(prompt => text.endsWith('reminder_prompt_json: ' + JSON.stringify(prompt)))) return decision;
      try {
        if (await delivered(runtime, agent.session, message)) return { ...decision, messages: [] };
      } catch (error) { warn('schedule admission', error); }
      return decision;
    }, { prepend: true }));
  });
  const off = ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/end') turns.delete(session.id);
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'schedule'
      || !prompts.some(prompt => contentToText(event.data.content).includes(prompt))) return;
    turns.add(session.id);
    runtime.track(delivered(runtime, session, event.data).catch(error => {
      if (!runtime.disposeSignal.aborted) warn('scheduled Dream', error);
    }));
  });
  const disposed = ctx.on('agent/disposed', payload => turns.delete(payload?.agent?.id));
  runtime.isScheduledTurn = id => turns.has(id);
  return () => { off?.(); disposed?.(); turns.clear(); delete runtime.isScheduledTurn; return scope?.dispose?.(); };
}

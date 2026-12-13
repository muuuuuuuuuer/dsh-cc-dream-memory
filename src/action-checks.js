/**
 * Checks at the moment of action, from the notes' own fields.
 *
 * `tools/post-execute`: a direct read or edit of a file a current note names (`edit` or `sources`)
 * gets one compact line about that note, and the result of a command is read as the host reports it.
 * `tools/pre-execute`: the only thing that can refuse a call is a rule the user wrote or confirmed in
 * this project's notes (`not_env`, `avoid`), once, with the reason; the same command sent again
 * unchanged passes. Everything else, including an unknown environment and notes in the user layer,
 * is a line of annotation. Nothing here edits a user's file.
 *
 * @module dsh-cc-dream-memory/action-checks
 */
import { randomUUID } from 'node:crypto';
import { isInjectedEvent } from './citation.js';
import { EDIT_TOOL_RE, editedPaths, editPath, isShellTool, toolCommandOf, toolResultExitCode } from './session-events.js';
import { declaredEnvironments, environmentBits, environmentName, useLine } from './memory-applicability.js';
import { isCurrentPage } from './memory-body.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { commandKey } from './recall-events.js';
import { unresolvedOutcome, visibleFeedback } from './recall-outcomes.js';
import { matchesRecord, readLedger } from './verification-ledger.js';
import { ruleHashOf } from './memory-version.js';
import { warn } from './log.js';

export const ACTION_SOURCE_KIND = 'plugin:cc-memory-action';
const MAX_DENIES = 3;
const MAX_SESSIONS = 64;
const MAX_ANNOTATED = 3;
const WIKI_TYPE = 'wiki';

const oneLine = (value, limit = 160) => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit);

/** The shell command of a call, when it has one. */
function commandOf(exec) {
  if (!isShellTool(exec?.name)) return '';
  const args = exec?.arguments;
  const command = typeof args === 'object' ? toolCommandOf(args) : '';
  return command.trim() !== '' && command.length <= 4_000 ? command.trim() : '';
}

/** The files one direct read or edit touches. Search and list tools are not listed here on purpose. */
function filesOf(exec) {
  if (EDIT_TOOL_RE.test(exec?.name ?? '')) return editedPaths(exec.name, exec.arguments);
  if (exec?.name !== 'read') return [];
  const args = exec.arguments ?? {};
  return typeof args.file_path === 'string' && args.file_path.trim() ? [editPath(args.file_path)] : [];
}

/**
 * How a finished call ended, as the host reports it: `value.exitCode` of a foreground run, else the
 * trailing `[exit code: N]` of the rendered text (no marker means 0). A call the tool itself failed or
 * a background job tells nothing about the command: null.
 */
export function exitStatusOf(result, commandTool = 'shell') {
  if (!result || result.isError === true || result.error != null) return null;
  if (result.value?.kind === 'background') return null;
  const code = toolResultExitCode({ data: { message: result } }, { commandTool }) ?? null;
  return { code, ok: code === 0 };
}

const sameFile = (file, wanted) => {
  const named = editPath(wanted).replace(/(?:#.*|:\d+(?:-\d+)?)$/u, '');
  return named !== '' && (file === named || file.endsWith('/' + named));
};

/** The command, or the start of it (`git push --force origin main` meets `git push --force`), as the rule words it. */
function startsWith(command, rule) {
  const [key, wanted] = [commandKey(command), commandKey(rule)];
  return wanted !== '' && (key === wanted || key.startsWith(wanted + ' '));
}

const message = (text) => ({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: ACTION_SOURCE_KIND } });

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./runtime.js').MemoryRuntime} runtime
 * @returns {() => void} disposer
 */
export function registerActionChecks(ctx, runtime) {
  const sessions = new Map();

  const sessionOf = (id) => {
    let session = sessions.get(id);
    if (!session) {
      session = { seq: 0, anchored: new Set(), denies: 0, denied: new Map(), denyCalls: new Set(), resends: new Map(),
        annotations: new Map(), lastFail: null, open: null };
      sessions.set(id, session);
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    }
    return session;
  };

  /** The project and session state for a call that may be checked, or null. */
  async function readyFor(exec) {
    const agent = exec?.agent;
    if (!agent || typeof agent.id !== 'string' || agent.id === '') return null;
    const config = runtime.config;
    if (config.enabled === false || config.autoMemoryEnabled === false || runtime.canWriteMemory?.(agent) === false) return null;
    const project = await runtime.forAgent(agent);
    if (!project?.store) return null;
    await project.state?.read?.().catch(() => {});
    const flags = runtime.sessionFlags?.(project, agent.id) ?? {};
    if (flags.isolate === true || flags.flagsUnavailable === true) return null;
    return { project, id: agent.id, session: sessionOf(agent.id), learn: flags.learn !== false };
  }

  async function notesOf(layer) {
    return (await layer.store.listEntries('project').catch(() => []))
      .filter(entry => entry.type !== WIKI_TYPE && !entry.snapshot && isCurrentPage(entry));
  }

  /** The date a note's words were written or confirmed by the user, when its present text is what they held. */
  async function userWrittenOn(project, entry) {
    const record = (await readLedger(project.store, 'project')).entries[entry.file];
    if (record?.source !== 'user-explicit') return null;
    const read = await project.store.readEntry(entry.file).catch(() => null);
    if (!read || read.revision !== entry.revision || (await project.store.checkEntrySources(read.frontmatter)).needsReview) return null;
    // The proof covers the rule fields too; a record made before they were hashed proves only the text.
    return record.rulesHash === ruleHashOf(read.frontmatter) && matchesRecord(record, { name: read.frontmatter?.name, description: read.frontmatter?.description, body: read.body })
      ? String(record.date ?? '') || 'an earlier day' : null;
  }

  /**
   * Rules a command meets. A `not_env` rule applies to the note's own commands (and anything it says to avoid);
   * an `avoid` rule to the command it lists. With no environment named in the command, a note that is
   * limited to environments is only an annotation.
   */
  async function rulesMet(project, command) {
    const named = declaredEnvironments(command);
    const layers = [{ layer: project, scope: 'project' }];
    const user = await runtime.userContext?.(project);
    if (user?.store) layers.push({ layer: user, scope: 'user' });
    const met = [];
    for (const { layer, scope } of layers) {
      for (const entry of await notesOf(layer)) {
        if (!entry.avoid?.length && !entry.not_env?.length) continue;
        const env = environmentBits(entry.env);
        const notEnv = environmentBits(entry.not_env);
        const avoided = (entry.avoid ?? []).find((rule) => startsWith(command, rule));
        const own = avoided || (entry.run ?? []).some((rule) => startsWith(command, rule));
        if (own && (env & notEnv)) {
          met.push({ entry, scope, hard: false, rule: 'conflicting environment limits; check the source' });
        } else if (notEnv && named && (named & ~notEnv) === 0 && own) {
          met.push({ entry, scope, hard: scope === 'project', rule: `not for ${entry.not_env.join('/')}` });
        } else if (own && notEnv && !named) {
          met.push({ entry, scope, hard: false, rule: `not for ${entry.not_env.join('/')}; the environment of this command is not known` });
        } else if (avoided && (!env || (named && (named & ~env) === 0))) {
          met.push({ entry, scope, hard: scope === 'project', rule: `avoid \`${avoided}\`` });
        } else if (avoided && env && !named) {
          met.push({ entry, scope, hard: false, rule: `avoid \`${avoided}\`, in ${entry.env.join('/')}; the environment of this command is not known` });
        }
      }
    }
    return { met, named };
  }

  async function checkCommand(exec) {
    const command = commandOf(exec);
    if (!command) return null;
    const ready = await readyFor(exec);
    if (!ready) return null;
    const { project, session } = ready;
    const { met, named } = await rulesMet(project, command);
    if (met.length === 0) return null;
    const allowed = await memorySourcePolicy(runtime, project);
    const key = commandKey(command);
    const callId = exec.callId;
    const notes = [];
    let denial = null;
    for (const item of met) {
      if (!await allowed(item.entry)) continue;
      const date = item.hard ? await userWrittenOn(project, item.entry) : null;
      if (date && !denial) denial = { ...item, date };
      else notes.push(`${item.entry.file}: ${item.rule}${item.scope === 'user' ? ' (your notes for all projects)' : ''}`);
    }
    if (denial && session.denied.has(key)) {
      // A successful retry does not establish that the user changed their mind.
      session.resends.set(callId, session.denied.get(key));
      return null;
    }
    if (denial && session.denies < MAX_DENIES) {
      session.denies += 1;
      session.denyCalls.add(callId);
      const info = { file: denial.entry.file, revision: denial.entry.revision, key, command, environment: environmentName(named),
        original: session.lastFail, rule: denial.rule };
      session.denied.set(key, info);
      session.open = { ...info, rerouted: '', recovered: false };
      if (ready.learn) void project.state?.countBlock?.('blockDenied').catch(() => {});
      return `Blocked by memory note ${denial.entry.file} (${denial.rule}), which you wrote on ${denial.date}. `
        + 'If this command really must run, send it again unchanged.';
    }
    if (denial) notes.push(`${denial.entry.file}: ${denial.rule} (not blocked: ${MAX_DENIES} blocks already this session)`);
    if (notes.length > 0) session.annotations.set(callId, notes.slice(0, MAX_ANNOTATED));
    return null;
  }

  async function record(ready, info, kind, fields = {}) {
    const { project, id, session } = ready;
    const note = await project.store.readEntry(info.file).catch(() => null);
    if (!note?.revision) return;
    await project.state.recordRecallOutcomeSignal?.([info.file], kind, Date.now(), {
      revision: note.revision, observedRevision: info.revision, receipt: JSON.stringify([id, `block:${info.key}:${kind}`]),
      environment: info.environment, evidence: { sessionId: id, seq: session.seq }, ...fields,
    });
  }

  /** What a finished command says about a block earlier in the session. */
  async function writeback(ready, exec, status) {
    const { project, session, learn } = ready;
    const key = commandKey(commandOf(exec));
    const count = (kind) => learn && project.state?.countBlock?.(kind).catch(() => {});
    const resent = session.resends.get(exec.callId);
    if (resent) {
      session.resends.delete(exec.callId);
      session.open = null;
      // Keep the existing counter keys for stored statistics only.
      await count(status.ok ? 'blockWrong' : 'blockHeld');
      return;
    }
    const open = session.open;
    if (!open || key === open.key) return;
    if (!open.rerouted) {
      open.rerouted = status.ok ? 'rerouted' : 'stillFailing';
      await count(status.ok ? 'blockRerouted' : 'blockStillFailing');
    } else if (open.rerouted === 'rerouted' && !open.recovered && open.original?.key === key && status.ok) {
      open.recovered = true;
      await count('blockRecovered');
      if (learn) await record(ready, open, 'recovered');
    }
  }

  function anchorLines(ready, project, files) {
    const lines = [];
    const snapshot = visibleFeedback(project.state?.snapshot?.());
    return notesOf(project).then(async (notes) => {
      let allowed;
      for (const entry of notes) {
        if (lines.length >= MAX_ANNOTATED || ready.session.anchored.has(entry.file)) continue;
        const wanted = [...(entry.edit ?? []), ...(entry.sources ?? [])];
        const file = files.find((path) => wanted.some((item) => sameFile(path, item)));
        if (!file) continue;
        allowed ??= await memorySourcePolicy(runtime, project);
        if (!await allowed(entry)) continue;
        ready.session.anchored.add(entry.file);
        const scope = useLine({ kind: entry.kind, env: entry.env, notEnv: entry.not_env });
        const failure = unresolvedOutcome(snapshot, entry.file, entry.revision);
        const step = failure?.verification ?? failure?.action;
        lines.push(`Memory note ${entry.file} covers ${file}${scope ? ` (${scope})` : ''}.`
          + (failure ? ` Unreviewed ${failure.kind === 'contradicted' ? 'correction' : 'failure'} in ${failure.environment || 'an unconfirmed environment'}`
            + `${step ? `: ${oneLine(step.command, 80)}${Number.isSafeInteger(step.exitCode) ? ` exited ${step.exitCode}` : ''}` : ''}. Check it before relying on the note.` : ''));
      }
      return lines;
    });
  }

  async function afterCall(exec, result) {
    const ready = await readyFor(exec);
    if (!ready) return [];
    const { project, session } = ready;
    const callId = exec.callId;
    if (session.denyCalls.delete(callId)) return [];
    const lines = (session.annotations.get(callId) ?? []).map((text) => `Memory rule: ${text}`);
    session.annotations.delete(callId);
    const command = commandOf(exec);
    if (command) {
      const status = exitStatusOf(result, exec.name);
      if (status && Number.isSafeInteger(status.code)) {
        await writeback(ready, exec, status);
        const key = commandKey(command);
        if (!status.ok) session.lastFail = { key, command };
        else if (session.lastFail?.key === key) session.lastFail = null;
      } else session.resends.delete(callId);
    } else if (result?.isError !== true) {
      const files = filesOf(exec);
      if (files.length > 0) lines.push(...await anchorLines(ready, project, files));
    }
    return lines;
  }

  const disposers = [
    ctx.on('session/event', (session, event) => {
      if (typeof session?.id !== 'string') return;
      const state = sessions.get(session.id);
      if (!state) return;
      if (Number.isSafeInteger(event?.seq)) state.seq = event.seq;
      if (event?.type === 'user/message' && !isInjectedEvent(event)) state.anchored.clear();
    }),
    ctx.on('tools/pre-execute', async (exec, next) => {
      const decision = await next();
      if (decision?.kind !== 'allow') return decision;
      try {
        const reason = await checkCommand(exec);
        if (reason) return { kind: 'deny', reason };
      } catch (error) {
        warn('action check', error);
      }
      return decision;
    }),
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const downstream = await next();
      let lines = [];
      try {
        lines = await afterCall(exec, result);
      } catch (error) {
        warn('action note', error);
      }
      if (lines.length === 0) return downstream;
      return { ...downstream, additionalContexts: [...lines.map(message), ...(downstream?.additionalContexts ?? [])] };
    }),
  ];
  return () => {
    for (const dispose of disposers) if (typeof dispose === 'function') dispose();
    sessions.clear();
  };
}

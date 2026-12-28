import { configureSchedule } from './dream-schedule.js';
import { VERSION } from './meta.js';
import { createStatusService } from './status.js';
import { textSimilarity } from './policy.js';
import { warn } from './log.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { changePin, openingPins } from './opening-pins.js';
import { workspaceNotes } from './workspace-notes.js';
import { isDelegated } from './session-kind.js';
import { memoryHash } from './memory-version.js';

const MEMORY_NAME = 'memory';
const REMEMBER_NAME = 'remember';

const MEMORY_TYPES = Object.freeze(['user', 'feedback', 'project', 'reference']);

const MEMORY_HINT = '[pin [file] | unpin <file> | dream [action] | undo | workspace [remove <file>] | session [learn|isolate on|off] | import <path> | export <path>]';
const DREAM_ACTIONS = Object.freeze(['run', 'status', 'cancel', 'schedule', 'merge']);
const REMEMBER_HINT = '[--workspace] [--type=user|feedback|project|reference] [--force] <text>';

const RELATED_SIMILARITY = 0.35;

const VALUE_FLAGS = new Set(['session', 'type', 'focus', 'format', 'min-sessions']);

const TOKEN_PATTERN = /(?:"[^"]*"|'[^']*'|[^\s"']+|["'])+/gu;

function ok(text) {
  return { kind: 'success', text: String(text ?? '') };
}

// Build one failed command result (never throw out of a handler).
function fail(text) {
  return { kind: 'error', text: String(text ?? 'command failed') };
}

// Render any thrown value without trusting its string coercion.
function errorText(error) {
  if (typeof error === 'string') return error;
  const code = typeof error?.code === 'string' && error.code !== '' ? `${error.code}: ` : '';
  if (typeof error?.message === 'string' && error.message !== '') return `${code}${error.message}`;
  return 'unknown error';
}

// Split an argument string into quote-aware tokens with their source offsets.
function tokenize(raw) {
  return Array.from(raw.matchAll(TOKEN_PATTERN), (match) => ({
    value: match[0].replace(/"([^"]*)"|'([^']*)'/gu, (_whole, double, single) => double ?? single),
    start: match.index,
  }));
}

// Parse the text a handler receives into positional words and `--flags`.
export function parseArgs(rawInput, { stopAtText = false } = {}) {
  const raw = typeof rawInput === 'string' ? rawInput : '';
  const tokens = tokenize(raw);
  const flags = Object.create(null);
  const positional = [];
  let textStart = raw.length;
  for (let index = 0; index < tokens.length; index += 1) {
    const { value, start } = tokens[index];
    const match = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/iu.exec(value);
    if (match === null) {
      if (positional.length === 0) textStart = start;
      positional.push(value);
      if (stopAtText) {
        positional.push(...tokens.slice(index + 1).map((token) => token.value));
        break;
      }
      continue;
    }
    const key = match[1].toLowerCase();
    const next = tokens[index + 1]?.value;
    if (match[2] !== undefined) {
      flags[key] = match[2];
    } else if (VALUE_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      index += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags, text: raw.slice(textStart).trim() };
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ISO-8601 timestamp for a millisecond epoch, or `never`.
function formatTime(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : 'never';
}

// One-line frontmatter description: the first non-empty line, at most 160 characters.
function firstLine(text) {
  const line = String(text ?? '').split(/\r?\n/u).map((item) => item.trim()).find((item) => item !== '') ?? '';
  const value = line.replace(/\s+/gu, ' ');
  return value.length <= 160 ? value : `${value.slice(0, 159).trimEnd()}…`;
}

// Deterministic note name from free text: the first line's first 32 characters (the store slugifies it and suffixes duplicates).
function deriveName(text) {
  const chars = Array.from(firstLine(text));
  let clipped = chars.slice(0, 32).join('');
  // Do not end the name in the middle of a Latin word ("make" -> "mak").
  if (chars.length > 32 && /[\p{L}\p{N}]$/u.test(clipped) && /^[A-Za-z0-9]/u.test(chars[32])) {
    const cut = clipped.search(/[A-Za-z0-9_-]+$/u);
    if (cut > 0) clipped = clipped.slice(0, cut);
  }
  clipped = clipped.trim();
  return clipped === '' ? 'note' : clipped;
}

// Render a Dream run (a status summary or a finished run result) as chat text: run id, state, reviewed sessions and tokens, counts, error, and what to do next.
function formatDreamRun(run) {
  if (!run || typeof run !== 'object') return 'dream: the engine returned no result';
  if (run.ok === false && run.status === undefined) return `dream: ${run.error ?? 'unavailable'}${run.message ? ` — ${run.message}` : ''}`;
  if (run.status === 'none') return 'no dream runs recorded yet; start one with /memory dream run';
  const skipped = run.ran === false;
  const state = run.status ?? (skipped ? 'skipped' : 'finished');
  const lines = [`dream run ${run.runId || '(unknown)'}: ${state}${run.stage ? ` at ${run.stage}` : ''}`];
  lines.push(`sessions reviewed: ${Number(run.sessionsReviewed) || 0}, tokens: ${run.usage?.totalTokens ?? 'unknown'}`);
  if (run.counts && typeof run.counts === 'object') {
    lines.push(`result: +${Number(run.counts.added) || 0} added, ~${Number(run.counts.changed) || 0} changed, -${Number(run.counts.removed) || 0} removed`);
  }
  if (run.skipReason) lines.push(`skipped: ${run.skipReason}`);
  if (run.blockedReason) lines.push(`blocked: ${run.blockedReason}`);
  if (run.error) lines.push(`error: ${errorText(run.error)}`);
  if (run.errorDetail) lines.push(`cause: ${[run.errorDetail.code, run.errorDetail.message].filter(Boolean).join(': ')}`);
  if (run.autoApplied?.count > 0) {
    lines.push(`auto-applied low-risk changes: ${run.autoApplied.count} (${(run.autoApplied.files ?? []).join(', ')}); undo with /memory undo`);
  }
  if (run.ready || run.status === 'ready') lines.push('the result is waiting: review and apply it in the Dream tab');
  if (run.status === 'running') {
    lines.push(`stop: /memory dream cancel ${run.runId}`);
  } else if (skipped || run.error || ['failed', 'cancelled', 'blocked'].includes(run.status)) {
    lines.push('run again: /memory dream run');
  }
  return lines.join('\n');
}

// Register `/memory` and `/remember` on the plugin context.
export function registerCommands(ctx, runtime) {
  const disposers = [];
  // The shared status service owns every project read/mutation so `/memory` and
  // the HTTP API cannot drift apart again.
  const service = createStatusService(runtime);
  // `commands` is an optional service for this plugin: a Harness build without
  // it degrades to "no slash commands" instead of keeping the plugin inactive.
  const commandsService = ctx.get('commands');

  // Resolve this agent's project context, or throw one readable error.
  async function requireProject(invocation) {
    const pctx = await runtime.forAgent(invocation?.agent);
    if (!pctx || !pctx.store || !pctx.paths) {
      throw new Error('the memory directory is unavailable for this session');
    }
    return pctx;
  }

  // Write commands refuse delegated subagents when `subagentMemory:'off'`.
  function subagentGuard(invocation) {
    if (runtime.canWriteMemory(invocation?.agent)) return null;
    return fail('subagent-readonly: this subagent session cannot write memory under the current subagentMemory policy');
  }

  async function memoryStatus(invocation) {
    const pctx = await requireProject(invocation);
    const status = await service.status(pctx, { sessionId: invocation?.agent?.id });
    const { config, index, state, session } = status;
    const lines = [
      `cc-memory v${VERSION}`,
      `project: ${pctx.paths.projectRoot || pctx.hostKey || '(unknown)'}`,
      `memory: ${pctx.paths.memoryDir}`,
      'plugin: ' + (config.enabled ? 'enabled' : 'disabled') + '   recall: ' + config.recallMode,
      `index: ${index.lines} lines, ${formatBytes(index.bytes)}${index.overflow ? ' (over budget)' : ''}   notes: ${status.entries.length}`,
    ];
    if (session) {
      lines.push(`this conversation: learn ${session.learn ? 'ON' : 'OFF'}${session.isolate ? ', isolate ON (tools blocked)' : ''}`);
    }
    if (state.dreamProposals?.length) lines.push('Dream is ready to review in the Dream tab.');
    if (state.lastError) lines.push(`last Dream error: ${state.lastError}`);
    for (const warning of status.health?.warnings?.slice(0, 6) ?? []) lines.push(`warning: ${warning}`);
    lines.push(`usage: /memory ${MEMORY_HINT}`, `       /remember ${REMEMBER_HINT}`);
    return ok(lines.join('\n'));
  }

  // `/memory import [--format=auto|markdown|full] [--overwrite] <path>`: import memory or a full plugin backup.
  async function memoryImport(invocation, sourceDir, flags) {
    const blocked = subagentGuard(invocation);
    if (blocked) return blocked;
    if (sourceDir === '') return fail('usage: /memory import [--format=auto|markdown|full] [--overwrite] <path>');
    const pctx = await requireProject(invocation);
    let result;
    try {
      result = await service.importMemory(pctx, {
        sourceDir,
        ...(typeof flags.format === 'string' ? { format: flags.format.toLowerCase() } : {}),
        overwrite: flags.overwrite === true,
      });
    } catch (error) {
      return fail(`memory import: ${errorText(error)}`);
    }
    const lines = [
      `imported ${result.imported.length} file(s) from ${result.sourceDir}${result.format === 'full' ? ' (full backup)' : ''}`,
      `skipped: ${result.skipped.length}   errors: ${result.errors.length}`,
    ];
    if (result.wikiImported?.length) lines.push(`wiki pages: ${result.wikiImported.length}`);
    if (result.userImported?.length) lines.push(`user notes: ${result.userImported.length}`);
    if (result.sourceAvailability) {
      const { available, unavailable } = result.sourceAvailability;
      lines.push(`notes passing the session source check: ${available}   withheld: ${unavailable.length}`);
      for (const { file, reason, sessions } of unavailable) {
        lines.push(`- ${file} (${reason})${sessions?.length ? ' ' + sessions.join(', ') : ''}`);
      }
    }
    return ok(lines.join('\n'));
  }

  async function memoryExport(invocation, targetDir, flags) {
    if (targetDir === '') return fail('usage: /memory export [--format=markdown|full] <target-dir>');
    const pctx = await requireProject(invocation);
    let result;
    try {
      result = await service.exportMemory(pctx, {
        targetDir,
        ...(typeof flags.format === 'string' ? { format: flags.format.toLowerCase() } : {}),
      });
    } catch (error) {
      return fail(`memory export: ${errorText(error)}`);
    }
    const conflictNote = result.conflicts?.length ? `\nPreserved existing files: ${result.conflicts.join(', ')}` : '';
    return ok(`exported ${result.exported} file(s)${result.format === 'full' ? ' [full backup]' : ''} to ${result.targetDir}${conflictNote}`);
  }

  async function memoryUndo(invocation) {
    const blocked = subagentGuard(invocation);
    if (blocked) return blocked;
    const pctx = await requireProject(invocation);
    const response = await service.dream(pctx, { agent: invocation.agent, action: 'undo' });
    const result = response.result ?? {};
    if (!response.ok || result.ok === false || result.error) {
      return fail(`dream undo: ${result.error || response.message || response.error || 'no-undoable-batch'}`);
    }
    if (result.correction) return ok(`undid your correction: restored ${result.correction.join(', ')}`);
    return ok(`undid dream batch ${result.batch}: restored ${result.restored?.length ?? 0}, trashed ${result.trashed?.length ?? 0}`);
  }

  async function callDream(pctx, invocation, label, request) {
    let response;
    try {
      response = await service.dream(pctx, { agent: invocation.agent, ...request });
    } catch (error) {
      return { failure: fail(`dream ${label}: ${errorText(error)}`) };
    }
    if (!response.ok) return { failure: fail(`dream ${label}: ${response.message || response.error}`) };
    return { result: response.result ?? {} };
  }

  // `/memory dream status` without a run id: the review queue plus the latest run.
  async function dreamOverview(pctx, invocation) {
    const status = await service.status(pctx, { sessionId: invocation?.agent?.id });
    const proposals = status.state.dreamProposals ?? [];
    const lines = [
      'dream status',
      'manual Dream   last dream: ' + formatTime(status.state.lastDreamAt),
      `pending dream proposals: ${proposals.length}`,
    ];
    for (const proposal of proposals) {
      lines.push(`  - ${proposal.runId} ${proposal.author ? proposal.author + ' → ' : ''}${proposal.files.map(({ file }) => file).join(', ')}`);
    }
    if (status.state.dreamProposals?.length) lines.push('Review and apply the pending proposal in the Dream tab.');
    if (status.dreamRuns?.[0]) lines.push(formatDreamRun(status.dreamRuns[0]));
    else lines.push('Start with /memory dream run [--session <id>] [--focus <text>] [--memory-only] [--wait].');
    return ok(lines.join('\n'));
  }

  async function memoryDream(invocation, [action = 'status', runId = ''], flags) {
    const sub = action.toLowerCase();
    if (!DREAM_ACTIONS.includes(sub)) {
      return fail(`unknown dream subcommand "${sub}".\nusage: /memory dream ${DREAM_ACTIONS.join('|')}`);
    }
    if (sub !== 'status') {
      const blocked = subagentGuard(invocation);
      if (blocked) return blocked;
    }
    const pctx = await requireProject(invocation);
    if (sub === 'merge') {
      const { result, failure } = await callDream(pctx, invocation, sub, { action: 'merge', runId, sessionId: invocation.agent.id });
      if (failure) return failure;
      return result.started ? ok('Dream merge started: ' + result.runId) : fail(result.error || 'Dream is busy');
    }
    if (sub === 'schedule') {
      const task = await configureSchedule(runtime, pctx, invocation.agent, runId || 'status', {
        minSessions: flags['min-sessions'],
      });
      if (!task) return ok('Dream schedule off');
      const details = task.limits ? [
        `up to ${task.limits.requests} requests per run`,
        task.minSessions > 1 && `min ${task.minSessions} changed sessions`,
        task.globallyEnabled === false && 'paused globally (dreamScheduleEnabled=false)',
        task.lastResult === 'too-few-sessions' && Number.isSafeInteger(task.pendingSessions)
          ? `waiting (${task.pendingSessions}/${task.minSessions} sessions)`
          : task.lastResult,
        task.retryAt && 'cooldown until ' + new Date(task.retryAt).toISOString(),
      ] : [task.minSessions > 1 && `min ${task.minSessions} changed sessions`];
      return ok([`Dream schedule ${task.id} · ${task.status} · ${task.scheduledAt}`, ...details,
        'drafts only, review in Dream'].filter(Boolean).join(' · '));
    }
    if (sub === 'status' && runId === '') return dreamOverview(pctx, invocation);

    if (sub === 'run') {
      // `--wait` blocks until the run finishes; otherwise it runs in the background.
      const wait = flags.wait === true;
      const { failure, result } = await callDream(pctx, invocation, sub, {
        sessionId: invocation?.agent?.id,
        action: wait ? 'run' : 'start',
        sourceSession: flags.session,
        focus: typeof flags.focus === 'string' ? flags.focus : '',
        // `--memory-only` tidies the saved pages and reads no conversation.
        noSessions: flags['memory-only'] === true,
      });
      if (failure) return failure;
      if (wait) {
        return result.ran === undefined && result.ok === false
          ? fail(`dream ${sub}: ${result.error}`)
          : ok(formatDreamRun(result));
      }
      if (result.started !== true && result.reused !== true) {
        return fail(`dream ${sub}: ${result.message || result.error || 'could not start'}`);
      }
      const startedId = String(result.runId ?? '');
      return ok([
        `dream run ${result.reused === true ? 'already running' : 'started'}: ${startedId}`,
        `progress: /memory dream status ${startedId}`,
        `stop: /memory dream cancel ${startedId}`,
        'it runs in the background; live memory only changes when you apply the result in the Dream tab.',
      ].join('\n'));
    }

    const { failure, result } = await callDream(pctx, invocation, sub, { action: sub, runId });
    if (failure) return failure;
    if (sub === 'status') return ok(formatDreamRun(result));
    // DreamAgent.cancel answers {ok:true, status:'cancelling'}.
    return result.ok === true
      ? ok(`dream run ${result.runId} is stopping; its copy is thrown away. Run /memory dream run to start again.`)
      : fail(`no running dream run${runId ? ` ${runId}` : ''} to cancel`);
  }

  async function remember(invocation) {
    const { flags, text } = parseArgs(invocation?.rawInput, { stopAtText: true });
    if (text === '') return fail(`usage: /remember ${REMEMBER_HINT}`);
    const blocked = subagentGuard(invocation);
    if (blocked) return blocked;
    const sharing = flags.workspace === true;
    if (flags.workspace !== undefined && !sharing) return fail('usage: /remember --workspace <text>');
    const type = flags.type === undefined ? (sharing ? 'project' : 'user') : String(flags.type).toLowerCase();
    if (!MEMORY_TYPES.includes(type)) {
      return fail(`unknown memory type "${type}"; use one of ${MEMORY_TYPES.join(', ')}`);
    }
    const pctx = await requireProject(invocation);
    const config = runtime.config;
    if ((await runtime.sessionFlags?.(pctx, invocation?.agent?.id, invocation?.agent))?.learn === false) {
      return fail('remember: learning is off for this conversation, so nothing is saved; run `/memory session learn on` first');
    }
    if (config.enabled === false) {
      return fail('remember: the memory plugin is disabled; enable it in the Memory panel (Settings) or plugin config');
    }
    if (sharing && (isDelegated(invocation.agent) || runtime.isHostReadOnly(invocation.agent))) return fail('workspace-readonly');
    const workspace = sharing ? await workspaceNotes(runtime, pctx, { create: true }) : undefined;
    if (sharing && !workspace) return fail('This session has no eligible local DSH workspace. Nothing was saved.');
    const user = !sharing && type === 'user' ? await runtime.userContext?.(pctx) : undefined;
    const target = workspace ?? user ?? pctx;
    const prefix = workspace ? 'workspace/' : user ? 'user/' : '';
    const originRoot = pctx.paths?.canonicalRoot ?? pctx.paths?.projectRoot ?? '';
    const name = deriveName(text);
    const description = firstLine(text);
    let related = [];
    if (flags.force !== true) {
      try {
        const allow = workspace?.allowEntry ?? await memorySourcePolicy(runtime, pctx);
        const entries = [];
        for (const entry of await target.store.listEntries('project', { currentOnly: true })) {
          if (await allow(entry)) entries.push(entry);
        }
        for (const entry of entries.filter(item => item.type === type && item.name === name)) {
          const existing = await target.store.readEntry(entry.file);
          if (existing.body.trim() === text.trim()) {
            return ok(prefix + entry.file + ' already covers this. Use --force for a separate copy.');
          }
        }
        related = entries
          .map((entry) => ({ entry, score: textSimilarity(`${name}\n${text}`, `${entry.name}\n${entry.description}`) }))
          .filter((item) => item.score >= RELATED_SIMILARITY)
          .sort((left, right) => right.score - left.score)
          .slice(0, 3)
          .map((item) => item.entry);
      } catch (error) {
        return fail(`remember: could not check existing memory (${errorText(error)}); nothing saved`);
      }
    }
    if (workspace && !workspace.current()) return fail('workspace-changed');
    const saved = await target.store.saveEntry({
      separate: true,
      name,
      type,
      description,
      // The human typed this themselves, so it is the current value without a
      // model-authored status or a citation.
      content: text,
      lifecycle: {},
      source: { sessionId: invocation?.agent?.id, via: 'command:/remember' },
      ...(user && originRoot ? { originProject: originRoot } : {}),
    });
    await runtime.invalidateMemory?.(pctx, 'memory-write', user ? 'user' : 'project');
    const lines = [
      `saved memory: ${prefix}${saved?.file || name}   type: ${saved?.type || type}`,
      workspace ? `scope: this DSH workspace — ${target.paths.memoryDir}` : user
        ? `scope: global user memory (shared across all projects) — ${target.paths.memoryDir}`
        : `scope: project memory — ${target.paths.memoryDir}`,
    ];
    for (const entry of related) {
      lines.push(`related: ${entry.file} — ${entry.description || entry.name} (check that the two notes agree)`);
    }
    for (const warning of [saved?.index?.warning, ...(Array.isArray(saved?.warnings) ? saved.warnings : [])]) {
      if (warning) lines.push(`warning: ${warning}`);
    }
    lines.push(`index: ${Number(saved?.index?.lines) || 0}/${Number(config.indexMaxLines) || 0} lines, ${formatBytes(saved?.index?.bytes)}/${formatBytes(config.indexMaxBytes)}`);
    return ok(lines.join('\n'));
  }

  async function memorySession(invocation, args) {
    const sessionId = invocation?.agent?.id;
    if (typeof sessionId !== 'string' || sessionId === '') return fail('session: there is no active conversation');
    const [sub = 'status', value] = args.map((item) => item.toLowerCase());
    const pctx = await requireProject(invocation);
    if (sub !== 'status') {
      if (!['learn', 'isolate'].includes(sub) || !['on', 'off'].includes(value)) {
        return fail('usage: /memory session [status | learn on|off | isolate on|off]');
      }
      try {
        await service.setSessionFlag(pctx, { sessionId, key: sub, value: value === 'on' });
      } catch (error) {
        // The switch was not saved, so do not show the unchanged flags as if it had been.
        return fail(`session: could not save "${sub} ${value}" (${errorText(error)}); the switch is unchanged`);
      }
    }
    const flags = await runtime.sessionFlags(pctx, sessionId);
    return ok([
      `learn from this conversation: ${flags.learn ? 'ON' : 'OFF'}   (OFF: nothing from it is learned or saved, and it is withdrawn as a source)`,
      `isolate this session: ${flags.isolate === true ? 'ON' : 'OFF'}   (ON: no opening or Dream, and the memory tools are blocked)`,
    ].join('\n'));
  }

  async function memoryPin(invocation, verb, args) {
    const blocked = subagentGuard(invocation);
    if (blocked) return blocked;
    const pctx = await requireProject(invocation);
    const flags = await runtime.sessionFlags?.(pctx, invocation?.agent?.id, invocation?.agent);
    if (runtime.config.enabled === false || flags?.flagsUnavailable || flags?.isolate || flags?.learn === false) {
      return fail('Opening pins are unavailable in this session.');
    }
    if (args.length > 1 || (verb === 'unpin' && !args.length)) return fail(`usage: /memory ${verb} [user/]<file.md>`);
    const [file] = args;
    if (!file) {
      const active = await openingPins(pctx, await runtime.userContext?.(pctx), await memorySourcePolicy(runtime, pctx));
      return ok(active.map(pin => pin.file).join('\n') || 'No active pins. Use /memory pin <file>.');
    }
    await changePin(runtime, pctx, file, verb === 'pin');
    return ok((verb === 'pin' ? 'Pinned this version' : 'Unpinned') + ' for this project: ' + file);
  }

  async function workspaceCommand(invocation, args) {
    const pctx = await requireProject(invocation);
    const flags = await runtime.sessionFlags(pctx, invocation.agent.id, invocation.agent);
    if (!runtime.effectiveEnabled() || flags.isolate || isDelegated(invocation.agent)) return fail('workspace-unavailable');
    const layer = await workspaceNotes(runtime, pctx);
    if (!layer) return fail('No shared notes here. Use /remember --workspace <text> in a local DSH workspace.');
    if (!args.length || (args.length === 1 && args[0] === 'list')) {
      const lines = [];
      for (const entry of await layer.store.listEntries('project')) {
        if (await layer.allowEntry(entry)) lines.push('workspace/' + entry.file + '  ' + entry.description);
      }
      return ok(lines.join('\n') || 'No shared notes.');
    }
    if (args.length !== 2 || args[0] !== 'remove') return fail('usage: /memory workspace [list | remove <file.md>]');
    if (!flags.learn || runtime.isHostReadOnly(invocation.agent)) return fail('workspace-readonly');
    const file = args[1].replace(/^workspace\//u, '');
    const entry = await layer.store.readEntry(file);
    if (!await layer.allowEntry(entry)) return fail('source-unavailable');
    await layer.store.trashEntry(entry.file, { reason: 'workspace remove', expectedHash: memoryHash(entry.raw) });
    return ok('Removed workspace/' + entry.file);
  }

  async function handleMemory(invocation) {
    try {
      const { positional, flags } = parseArgs(invocation?.rawInput);
      const [head = '', ...args] = positional;
      const verb = head.toLowerCase();
      switch (verb) {
        case 'workspace':
          return await workspaceCommand(invocation, args);
        case '':
        case 'status':
          return await memoryStatus(invocation);
        case 'dream':
          return await memoryDream(invocation, args, flags);
        case 'pin':
        case 'unpin':
          return await memoryPin(invocation, verb, args);
        case 'undo':
          return args.length ? fail('usage: /memory undo') : await memoryUndo(invocation);
        case 'session':
          return await memorySession(invocation, args);
        case 'import':
          return await memoryImport(invocation, args.join(' '), flags);
        case 'export':
          return await memoryExport(invocation, args.join(' '), flags);
        default:
          return fail(`unknown /memory subcommand "${verb}".\nusage: /memory ${MEMORY_HINT}`);
      }
    } catch (error) {
      return fail(`cc-memory: ${errorText(error)}`);
    }
  }

  async function handleRemember(invocation) {
    try {
      return await remember(invocation);
    } catch (error) {
      return fail(`remember: ${errorText(error)}`);
    }
  }

  function register(definition) {
    try {
      if (!commandsService || typeof commandsService.register !== 'function') {
        warn('commands', new Error('the commands service is unavailable; slash commands are not registered'));
        return;
      }
      const dispose = commandsService.register(definition);
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      warn(`register /${definition.name}`, error);
    }
  }

  register({
    name: MEMORY_NAME,
    description: 'Browse project notes, pin facts and review manual Dream runs.',
    input: { hint: MEMORY_HINT },
    handler: handleMemory,
  });
  register({
    name: REMEMBER_NAME,
    description: 'Save one durable memory note for this project (/remember [--type=..] text).',
    input: { hint: REMEMBER_HINT },
    handler: handleRemember,
  });
  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch (error) {
        warn('dispose command', error);
      }
    }
  };
}

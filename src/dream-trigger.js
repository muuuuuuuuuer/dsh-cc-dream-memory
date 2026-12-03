import { eventText, isInjectedEvent } from './citation.js';
import { isDirectMemoryEvent } from './dream-topics.js';
import { countFailedToolResults, isMemoryToolName, isReadOnlyExplorationTool, toolCallIdOf, toolResultExitCode } from './dream-session-text.js';
import { environmentConflict, environmentsIn } from './memory-applicability.js';

export const IMMEDIATE_DREAM = 'immediate-event';

const CORRECTION = /^\s*(?:actually\b|correction\b|that(?:'s| is) (?:wrong|incorrect)\b|(?:不对|错了|更正|纠正一下)[\s，、。:：！!])/iu;
const ENV_FLAG = /(?:--(?:env(?:ironment)?|lane|target)(?:\s+|=)|\b(?:NODE_ENV|DEPLOY_ENV)=)["']?([\w-]+)/giu;
const RECENT_EVENTS = 200;
const EDIT_TOOL = /^(?:fs_(?:write|edit|replace|patch)|apply_patch)$/iu;

function commandOf(event) {
  const data = event.data ?? {};
  if (!data.name || isMemoryToolName(data.name) || isReadOnlyExplorationTool(data.name)) return null;
  if (EDIT_TOOL.test(data.name)) return { event, edit: true };
  let args = data.arguments ?? data.args;
  if (typeof args === 'string' && args.trimStart().startsWith('{')) {
    try { args = JSON.parse(args); } catch { return null; }
  }
  const command = (typeof args === 'string' ? args : args?.command ?? args?.cmd)?.trim();
  if (!command || /[;&|\r\n]/u.test(command)) return null;
  const parts = command.split(/\s+/u).filter((word) => !word.includes('='));
  const task = (parts[1]?.startsWith('-') ? parts.slice(0, 1) : parts.slice(0, 2)).join(' ');
  if (!task) return null;
  const envFlags = [...command.matchAll(ENV_FLAG)].map((match) => match[1].toLowerCase()).sort();
  const envScope = environmentsIn(command);
  const cwd = args?.cwd ?? args?.workdir ?? '';
  const scope = JSON.stringify([data.name, cwd, envScope, envFlags, task]);
  return { event, command, scope, envScope, envFlags, cwd };
}

function compatibleIntervening(action, failure, verifyCall) {
  if (!action) return false;
  if (action.events[0].seq <= failure.result.seq || action.events[1].seq >= verifyCall.event.seq) return false;
  if (action.edit) return true;
  if (action.cwd !== verifyCall.cwd) return false;
  if (action.command === failure.command) return false;
  if (environmentConflict(verifyCall.envScope, action.envScope)) return false;
  if (verifyCall.envFlags.length > 0 && action.envFlags.length > 0
    && !action.envFlags.some((flag) => verifyCall.envFlags.includes(flag))) return false;
  return true;
}

/** Find the latest turn signal. Dream reads the original transcripts for evidence. */
export function latestDreamTrigger(events, after = -1, settledCorrections = new Set()) {
  const eligible = events.filter((event) => Number.isSafeInteger(event?.seq) && !isInjectedEvent(event)).slice(-RECENT_EVENTS);
  const calls = new Map();
  const failures = new Map();
  const pendingVerify = new Map();
  let through = -1;
  let lastAction = null;
  for (const event of eligible) {
    if (event.type === 'user/message') {
      failures.clear();
      calls.clear();
      pendingVerify.clear();
      lastAction = null;
      if (event.seq > after && !settledCorrections.has(event.seq)
        && (isDirectMemoryEvent(event) || CORRECTION.test(eventText(event)))) {
        through = event.seq;
      }
    } else if (event.type === 'tool/call') {
      const call = commandOf(event);
      const id = toolCallIdOf(event) || event.data?.id;
      if (call && id) calls.set(id, call);
    } else if (event.type === 'tool/result') {
      const call = calls.get(toolCallIdOf(event));
      if (!call) continue;
      calls.delete(toolCallIdOf(event));
      if (call.edit) {
        if (!countFailedToolResults([event])) lastAction = { edit: true, events: [call.event, event] };
        continue;
      }
      if (countFailedToolResults([event])) {
        failures.set(call.scope, { ...call, result: event });
        pendingVerify.delete(call.scope);
      } else if (toolResultExitCode(event) === 0) {
        const pending = pendingVerify.get(call.scope);
        if (pending && call.command === pending.failureCommand && call.event.seq > pending.afterSeq) {
          pendingVerify.delete(call.scope);
          if (event.seq > after) through = event.seq;
          lastAction = { ...call, events: [call.event, event] };
          continue;
        }
        const failure = failures.get(call.scope);
        if (failure) {
          failures.delete(call.scope);
          if (failure.result.seq < call.event.seq) {
            if (failure.command === call.command) {
              if (event.seq > after && compatibleIntervening(lastAction, failure, call)) {
                through = event.seq;
              }
            } else {
              if (event.seq > after) through = event.seq;
              pendingVerify.set(call.scope, { failureCommand: failure.command, afterSeq: event.seq });
            }
          }
        }
        lastAction = { ...call, events: [call.event, event] };
      }
    }
  }
  return through;
}

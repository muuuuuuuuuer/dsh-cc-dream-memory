/** Collect physical results from host events for both evidence search and Dream. */

import { createHash } from 'node:crypto';
import { eventText, isInjectedEvent } from './citation.js';
import { isErrorResult, isMemoryToolName, parseToolArguments, toolCallIdOf, toolCommandOf, toolResultExitCode } from './session-events.js';
import { scanSecrets } from './secrets.js';

const textOf = (value) => (typeof value === 'string' ? value : '');

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key])]));
}

function invocationOf(call) {
  const name = textOf(call?.data?.name);
  const args = parseToolArguments(call);
  const command = toolCommandOf(args);
  const key = name && args != null ? JSON.stringify([name, sortedJson(args)]) : '';
  return { name, key, command: command.length <= 2048 && scanSecrets(command).matches.length === 0 ? command.trim() : '' };
}

/**
 * Pure-kernel physical inventory of verified tool results across offered
 * sessions: distinct non-zero exit outcomes and the latest exit-0 outcome for
 * commands that ran multiple times with different outputs. Domain-agnostic.
 */
export function physicalToolResults(events, { minSeq = 0, createdAt = 0 } = {}) {
  const calls = new Map();
  const results = [];
  for (const event of events) {
    if (!Number.isSafeInteger(event?.seq) || isInjectedEvent(event)) continue;
    if (event.type === 'tool/call') {
      const id = toolCallIdOf(event);
      if (id) calls.set(id, event);
      continue;
    }
    if (event.type !== 'tool/result' || event.seq < minSeq) continue;
    const call = calls.get(toolCallIdOf(event));
    const { name, command, key } = invocationOf(call?.seq < event.seq ? call : undefined);
    if (isMemoryToolName(name)) continue;
    const code = toolResultExitCode(event, { commandTool: command && name });
    const failed = isErrorResult(event) || (Number.isSafeInteger(code) && code !== 0);
    if (!failed && !Number.isSafeInteger(code)) continue;
    const exitCode = Number.isSafeInteger(code) ? code : null;
    const rawOutput = eventText(event);
    const time = Number.isSafeInteger(event.time) ? event.time : createdAt;
    const invocation = key ? createHash('sha256').update(key).digest('hex') : '';
    const outputHash = createHash('sha256').update(rawOutput).digest('hex');
    results.push({ seq: event.seq, time, exitCode, failed, command, name, rawOutput, invocation, outputHash });
  }
  return results;
}

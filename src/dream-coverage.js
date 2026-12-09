/**
 * Pure physical tool-observation inventory and Dream coverage meter.
 *
 * Extracted from `src/dream-agent.js` to keep the Dream orchestrator focused on
 * lifecycle, checkpoints, and subagent coordination.
 *
 * @module dsh-cc-dream-memory/dream-coverage
 */
import { createHash } from 'node:crypto';
import { eventText, isInjectedEvent, summarizeToolOutput } from './citation.js';
import { isErrorResult, isMemoryToolName, localDate, toolCallIdOf, toolResultExitCode } from './dream-session-text.js';
import { scanSecrets } from './secrets.js';

const textOf = (value) => (typeof value === 'string' ? value : '');

function oneLine(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key])]));
}

function invocationOf(call) {
  const name = textOf(call?.data?.name);
  let args = call?.data?.arguments ?? call?.data?.args;
  if (typeof args === 'string' && args.trimStart().startsWith('{')) {
    try { args = JSON.parse(args); } catch { return { name, command: '', key: '' }; }
  }
  const command = typeof args === 'string' ? args : textOf(args?.command ?? args?.cmd);
  const key = name && args != null ? JSON.stringify([name, sortedJson(args)]) : '';
  return { name, key, command: command.length <= 2048 && scanSecrets(command).matches.length === 0 ? command.trim() : '' };
}

const observationKey = ({ sessionId, seq }) => JSON.stringify([sessionId, seq]);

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
      const id = toolCallIdOf(event) || textOf(event.data?.id);
      if (id) calls.set(id, event);
      continue;
    }
    if (event.type !== 'tool/result' || event.seq < minSeq) continue;
    const call = calls.get(toolCallIdOf(event));
    const { name, command, key } = invocationOf(call?.seq < event.seq ? call : undefined);
    const resultName = event.data?.name ?? event.data?.toolName ?? event.data?.message?.toolName;
    if (isMemoryToolName(name) || isMemoryToolName(resultName)) continue;
    const code = toolResultExitCode(event);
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

export function collectToolObservations(sessions) {
  const all = [];
  for (const item of Array.isArray(sessions) ? sessions : []) {
    const events = item?.bounds?.all;
    if (!events) continue;
    const minSeq = item.lookback ? 0 : (item.readSeq ?? -1) + 1;
    const createdAt = Number(item.createdAt) || 0;
    for (const { rawOutput, name: _name, ...record } of physicalToolResults(events.values(), { minSeq, createdAt })) {
      all.push({ sessionId: item.id, ...record, createdAt, output: summarizeToolOutput(rawOutput, 200) });
    }
  }
  all.sort((a, b) => (a.time - b.time) || (a.createdAt - b.createdAt) || (a.seq - b.seq));
  const nonzero = [];
  const successByCmd = new Map();
  for (const obs of all) {
    if (obs.failed) {
      nonzero.push(obs);
    } else if (obs.invocation) {
      const list = successByCmd.get(obs.invocation) ?? [];
      list.push(obs);
      successByCmd.set(obs.invocation, list);
    }
  }
  const latestRepeatedSuccess = [];
  for (const list of successByCmd.values()) {
    if (new Set(list.map((obs) => obs.outputHash)).size >= 2) latestRepeatedSuccess.push(list.at(-1));
  }
  return { all, nonzero, successByCmd, latestRepeatedSuccess };
}

export function formatToolObs(obs) {
  const date = obs.time ? localDate(obs.time) : '';
  const cmd = obs.command ? `\`${oneLine(obs.command, 100)}\` -> ` : '';
  return `- ${obs.sessionId}#${obs.seq}${date ? ` (${date})` : ''} [${obs.exitCode === null ? 'tool error, exit unknown' : 'exit ' + obs.exitCode}] ${cmd}${oneLine(obs.output, 150)}`;
}

/**
 * Transparent Coverage Meter: compare offered physical tool outcomes against
 * what Dream has actually cited in this run.
 */
export function toolCoverageGaps(observations, evidence) {
  if (!observations) return { uncitedNonzero: [], newerSuccess: [] };
  const citedTool = (Array.isArray(evidence) ? evidence : [])
    .filter((item) => item?.verified === true && item?.role === 'tool-result');
  const citedKeys = new Set(citedTool.map(observationKey));
  const uncitedNonzero = observations.nonzero.filter((obs) => !citedKeys.has(observationKey(obs))).slice(0, 6);

  const newerSuccess = [];
  for (const list of observations.successByCmd.values()) {
    const latest = list.at(-1);
    if (list.length < 2 || citedKeys.has(observationKey(latest))) continue;
    const prior = list.filter((obs) => citedKeys.has(observationKey(obs)));
    if (prior.length > 0 && !prior.some((obs) => obs.outputHash === latest.outputHash)) newerSuccess.push(latest);
  }
  return { uncitedNonzero, newerSuccess: newerSuccess.slice(0, 4) };
}

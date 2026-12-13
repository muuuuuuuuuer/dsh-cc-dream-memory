/** Compare offered tool observations with the results a Dream draft cites. */

import { summarizeToolOutput } from './citation.js';
import { localDate } from './session-events.js';
import { oneLine } from './frontmatter.js';
import { physicalToolResults } from './tool-results.js';

export { physicalToolResults } from './tool-results.js';

const observationKey = ({ sessionId, seq }) => JSON.stringify([sessionId, seq]);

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

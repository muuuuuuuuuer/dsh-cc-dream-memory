import { eventRole, eventText, isInjectedEvent } from './citation.js';
import { countFailedToolResults, isMemoryToolName, isReadOnlyExplorationTool, toolCallIdOf, toolResultExitCode } from './dream-session-text.js';
import { scanSecrets } from './secrets.js';
import { isDirectMemoryEvent } from './auto-extract.js';

const MAX_EVENTS = 600;
const MAX_KEYS = 80;
const PATH = /(?:[\p{L}\w.-]+[\\/])+[\p{L}\w.-]+\.[\w-]{1,12}/gu;
const GENERIC = /^(?:git (?:status|diff|log)|(?:npm|pnpm|yarn) (?:test|install)|ls|pwd)(?:\s|$)/iu;

function add(keys, key, evidence) {
  if (!key || key.length > 180 || (keys.size >= MAX_KEYS && !keys.has(key)) || scanSecrets(key).matches.length > 0) return;
  keys.set(key, Math.max(keys.get(key) ?? 0, evidence));
}

/** Represent one session by repeatable, project-specific anchors and evidence strength. */
export function dreamTopicSignals(events, dismissals, after = -1) {
  const keys = new Map();
  const records = (Array.isArray(events) ? events : []).slice(-MAX_EVENTS);
  const calls = new Map();
  for (const event of records) {
    if (isInjectedEvent(event)) continue;
    if (event.type === 'tool/call') {
      const name = event.data?.name;
      if (typeof name !== 'string' || isMemoryToolName(name) || isReadOnlyExplorationTool(name)) continue;
      let args = event.data?.arguments;
      if (typeof args === 'string' && args.startsWith('{')) {
        try { args = JSON.parse(args); } catch { continue; }
      }
      const command = (typeof args === 'string' ? args : args?.command ?? args?.cmd);
      const id = toolCallIdOf(event) || event.data?.id;
      if (id && typeof command === 'string') calls.set(id, command.trim().replace(/\s+/gu, ' '));
    }
    if (Number.isSafeInteger(event.seq) && event.seq <= after) continue;
    if (event.type === 'user/message' && eventRole(event) === 'user') {
      const text = eventText(event).slice(0, 4000);
      for (const file of text.match(PATH) ?? []) add(keys, 'path:' + file.replaceAll('\\', '/'), isDirectMemoryEvent(event) ? 2 : 0);
    } else if (event.type === 'tool/result') {
      const command = calls.get(toolCallIdOf(event));
      if (!command) continue;
      // An exit status or host error is evidence. A tool call alone only records intent.
      const failed = countFailedToolResults([event]) > 0;
      if (!failed && toolResultExitCode(event) !== 0) continue;
      if (!GENERIC.test(command)) add(keys, 'command:' + command, failed ? 2 : 1);
      for (const file of command.match(PATH) ?? []) add(keys, 'path:' + file.replaceAll('\\', '/'), failed ? 2 : 1);
    }
  }
  for (const ref of dismissals ?? []) {
    if (ref.startsWith('project/')) add(keys, 'note:' + ref.slice(8), 1);
  }
  return keys;
}

/** The same anchor must occur in two sessions, with new observed work or explicit user decisions. */
export function selectDreamTopic(sessions, limit) {
  if (limit < 2) return null;
  const groups = new Map();
  for (const { id, keys } of sessions) {
    for (const [key, strength] of keys) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ id, strength });
    }
  }
  const ranked = [...groups.entries()].filter(([, items]) => items.length >= 2 && items.filter(({ strength }) => strength > 0).length >= 2)
    .map(([key, items]) => ({ key, items, score: items.reduce((sum, { strength }) => sum + strength, 0) }))
    .sort((a, b) => b.score - a.score || b.items.length - a.items.length || a.key.localeCompare(b.key));
  const winner = ranked[0];
  if (!winner) return null;
  const [kind, ...rest] = winner.key.split(':');
  const anchor = rest.join(':');
  const ids = winner.items.filter(({ strength }) => strength > 0).slice(0, limit).map(({ id }) => id);
  return { ids, focus: `Review this recurring project topic (${kind}): ${JSON.stringify(anchor)}. Compare the listed sessions, identify where the procedure applies, and retain only conclusions that their evidence supports.` };
}

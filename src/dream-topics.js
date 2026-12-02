import { eventRole, eventText, isInjectedEvent } from './citation.js';
import { countFailedToolResults, isMemoryToolName, isReadOnlyExplorationTool, toolCallIdOf, toolResultExitCode } from './dream-session-text.js';
import { scanSecrets } from './secrets.js';

const IMMEDIATE_MEMORY_EN = /(?:^|[.!?]\s*)\s*remember\b|\b(?:please remember|from now on|going forward|for future (?:sessions|runs|tasks)|we (?:decided|agreed|now use)|always (?:use|run)|never (?:use|run))\b|\bcorrection(?:\s+(?:for|to)\s+[^.!?\r\n:：]{1,100})?\s*[:：,，]/iu;
const IMMEDIATE_MEMORY_ZH = /(?:^|[。！？；]\s*)\s*记住|请记住|务必记住|记下来|以后(?:都|默认|统一|用|不要|请|就|保持)|从现在起|今后|纠正一下|更正[:：]|改成了|改用|不是.{1,45}而是/u;

export function isDirectMemoryEvent(event) {
  if (event?.type !== 'user/message' || isInjectedEvent(event) || eventRole(event) !== 'user') return false;
  const text = eventText(event);
  return IMMEDIATE_MEMORY_EN.test(text) || IMMEDIATE_MEMORY_ZH.test(text);
}

const EXPLICIT_CORRECTION_RE = /(?:别太|不要用|不要再|少用|改成|改得|换成|以后|记住|其实|不对|错了|偏好|风格|应该|更自然|更口语|口语一点|太书面|套话|stop using|don't use|do not use|instead of|actually|prefer|from now on|remember to|too formal|more natural|less robotic|switch to)/iu;

export const TOPIC_THEMES = Object.freeze([
  ['writing-style', /润色|文风|语气|口语|书面|套话|措辞|改写|行文|表达|排版|polish|tone|style|wording|prose|formal|conversational|concise/iu],
  ['workflow-policy', /流程|先确认|先问|计划|审阅|不要直接改|提交前|workflow|confirm first|review before|plan first/iu],
  ['deploy-env', /部署|发布|预发布|生产环境|测试环境|staging|production|deploy|release|rollout/iu],
  ['testing-qa', /单测|测试|回归|覆盖率|验证|unit test|regression|verify|mock|fixture/iu],
  ['code-architecture', /重构|命名|注释|架构|模块|依赖|refactor|naming|architecture|dependency/iu],
  ['output-format', /回复格式|简短|用中文|用英文|不要用表格|摘要|bullet|summary|respond in/iu],
]);

export function isExplicitCorrectionText(text) {
  const value = String(text ?? '').trim();
  if (value === '') return false;
  return IMMEDIATE_MEMORY_EN.test(value) || IMMEDIATE_MEMORY_ZH.test(value) || EXPLICIT_CORRECTION_RE.test(value);
}

export function topicThemesOf(text) {
  const value = String(text ?? '');
  return TOPIC_THEMES.filter(([, re]) => re.test(value)).map(([name]) => name);
}

/**
 * Detect explicit user corrections/preferences in a list of session events.
 * @param {Array<object>} events
 * @returns {Array<{seq:number, topic:string, snippet:string}>}
 */
export function detectExplicitCorrections(events) {
  const out = [];
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'user/message' || isInjectedEvent(event) || eventRole(event) !== 'user') continue;
    const text = eventText(event).slice(0, 4000).trim();
    if (!text) continue;
    const direct = isDirectMemoryEvent(event);
    const correction = direct || isExplicitCorrectionText(text);
    if (!correction) continue;
    const themes = topicThemesOf(text);
    const topic = themes[0] ?? 'general-correction';
    out.push({
      seq: Number.isSafeInteger(event.seq) ? event.seq : 0,
      topic,
      snippet: scanSecrets(text).matches.length > 0 ? '[sensitive passage omitted]' : text.replace(/\s+/gu, ' ').slice(0, 180),
    });
  }
  return out;
}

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
      const direct = isDirectMemoryEvent(event);
      const correction = direct || isExplicitCorrectionText(text);
      for (const file of text.match(PATH) ?? []) add(keys, 'path:' + file.replaceAll('\\', '/'), direct ? 2 : 0);
      if (correction) {
        for (const theme of topicThemesOf(text)) add(keys, 'topic:' + theme, 2);
      }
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

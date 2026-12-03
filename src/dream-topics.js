import { eventRole, eventText, isInjectedEvent } from './citation.js';
import { ENV_PATTERNS } from './dream-evidence.js';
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
const OBSERVED = 'observed:';

function add(keys, key, evidence) {
  if (!key || key.length > (key.startsWith(OBSERVED) ? 480 : 180) || (keys.size >= MAX_KEYS && !keys.has(key)) || scanSecrets(key).matches.length > 0) return;
  keys.set(key, Math.max(keys.get(key) ?? 0, evidence));
}

/** Represent one session by repeatable, project-specific anchors and evidence strength. */
export function dreamTopicSignals(events, dismissals, after = -1, { lookback = false } = {}) {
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
      if (id && typeof command === 'string') {
        const directory = args?.cwd ?? args?.workdir ?? '';
        calls.set(id, { name, command: command.trim().replace(/\s+/gu, ' '), directory });
      }
    }
    const newEvent = !Number.isSafeInteger(event.seq) || event.seq > after;
    if (event.type === 'user/message' && eventRole(event) === 'user') {
      if (!newEvent) continue;
      const text = eventText(event).slice(0, 4000);
      const direct = isDirectMemoryEvent(event);
      const correction = direct || isExplicitCorrectionText(text);
      for (const file of text.match(PATH) ?? []) add(keys, 'path:' + file.replaceAll('\\', '/'), direct ? 2 : 0);
      if (correction) {
        for (const theme of topicThemesOf(text)) add(keys, 'topic:' + theme, 2);
      }
    } else if (event.type === 'tool/result') {
      const call = calls.get(toolCallIdOf(event));
      if (!call?.command) continue;
      const { command, name, directory } = call;
      // An exit status or host error is evidence. A tool call alone only records intent.
      const failed = countFailedToolResults([event]) > 0;
      if (!failed && toolResultExitCode(event) !== 0) continue;
      const specific = !GENERIC.test(command);
      const files = (command.match(PATH) ?? []).map((file) => file.replaceAll('\\', '/'));
      if (newEvent) {
        if (specific) add(keys, 'command:' + command, failed ? 2 : 1);
        for (const file of files) add(keys, 'path:' + file, failed ? 2 : 1);
      }
      if (!newEvent && !(lookback && failed)) continue;
      const time = Number(event.time) || Date.parse(event.time);
      if (!Number.isFinite(time) || time <= 0) continue;
      const environments = ENV_PATTERNS.flatMap((test, index) => test.test(command) ? [index] : []);
      const explicitEnvironments = [...command.matchAll(/(?:--env(?:ironment)?(?:\s+|=)|\b(?:NODE_ENV|DEPLOY_ENV)=)["']?([\w-]+)/giu)]
        .map((match) => match[1].toLowerCase()).sort();
      const scope = JSON.stringify([name, String(directory).replaceAll('\\', '/'), environments, explicitEnvironments]);
      const outcome = failed ? 'failure' : 'success';
      // Exact commands are strong anchors. File matches also need the same
      // executable, so a successful read cannot stand in for a failed check.
      const executable = command.split(/\s+/u, 1)[0];
      const anchors = files.map((file) => [`path:${file}`, executable]);
      if (specific) anchors.unshift([`command:${command}`, '']);
      for (const [anchor, action] of anchors) {
        add(keys, OBSERVED + JSON.stringify([anchor, action, scope, outcome]), time);
      }
    }
  }
  for (const ref of dismissals ?? []) {
    if (ref.startsWith('project/')) add(keys, 'note:' + ref.slice(8), 1);
  }
  return keys;
}

/** The same anchor must occur in two sessions, with new observed work or explicit user decisions. */
export function selectDreamTopic(sessions, limit, { anchorSessionId } = {}) {
  if (limit < 2) return null;
  const groups = new Map();
  const observations = new Map();
  for (const { id, keys, lookback } of sessions) {
    for (const [key, strength] of keys) {
      if (key.startsWith(OBSERVED)) {
        const [anchor, action, scope, outcome] = JSON.parse(key.slice(OBSERVED.length));
        if (lookback && outcome === 'success') continue;
        const match = JSON.stringify([anchor, action, scope]);
        if (!observations.has(match)) observations.set(match, { anchor, failure: [], success: [] });
        observations.get(match)[outcome].push({ id, time: strength });
        continue;
      }
      if (lookback) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ id, strength });
    }
  }
  const verified = [];
  for (const { anchor, failure, success } of observations.values()) {
    for (const pass of success) {
      const fail = failure.filter((item) => item.id !== pass.id && item.time < pass.time)
        .filter((item) => !anchorSessionId || item.id === anchorSessionId || pass.id === anchorSessionId)
        .sort((a, b) => b.time - a.time)[0];
      if (fail) verified.push({ anchor, fail, pass });
    }
  }
  verified.sort((a, b) => Number(b.anchor.startsWith('command:')) - Number(a.anchor.startsWith('command:'))
    || b.pass.time - a.pass.time || b.fail.time - a.fail.time || a.anchor.localeCompare(b.anchor));
  const tried = verified[0];
  if (tried) {
    return {
      ids: [tried.fail.id, tried.pass.id],
      verified: true,
      focus: `Find the reusable procedure behind this failed attempt and later successful check: ${JSON.stringify(tried.anchor)}. Compare both sessions and confirm they address the same problem and scope. If supported, propose one searchable project note with when to use it, the pitfall, the working steps, and the exact verification command and observed result. Cite the failed and successful work and any conditions they establish. Add a repository source only when you can verify that it exists and supports the procedure. A zero exit code establishes only the outcome of that command. Keep dates in the evidence unless they affect applicability. Leave one-turn instructions and unsupported causal explanations out of the procedure.`,
    };
  }
  const ranked = [...groups.entries()].filter(([, items]) => items.length >= 2 && items.filter(({ strength }) => strength > 0).length >= 2)
    .filter(([, items]) => !anchorSessionId || items.some(({ id, strength }) => id === anchorSessionId && strength > 0))
    .map(([key, items]) => ({ key, items, score: items.reduce((sum, { strength }) => sum + strength, 0) }))
    .sort((a, b) => b.score - a.score || b.items.length - a.items.length || a.key.localeCompare(b.key));
  const winner = ranked[0];
  if (!winner) return null;
  const [kind, ...rest] = winner.key.split(':');
  const anchor = rest.join(':');
  const members = winner.items.filter(({ strength }) => strength > 0).map(({ id }) => id);
  const ids = (anchorSessionId ? [anchorSessionId, ...members.filter((id) => id !== anchorSessionId)] : members).slice(0, limit);
  return { ids, focus: `Review this recurring project topic (${kind}): ${JSON.stringify(anchor)}. Compare the listed sessions, identify where the procedure applies, and retain only conclusions that their evidence supports.` };
}

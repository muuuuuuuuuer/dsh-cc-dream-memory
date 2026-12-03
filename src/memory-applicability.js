import { currentBody, memoryBodyLines } from './memory-body.js';

export const STAGING = 1;
export const PRODUCTION = 2;
export const UNRESTRICTED = STAGING | PRODUCTION;
const PREVIEW = 4;
const LOCAL = 8;

export function environmentsIn(text) {
  const value = String(text ?? '');
  const staging = /\b(?:staging|pre[- ]?prod(?:uction)?|stage environment)\b|预发布|预生产|預發佈|預生產/iu.test(value);
  const production = /(?<!(?:non|pre)[- ])\b(?:production|prod)\b|(?<![预預])生产|(?<![预預])生產|线上|線上/iu.test(value);
  return (staging ? STAGING : 0) | (production ? PRODUCTION : 0);
}

export function environmentConflict(scope, candidate) {
  return scope !== 0 && candidate !== 0 && (scope & candidate) === 0;
}

function declaredEnvironments(text) {
  return environmentsIn(text)
    | (/\bpreview\b|预览环境|預覽環境/iu.test(text) ? PREVIEW : 0)
    | (/\blocal(?:host| development| environment)?\b|本地/iu.test(text) ? LOCAL : 0);
}

const COMPONENT = /\bcomponent\s*[:=]\s*([\w.-]+)|组件\s*[:：=]\s*([\w.-]+)/iu;
const componentIn = (text) => text.match(COMPONENT)?.slice(1).find(Boolean)?.toLowerCase();

const FIELD = /^\s*(?:[-*]\s+)?(Applies when|适用条件|Verify with|核实方式|Memory kind|记忆类型|Observation|观察(?:与有效动作)?)\s*[:：]\s*(.+)$/iu;
const SNAPSHOT = /^(?:snapshot|historical observation|时点观察|快照)$/iu;
const STRUCTURED_KIND = /^(?:procedure|snapshot|historical observation|操作规程|时点观察|快照)$/iu;
export const isMemorySnapshot = (rules) => SNAPSHOT.test(rules?.kind ?? '');

export function memoryUseRules(body) {
  const rules = {};
  const fields = new Map([
    ['applies when', 'appliesWhen'], ['适用条件', 'appliesWhen'],
    ['verify with', 'verifyWith'], ['核实方式', 'verifyWith'],
    ['memory kind', 'kind'], ['记忆类型', 'kind'],
    ['observation', 'observation'], ['观察', 'observation'], ['观察与有效动作', 'observation'],
  ]);
  for (const { line, fenced } of memoryBodyLines(currentBody(body))) {
    const match = !fenced && line.match(FIELD);
    if (!match) continue;
    const key = fields.get(match[1].toLowerCase());
    rules[key] ??= match[2].trim();
  }
  return rules;
}

/** Shared use policy. Source drift and retired pages remain readable for inspection. */
export function evaluateApplicability(rules = {}, { query = '', sourceChanged = false, current = true } = {}) {
  const { appliesWhen = '', verifyWith = '', kind = '' } = rules;
  const result = (verdict, reason = '') => ({ verdict, ...(reason ? { reason } : {}),
    ...(appliesWhen ? { appliesWhen } : {}), ...(verifyWith ? { verifyWith } : {}) });
  if (!current) return result('stale', 'The memory page has been retired.');
  if (sourceChanged) return result('stale', 'A cited source has changed. Check the current source.');
  if (!STRUCTURED_KIND.test(kind)) return result('usable');
  const negativeCondition = /\b(?:not|except|never|excluding|non[- ])\b|不适用|不要|除外|仅限非/iu.test(appliesWhen);
  const declared = negativeCondition ? 0 : declaredEnvironments(appliesWhen);
  const observed = declaredEnvironments(query);
  const component = componentIn(appliesWhen);
  const requestedComponent = componentIn(query);
  if (environmentConflict(observed, declared)) return result('scope-mismatch', 'The requested environment differs from the stated applicability.');
  if (component && requestedComponent && component !== requestedComponent) {
    return result('scope-mismatch', 'The requested component differs from the stated applicability.');
  }
  if (isMemorySnapshot(rules)) {
    return result('verify-first', 'Historical observation. Check current state before reuse.');
  }
  if (negativeCondition || (component && !requestedComponent) || (declared && (!observed || (observed & ~declared)))) {
    return result('verify-first', 'Confirm the stated applicability before reuse.');
  }
  return result('usable');
}


import { currentBody, memoryBodyLines } from './memory-body.js';

export const STAGING = 1;
export const PRODUCTION = 2;
export const UNRESTRICTED = STAGING | PRODUCTION;
const PREVIEW = 4;
const LOCAL = 8;

export function environmentsIn(text) {
  const value = String(text ?? '');
  const staging = /\b(?:staging|pre[- ]?prod(?:uction)?|stage environment)\b|预发布|预生产|預發佈|預生產/iu.test(value);
  const production = /(?<!(?:non|pre)[- ])\b(?:production|prod)\b|(?<![预預非])生产|(?<![预預非])生產|(?<!非)线上|(?<!非)線上/iu.test(value);
  return (staging ? STAGING : 0) | (production ? PRODUCTION : 0);
}

export function environmentConflict(scope, candidate) {
  return scope !== 0 && candidate !== 0 && (scope & candidate) === 0;
}

export function declaredEnvironments(text) {
  return environmentsIn(text)
    | (/\bpreview\b|预览环境|預覽環境/iu.test(text) ? PREVIEW : 0)
    | (/\blocal(?:host| development| environment)?\b|本地/iu.test(text) ? LOCAL : 0);
}

export function environmentName(scope) {
  return ({ [STAGING]: 'staging', [PRODUCTION]: 'production', [PREVIEW]: 'preview', [LOCAL]: 'local' })[scope] ?? '';
}

const COMPONENT = /\bcomponent\s*[:=]\s*([\p{L}\p{N}._-]+)|组件\s*[:：=]\s*([\p{L}\p{N}._-]+)/iu;
const componentIn = (text) => text.match(COMPONENT)?.slice(1).find(Boolean)?.toLowerCase();

const FIELD = /^\s*(?:[-*]\s+)?(Applies when|适用条件|Verify with|核实方式|Memory kind|记忆类型|Observation|观察(?:与有效动作)?)\s*[:：]\s*(.+)$/iu;
const SNAPSHOT = /^(?:snapshot|historical observation|时点观察|快照)$/iu;
const STRUCTURED_KIND = /^(?:procedure|snapshot|historical observation|操作规程|时点观察|快照)$/iu;
export const isMemorySnapshot = (rules) => SNAPSHOT.test(rules?.kind ?? '');

export function memoryUseRules(body) {
  const rules = {};
  const allApplies = [];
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
    const val = match[2].trim();
    if (key === 'appliesWhen') allApplies.push(val);
    rules[key] ??= val;
  }
  if (allApplies.length > 1) rules.multiAppliesWhen = allApplies;
  return rules;
}

/**
 * The session runtime context is built before seeing a question. Leave notes
 * with a time, scope or source condition to per-turn recall.
 */
export function isTaskIndependentMemory(entry, body) {
  const { appliesWhen, verifyWith, kind } = memoryUseRules(body);
  return !entry.cited?.length && !entry.evidenceSessions?.length && !entry.sourceSession && !entry.sources?.length && !appliesWhen && !verifyWith
    && !STRUCTURED_KIND.test(kind ?? '')
    && declaredEnvironments([entry.description, currentBody(body)].filter(Boolean).join(' ')) === 0;
}

/** Shared use policy. Source drift and retired pages remain readable for inspection. */
export function evaluateApplicability(rules = {}, { query = '', observedEnvironment, sourceChanged = false, current = true } = {}) {
  const { appliesWhen = '', verifyWith = '', kind = '' } = rules;
  const result = (verdict, reason = '') => ({ verdict, ...(reason ? { reason } : {}),
    ...(appliesWhen ? { appliesWhen } : {}), ...(verifyWith ? { verifyWith } : {}) });
  if (!current) return result('stale', 'The memory page has been retired.');
  if (sourceChanged) return result('stale', 'A cited source has changed. Check the current source.');
  if (!STRUCTURED_KIND.test(kind) && !appliesWhen) return result('usable');
  const observed = observedEnvironment ?? declaredEnvironments(query);
  const requestedComponent = componentIn(query);
  // Multi-section notes can carry separate `Applies when:` clauses per section
  // (e.g., one section for staging and another for production). Only reject the
  // whole page when EVERY declared clause conflicts with the query.
  const clauses = Array.isArray(rules.multiAppliesWhen) && rules.multiAppliesWhen.length > 1
    ? rules.multiAppliesWhen
    : [appliesWhen];
  // "non-zero" describes an exit code, not an excluded environment.
  const PREFIX_NEG_RE = /(?:\b(?:not|except|never|excluding|non[- ](?!zero\b))\b|不适用(?:于|於)?|不要|仅限非|非(?=生产|生產|线上|線上|预发布|预生产|预览|本地|staging|prod|preview|local))[^,;。.；)]*/giu;
  const POST_NEG_RE = /([^,;。.；(（]*?)(?:环境|環境)?除外/gu;
  const analyzeClause = (clause) => {
    const text = String(clause ?? '');
    const prefixMatches = text.match(PREFIX_NEG_RE) ?? [];
    const postMatches = [...text.matchAll(POST_NEG_RE)].map((m) => m[1] ?? '');
    const neg = prefixMatches.length > 0 || postMatches.length > 0
      || /\b(?:not|except|never|excluding|non[- ](?!zero\b))\b|不适用|不要|除外|仅限非|非生产|非线上/iu.test(text);
    const spanEnv = (span) => declaredEnvironments(span) | (/非(?:生产|生產|线上|線上)/iu.test(span) ? PRODUCTION : 0);
    const spans = [...prefixMatches, ...postMatches];
    const negatedEnv = neg ? spanEnv(spans.join(' ')) : 0;
    // Every negation only excludes environments, e.g. "do not use in production".
    const negatesOnlyEnv = spans.length > 0 && spans.every((span) => spanEnv(span) !== 0);
    const positiveSpan = text.replace(POST_NEG_RE, ' ').replace(PREFIX_NEG_RE, ' ');
    const decl = declaredEnvironments(positiveSpan);
    const comp = componentIn(text);
    return { neg, decl, comp, negatedEnv, negatesOnlyEnv };
  };
  const clauseConflicts = (clause) => {
    const { neg, decl, comp, negatedEnv } = analyzeClause(clause);
    if (neg && observed && negatedEnv && (observed & negatedEnv) !== 0 && (observed & ~negatedEnv) === 0) {
      return 'env';
    }
    if (environmentConflict(observed, decl)) return 'env';
    if (comp && requestedComponent && comp !== requestedComponent) return 'component';
    return '';
  };
  const conflictKinds = clauses.map(clauseConflicts);
  if (conflictKinds.every((k) => k !== '')) {
    const firstKind = conflictKinds[0];
    return result(
      'scope-mismatch',
      firstKind === 'component'
        ? 'The requested component differs from the stated applicability.'
        : 'The requested environment differs from the stated applicability.',
    );
  }
  if (!STRUCTURED_KIND.test(kind)) return result('usable');
  if (isMemorySnapshot(rules)) {
    return result('verify-first', 'Historical observation. Check current state before reuse.');
  }
  const matchingClauses = clauses.filter((_, index) => conflictKinds[index] === '');
  const isClauseUsable = (clause) => {
    const { neg, decl, comp, negatedEnv, negatesOnlyEnv } = analyzeClause(clause);
    // An excluded environment that is not the task's does not limit the task.
    if (neg && !(negatesOnlyEnv && observed && (observed & negatedEnv) === 0)) return false;
    if (comp && !requestedComponent) return false;
    if (decl && (!observed || (observed & ~decl))) return false;
    return true;
  };
  if (!matchingClauses.some(isClauseUsable)) {
    return result('verify-first', 'Confirm the stated applicability before reuse.');
  }
  return result('usable');
}


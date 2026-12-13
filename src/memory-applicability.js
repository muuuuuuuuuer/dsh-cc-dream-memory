import { editPath } from './session-events.js';
import { currentBody, memoryBodyLines } from './memory-body.js';

export const STAGING = 1;
export const PRODUCTION = 2;
const PREVIEW = 4;
const LOCAL = 8;
export const UNRESTRICTED = STAGING | PRODUCTION | PREVIEW | LOCAL;

// Task side only: the environment a command, a tool output or the user's words name.
export function environmentsIn(text) {
  const value = String(text ?? '');
  const staging = /\b(?:staging|pre[- ]?prod(?:uction)?|stage environment)\b|预发布|预生产|預發佈|預生產/iu.test(value);
  const production = /(?<!(?:non|pre)[- ])\b(?:production|prod)\b|(?<![预預非])生产|(?<![预預非])生產|(?<!非)线上|(?<!非)線上/iu.test(value);
  const preview = /(?<![\\/])\bpreview\b(?![\\/])|预览环境|預覽環境/iu.test(value);
  const local = /(?<![\\/])\blocal(?:host| development| environment)?\b(?![\\/])|本地/iu.test(value);
  return (staging ? STAGING : 0) | (production ? PRODUCTION : 0) | (preview ? PREVIEW : 0) | (local ? LOCAL : 0);
}

export function environmentConflict(scope, candidate) {
  return scope !== 0 && candidate !== 0 && (scope & candidate) === 0;
}

export const declaredEnvironments = environmentsIn;

export function environmentName(scope) {
  return ({ [STAGING]: 'staging', [PRODUCTION]: 'production', [PREVIEW]: 'preview', [LOCAL]: 'local' })[scope] ?? '';
}

/**
 * The note side: how a note may be used is stated in frontmatter fields the
 * writer fills, never inferred from prose.
 *
 *   kind     procedure | snapshot (absent: a plain fact)
 *   env      environments it applies in (absent: any)
 *   not_env  environments it must not be used in
 *   run      actions to take: a shell command as written, or `<tool> <action>`
 *   lookup   optional guidance: when a fact is missing, which source can resolve it
 *   verify   checks that show it worked
 *   edit     repo-relative files the remedy changes
 *   avoid    commands the user ruled out, as written; only the user's words may fill it
 */
export const USE_KINDS = Object.freeze(['procedure', 'snapshot']);
export const USE_ENVIRONMENTS = Object.freeze(['staging', 'production', 'preview', 'local']);
const ENV_BITS = { staging: STAGING, production: PRODUCTION, preview: PREVIEW, local: LOCAL };
const USE_LISTS = Object.freeze({ env: 4, not_env: 4, run: 12, lookup: 3, verify: 4, edit: 10, avoid: 8 });
export const USE_FIELDS = Object.freeze(['kind', ...Object.keys(USE_LISTS)]);
const MAX_ITEM_CHARS = 300;

function invalidUse(message) {
  return Object.assign(new Error(message), { code: 'INVALID_ARGUMENT' });
}

/** The `use` fields of one parsed frontmatter bag; empty when the note has none. */
export function useOf(data = {}) {
  const use = {};
  const kind = String(data?.kind ?? '').trim().toLowerCase();
  if (USE_KINDS.includes(kind)) use.kind = kind;
  for (const key of Object.keys(USE_LISTS)) {
    const list = Array.isArray(data?.[key]) ? data[key].map((item) => String(item).trim()).filter(Boolean) : [];
    if (list.length > 0) use[key] = list;
  }
  return use;
}

/**
 * Validate a write's `use` argument. Undefined keeps the note's fields; an
 * object replaces all of them (an empty object clears them).
 */
export function normalizeUse(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw invalidUse('use must be an object');
  const use = {};
  for (const key of Object.keys(value)) {
    if (!USE_FIELDS.includes(key)) throw invalidUse(`use.${key} is not a field; use ${USE_FIELDS.join(', ')}`);
  }
  if (value.kind !== undefined && value.kind !== null && value.kind !== '') {
    const kind = String(value.kind).trim().toLowerCase();
    if (!USE_KINDS.includes(kind)) throw invalidUse(`use.kind must be ${USE_KINDS.join(' or ')}`);
    use.kind = kind;
  }
  for (const [key, max] of Object.entries(USE_LISTS)) {
    const raw = value[key];
    if (raw === undefined || raw === null) continue;
    if (!Array.isArray(raw)) throw invalidUse(`use.${key} must be a list`);
    const list = [];
    for (const item of raw) {
      const text = typeof item === 'string' ? item.trim() : '';
      if (text === '' || text.length > MAX_ITEM_CHARS || /[\r\n]/u.test(text)) {
        throw invalidUse(`each use.${key} entry must be one non-empty line of at most ${MAX_ITEM_CHARS} characters`);
      }
      const clean = key === 'env' || key === 'not_env' ? text.toLowerCase() : key === 'edit' ? editPath(text) : text;
      if ((key === 'env' || key === 'not_env') && !USE_ENVIRONMENTS.includes(clean)) {
        throw invalidUse(`use.${key} entries must be ${USE_ENVIRONMENTS.join(', ')}`);
      }
      if (key === 'edit' && (/^(?:[A-Za-z]:|\/)/u.test(clean) || clean.split('/').includes('..'))) {
        throw invalidUse(`use.edit must be a repo-relative path inside the project: ${text}`);
      }
      if (!list.includes(clean)) list.push(clean);
    }
    if (list.length > max) throw invalidUse(`use.${key} takes at most ${max} entries`);
    if (list.length > 0) use[key] = list;
  }
  if (use.env?.some(name => use.not_env?.includes(name))) {
    throw invalidUse('An environment cannot appear in both use.env and use.not_env');
  }
  if (use.lookup && use.run?.some(action => repeatsLookup(action, use.lookup))) {
    throw invalidUse('Keep a conditional read and its trigger only in use.lookup. Remove it from use.run.');
  }
  return use;
}

// Compare only an explicit optional read of the same named source. A required
// action can use the same tool as a lookup without being the lookup itself.
function repeatsLookup(action, lookups) {
  if (lookups.includes(action)) return true;
  const source = /(?:可(?:以)?查(?:阅|询|看)?|可(?:以)?读取|\bmay (?:read|check|consult))\s*(.+)$/iu.exec(action)?.[1];
  if (!source) return false;
  const key = text => text.replaceAll('`', '').trim().replace(/[。.,，]$/u, '').toLowerCase();
  const name = key(source);
  return name !== '' && lookups.some(item => {
    const text = key(item);
    return text.endsWith(name) && !/[\w./-]/u.test(text.slice(0, -name.length).at(-1) ?? '');
  });
}

export function environmentBits(names) {
  return (Array.isArray(names) ? names : []).reduce((bits, name) => bits | (ENV_BITS[name] ?? 0), 0);
}

const APPLIES_WHEN = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:Applies when|适用条件)(?:\*\*)?\s*[:：]\s*(.+)$/iu;
export const isMemorySnapshot = (rules) => rules?.kind === 'snapshot';

// A model can copy the environment of an example into the procedure's env
// field. Flag this for review only when the tag stands entirely on its own.
// Absence of corroboration does not establish that the procedure works elsewhere.
export function isolatedProcedureScope({ frontmatter: data, body }) {
  if (data?.kind !== 'procedure' || !data.env?.length || data.not_env?.length || data.avoid?.length
    || data.edit?.length || data.sources?.length || !['tool:memory_save', 'tool:memory_update', 'dream-agent'].includes(data.via)) return false;
  const rules = memoryUseRules(body, data);
  if (rules.appliesWhen) return false;
  const context = [data.name, data.description, currentBody(body), ...(rules.run ?? []), ...(rules.verify ?? [])];
  return !declaredEnvironments(context.join('\n'));
}

/**
 * How a note may be used: its frontmatter fields, plus the first `Applies when:`
 * line of its body. That line holds conditions other than the environment and
 * is matched by words only.
 */
export function memoryUseRules(body, data = {}) {
  const { kind, env, not_env: notEnv, run, verify, edit, avoid, lookup } = useOf(data);
  const rules = {
    ...(kind ? { kind } : {}), ...(env ? { env } : {}), ...(notEnv ? { notEnv } : {}),
    ...(run ? { run } : {}), ...(verify ? { verify } : {}), ...(edit ? { edit } : {}), ...(avoid ? { avoid } : {}),
  };
  for (const { line, fenced } of memoryBodyLines(currentBody(body ?? ''))) {
    const match = !fenced && line.match(APPLIES_WHEN);
    if (match) {
      rules.appliesWhen = match[1].trim();
      break;
    }
  }
  // Keep lookup last for existing Wiki source hashes.
  if (lookup) rules.lookup = lookup;
  return rules;
}

const quoted = (list) => list.map((item) => `\`${item}\``).join(', ');

/** One line that states a note's fields where it is delivered. */
export function useLine(rules = {}) {
  return [
    rules.kind && `Kind: ${rules.kind}`,
    rules.env?.length && `Use in: ${rules.env.join(', ')}`,
    rules.notEnv?.length && `Not in: ${rules.notEnv.join(', ')}`,
    rules.run?.length && `Run: ${quoted(rules.run)}`,
    rules.lookup?.length && `Lookup if needed: ${rules.lookup.join(' · ')}`,
    rules.avoid?.length && `Avoid: ${quoted(rules.avoid)}`,
    rules.edit?.length && `Edits: ${quoted(rules.edit)}`,
    rules.verify?.length && `Verify: ${quoted(rules.verify)}`,
    rules.appliesWhen && `Applies when: ${rules.appliesWhen}`,
  ].filter(Boolean).join(' · ');
}

/**
 * Shared use policy: set operations on the note's fields and the task's
 * environment. Source drift and retired pages remain readable for inspection.
 */
export function evaluateApplicability(rules = {}, { query = '', observedEnvironment, sourceChanged = false, current = true } = {}) {
  const result = (verdict, reason = '') => ({ verdict, ...(reason ? { reason } : {}),
    ...(rules?.appliesWhen ? { appliesWhen: rules.appliesWhen } : {}), ...(rules?.verify ? { verify: rules.verify } : {}) });
  if (!current) return result('stale', 'The memory page has been retired.');
  if (sourceChanged) return result('stale', 'A cited source has changed. Check the current source.');
  const env = environmentBits(rules?.env);
  const notEnv = environmentBits(rules?.notEnv);
  const observed = observedEnvironment ?? declaredEnvironments(query);
  if (env & notEnv) return result('verify-first', 'The note both includes and excludes the same environment. Resolve the conflict before use.');
  if (observed && notEnv && (observed & ~notEnv) === 0) return result('scope-mismatch', 'The note excludes the requested environment.');
  if (observed && env && (observed & env) === 0) return result('scope-mismatch', 'The requested environment differs from the stated applicability.');
  if (rules?.kind === 'snapshot') return result('verify-first', 'Historical observation. Check current state before reuse.');
  if ((env && (!observed || (observed & ~env))) || (notEnv && (!observed || (observed & notEnv)))) {
    const scope = [env && `Use only in ${rules.env.join(', ')}.`, notEnv && `Exclude ${rules.notEnv.join(', ')}.`].filter(Boolean).join(' ');
    return result('verify-first', `Confirm the target environment from the task or current evidence before using this note. ${scope}`);
  }
  return result('usable');
}

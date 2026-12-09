/**
 * Quote-backed checks for Dream.
 *
 * The diff view compares proposed bodies against stored ones, and quotes are
 * matched (`src/citation.js`) ignoring case, whitespace, markdown and
 * punctuation, so a real quote survives reformatting without turning the check
 * into a loose substring test.
 *
 * Dream itself checks only that a cited quote exists and who said it (see
 * `src/citation.js`); whether a note follows from its quote is the
 * model's call and the reviewer's.
 */

import { currentBody, currentFactLines, stripObservedEvidence, stripVerification } from './memory-body.js';
import { localDate } from './dream-session-text.js';
import { memoryHash, replacePassage } from './write-review.js';

export const ENV_PATTERNS = [
  /\b(?:production|prod)\b|生产(?:环境)?/iu,
  /\b(?:staging|stage|pre[- ]?release|preprod)\b|预发布/iu,
  /\b(?:test(?:ing)? environment|test env|qa)\b|测试环境/iu,
  /\b(?:development|dev environment|dev env)\b|开发环境/iu,
];

const ISO_DATE = /(?<![\w-])\d{4}-\d{2}-\d{2}(?![\w-])/gu;
const OBSERVATION_WORDS = /\b(?:observed|recorded|returned|reported|printed|exited|ran|result|verbatim|evidence covers|(?:failed|passing|successful|earlier|later) run)\b|报告|返回|输出|观察|观测|实测|记录/iu;
const DATE_RULE_WORDS = /\b(?:deadline|due date|scheduled|effective|expires?|freeze)\b|截止|生效|计划于|冻结/iu;

const NON_VALUE_CAPITALIZED = new Set([
  // Kinds of thing, not a particular one.
  'cli', 'api', 'ui', 'url', 'uri', 'sdk', 'json', 'yaml', 'http', 'https', 'html', 'id', 'ci', 'os',
  'the', 'this', 'that', 'these', 'those', 'when', 'where', 'while', 'which', 'what',
  'for', 'from', 'with', 'without', 'into', 'onto', 'upon', 'about', 'after', 'before',
  'use', 'used', 'using', 'run', 'runs', 'running', 'set', 'sets', 'keep', 'keeps',
  'always', 'never', 'only', 'just', 'still', 'also', 'must', 'should', 'could', 'would',
  'not', 'no', 'yes', 'all', 'every', 'any', 'each', 'some', 'none', 'both',
  'do', 'does', 'did', 'note', 'notes', 'status', 'see', 'check', 'verify', 'observed',
  'exception', 'why', 'applies', 'history', 'superseded', 'conflict', 'except', 'unless',
  'if', 'else', 'then', 'and', 'or', 'but', 'in', 'on', 'at', 'by', 'to', 'of', 'as', 'is', 'are',
  'staging', 'stage', 'production', 'prod', 'development', 'dev', 'testing', 'test', 'qa',
  'current', 'default', 'defaults', 'project', 'user', 'feedback', 'reference', 'wiki',
]);

const PREDICATE_GLUE = new Set([
  'the', 'a', 'an', 'to', 'for', 'in', 'on', 'of', 'with', 'this', 'that', 'it', 'them', 'is', 'are',
  'not', 'only', 'always', 'never', 'all', 'every', 'any', 'same', 'current', 'new', 'old',
  'exactly', 'still', 'also', 'just', 'usually', 'typically', 'then',
  'true', 'false', 'used', 'using', 'one', 'two', 'more', 'less', 'here', 'there', 'now',
  'command', 'value', 'mode', 'option', 'setting', 'config', 'file', 'path', 'branch',
  'gone', 'deprecated', 'retired', 'removed', 'disabled', 'enabled', 'unchanged',
  'optional', 'required', 'unknown', 'fixed', 'broken', 'present', 'missing', 'ready', 'available', 'done',
  'what', 'which', 'necessary', 'sufficient', 'confirmed', 'verified', 'unverified',
  '一个', '一种', '这个', '那个', '以下', '如下', '相同', '默认', '当前', '原来', '之前',
]);

const NARROWING_RE = /\b(?:only|except|unless|applies when|exception|staging|stage|prod|production|dev|testing|qa)\b|仅|只|除非|例外|适用条件|预发布|测试环境|开发环境|生产环境/iu;
const BROADENING_RE = /\b(?:all|every|always|any|global|everywhere|across all)\b|所有|全部|一律|总是|全局/iu;
const NORMATIVE_RULE_RE = /\b(?:never|must|always|do not|don't|avoid|forbid|require|required|prohibit|only)\b|禁止|不要|必须|不能|不得|切勿|务必|仅/iu;
const DEFAULT_CHANGE_CUE_RE = /\b(?:default|defaults|always use|set to|switch(?:ed)? to|change[sd]? to|uses?)\b|默认|改为|换成|使用|用/iu;
const EXIT_CODE_RE = /(?:\b(?:exit(?:s|ed|ing)?(?:\s+with)?(?:\s+(?:code|status))?)[\s:=]+|(?:退出码|退出状态)(?:\s*(?:为|是|[:：=]))?\s*)(?:\(\s*)?(?:[*_`]{1,3})?(-?\d+)(?![a-z0-9])/giu;
const TEMPLATE_PLACEHOLDER_RE = /<[^<>\n]{1,40}>|\.{3}|…/gu;
const EXIT_MARKER_RE = /^\[?exit(?:\s+code)?[\s:=]+(-?\d+)\]?$/iu;
// A number right after "step" points into the note's own list, not at a fact.
const STEP_REFERENCE = /\bsteps? \d+(?:(?:\s*,\s*|\s+(?:and|or|to)\s+|\s*[-–]\s*)\d+)*\b|(?:见|重复|返回|回到)第?\s*\d+\s*步|第\s*\d+\s*步/giu;
const RULE_NEGATION = /\b(?:never|do\s+not|does\s+not|don['’]t|doesn['’]t|must\s+not|should\s+not|cannot|can['’]t|not)\b|禁止|不要|不得|切勿|不能/giu;

/** Compare text ignoring case, whitespace, markdown and punctuation, while keeping signed numeric minus signs. */
export function normalizeForMatch(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/(?<![a-z0-9_])-(?=\d)/g, '\uE000')
    .replace(/[\\\s`*_#>|\-—:：,，.。;；!！?？()（）[\]{}"'“”‘’「」…/]+/g, '')
    .replace(/\uE000/g, '-');
}

/**
 * Extract concrete values from prose and Markdown. Presentation markers
 * and ordinary capitalization do not establish a new value.
 * @param {string} text
 * @returns {string[]}
 */
export function extractValueTokens(text) {
  const input = String(text ?? '')
    .replace(/^[ \t]*(?:>\s*)?(?:[-+*][ \t]+|\d{1,3}[.)][ \t]+|\d{1,3}、[ \t]*)/gmu, '')
    // A table row's leading number is its row index, like an ordered list's.
    .replace(/^[ \t]*\|[ \t]*\d{1,3}[ \t]*(?=\|)/gmu, '')
    .replace(/^[ \t]*(?:\*{1,2})?(?:targets?|root causes?|secondary failures?|verified(?: by)?|verification|observed|notes?|summary)(?:\*{1,2})?\s*[:：]\s*/gimu, '')
    .replace(/\[\[[^\]\n]+\]\]/gu, ' ')
    .replace(/\^\[[^\]\n]+\]/gu, ' ')
    .replace(/\[([^\]]+)\]\([^)\n]+\)/gu, '$1');
  if (input.trim() === '') return [];
  const seen = new Map();
  const add = (raw) => {
    const clean = String(raw ?? '').trim().replace(/^[`"'“”‘’「」『』]+|[`"'“”‘’「」『』.,;:!?。，；：！？]+$/gu, '');
    if (clean === '') return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) seen.set(key, clean);
  };
  const exits = [...input.matchAll(EXIT_CODE_RE)];
  for (const m of input.matchAll(/`([^`\n]+)`/gu)) {
    if (exits.some((exit) => exit.index < m.index && exit.index + exit[0].length > m.index)) continue;
    const marker = EXIT_MARKER_RE.exec(m[1].trim());
    add(marker ? `exit ${marker[1]}` : m[1]);
  }
  for (const m of exits) add(`exit ${m[1]}`);
  for (const m of input.matchAll(ISO_DATE)) add(m[0]);
  const freeNumbers = input.replace(EXIT_CODE_RE, ' ').replace(ISO_DATE, ' ').replace(STEP_REFERENCE, ' ');
  // A number inside a name such as HERON-503 is checked as part of that name.
  for (const m of freeNumbers.matchAll(/\b\d{1,2}:\d{2}\b|(?<![A-Za-z][-_])\b\d+(?:\.\d+)*\b/gu)) add(m[0]);
  for (const m of input.matchAll(/"([^"\s]{1,60})"|'([^'\s]{1,60})'|「([^」\s]{1,60})」|『([^』\s]{1,60})』/gu)) {
    add(m[1] ?? m[2] ?? m[3] ?? m[4]);
  }
  for (const m of input.matchAll(/(?<![\w-])--[a-z][a-z0-9-]+\b/gu)) add(m[0]);
  for (const m of input.matchAll(/\b[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)+\b/gu)) {
    if (/[_0-9]/u.test(m[0]) || /[A-Z]/u.test(m[0].slice(1))) add(m[0]);
  }
  for (const m of input.matchAll(/\b(?:[a-z]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[A-Za-z0-9]*)\b/gu)) {
    if (!NON_VALUE_CAPITALIZED.has(m[0].toLowerCase())) add(m[0]);
  }
  for (const m of input.matchAll(/(?:\b(use|uses|used|using|default(?:s)?\s+(?:to|is)|set\s+to|changed\s+to|switched\s+to|deploys?\s+to|routes?\s+through|is|are|runs?\s+on|targets?)\b|=)\s+(?=([A-Za-z][A-Za-z0-9._-]{1,40})\b)/giu)) {
    const [predicate, candidate] = m.slice(1);
    const field = /\b(?:command|target|queue|route|region|host|branch|mode|value)\s*$/iu.test(input.slice(Math.max(0, m.index - 32), m.index));
    if (!field && /^(?:is|are)$/iu.test(predicate ?? '') && /^[a-z]+(?:-[a-z]+)*$/u.test(candidate)) continue;
    if (!PREDICATE_GLUE.has(candidate.toLowerCase())) add(candidate);
  }
  for (const m of input.matchAll(/(?:使用|采用|改用|换用|默认用|仍用|继续用|(?<![\u4e00-\u9fff])用|改为|换成|默认为|默认是|设为|设置为)\s*(?!户)([A-Za-z0-9._\-\u4e00-\u9fff]{1,24})/gu)) {
    const candidate = m[1].replace(/(?:环境|配置|模式|方式|规则|版本|的|了|吧|吗|啊)+$/u, '');
    // Ignore long pure-CJK clauses; concrete values are ASCII/numbers or short CJK terms.
    const pureCjk = /^[\u4e00-\u9fff]+$/u.test(candidate);
    if (candidate !== '' && !PREDICATE_GLUE.has(candidate.toLowerCase()) && (!pureCjk || candidate.length <= 6)) add(candidate);
  }
  return [...seen.values()];
}

function activeLinesText(body) {
  return stripVerification(stripObservedEvidence(currentBody(body)))
    .replace(/^\s*STATUS:\s*current[^\S\n]*\n?/iu, '')
    .trim();
}

function wordSet(text) {
  const words = String(text ?? '').toLowerCase().match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]{1,2}/gu) ?? [];
  return new Set(words);
}

function lineSimilarity(left, right) {
  const a = wordSet(left);
  const b = wordSet(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

function envScopesOf(text) {
  return ENV_PATTERNS.filter((rule) => rule.test(text));
}

function sameEnvironments(left, right) {
  return left.length === right.length && left.every((scope) => right.includes(scope));
}

function ruleMeaning(text) {
  const affirmative = text.replace(RULE_NEGATION, ' ');
  return { negated: affirmative !== text, subject: normalizeForMatch(affirmative
    .replace(/\b(?:always|must|should)\b/giu, ' ')
    .replace(/\b(?:uses|runs)\b/giu, (word) => word.slice(0, -1))) };
}

function oppositeRule(left, right) {
  const a = ruleMeaning(left);
  const b = ruleMeaning(right);
  return a.subject !== '' && a.subject === b.subject && a.negated !== b.negated;
}

export function splitEvidenceClauses(text) {
  return String(text ?? '').split(/[\r\n。！？；!?;]+|\.(?=\s|$)|[,，]\s*(?=(?:and\s+)?(?:staging|prod(?:uction)?|preprod|development|dev|qa)\b|预发布|生产环境|测试环境|开发环境)/iu)
    .map((clause) => clause.trim()).filter(Boolean);
}

function evidenceClauses(quotes) {
  return quotes.flatMap((item) => splitEvidenceClauses(item.sourceContext ?? item.quote)
    .map((quote) => ({ ...item, quote })));
}

function environmentHeadingChanges(before, after) {
  const previous = new Map();
  const bareFact = ({ text, heading }) => heading ? text.slice(heading.length + 3) : text;
  for (const fact of currentFactLines(before)) {
    const body = bareFact(fact);
    if (!previous.has(body)) previous.set(body, []);
    previous.get(body).push(fact);
  }
  return currentFactLines(after).flatMap((fact) => {
    const body = bareFact(fact);
    // A scope already stated by the fact takes precedence over its heading.
    if (fact.fenced || envScopesOf(body).length > 0) return [];
    const prior = previous.get(body);
    const scope = envScopesOf(fact.heading);
    if (!prior?.length || prior.some(({ heading }) => sameEnvironments(envScopesOf(heading), scope))) return [];
    return [{ kind: 'changed', before: prior[0].text, claim: fact.text, scopeChanged: true }];
  });
}

function matchesTemplatePlaceholder(needle, haystack) {
  if (!haystack || !TEMPLATE_PLACEHOLDER_RE.test(needle)) return false;
  TEMPLATE_PLACEHOLDER_RE.lastIndex = 0;
  const parts = needle.split(TEMPLATE_PLACEHOLDER_RE);
  const concreteChars = parts.join('').replace(/\s+/gu, '').length;
  if (concreteChars < 6) return false;
  const pattern = parts
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\s+/gu, '\\s+'))
    .join('[^\\n]{1,80}?');
  try {
    return new RegExp(pattern, 'iu').test(haystack);
  } catch {
    return false;
  }
}

function quoteMatchesValue(evidence, token, claim) {
  const raw = String(evidence?.quote ?? '');
  const needle = String(token ?? '');
  if (needle === '') return true;
  const exit = /^exit (-?\d+)$/u.exec(needle);
  if (exit) return evidence.exitCode === Number(exit[1])
    || [...raw.matchAll(EXIT_CODE_RE)].some((match) => match[1] === exit[1]);
  if (/^\d{4}-\d{2}-\d{2}$/u.test(needle)) {
    // Dates printed in the transcript come from the host event, not the quote.
    // A timestamp can date an observation. Deadlines and other rules still
    // need the actual date in the source text.
    if ([...raw.matchAll(ISO_DATE)].some(([date]) => date === needle)) return true;
    if (evidence.verified !== true || !['user', 'tool-result'].includes(evidence.role) || localDate(evidence.eventTime) !== needle) return false;
    return splitEvidenceClauses(claim).some((clause) => clause.includes(needle)
      && OBSERVATION_WORDS.test(clause) && !DATE_RULE_WORDS.test(clause));
  }
  if (/^\d+(?:\.\d+)*$/u.test(needle)) {
    const nums = new Set(raw.replace(EXIT_CODE_RE, ' ').replace(ISO_DATE, ' ').match(/\b\d+(?:\.\d+)*\b/gu) ?? []);
    if (nums.has(needle)) return true;
    if (evidence.verified === true && evidence.role === 'tool-result' && evidence.toolCommand) {
      const cmdNums = new Set(evidence.toolCommand.match(/\b\d+(?:\.\d+)*\b/gu) ?? []);
      if (cmdNums.has(needle)) return true;
      // A bare exit code beside the command it came from, e.g. a table's "Exit" column.
      if (String(evidence.exitCode) === needle && String(claim ?? '').includes(evidence.toolCommand)) return true;
    }
    return false;
  }
  if (evidence.verified === true && evidence.role === 'tool-result') {
    if (typeof evidence.toolName === 'string' && evidence.toolName.toLowerCase() === needle.toLowerCase()) return true;
    if (evidence.toolCommand) {
      const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      if (new RegExp(`(?<![\\w./-])${escaped}(?![\\w./-])`, 'iu').test(evidence.toolCommand)) return true;
      if (matchesTemplatePlaceholder(needle, evidence.toolCommand)) return true;
    }
    if (evidence.observedOutput) {
      if (evidence.observedOutput.toLowerCase().includes(needle.toLowerCase())) return true;
      if (matchesTemplatePlaceholder(needle, evidence.observedOutput)) return true;
      const normObs = normalizeForMatch(needle);
      if (normObs !== '' && normalizeForMatch(evidence.observedOutput).includes(normObs)) return true;
    }
  }
  if (raw.toLowerCase().includes(needle.toLowerCase())) return true;
  if (matchesTemplatePlaceholder(needle, raw)) return true;
  const normToken = normalizeForMatch(needle);
  return normToken !== '' && normalizeForMatch(raw).includes(normToken);
}

function rankQuotesForClaim(claim, quotes) {
  const claimEnvs = envScopesOf(claim);
  return [...quotes]
    .map((item) => {
      const q = String(item?.quote ?? '');
      const qEnvs = envScopesOf(q);
      const envConflict = claimEnvs.length > 0 && qEnvs.length > 0
        && claimEnvs.every((rule) => !qEnvs.includes(rule));
      const score = (envConflict ? -1 : 0) + lineSimilarity(claim, q);
      return { item, score, envConflict };
    })
    .sort((a, b) => b.score - a.score);
}

function isSubstantiveLine(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '' || /^#{1,6}\s+/u.test(trimmed)) return false;
  if (/^STATUS:\s*[a-z-]+$/iu.test(trimmed)) return false;
  if (/^\[\[[^\]]+\]\]$/u.test(trimmed)) return false;
  if (/^(?:`{3,}|~{3,})[\w.-]*$/u.test(trimmed)) return false;
  return true;
}

/**
 * Analyze claim-level support and high-impact changes between memory bodies and quotes.
 * @param {{before?:string,after?:string,quotes?:Array<{quote:string}>}} [input]
 */
export function analyzeClaimSupport({ before = '', after = '', quotes = [] } = {}) {
  const cleanBefore = activeLinesText(before);
  const cleanAfter = activeLinesText(after);
  const diff = bodyLineChanges(cleanBefore, cleanAfter);
  const removed = diff.removedLines.filter((item) => isSubstantiveLine(item.text));
  const added = diff.addedLines.filter((item) => isSubstantiveLine(item.text));
  const usedAdded = new Set();
  const items = [];

  for (const rem of removed) {
    let bestIndex = -1;
    let bestScore = 0;
    const remEnvs = envScopesOf(rem.text);
    for (let i = 0; i < added.length; i += 1) {
      if (usedAdded.has(i)) continue;
      const addEnvs = envScopesOf(added[i].text);
      const sameEnv = remEnvs.length > 0 && addEnvs.some((rule) => remEnvs.includes(rule));
      const score = lineSimilarity(rem.text, added[i].text) + (sameEnv ? 0.25 : 0);
      if (score >= 0.35 && score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }
    if (bestIndex >= 0) {
      usedAdded.add(bestIndex);
      items.push({ kind: 'changed', before: rem.text.trim(), claim: added[bestIndex].text.trim() });
    } else {
      items.push({ kind: 'removed', before: rem.text.trim(), claim: rem.text.trim() });
    }
  }
  for (let i = 0; i < added.length; i += 1) {
    if (!usedAdded.has(i)) items.push({ kind: 'added', claim: added[i].text.trim() });
  }
  items.push(...environmentHeadingChanges(cleanBefore, cleanAfter));

  const validQuotes = Array.isArray(quotes) ? quotes.filter((item) => typeof item?.quote === 'string' && item.quote.trim() !== '') : [];
  const clauses = evidenceClauses(validQuotes);
  const claimReviews = [];
  const unsupportedClaims = [];
  const impactSet = new Set();

  for (const item of items) {
    const impact = [];
    if (item.kind === 'changed') {
      const beforeTokens = new Set(extractValueTokens(item.before).map((v) => v.toLowerCase()));
      const afterTokens = extractValueTokens(item.claim);
      const addedTokens = afterTokens.filter((v) => !beforeTokens.has(v.toLowerCase()));
      if (addedTokens.length > 0 && (DEFAULT_CHANGE_CUE_RE.test(item.claim) || DEFAULT_CHANGE_CUE_RE.test(item.before))) {
        impact.push('default-change');
      } else if (addedTokens.length > 0) {
        impact.push('default-change');
      }
      const hadNarrowing = NARROWING_RE.test(item.before);
      const hasNarrowing = NARROWING_RE.test(item.claim);
      if ((hadNarrowing && !hasNarrowing) || (!BROADENING_RE.test(item.before) && BROADENING_RE.test(item.claim))) {
        impact.push('scope-widen');
      }
      if (item.scopeChanged || !sameEnvironments(envScopesOf(item.before), envScopesOf(item.claim))) impact.push('scope-change');
      if (oppositeRule(item.before, item.claim)) impact.push('rule-reversal');
    } else if (item.kind === 'removed') {
      if (cleanAfter === '' || NORMATIVE_RULE_RE.test(item.claim)) {
        impact.push('rule-delete');
      }
    }
    for (const kind of impact) impactSet.add(kind);

    const ranked = rankQuotesForClaim(item.claim, clauses);
    const matchingQuotes = ranked.filter((entry) => !entry.envConflict && entry.score > 0).map((entry) => entry.item);
    const candidateQuotes = matchingQuotes.length > 0
      ? matchingQuotes
      : ranked.filter((entry) => !entry.envConflict).map((entry) => entry.item);
    const normalizedClaim = normalizeForMatch(item.claim);
    const exactQuote = validQuotes.some(({ quote, sourceContext }) =>
      normalizeForMatch(sourceContext ?? quote) === normalizedClaim);

    let supported = true;
    let reason = '';
    if (validQuotes.length === 0) {
      supported = false;
      reason = 'no-citation';
    } else if (item.kind !== 'removed' && candidateQuotes.some(({ quote }) => oppositeRule(item.claim, quote))) {
      supported = false;
      reason = 'opposite-rule';
      unsupportedClaims.push(`${item.claim} (quote states the opposite rule)`);
    } else if (item.scopeChanged && candidateQuotes.length === 0) {
      supported = false;
      reason = 'environment-mismatch';
      unsupportedClaims.push(`${item.claim} (citation is for a different environment)`);
    } else if (!exactQuote && item.kind === 'changed') {
      const beforeTokens = new Set(extractValueTokens(item.before).map((v) => v.toLowerCase()));
      const afterTokens = extractValueTokens(item.claim);
      const introduced = afterTokens.filter((v) => !beforeTokens.has(v.toLowerCase()));
      if (introduced.length > 0) {
        const missing = introduced.filter((token) => !candidateQuotes.some((q) => quoteMatchesValue(q, token, item.claim)));
        if (missing.length > 0) {
          supported = false;
          reason = `unsupported-value:${missing.join(',')}`;
          unsupportedClaims.push(`${item.claim} (quote does not support: ${missing.join(', ')})`);
        }
      }
    } else if (!exactQuote && item.kind === 'added') {
      const claimValues = extractValueTokens(item.claim);
      if (claimValues.length > 0 && candidateQuotes.length > 0) {
        // Flag when a quote in the same environment/subject states concrete values,
        // yet none of the quote-bearing candidates mention the newly asserted value.
        const comparableQuotes = candidateQuotes.filter((q) => extractValueTokens(q.quote).length > 0
          && (lineSimilarity(item.claim, q.quote) >= 0.25 || (envScopesOf(item.claim).length > 0 && envScopesOf(q.quote).length > 0)));
        if (comparableQuotes.length > 0) {
          const missing = claimValues.filter((token) => !candidateQuotes.some((q) => quoteMatchesValue(q, token, item.claim)));
          if (missing.length > 0) {
            supported = false;
            reason = `unsupported-value:${missing.join(',')}`;
            unsupportedClaims.push(`${item.claim} (quote does not support: ${missing.join(', ')})`);
          }
        }
      } else if (claimValues.length > 0 && candidateQuotes.length === 0) {
        // Every quote is for a conflicting environment (e.g. prod quote for a staging claim).
        supported = false;
        reason = 'environment-mismatch';
        unsupportedClaims.push(`${item.claim} (citation is for a different environment)`);
      }
    }

    claimReviews.push({
      claim: item.claim,
      ...(item.before !== undefined ? { before: item.before } : {}),
      kind: item.kind,
      impact,
      supported,
      ...(reason ? { reason } : {}),
      quotes: (matchingQuotes.length > 0 ? matchingQuotes : validQuotes).slice(0, 3).map((q) => ({
        quote: q.quote,
        source: q.source ?? 'citation',
        ...(q.role ? { role: q.role } : {}),
        ...(q.sessionId ? { sessionId: q.sessionId } : {}),
        ...(Number.isSafeInteger(q.seq) ? { seq: q.seq } : {}),
        ...(q.memoryFile ? { memoryFile: q.memoryFile } : {}),
      })),
    });
  }

  const impactKinds = [...impactSet];
  return {
    claimReviews,
    unsupportedClaims,
    highImpact: impactKinds.length > 0,
    impactKinds,
  };
}

/**
 * Keep only supported, independent replacements in an existing short-form note.
 * Reordering, insertions, removals, fences and complex Markdown go to review
 * unchanged, because dropping a neighbouring condition can change the meaning.
 */
export function supportedParagraphEdits({ before, after, claimReviews }) {
  const paragraphs = (body) => activeLinesText(body).split(/\r?\n[ \t]*\r?\n/u);
  const oldParts = paragraphs(before);
  const newParts = paragraphs(after);
  if (oldParts.length < 2 || oldParts.length !== newParts.length
    || claimReviews.some(({ kind }) => kind !== 'changed')) return null;
  const simple = (part) => part.trim() !== '' && !/\r?\n|^\s*(?:[#>|\x60~]|[-+*]\s|\d+[.)、])|\[\[/u.test(part);
  const lookup = (old, next) => claimReviews.find(({ before: prior, claim }) => prior === old.trim() && claim === next.trim());
  let body = before;
  let changed = false;
  for (let i = 0; i < oldParts.length; i += 1) {
    const old = oldParts[i];
    const next = newParts[i];
    if (old === next) continue;
    if (!simple(old) || !simple(next)) return null;
    const review = lookup(old, next);
    if (!review) return null;
    if (!review.supported) continue;
    // A lexical check that found no mismatch is not positive evidence for
    // mixing pieces from two revisions. Require the complete paragraph.
    if (!review.quotes.some(({ quote }) => normalizeForMatch(quote) === normalizeForMatch(next))) return null;
    const edited = replacePassage(body, old, next);
    if (edited.error || edited.unchanged) return null;
    body = edited.body;
    changed = true;
  }
  return changed ? body : null;
}

/** Content-line inventory, preserving indentation, duplicates and line numbers. */
export function bodyLineChanges(before, after) {
  const lines = value => String(value ?? '').replace(/\r\n?/g, '\n').split('\n');
  const oldLines = lines(before);
  const newLines = lines(after);
  const unmatched = (source, target) => {
    const remaining = new Map();
    for (const text of target) remaining.set(text, (remaining.get(text) ?? 0) + 1);
    return source.flatMap((text, index) => {
      const count = remaining.get(text) ?? 0;
      if (count > 0) { remaining.set(text, count - 1); return []; }
      return text.trim() ? [{ line: index + 1, text }] : [];
    });
  };
  return { addedLines: unmatched(newLines, oldLines), removedLines: unmatched(oldLines, newLines) };
}

/**
 * Auto-adoption accepts a literal new note quoting one complete user message.
 * Preserve punctuation and case, and bind the index summary too. Inferences
 * and synthesized observations still use the ordinary Dream review.
 */
function isVerbatimUserNote(entry, evidence) {
  if (!entry) return false;
  const quoteText = entry.body.replace(/^STATUS: current[ \t]*\r?\n/iu, '').trim();
  if (!quoteText || entry.frontmatter?.description !== quoteText) return false;
  return evidence.some((item) => item.verbatimUserText === true && item.role === 'user' && item.quote === quoteText);
}

/**
 * What the reviewer applies is the exact shadow bytes of each changed page. A
 * page counts as sourced when at least one checked citation was recorded for it;
 * a changed page without one stays 'missing' and needs a direct confirmation.
 * A removed page whose facts moved elsewhere depends on the page they moved to.
 */
export async function citationProofs({ diff, shadowStore, baseStore, links, evidence, useClaimSupportRegex = true }) {
  const endOfMove = (file) => {
    const visited = new Set();
    while (Object.hasOwn(links, file)) {
      if (visited.has(file)) return null;
      visited.add(file);
      file = links[file];
    }
    return file;
  };
  const readOptional = async (targetStore, file) => {
    if (!targetStore) return null;
    return targetStore.readEntry(file).catch((error) => {
      if (error?.code !== 'NOT_FOUND') throw error;
      return null;
    });
  };
  const proofs = [];
  for (const { file, action } of diff.files) {
    const [prev, next] = await Promise.all([
      action === 'added' ? null : readOptional(baseStore, file),
      action === 'removed' ? null : readOptional(shadowStore, file),
    ]);
    const fileEvidence = evidence.filter((item) => item.file === file && item.verified === true);
    const kind = fileEvidence.length > 0 ? 'citation' : 'missing';
    const analysis = useClaimSupportRegex
      ? analyzeClaimSupport({
        before: prev?.body ?? '',
        after: next?.body ?? '',
        quotes: fileEvidence,
      })
      : { unsupportedClaims: [], claimReviews: [], impactKinds: [] };
    const impactKinds = action === 'removed' && !analysis.impactKinds.includes('rule-delete')
      ? [...analysis.impactKinds, 'rule-delete']
      : analysis.impactKinds;
    const highImpact = impactKinds.length > 0;
    const unsupportedClaims = kind === 'citation' ? analysis.unsupportedClaims : [];
    const assistantOnly = kind === 'citation'
      && fileEvidence.every((item) => item.source === 'citation' && (item.role === 'assistant' || item.role === 'tool-call'));
    const dest = action === 'removed' && Object.hasOwn(links, file) ? endOfMove(file) : null;
    proofs.push({
      file, action,
      revision: next ? memoryHash(next.raw) : 'removed',
      unsupportedClaims,
      claimReviews: analysis.claimReviews,
      highImpact,
      impactKinds,
      ...(assistantOnly ? { assistantOnly: true } : {}),
      requiresExplicitReview: kind === 'missing' || unsupportedClaims.length > 0 || highImpact,
      ...(action === 'added' && isVerbatimUserNote(next, fileEvidence) ? { verbatimUserNote: true } : {}),
      kind,
      ...(dest && dest !== file ? { dependsOn: dest } : {}),
    });
  }
  return proofs;
}

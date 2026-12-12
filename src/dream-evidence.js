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

import { currentBody, stripObservedEvidence, stripVerification } from './memory-body.js';
import { editPath, localDate } from './dream-session-text.js';
import { memoryHash, replacePassage } from './write-review.js';
import { memoryUseRules, useLine, useOf } from './memory-applicability.js';

export const ENV_PATTERNS = [
  /\b(?:production|prod)\b|生产(?:环境)?/iu,
  /\b(?:staging|stage|pre[- ]?release|preprod)\b|预发布/iu,
  /\b(?:test(?:ing)? environment|test env|qa)\b|测试环境/iu,
  /\b(?:development|dev environment|dev env)\b|开发环境/iu,
];

const ISO_DATE = /(?<![\w-])\d{4}-\d{2}-\d{2}(?![\w-])/gu;
const DATE_RULE_WORDS = /\b(?:deadline|due date|scheduled|effective|expires?|freeze)\b|截止|生效|计划于|冻结/iu;

const NON_VALUE_CAPITALIZED = new Set([
  // Day and month names are often translated in the quote, so they are not checked.
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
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

const EXIT_CODE_RE = /(?:\b(?:exit(?:s|ed|ing)?(?:\s+with)?(?:\s+(?:code|status))?)[\s:=]+|(?:退出码|退出状态)(?:\s*(?:为|是|[:：=]))?\s*)(?:\(\s*)?(?:[*_`]{1,3})?(-?\d+)(?![a-z0-9])/giu;
const TEMPLATE_PLACEHOLDER_RE = /<[^<>\n]{1,40}>|\.{3}|…/gu;
const EXIT_MARKER_RE = /^\[?exit(?:\s+code)?[\s:=]+(-?\d+)\]?$/iu;
// A number right after "step" points into the note's own list, not at a fact.
const STEP_REFERENCE = /\bsteps? \d+(?:(?:\s*,\s*|\s+(?:and|or|to)\s+|\s*[-–]\s*)\d+)*\b|(?:见|重复|返回|回到)第?\s*\d+\s*步|第\s*\d+\s*步/giu;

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
  // A capitalized name inside a sentence (a target, host or product), not a sentence's first word.
  for (const m of input.matchAll(/(?<=[\p{Ll}\d,;:)`'"]\s+)[A-Z][a-z][A-Za-z0-9]*\b/gu)) {
    if (!NON_VALUE_CAPITALIZED.has(m[0].toLowerCase())) add(m[0]);
  }
  return [...seen.values()];
}

function activeLinesText(body) {
  return stripVerification(stripObservedEvidence(currentBody(body))).trim();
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

export function splitEvidenceClauses(text) {
  return String(text ?? '').split(/[\r\n。！？；!?;]+|\.(?=\s|$)|[,，]\s*(?=(?:and\s+)?(?:staging|prod(?:uction)?|preprod|development|dev|qa)\b|预发布|生产环境|测试环境|开发环境)/iu)
    .map((clause) => clause.trim()).filter(Boolean);
}

function evidenceClauses(quotes) {
  return quotes.flatMap((item) => splitEvidenceClauses(item.sourceContext ?? item.quote)
    .map((quote) => ({ ...item, quote })));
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
    // Dates printed in the transcript come from the host event, not the quote:
    // the date of a cited event dates what was said or observed there.
    // Deadlines and other rules still need the actual date in the source text.
    if ([...raw.matchAll(ISO_DATE)].some(([date]) => date === needle)) return true;
    if (evidence.verified !== true || localDate(evidence.eventTime) !== needle) return false;
    return splitEvidenceClauses(claim).some((clause) => clause.includes(needle) && !DATE_RULE_WORDS.test(clause));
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
    const file = editPath(needle);
    if (evidence.editedFiles?.some((edited) => edited === file || edited.endsWith('/' + file))) return true;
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
  return [...quotes]
    .map((item) => ({ item, score: lineSimilarity(claim, String(item?.quote ?? '')) }))
    .sort((a, b) => b.score - a.score);
}

function isSubstantiveLine(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '' || /^#{1,6}\s+/u.test(trimmed)) return false;
  if (/^\[\[[^\]]+\]\]$/u.test(trimmed)) return false;
  if (/^(?:`{3,}|~{3,})[\w.-]*$/u.test(trimmed)) return false;
  return true;
}

/**
 * Analyze claim-level support and high-impact changes between memory bodies and quotes.
 *
 * Only hard values are checked against the quotes: commands and other code,
 * exit codes, dates, numbers, flags and identifiers. Whether the prose follows
 * from its quote is the model's call. A change to a note's use fields is a
 * scope change, and any command it introduces needs a quote like any other.
 * @param {{before?:string,after?:string,quotes?:Array<{quote:string}>,beforeUse?:object,afterUse?:object}} [input]
 */
export function analyzeClaimSupport({ before = '', after = '', quotes = [], beforeUse, afterUse } = {}) {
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
    for (let i = 0; i < added.length; i += 1) {
      if (usedAdded.has(i)) continue;
      const score = lineSimilarity(rem.text, added[i].text);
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
  // A lookup hint can introduce a new claim, but never changes the scope
  // of an existing command. Evaluate each hint against its own evidence.
  const priorHints = useOf(beforeUse).lookup ?? [];
  for (const claim of useOf(afterUse).lookup ?? []) {
    if (!priorHints.includes(claim)) items.push({ kind: 'added', claim });
  }
  const useBefore = beforeUse ? useLine(memoryUseRules('', beforeUse)) : '';
  const useAfter = afterUse ? useLine(memoryUseRules('', afterUse)) : '';
  if (useAfter !== useBefore) {
    // Use fields on a note that had none say where it applies; its values still need quotes.
    // Changing or removing existing ones moves the note to other environments or actions.
    items.push(useBefore === '' ? { kind: 'added', claim: useAfter }
      : { kind: 'changed', before: useBefore, claim: useAfter, scopeChanged: true });
  }

  const validQuotes = Array.isArray(quotes) ? quotes.filter((item) => typeof item?.quote === 'string' && item.quote.trim() !== '') : [];
  const clauses = evidenceClauses(validQuotes);
  const claimReviews = [];
  const unsupportedClaims = [];
  const impactSet = new Set();

  for (const item of items) {
    const impact = [];
    const beforeTokens = new Set(extractValueTokens(item.before ?? '').map((v) => v.toLowerCase()));
    const introduced = item.kind === 'removed' ? []
      : extractValueTokens(item.claim).filter((v) => !beforeTokens.has(v.toLowerCase()));
    if (item.scopeChanged) impact.push('scope-change');
    else if (item.kind === 'changed' && introduced.length > 0) impact.push('default-change');
    if (item.kind === 'removed' && cleanAfter === '') impact.push('rule-delete');
    for (const kind of impact) impactSet.add(kind);

    const ranked = rankQuotesForClaim(item.claim, clauses);
    const matchingQuotes = ranked.filter((entry) => entry.score > 0).map((entry) => entry.item);
    const candidateQuotes = matchingQuotes.length > 0 ? matchingQuotes : ranked.map((entry) => entry.item);
    const normalizedClaim = normalizeForMatch(item.claim);
    const exactQuote = validQuotes.some(({ quote, sourceContext }) =>
      normalizeForMatch(sourceContext ?? quote) === normalizedClaim);

    let supported = true;
    let reason = '';
    if (validQuotes.length === 0) {
      supported = false;
      reason = 'no-citation';
    } else if (!exactQuote && item.kind !== 'removed' && introduced.length > 0) {
      const missing = introduced.filter((token) => !candidateQuotes.some((q) => quoteMatchesValue(q, token, item.claim)));
      if (missing.length > 0) {
        supported = false;
        reason = `unsupported-value:${missing.join(',')}`;
        unsupportedClaims.push(`${item.claim} (quote does not support: ${missing.join(', ')})`);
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
        ...(q.outcomeFile ? { outcomeFile: q.outcomeFile } : {}),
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
 * What the reviewer applies is the exact shadow bytes of each changed page. A
 * page counts as sourced when at least one checked citation was recorded for it;
 * a changed page without one stays 'missing' and needs a direct confirmation.
 * A removed page whose facts moved elsewhere depends on the page they moved to.
 */
export async function citationProofs({ diff, shadowStore, baseStore, links, evidence }) {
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
    const analysis = analyzeClaimSupport({
      before: prev?.body ?? '',
      after: next?.body ?? '',
      quotes: fileEvidence,
      beforeUse: prev?.frontmatter,
      afterUse: next?.frontmatter,
    });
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
      kind,
      ...(dest && dest !== file ? { dependsOn: dest } : {}),
    });
  }
  return proofs;
}

/** Match requested facts against committed, cited memory content. */
import { ENV_PATTERNS, extractValueTokens, normalizeForMatch, splitEvidenceClauses } from './dream-evidence.js';
import { currentFactLines, isCurrentPage, memoryStatusOf } from './memory-body.js';

const TURN_CONTROL = /^(?:只(?:需|要)?(?:回复|回答|输出)|(?:请)?(?:本|这)(?:轮|次)(?:只|先)(?:回复|回答|输出|别|不要)|(?:please\s+)?(?:just|only)\s+(?:reply|respond|say)\b|(?:please\s+)?reply\s+only\b)|^(?:(?:请)?(?:不要|别|无需)(?:再)?(?:调用|使用)工具|(?:please\s+)?(?:do not|don't) (?:call|use)(?: any)? tools?)$/iu;
const RECAP = /^(?:以上(?:[一二三四五六七八九十两\d]+)?项(?:完全)?(?:替代|取代)旧(?:值|规则|约定)|(?:其[他余]|剩余)(?:项目)?(?:约定|规则|值|配置)(?:保持)?不变|(?:all\s+)?other (?:rules|settings|values|conventions) (?:stay|remain) unchanged)$/iu;
const FIELDS = [
  /\b(?:route|routing)\b|路由/iu,
  /\bdatasets?\b|数据集/iu,
  /\b(?:artifact )?prefix\b|前缀/iu,
  /\b(?:freeze|frozen)\b|冻结/iu,
  /\b(?:rollbacks?|retention|retains?|retained)\b|回滚|保留份数/iu,
  /\b(?:log|logs|logging)\b|日志/iu,
  /\b(?:queue|reviewer)\b|队列/iu,
];
const HISTORICAL = /(?:记住|记录)(?:以前|过去|旧(?:版|的))|\bremember (?:the )?(?:old|historical|former|previous)\b/iu;
const NEGATED = /\b(?:do not use|don't use|never use|avoid)\b|不要用|不得使用|禁止使用/iu;
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

export const historicalRequest = (text) => HISTORICAL.test(String(text ?? ''));

export async function committedCorrectionEvidence(store, files, request) {
  if (!store || !files.length) return [];
  const historical = historicalRequest(request);
  const notes = await Promise.all([...new Set(files)].map((file) => store.readEntry(file).catch(() => null)));
  return notes.filter((note) => note && (historical ? memoryStatusOf(note) === 'historical' : isCurrentPage(note)))
    .map(({ body }) => ({ quote: request, content: body }));
}

function weekdayNames(text) {
  return String(text ?? '').replace(/(?:周|星期)([一二三四五六日天])/gu,
    (_, day) => WEEKDAYS[Math.min(6, '一二三四五六日天'.indexOf(day))]);
}

function literalValues(text) {
  const value = weekdayNames(text);
  return [...new Set([...extractValueTokens(value),
    ...(value.match(/\b[a-z0-9]+(?:[-_/.][a-z0-9]+)+\b/giu) ?? []),
    ...(value.toLowerCase().match(/\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gu) ?? []),
  ].map((word) => word.toLowerCase()))].filter((word) => containsLiteral(value, word));
}

function containsLiteral(text, value) {
  if (!/[a-z0-9]/iu.test(value)) return normalizeForMatch(text).includes(normalizeForMatch(value));
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const numberBoundary = /^\d+$/u.test(value) ? ':' : '';
  return new RegExp(`(?<![a-z0-9_./${numberBoundary}-])${escaped}(?![a-z0-9_/${numberBoundary}-]|\\.[a-z0-9])`, 'iu').test(weekdayNames(text));
}

function scopedAs(clause, fact) {
  const environments = ENV_PATTERNS.filter((rule) => rule.test(clause));
  const labels = FIELDS.filter((rule) => rule.test(clause));
  return environments.every((rule) => rule.test(fact)) && labels.every((rule) => rule.test(fact));
}

function factsWithLabels(content) {
  let label;
  return currentFactLines(content).flatMap((fact) => {
    if (label?.paragraphStart !== fact.paragraphStart) label = undefined;
    const line = fact.heading ? fact.text.slice(fact.heading.length + 3) : fact.text;
    if (!fact.fenced && /^[\p{L}][\p{L}\s-]{0,45}[:：]$/u.test(line) && FIELDS.some((field) => field.test(line))) {
      label = { line, paragraphStart: fact.paragraphStart };
      return [];
    }
    return [label ? `${label.line} ${fact.text}` : fact.text];
  });
}

function assertions(text) {
  const requested = splitEvidenceClauses(text).filter((sentence) => !TURN_CONTROL.test(sentence));
  const clauses = requested.flatMap((sentence) => sentence.split(/[,，]\s*/u))
    .map((clause) => clause.replace(/^\s*(?:(?:correction\b[^:：\r\n]{0,60}|(?:更正|纠正一下)(?:[^:：\r\n]{0,60}(?:约定|规则|事项))?)\s*[:：]\s*|(?:please\s+)?remember(?:\s+that)?\s+|(?:请|务必)?记住\s*[:：]?\s*)/iu, '')
      .replace(/^(?:旧(?:版|的)|历史)[^:：\r\n]{0,60}(?:约定|规则|事项)\s*[:：]\s*/iu, '').trim());
  return clauses.filter((clause) => clause && !TURN_CONTROL.test(clause) && !RECAP.test(clause)
    && !/^(?:项目约定|项目决定|project conventions)$/iu.test(clause));
}

// Only for the unsolicited compatibility preview. Explicit history reads
// retain the entire original turn, including any old response instructions.
export function passiveExcerpt(text) {
  const last = splitEvidenceClauses(text).at(-1);
  return last && TURN_CONTROL.test(last) ? text.slice(0, text.lastIndexOf(last)).trimEnd() : text;
}

export function correctionCovered(text, writes) {
  const claims = assertions(text);
  return claims.length > 0 && claims.every((claim) => {
    const normalized = normalizeForMatch(claim);
    const rewritten = /(?:\bfrom\b[^,，]+?\bto\b|从[^,，]+?(?:改为|换成|改成))/iu.exec(claim);
    const field = FIELDS.map((pattern) => pattern.exec(claim)).filter(Boolean).sort((a, b) => a.index - b.index)[0];
    const fieldValues = field && literalValues(claim.slice(field.index + field[0].length));
    const values = rewritten ? literalValues(claim.slice(rewritten.index + rewritten[0].length))
      : fieldValues?.length ? fieldValues : literalValues(claim);
    return writes.some(({ quote, content }) => {
      const direct = normalizeForMatch(quote).includes(normalized);
      return factsWithLabels(content).some((fact) => {
        if (NEGATED.test(claim) !== NEGATED.test(fact)) return false;
        if (direct && normalizeForMatch(fact).includes(normalized)) return true;
        return values.length > 0 && scopedAs(claim, fact)
          && values.every((value) => containsLiteral(quote, value) && containsLiteral(fact, value));
      });
    });
  });
}

/** A confirmed change only affects a sibling still using a superseded scoped value. */
export function usesSupersededValue(before, current, sibling) {
  const updated = factsWithLabels(current);
  const active = factsWithLabels(sibling);
  return before.some((old) => {
    const values = literalValues(old);
    const replaced = values.filter((value) => !updated.some((fact) => scopedAs(old, fact) && containsLiteral(fact, value)));
    return active.some((fact) => scopedAs(old, fact) && NEGATED.test(old) === NEGATED.test(fact) && (normalizeForMatch(fact) === normalizeForMatch(old)
      || replaced.some((value) => containsLiteral(fact, value))));
  });
}

const STAMP_LINE_RE = /^\s*VERIFIED(?:\s+AGAINST)?:/iu;

function normalizedLines(body) {
  return String(body ?? '').replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/[ \t]+$/u, ''));
}

// Remove old verification stamps before reading or saving current content.
export function stripVerification(body) {
  // Trailing blank lines are dropped so a stamped page and the same content read
  // back from disk fingerprint identically.
  return normalizedLines(body).filter((line) => !STAMP_LINE_RE.test(line)).join('\n').replace(/\s+$/u, '');
}

// Current facts together with the headings they sit under, for deciding whether an edit kept the meaning.
export function currentFactLines(body) {
  const headings = [];
  const facts = [];
  let paragraphStart = 0;
  let sectionStart = 0;
  for (const [index, { line: raw, fenced }] of [...memoryBodyLines(currentBody(body))].entries()) {
    const line = raw.trim();
    const heading = fenced ? null : /^(#{1,6})\s+(.*)$/u.exec(line);
    if (heading) {
      paragraphStart = index + 1;
      sectionStart = paragraphStart;
      const level = heading[1].length;
      while (headings.length > 0 && headings[headings.length - 1].level >= level) headings.pop();
      const text = heading[2].replace(/\s+#+\s*$/u, '').replace(/\s+/gu, ' ').trim();
      if (text !== '') headings.push({ level, text });
      continue;
    }
    if (line === '') {
      paragraphStart = index + 1;
      continue;
    }
    if (!fenced && (FACT_METADATA_RE.test(line) || LINK_ONLY_RE.test(line) || SUPERSEDED_LINE_RE.test(line))) continue;
    const fact = line.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/u, '');
    const path = headings.map((item) => item.text).join(' > ');
    facts.push({ line: index, paragraphStart, sectionStart, fenced, heading: path, text: path === '' ? fact : `${path} » ${fact}` });
  }
  return facts;
}

export function currentFactsInContext(body) {
  return currentFactLines(body).map(({ text }) => text);
}

export const SUPERSEDED_LINE_RE = /^\s*[-*]\s+Superseded:/iu;

export const HISTORY_HEADING_RE = /^##\s+(?:history|历史(?:记录)?)\s*$/iu;

export const OBSERVED_EVIDENCE_HEADING_RE = /^##\s+observed\s+evidence\s*$/iu;

// Extract only the `## Observed Evidence` section from `currentBody(body)`, or '' when none exists.
export function observedEvidenceSection(body) {
  const lines = [];
  let inside = false;
  for (const { line, fenced } of memoryBodyLines(currentBody(body))) {
    const trimmed = line.trim();
    if (!fenced && OBSERVED_EVIDENCE_HEADING_RE.test(trimmed)) {
      inside = true;
      lines.push(line);
      continue;
    }
    if (inside && !fenced && /^##\s+/u.test(trimmed)) break;
    if (inside) lines.push(line);
  }
  return lines.join('\n').trim();
}

// Remove the host-managed `## Observed Evidence` section when analyzing prose claims or computing a single-fact index summary.
export function stripObservedEvidence(body) {
  const kept = [];
  let inObserved = false;
  for (const { line, fenced } of memoryBodyLines(body)) {
    const trimmed = line.trim();
    if (!fenced && OBSERVED_EVIDENCE_HEADING_RE.test(trimmed)) {
      inObserved = true;
      continue;
    }
    if (inObserved && !fenced && /^##\s+/u.test(trimmed)) {
      inObserved = false;
    }
    if (!inObserved) kept.push(line);
  }
  return kept.join('\n').replace(/\s+$/u, '');
}

// A procedure's past receipts are read-only context, outside the editable instructions.
export function procedureObservations(entry) {
  return entry.frontmatter.kind === 'procedure' ? observedEvidenceSection(entry.body) : '';
}

// Restore the detached appendix before history on whole-body tool edits.
export function withProcedureObservations(entry, content) {
  const receipts = procedureObservations(entry);
  if (!receipts || observedEvidenceSection(content)) return content;
  const current = currentBody(entry.body);
  if (content === stripObservedEvidence(current)) return current;
  const lines = [...memoryBodyLines(content)];
  const start = lines.findIndex(({ line, fenced }) => !fenced && HISTORY_HEADING_RE.test(line.trim()));
  lines.splice(start < 0 ? lines.length : start, 0, { line: '\n' + receipts + '\n' });
  return lines.map(({ line }) => line).join('\n');
}

export function mergeObservedEvidence(body, additions, { maxLines = 6, maxChars = 1200 } = {}) {
  const incoming = (Array.isArray(additions) ? additions : [])
    .map((line) => String(line ?? '').trim())
    .filter((line) => line.startsWith('- '));
  if (incoming.length === 0) return String(body ?? '');

  const mainLines = [];
  const existingBullets = [];
  const historyLines = [];
  let section = 'main';
  for (const { line, fenced } of memoryBodyLines(body)) {
    const trimmed = line.trim();
    if (section !== 'history' && !fenced && HISTORY_HEADING_RE.test(trimmed)) {
      section = 'history';
      historyLines.push(line);
      continue;
    }
    if (section === 'history') {
      historyLines.push(line);
      continue;
    }
    if (!fenced && OBSERVED_EVIDENCE_HEADING_RE.test(trimmed)) {
      section = 'observed';
      continue;
    }
    if (section === 'observed') {
      if (!fenced && /^##\s+/u.test(trimmed)) {
        section = 'main';
        mainLines.push(line);
      } else if (trimmed.startsWith('- ')) {
        existingBullets.push(trimmed);
      }
      continue;
    }
    mainLines.push(line);
  }

  const keyOf = (line) => line.trim();
  const deduped = new Map();
  for (const line of [...existingBullets, ...incoming]) {
    const key = keyOf(line);
    deduped.delete(key);
    deduped.set(key, line);
  }
  const ordered = [...deduped.values()];
  const lineCap = Math.max(1, Number(maxLines) || 6);
  const charCap = Number.isFinite(Number(maxChars)) ? Math.max(0, Number(maxChars)) : 1200;
  const kept = [];
  const heading = '## Observed Evidence';
  let usedChars = heading.length;
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const line = ordered[index];
    const nextChars = usedChars + 1 + line.length;
    if (kept.length >= lineCap) break;
    if (nextChars > charCap) continue;
    kept.unshift(line);
    usedChars = nextChars;
  }
  const keptSet = new Set(kept.map(keyOf));
  const evicted = ordered.filter((line) => !keptSet.has(keyOf(line)));
  if (evicted.length > 0) {
    const existingHistoryKeys = new Set(historyLines.map((line) => keyOf(line)));
    if (historyLines.length === 0) historyLines.push('## History');
    for (const line of evicted) {
      const archived = `- Archived evidence: ${line.slice(2).trim()}`;
      if (!existingHistoryKeys.has(keyOf(archived))) {
        historyLines.push(archived);
        existingHistoryKeys.add(keyOf(archived));
      }
    }
  }
  const parts = [
    mainLines.join('\n').replace(/\s+$/u, ''),
    kept.length > 0 ? `${heading}\n${kept.join('\n')}` : '',
  ].filter(Boolean);
  if (historyLines.length > 0) parts.push(historyLines.join('\n').replace(/\s+$/u, ''));
  return parts.join('\n\n');
}

export const MEMORY_CAVEAT_RE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*)?(?:Applies when|How to apply|How to verify|Verify(?: with)?|Observed|Exception|Caveat|适用条件|何时适用|如何应用|如何验证|核实方式|验证|观察|例外|注意事项)\s*(?:\*\*)?[:：]/iu;

export function* memoryBodyLines(body) {
  let fence = '';
  for (const line of String(body ?? '').split(/\r\n?|\n/u)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence[0]
        && delimiter[1].length >= fence.length && delimiter[2].trim() === '') fence = '';
      yield { line, fenced: true };
    } else {
      if (delimiter && (delimiter[1][0] === '~' || !delimiter[2].includes('`'))) fence = delimiter[1];
      yield { line, fenced: fence !== '' };
    }
  }
}

// Metadata labels the host owns; they describe the page, not the world.
const FACT_METADATA_RE = /^\s*(?:VERIFIED(?:\s+AGAINST)?|USER\s+CONFIRMED|CONFIRMED|Superseded|Created|Updated|Source|Scope|Type|Date)\s*:/iu;
// Same link-only shapes the write gate treats as structure (dream-write-evidence):
// `[[a]]`, `- [[a]] [[b]]`, `Related: [[a]] [[b]]`, `See also: [[a]]`.
const LINK_ONLY_RE = /^(?:(?:Related|See also):\s*|[-*]\s*)?(?:\[\[[^\]\n]+\]\]\s*)+$/iu;

export function currentBody(body) {
  const kept = [];
  for (const { line, fenced } of memoryBodyLines(body)) {
    if (!fenced && HISTORY_HEADING_RE.test(line.trim())) break;
    if (!fenced && SUPERSEDED_LINE_RE.test(line.trim())) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

// Page statuses, set in frontmatter (`status`); a page without one is current.
export const MEMORY_STATUSES = ['current', 'superseded', 'retired', 'historical'];
// Statuses whose pages are history, not a value the user relies on now.
export const CURRENTNESS_EXCLUDED = MEMORY_STATUSES.filter((status) => status !== 'current');

export function memoryStatusOf(source) {
  const status = String(source?.frontmatter?.status ?? source?.status ?? '').trim().toLowerCase();
  return MEMORY_STATUSES.includes(status) ? status : 'current';
}

// The frontmatter lifecycle fields of a bag, without the defaults.
export function lifecycleOf(data) {
  const out = {};
  const status = memoryStatusOf(data);
  if (status !== 'current') out.status = status;
  for (const key of ['valid_from', 'superseded_by']) {
    const value = String(data?.[key] ?? '').replace(/\s+/gu, ' ').trim();
    if (value !== '') out[key] = value;
  }
  return out;
}

// Validate a write's `lifecycle` argument.
export function normalizeLifecycle(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('lifecycle must be an object');
  const status = String(value.status ?? 'current').trim().toLowerCase();
  if (!MEMORY_STATUSES.includes(status)) throw new Error(`status must be ${MEMORY_STATUSES.join(', ')}`);
  return lifecycleOf({ ...value, status });
}

// True when a page may enter default retrieval (search, recall, model reads).
export function isCurrentPage(source) {
  return !CURRENTNESS_EXCLUDED.includes(memoryStatusOf(source));
}

// The status a write would give its page when that hides the page from the index and recall; '' otherwise.
export function statusHidingPage(before, after) {
  const status = MEMORY_STATUSES.includes(after) ? after : 'current';
  if (status === 'current') return '';
  return before !== undefined && !isCurrentPage(before) ? '' : status;
}

export function statusHidingMessage(status, canRetire = true) {
  const guidance = canRetire
    ? 'To retire a page, delete it with moved_to or merges; to record an old value, put it under ## History. Set retire: true only if you mean to hide this page.'
    : 'To retire a page, delete it with memory_update (delete: true); to replace a passage while keeping the old value in History, use memory_update with old_text.';
  return `status: ${status} would hide this whole page from the index and recall. ${guidance}`;
}

export function normalizeForMatch(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/(?<![a-z0-9_])-(?=\d)/g, '\uE000')
    .replace(/[\\\s`*_#>|\-—:：,，.。;；!！?？()（）[\]{}"'“”‘’「」…/]+/g, '')
    .replace(/\uE000/g, '-');
}

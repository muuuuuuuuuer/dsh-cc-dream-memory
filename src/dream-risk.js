import { isDeepStrictEqual } from 'node:util';
import { stripObservedEvidence, mergeObservedEvidence, lifecycleOf, memoryBodyLines, currentBody } from './memory-body.js';
import { useOf } from './memory-applicability.js';
import { isUserLayerFile } from './user-layer.js';
import { observedEvidenceLine } from './citation.js';

// Work within a section. Headings, fenced code, tables, numbered steps and
// history are barriers, never candidates for removal.
function collapsed(before, after) {
  const kept = [];
  const seen = new Set();
  let count = 0, protectedSection = false;
  const lines = [...memoryBodyLines(before)];
  for (let i = 0; i < lines.length; i++) {
    const { line, fenced } = lines[i];
    if (!fenced && /^##\s/u.test(line)) protectedSection = /^##\s+(History|Observed Evidence|历史|历史记录)\s*$/iu.test(line);
    if (!line.trim()) { kept.push(line); continue; }
    if (fenced || protectedSection || /^(?:\s|[#>|~]|\d+[.)]|[-*+]\s+\[[ xX]\])/u.test(line)) {
      seen.clear();
      kept.push(line);
      continue;
    }
    const bullet = /^[-*+]\s/u.test(line);
    const block = [line];
    while (!bullet && lines[i + 1]?.line && !lines[i + 1].fenced &&
      !/^(?:\s|[#>|~]|\d+[.)]|[-*+]\s)/u.test(lines[i + 1].line)) block.push(lines[++i].line);
    const key = block.join('\n');
    if (!seen.has(key)) { seen.add(key); kept.push(...block); continue; }
    count++;
    if (!bullet && kept.at(-1) === '') kept.pop();
  }
  return count && kept.join('\n').trimEnd() === after ? count : 0;
}

function scope(meta) {
  return [meta.type, useOf(meta), lifecycleOf(meta)];
}

function unchangedMetadata(meta) {
  const { modified, created, via, evidence_sessions, source_session, ...fields } = meta;
  return fields;
}

function addition(before, after) {
  if (!before) return after;
  if (before === after) return '';
  if (after.startsWith(before + '\n\n')) return after.slice(before.length).trim();
  if (after.endsWith('\n\n' + before)) return after.slice(0, -before.length).trim();
  return null;
}

export function reviewRisk({ action, page, previous, evidence, linked = false, anchorsVerified = false, constraintWarnings = [] }) {
  const high = kind => ({ highImpact: true, impactKinds: [kind], requiresExplicitReview: true });
  const standard = { highImpact: false };
  if (action === 'removed') return high('rule-delete');
  if (constraintWarnings.length > 0) return high('constraint-omission');
  const meta = page.frontmatter;
  const old = previous?.frontmatter;
  if (evidence.some(item => item.memoryFile && isUserLayerFile(item.memoryFile))) return high('user-layer');
  if (old && !isDeepStrictEqual(scope(old), scope(meta))) return high('scope-change');
  if (['user', 'feedback'].includes(meta.type)) return high('rule-change');
  const before = previous?.body ?? '';
  const after = page.body;
  const direct = !linked && ['project', 'reference'].includes(meta.type) && !Object.keys(lifecycleOf(meta)).length;
  const simple = direct && (old ? isDeepStrictEqual(unchangedMetadata(old), unchangedMetadata(meta))
    : !Object.keys(useOf(meta)).length && !meta.sources?.length);
  if (direct && old && anchorsVerified && before === after && meta.sources?.length
    && !isDeepStrictEqual(old.source_versions, meta.source_versions)
    && isDeepStrictEqual(unchangedMetadata({ ...old, source_versions: meta.source_versions }), unchangedMetadata(meta))) {
    return { ...standard, batchReason: 'anchors', anchors: meta.sources };
  }
  const removed = simple && before && collapsed(before, after);
  if (removed && currentBody(before).trim() !== currentBody(after).trim()) {
    return { ...standard, batchReason: 'duplicate', removedParagraphs: removed };
  }
  const original = stripObservedEvidence(before);
  const content = stripObservedEvidence(after);
  const added = addition(original, content);
  if (added === null || (before && !original && before !== after)) return high('rewrite');
  if (!simple || !added || !evidence.length) return standard;
  // Only the original receipt is verified. Any short annotation is shown in
  // full beside it, never represented as a verified command outcome.
  const receipts = evidence.filter(item => item.verified && item.role === 'tool-result'
    && item.toolCommand && Number.isSafeInteger(item.exitCode) && item.receiptHash
    && item.observedOutput === item.quote && !item.observedOutput.includes('…'));
  if (receipts.length !== evidence.length) return standard;
  const exact = receipts.map(item => item.quote).join('\n');
  const annotated = added !== exact || (!old && meta.description !== exact);
  if (annotated && (added.length > 180 || added.split('\n').length > 3 || meta.description?.length > 180 ||
    /(?:^|\n)(?:\s|[-*+>]|\d+[.)]|#{1,6}\s*(?:History|Observed Evidence|历史))|[\x60~]{3}|\[\[/iu.test(added))) return standard;
  const lines = receipts.map(observedEvidenceLine);
  const body = !before ? added : after.startsWith(added) ? added + '\n\n' + before : before + '\n\n' + added;
  const expected = mergeObservedEvidence(body, lines);
  if (expected.trim() !== after.trim() || lines.some(line => !line || !after.includes(line))) return standard;
  return { ...standard, batchReason: 'receipt', receiptLines: lines,
    ...(annotated ? { annotation: [...new Set([!old && meta.description, added].filter(Boolean))].join('\n') } : {}),
    receiptCount: receipts.length, exitCodes: receipts.map(item => item.exitCode) };
}

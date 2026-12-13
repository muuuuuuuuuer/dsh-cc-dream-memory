import { randomUUID } from 'node:crypto';
import { currentFactLines, isCurrentPage } from './memory-body.js';
import { recordRecall } from './metrics.js';
import { recalledEvidence } from './recall-events.js';
import { refOf, clippedRecallKey, recallKey } from './recall-candidates.js';
import { WRAPPER_OPEN, WRAPPER_CLOSE, renderRecallItems } from './recall-text.js';

/** `source.kind` of attached memories; Dream ignores it like any injected context. */
export const RECALL_SOURCE_KIND = 'plugin:cc-memory-recall';

const SOURCE_CHECK_LINE = 'Check memory sources: ';

/** Pinned notes and a later selection share one budget but can land on different steps. */
export function createRecallDelivery({
  pool, maxChars, failure, shown, runtime, project, agent, turn, rememberExecution, recoveryMessages,
}) {
  const { layers, cachedRead } = pool;
  // A Wiki page has no use fields: the steps its cited notes declare are watched while it is
  // recalled, and an outcome is recorded on the note whose step ran.
  const citedEvidence = async (attached, known) => {
    const have = new Set(known.map(({ file, revision }) => JSON.stringify([file, revision])));
    const found = [];
    for (const { item, mode } of attached) {
      if (mode === 'pointer' || item.scope !== 'project' || !item.citedNotes?.length) continue;
      for (const file of item.citedNotes) {
        const note = await cachedRead({ file, scope: 'project' });
        const recalled = note && isCurrentPage(note) ? recalledEvidence({ item: note, text: note.body, mode: 'passages' }) : null;
        const key = recalled && JSON.stringify([file, recalled.revision]);
        if (!recalled || (!recalled.commands.length && !recalled.edits) || have.has(key)) continue;
        have.add(key);
        found.push(recalled);
      }
    }
    return found;
  };

  return async (items, warnings, decision, payload) => {
    let notice = '';
    if (warnings.length) {
      const advisory = 'A cited source changed or could not be confirmed. Recheck before relying on these notes, including earlier recalls in this conversation. To clear it, verify the note against the current file, then call memory_update with recheckSources: true (or fix the note).';
      const room = maxChars - WRAPPER_OPEN.length - WRAPPER_CLOSE.length - SOURCE_CHECK_LINE.length - advisory.length - 3;
      const names = warnings.join(', ');
      const labels = names.length <= room ? names : room > 1 ? `${names.slice(0, room - 1)}…` : '';
      notice = `${SOURCE_CHECK_LINE}${labels}\n${advisory}\n`;
    }
    const { attached, text: sections } = renderRecallItems(items, Math.max(0, maxChars - notice.length), Boolean(failure));
    if (failure && !attached.some(({ mode, item }) => mode !== 'pointer' || item.disputed) && warnings.length === 0) {
      return { attachedFiles: [], delivery: [], nextDecision: decision };
    }
    const text = notice ? `${WRAPPER_OPEN}\n${notice}${sections ? sections.slice(WRAPPER_OPEN.length + 1) : WRAPPER_CLOSE}` : sections;
    if (text === '' || text.length > maxChars) return { attachedFiles: [], delivery: [], nextDecision: decision };
    maxChars -= text.length;
    for (const { item, mode, ranges } of attached) {
      if (mode === 'full') shown.add(recallKey(item));
      if (mode === 'prefix') shown.add(clippedRecallKey(item, null));
      if (ranges) {
        for (const fact of currentFactLines(item.body)) {
          if (ranges.some(({ start, end }) => fact.line >= start && fact.line < end)) shown.add(clippedRecallKey(item, fact));
        }
      }
    }
    for (const { scope, ctx } of layers) {
      const files = attached.filter(({ item, mode }) => item.scope === scope && mode !== 'pointer').map(({ item }) => item.file);
      if (files.length > 0) runtime.track?.(recordRecall(ctx.paths, files));
    }
    const delivered = attached.map(recalledEvidence).filter(Boolean);
    const evidence = [...delivered, ...await citedEvidence(attached, delivered)];
    if (evidence.length && (runtime.sessionFlags?.(project, agent.id)?.learn !== false)) {
      if (!failure) {
        // The step that delivered each note: actions before it were not taken on the note's advice.
        runtime.rememberRecallFeedback?.(agent.id, turn.key, { opening: evidence.map((item) => ({ ...item, step: payload.step })) }, project);
      } else {
        rememberExecution(evidence);
      }
    }
    const extra = await recoveryMessages();
    return {
      attachedFiles: attached.map(({ item }) => refOf(item)),
      delivery: attached.map(({ item, mode }) => ({ file: refOf(item), mode })),
      nextDecision: {
        ...decision,
        messages: [
          ...decision.messages,
          { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: RECALL_SOURCE_KIND } },
          ...extra,
        ],
      },
    };
  };
}

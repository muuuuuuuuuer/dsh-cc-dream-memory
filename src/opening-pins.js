import { currentBody, isCurrentPage, stripVerification } from './memory-body.js';
import { memoryUseRules, useOf } from './memory-applicability.js';
import { pendingCounterexamples, unresolvedOutcome, visibleFeedback } from './recall-outcomes.js';
import { isMemoryNoteFile } from './store-format.js';
import { scanSecrets } from './secrets.js';
import { memoryHash } from './memory-version.js';
import { readLedger } from './verification-ledger.js';

// A pin is an exact, short fact. Never truncate a condition or silently
// substitute a later version. Scoped procedures and guides need a full read.
export async function openingFact(project, user, allowEntry, ref, expectedHash) {
  const shared = ref.startsWith('user/');
  const layer = shared ? user : project;
  const file = shared ? ref.slice(5) : ref;
  if (!layer || !isMemoryNoteFile(file)) return null;
  const entry = await layer.store.readEntry(file).catch(() => null);
  if (!entry || !isCurrentPage(entry) || !await allowEntry(entry)) return null;
  const hash = memoryHash(entry.raw);
  if (expectedHash !== undefined && hash !== expectedHash) return null;
  const data = entry.frontmatter;
  if (data.type === 'wiki' || data.sources?.length || data.valid_from || Object.keys(useOf(data)).length
    || memoryUseRules(entry.body, data).appliesWhen) return null;
  const text = stripVerification(currentBody(entry.body)).trim();
  if (!text || text.length > 180 || text.includes('\n') || scanSecrets(ref + '\n' + text).matches.length) return null;
  const feedback = visibleFeedback(layer.state?.snapshot?.());
  if (pendingCounterexamples(feedback.recallOutcomes?.[file], entry.revision).length
    || unresolvedOutcome(feedback, file, entry.revision)) return null;
  return { file: ref, text, hash };
}

export async function openingPins(project, user, allowEntry, saved) {
  const pins = saved ?? (await readLedger(project.store)).pins ?? [];
  const facts = await Promise.all(pins.map(pin => openingFact(project, user, allowEntry, pin.file, pin.hash)));
  return facts.filter(Boolean).map(({ file, text }) => ({ file, text }));
}

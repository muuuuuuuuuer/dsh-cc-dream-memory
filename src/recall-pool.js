import { currentBody, isCurrentPage } from './memory-body.js';
import { tokenize } from './policy.js';
import { scanSecrets } from './secrets.js';
import { evaluateApplicability, memoryUseRules, useLine } from './memory-applicability.js';
import { runsRecalledCommand } from './recall-events.js';
import { evaluateRecallUse, visibleFeedback, recallOutcomesForContext, recallOutcomeWeight } from './recall-outcomes.js';
import { memorySourcePolicy } from './memory-source-policy.js';
import { sourceFieldsOf } from './store-format.js';
import { refOf, clippedRecallKey, matchExcerpt, extractTechnicalIdentifiers, recallKey } from './recall-candidates.js';
import { WRAPPER_OPEN, WRAPPER_CLOSE, WRAPPER_INTRO, recallHeader, readRecallItem } from './recall-text.js';

/** Types attached ahead of the selector's picks once the store no longer fits the budget. */
const PINNED_TYPES = ['feedback', 'user'];
const HEADER_RULE_LINE_RE = /^\s*(?:[-*]\s+)?(?:Memory kind|Applies when|Verify with|记忆类型|适用条件|核实方式)\s*[:：]/iu;

function failureRecallMatch(entry, match, matchesFailure) {
  const facts = entry.facts ?? [];
  const byParagraph = new Map();
  for (const fact of facts) {
    if (!byParagraph.has(fact.paragraphStart)) byParagraph.set(fact.paragraphStart, []);
    byParagraph.get(fact.paragraphStart).push(fact);
  }
  const ownText = (fact) => (fact.heading ? fact.text.slice(fact.heading.length + 3) : fact.text);
  const isRuleOnly = (paraFacts) => paraFacts.length > 0 && paraFacts.every((fact) => HEADER_RULE_LINE_RE.test(ownText(fact)));
  const primaryFacts = byParagraph.get(match.paragraphStart) ?? [];
  const primaryIsRuleOnly = isRuleOnly(primaryFacts);
  // A note has one environment scope, checked before this point, so it can be sent whole.
  const wholeProse = true;
  const companions = [];
  for (const [paraStart, paraFacts] of byParagraph) {
    if (paraStart === match.paragraphStart) continue;
    // A heading naming the error would make every paragraph under it match; the paragraph itself must.
    const hit = paraFacts.find((fact) => matchesFailure({ ...fact, text: ownText(fact) }));
    if (hit) companions.push({ fact: hit, hasFailureHit: true, paraFacts });
    else if (primaryIsRuleOnly && paraStart > match.paragraphStart) companions.push({ fact: paraFacts[0], hasFailureHit: false, paraFacts });
  }
  const extraMatches = companions.map(({ fact }) => ({
    line: fact.line,
    paragraphStart: fact.paragraphStart,
    heading: fact.heading,
    excerpt: fact.text,
  }));
  if (primaryIsRuleOnly && extraMatches.length > 0) {
    const remedyIdx = companions.findIndex(({ hasFailureHit, paraFacts }) =>
      hasFailureHit || paraFacts.some((fact) => /`[^`\n]+`/u.test(fact.text)));
    if (remedyIdx >= 0) {
      const primary = extraMatches.splice(remedyIdx, 1)[0];
      return { ...primary, excerptOnly: true, extraMatches: [match, ...extraMatches], includeReadMore: false, wholeProse };
    }
  }
  return { ...match, excerptOnly: true, extraMatches, includeReadMore: false, wholeProse };
}


/** Snapshot eligibility once. Recheck the selected versions, sources and dismissals at delivery. */
export async function openRecallPool({ runtime, project, agent, useContext, shown, failure, allowedSource }) {
  const user = await runtime.userContext?.(project);
  const dismissed = await project.state?.readRecallDismissals?.(agent.id) ?? new Set();
  const layers = [{ scope: 'project', ctx: project }, ...(user ? [{ scope: 'user', ctx: user }] : [])];
  const candidates = [];
  // Every current, undismissed note in scope, including ones already attached.
  const eligible = [];
  const feedback = visibleFeedback(project.state?.snapshot?.());
  const feedbackRows = feedback?.recallOutcomes ?? {};
  const projectRevisions = new Map();
  const projectRules = new Map();
  const formatOutcomeMeter = (entry) => {
    if (entry.scope !== 'project') return '';
    const row = recallOutcomesForContext(feedbackRows[entry.file], entry.revision, useContext);
    const parts = [];
    if (row.helped > 0) parts.push(`helped=${row.helped}`);
    if (row.failed > 0) parts.push(`failed=${row.failed}`);
    if (row.contradicted > 0) parts.push(`contradicted=${row.contradicted}`);
    return parts.length > 0 ? `[outcomes: ${parts.join(', ')}]` : '';
  };
  const seen = (key) => shown.has(key);
  const selectionShown = new Set(shown);
  const failureIds = new Set(failure?.identifiers);
  const failureTerms = [...failureIds].map((id) => [...tokenize(id)]);
  const failureExit = failure?.exitCode === undefined ? null
    : new RegExp(`(?:\\bexit(?:[ _]?code| status)?|退出码)\\s*[:=：]?\\s*${failure.exitCode}(?![\\d.])`, 'iu');
  const failureException = failure?.exception && new RegExp(`\\b${failure.exception}\\b`, 'iu');
  const ranNoteCommand = (entry) => Boolean(failure?.command) && [...(entry.useRules?.run ?? []), ...(entry.useRules?.verify ?? [])]
    .some((command) => runsRecalledCommand(failure.command, command));
  const matchesFailure = (fact) => {
    return failureIds.size > 0
      ? extractTechnicalIdentifiers(fact.text.toUpperCase()).some((id) => failureIds.has(id))
      : failureExit?.test(fact.text) || failureException?.test(fact.text);
  };
  for (const { scope, ctx } of layers) {
    const current = await ctx.store.listEntries('project', { currentOnly: true });
    for (const entry of current) {
      if (scope === 'project') projectRevisions.set(entry.file, entry.revision);
      if (scope === 'project' && entry.useRules) projectRules.set(entry.file, entry.useRules);
      const labelled = { ...entry, scope, project: ctx.paths?.projectDir,
        outcomeWeight: scope === 'project' ? recallOutcomeWeight(feedbackRows[entry.file], entry.revision, useContext) : 0 };
      if (evaluateApplicability(entry.useRules, useContext).verdict === 'scope-mismatch') continue;
      // A failed command the note lists in `run` or `verify` brings the note, whatever the error text says.
      if (failure && !ranNoteCommand(entry) && ((failureTerms.length > 0 && !failureTerms.some((terms) => terms.every((term) => entry.bodyTerms?.has(term))))
        || !entry.facts?.some(matchesFailure))) continue;
      // A cited source can change without the note changing. Allow the selector to request a recheck.
      if (entry.cited?.length || entry.sources?.length) {
        selectionShown.delete(recallKey(labelled));
        selectionShown.delete(clippedRecallKey(labelled, null));
        for (const fact of entry.facts ?? []) selectionShown.delete(clippedRecallKey(labelled, fact));
      }
      // "Not relevant" holds for the rest of the session, whatever version the file has.
      if (!await allowedSource(entry)) continue;
      if (dismissed.has(`${scope}/${entry.file}`)) continue;
      eligible.push(labelled);
      if (!selectionShown.has(recallKey(labelled))) candidates.push(labelled);
    }
  }

  // Per-turn read cache: smallStorePool() and readRanked() share one disk
  // read per file instead of reading every eligible note twice.
  const readCache = new Map();
  const cachedRead = async (entry) => {
    const key = refOf(entry);
    if (readCache.has(key)) return readCache.get(key);
    const item = await readRecallItem((entry.scope === 'user' ? user : project).store, entry);
    readCache.set(key, item);
    return item;
  };

  // Read selected metadata entries best-first and keep only current versions.
  const readRanked = async (ranked, matches, limit, signal) => {
    const permitted = await memorySourcePolicy(runtime, project, signal);
    const items = [];
    const sourceWarnings = [];
    const projectSourceChecks = [];
    for (const entry of ranked) {
      if (items.length >= limit) break;
      const item = await cachedRead(entry);
      if (item === null || item.revision !== entry.revision || !isCurrentPage(item) || !await permitted(entry)) continue;
      const layer = entry.scope === 'user' ? user : project;
      const { needsReview: sourceChanged } = await layer.store.checkEntrySources(sourceFieldsOf(entry), {
        page: entry,
        sourceRoot: project.paths?.workspaceRoot || project.paths?.projectRoot,
        wikiCorrections: layer.state?.snapshot?.().wikiCorrections ?? {},
      });
      if (entry.scope === 'project' && (entry.cited?.length || entry.sources?.length)) {
        projectSourceChecks.push({ ...entry, needed: Boolean(sourceChanged) });
      }
      const use = evaluateRecallUse(memoryUseRules(item.body, item.frontmatter), { ...useContext, sourceChanged },
        item, feedback, projectRevisions, projectRules);
      if (use.verdict === 'stale') {
        sourceWarnings.push({ scope: entry.scope, file: entry.file });
        continue;
      }
      if (use.verdict === 'scope-mismatch') continue;
      let match = matches.get(refOf(item));
      if (failure) {
        // Attach the applicable failure paragraph and any scope-compatible
        // companion procedure steps so structured notes keep their remedy.
        if (match && entry.facts?.some((fact) => fact.paragraphStart === match.paragraphStart && matchesFailure(fact))) {
          match = failureRecallMatch(entry, match, matchesFailure);
        } else if (ranNoteCommand(entry)) {
          match = undefined;
        } else {
          continue;
        }
      }
      if (seen(recallKey(item)) || seen(clippedRecallKey(item, match)) || scanSecrets(currentBody(item.body)).matches.length !== 0) continue;
      const verifyFirst = use.verdict === 'verify-first'
        ? [use.reason, !use.disputed && useLine(memoryUseRules(item.body, item.frontmatter))].filter(Boolean).join('\n')
        : '';
      const outcomeMeter = formatOutcomeMeter(item);
      items.push({ ...item, match, ...(use.sourceConditions ? { sourceConditions: use.sourceConditions } : {}),
        ...(use.disputed ? { disputed: true } : {}), ...(verifyFirst ? { verifyFirst } : {}), ...(outcomeMeter ? { outcomeMeter } : {}) });
    }
    return { items, sourceWarnings, projectSourceChecks };
  };

  const readVisible = async (ranked, matches, limit, signal, disabled) => {
    const { items, sourceWarnings, projectSourceChecks } = await readRanked(ranked, matches, limit, signal);
    // The user can dismiss a note while the selector or file read is running.
    const latestDismissals = await project.state?.readRecallDismissals?.(agent.id) ?? dismissed;
    if (signal?.aborted || disabled()) return null;
    const allowed = ({ scope, file }) => !latestDismissals.has(`${scope}/${file}`);
    for (const { file, revision, needed } of projectSourceChecks.filter(allowed)) {
      await project.state?.noteRecallSourceCheck?.(file, revision, needed);
    }
    if (signal?.aborted || disabled()) return null;
    const filteredSources = sourceWarnings.filter(allowed).map(refOf);
    return { items: items.filter(allowed), filteredSources };
  };
  return {
    candidates, eligible, selectionShown, layers, failureIds, cachedRead, readVisible,
    clearReads: () => readCache.clear(),
    onlyShownSourceChecks: !failure && candidates.every((entry) => seen(recallKey(entry))),
  };
}

export async function planRecallPool(pool, entries, {
  maxChars, scope, matchesFastConditions, slots, failure, effective,
}) {
  const { candidates, eligible, selectionShown, cachedRead } = pool;
  // A small memory goes to the agent whole: when every eligible note fits the
  // budget, the selector has nothing to choose. Notes about only the other
  // environment stay out. Notes already attached count toward the size, so a
  // large memory never trickles in whole over several turns; they stay in
  // the pool so a changed source is still reported.
  const smallStorePool = async () => {
    if (eligible.reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0) > 4 * maxChars) return null;
    const inScope = (list) => list.filter((entry) => matchExcerpt(entry, [], selectionShown, [], null, scope) !== false);
    let chars = WRAPPER_OPEN.length + WRAPPER_INTRO.length + WRAPPER_CLOSE.length + 4;
    for (const entry of inScope(eligible)) {
      const item = await cachedRead(entry);
      if (item) chars += recallHeader(item).length + 3 + currentBody(item.body).trim().length;
      if (chars > maxChars) return null;
    }
    return inScope(entries).filter(matchesFastConditions);
  };
  // Beyond the budget the selector decides, and it can miss. The user's
  // feedback and profile notes should not depend on it: attach the ones not
  // yet shown (newest first) within half the budget, and leave the selector
  // at least one file slot for the rest.
  const pinnedNotes = async () => {
    if (slots <= 0) return [];
    const inScope = (entry) => matchExcerpt(entry, [], selectionShown, [], null, scope) !== false;
    const wanted = candidates.filter((entry) => PINNED_TYPES.includes(entry.type) && inScope(entry) && matchesFastConditions(entry))
      .sort((a, b) => String(b.modified ?? '').localeCompare(String(a.modified ?? '')));
    const chosen = [];
    let chars = 0;
    for (const entry of wanted) {
      if (chosen.length >= slots) break;
      const item = await cachedRead(entry);
      if (!item || !isCurrentPage(item)) continue;
      const size = recallHeader(item).length + 3 + currentBody(item.body).trim().length;
      if (chars + size > maxChars / 2) continue;
      chars += size;
      chosen.push(entry);
    }
    return chosen;
  };
  const smallPool = failure || effective.autoRecallWholeStore === false ? null : await smallStorePool();
  const pinned = failure || smallPool ? [] : await pinnedNotes();
  const pinnedRefs = new Set(pinned.map(refOf));
  const selectable = pinned.length > 0 ? entries.filter((entry) => !pinnedRefs.has(refOf(entry))) : entries;
  return { smallPool, pinned, selectable };
}

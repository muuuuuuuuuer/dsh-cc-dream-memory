/**
 * Editable memory rules.
 *
 * Claude Code parity: nothing is injected by default — the first turn carries
 * the index and three tool names, not a behaviour manual. A project may still
 * keep its own guidance in `memory-rules.md` (the CLAUDE.md analogue); that
 * file is what gets injected, and only when it exists.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from './atomic-file.js';

/** No built-in block: the index is the whole memory surface on the first turn. */
export const DEFAULT_RULES = '';

/**
 * The one recording standard, shared by the main agent, the turn extractor and
 * the Dream worker: what memory is for, said once.
 */
export const DECISION_GUIDANCE = 'Start a note with the supported answer, source and scope. Record a lookup only when a missing fact could change a future decision. State the trigger. Name the fact and a source that can resolve it. Put literal paths and commands in backticks.';

export const MEMORY_SELECTION = [
  DECISION_GUIDANCE,
  'Record what a future session cannot recover from the repository, its history or its instruction files (or, in non-code workspaces, from existing workspace documents). When a fact lives in a repository or workspace file, record why it matters and point to the file with the note\'s `sources` field (path or path#symbol) instead of copying the value.',
  'Keep a fact when it will change a later answer or action: an explicit standing preference, style or workflow constraint, correction, dated change of state, continuing goal, decision, or useful external reference. Preserve who, when, and whether something was planned or actually happened.',
  'A question, a hypothetical, an assistant suggestion, or a one-turn formatting request alone establishes no lasting user fact. Repeated actions alone establish no requirement. Keep optional steps optional, including in titles, descriptions and checklists.',
  'Set env only for an evidenced limit stated in the note. A successful run in one environment does not imply exclusivity. Keep optional lookups and case-specific commands out of run. Distinguish the source of a standing rule from the source and duration of an exception.',
  'Skip facts already recorded with the same meaning. A routine success that changes no future decision needs no new entry or appended example. On a rule change, move examples using retired values to History. Past receipts describe individual runs, not current defaults.',
].join(' ');

/**
 * For the main agent only: it saw the failure and the check that passed. The
 * turn extractor may cite only the user's words, and Dream has its own
 * recovery guidance, so neither gets this line.
 */
export const VERIFIED_FIX_RULE = 'After a fix is verified by a check you ran, save or update a procedure only if the remedy or its conditions teach something new. Keep the failure signature, what worked, when it applies and how it was verified. Use kind procedure with reusable actions, checks, changed files and evidenced environment limits. Separate remedies that differ by environment. A fix that was only attempted or only claimed is not a procedure.';

/** Upper bound accepted for one rules override (characters). */
export const RULES_MAX_CHARS = 8000;

function readIfPresent(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return '';
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * Resolve the rules actually injected for one project.
 * @param {{projectRulesFile:string, globalRulesFile:string}} paths
 * @param {{maxChars?:number}} [options]
 * @returns {{text:string, source:'project'|'global'|'default', projectPath:string,
 *   globalPath:string, maxChars:number, truncated:boolean}}
 */
export function loadRules(paths, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) ? Math.max(1, Math.trunc(options.maxChars)) : RULES_MAX_CHARS;
  const projectPath = typeof paths?.projectRulesFile === 'string' ? paths.projectRulesFile : '';
  const globalPath = typeof paths?.globalRulesFile === 'string' ? paths.globalRulesFile : '';
  const projectText = projectPath === '' ? '' : readIfPresent(projectPath);
  const globalText = globalPath === '' ? '' : readIfPresent(globalPath);
  const selected = projectText !== '' ? 'project' : globalText !== '' ? 'global' : 'default';
  const raw =
    selected === 'project' ? projectText : selected === 'global' ? globalText : DEFAULT_RULES;
  const truncated = raw.length > maxChars;
  return {
    text: truncated ? raw.slice(0, maxChars) : raw,
    source: selected,
    projectPath,
    globalPath,
    maxChars,
    truncated,
  };
}

/** Delete one override file; a missing file is not an error. */
async function clearRulesFile(file) {
  if (typeof file !== 'string' || file === '') return false;
  try {
    await fsp.unlink(file);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/** Atomically write one override file; empty text clears the override. */
export async function saveRulesFile(file, text, { maxChars = RULES_MAX_CHARS } = {}) {
  if (typeof file !== 'string' || file === '') throw new Error('no rules file path');
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.trunc(maxChars) : RULES_MAX_CHARS;
  const value = typeof text === 'string' ? text.replace(/\r\n/g, '\n').trim() : '';
  if (value === '') return clearRulesFile(file);
  if (value.length > limit) {
    const error = new Error(`rules are ${value.length} characters, the limit is ${limit}`);
    error.code = 'RULES_TOO_LONG';
    throw error;
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(temporary, `${value}\n`, 'utf8');
    await renameWithRetry(temporary, file);
  } catch (error) {
    await fsp.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return true;
}

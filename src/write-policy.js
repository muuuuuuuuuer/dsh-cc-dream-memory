import { textSimilarity } from './policy.js';

/** Maximum number of candidate bodies read for the write policy (v12: the
 * name/description probe ranks entries first, so a save never reads 100 files). */
const POLICY_BODY_CANDIDATES = 12;
/** Body characters kept per entry for policy similarity. */
const POLICY_BODY_LIMIT = 4000;

/**
 * Existing entries enriched with bodies for the write policy.
 *
 * v12: the metadata (`listEntries`, no bodies) is ranked against the candidate's
 * name/description first and only the best {@link POLICY_BODY_CANDIDATES} get
 * their body read, so a save against a large memory directory stays cheap.
 * @param {object} store MemoryStore
 * @param {string} scope memory scope ('project').
 * @param {string} [excludeFile] file to skip (memory_update's own target)
 * @param {object} [candidate] candidate text used to rank body reads
 * @returns {Promise<object[]>}
 */
export async function loadPolicyEntries(store, scope, excludeFile = '', candidate = null) {
  const entries = (await store.listEntries(scope)).filter((entry) => entry.file !== excludeFile);
  let ranked = entries;
  if (candidate && typeof candidate === 'object') {
    const probe = `${candidate.name ?? ''}\n${candidate.description ?? ''}`;
    ranked = entries
      .map((entry) => ({
        entry,
        score: textSimilarity(probe, `${entry.name}\n${entry.description}`),
      }))
      .sort((left, right) => right.score - left.score || left.entry.file.localeCompare(right.entry.file))
      .map((item) => item.entry);
  }
  const result = [];
  for (const entry of ranked.slice(0, POLICY_BODY_CANDIDATES)) {
    let body = '';
    try {
      const read = await store.readEntry(entry.file, scope);
      body = typeof read.body === 'string' ? read.body : '';
    } catch {
      body = '';
    }
    result.push({
      file: entry.file,
      name: entry.name,
      description: entry.description,
      type: entry.type,
      body: body.slice(0, POLICY_BODY_LIMIT),
    });
  }
  return result;
}

/** Candidate shape for one policy evaluation. */
export function policyCandidate({ name, type, description, content }) {
  return {
    name: typeof name === 'string' ? name : '',
    type: typeof type === 'string' ? type : '',
    description: typeof description === 'string' ? description : '',
    content: typeof content === 'string' ? content : '',
  };
}

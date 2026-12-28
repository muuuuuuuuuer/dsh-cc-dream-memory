// Navigation only. Derive a short list of next reads from the same authorized
// corpus as search. A new search can continue the chain from another subject.
import { environmentBits, UNRESTRICTED, useOf } from './memory-applicability.js';
import { isTechnicalAlias } from './recall-aliases.js';
import { RETRIEVAL_STOP_WORDS } from './retrieval-terms.js';
import { wikiLinks } from './wiki-citations.js';
import { scanSecrets } from './secrets.js';

export function noteConditions(data) {
  const { env, not_env } = useOf(data);
  return env || not_env ? { ...(env && { env }), ...(not_env && { not_env }) } : undefined;
}

function allowed(scope) {
  return (environmentBits(scope?.env) || UNRESTRICTED) & ~environmentBits(scope?.not_env);
}

const WORD = /[a-z0-9_]+(?:[./-][a-z0-9_]+)*/giu;
const SENTENCE_OPENERS = /^(?:always|never|before|after|during|while|since|please|first|avoid|ensure|otherwise|these|those|their|there|until|every)$/u;
function hints(text, query) {
  const found = new Map();
  const add = (term, weight) => {
    const lower = term.toLowerCase();
    if (weight === 2 && (RETRIEVAL_STOP_WORDS.has(lower) || SENTENCE_OPENERS.test(lower))) return;
    if (term.length <= 64 && !query.includes(lower)) found.set(lower, { term, weight });
  };
  for (const [word] of text.matchAll(WORD)) {
    if (/[a-z]/iu.test(word) && /[0-9_.-]/u.test(word)) add(word, 5);
    else if (/^[A-Z][a-zA-Z]{4,}$/u.test(word)) add(word, 2);
  }
  for (const [run] of text.matchAll(/\p{Script=Han}{3,}/gu)) {
    for (let i = 0; i + 3 <= run.length; i++) add(run.slice(i, i + 3), 1);
  }
  return found;
}

export async function attachFollowUps(items, loaded, hits, query, sourceOk, siblings) {
  if (query.plan.required.length) return;
  const direct = new Set(hits.filter(row => !row.hit.weak).map(row => row.hit.file));
  const targets = loaded.filter(row => !direct.has(row.meta.file));
  if (!targets.length) return;
  const checked = new Map();
  for (const seed of items.filter(i => !i.weak && !i.sourceCheck).slice(0, 2)) {
    const line = seed.snippets[0];
    if (!line || scanSecrets(line).matches.length) continue;
    const scope = allowed(seed.conditions) & (query.plan.environment || UNRESTRICTED);
    const anchors = hints(line, query.phrase);
    const seen = [seed.name, seed.description, line].join('\n').toLowerCase();
    const remaining = [...query.plan.units.keys()].map(k => k.slice(2)).filter(s => !seen.includes(s));
    const links = new Set(wikiLinks(line).map(name => name.replace(/\.md$/iu, '') + '.md'));
    if (!anchors.size && !links.size) continue;
    const choices = [];
    for (const { meta, frontmatter, body } of targets) {
      const conditions = noteConditions(frontmatter);
      if (!(allowed(conditions) & scope)) continue;
      const title = meta.name.toLowerCase();
      const text = title + '\n' + body.slice(0, 4096).toLowerCase();
      const needsExplicitLink = siblings.has(meta.file) || query.plan.codeFamily?.test(text);
      const addsTerm = remaining.some(s => text.includes(s));
      let best = links.has(meta.file) ? { term: meta.file, score: 20 } : null;
      let words;
      for (const [key, { term, weight }] of anchors) {
        // Shared boilerplate cannot reintroduce a less specific sibling
        // and thereby suppress review. Explicit links and new codes can.
        if (weight < 5 && needsExplicitLink) continue;
        if (!text.includes(key)) continue;
        // Capitalization alone does not turn a generic term such as
        // "Login" into a named connection to a different subject.
        if (weight === 2 && !addsTerm && isTechnicalAlias(key)) continue;
        if (weight > 1) {
          words ??= new Set(text.match(WORD));
          if (!words.has(key)) continue;
        }
        let via = term;
        if (weight === 1) {
          const tail = line.slice(line.indexOf(term) + term.length);
          for (const ch of tail) {
            if (via.length >= 12 || !/\p{Script=Han}/u.test(ch) || !text.includes(via + ch)) break;
            via += ch;
          }
        }
        const inTitle = title.includes(key);
        if (!inTitle && !addsTerm && weight < 5 && !query.plan.anchors.length && !query.identifier) continue;
        const score = weight + Number(inTitle) * 3 + Number(addsTerm) * 4 + via.length / 100;
        if (!best || best.score < score) best = { term: via, score };
      }
      if (best) choices.push({ ...best, meta, frontmatter, conditions });
    }
    const next = [];
    for (const row of choices.sort((a, b) => b.score - a.score).slice(0, 4)) {
      const { file, name } = row.meta;
      if (!checked.has(file)) checked.set(file, await sourceOk(row.frontmatter));
      if (!checked.get(file)) continue;
      next.push({ file, name, via: row.term, ...(row.conditions && { conditions: row.conditions }) });
      if (next.length === 2) break;
    }
    if (next.length) seed.followUps = next;
  }
}

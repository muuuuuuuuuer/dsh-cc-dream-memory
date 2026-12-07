import { tokenize } from './policy.js';

export const RETRIEVAL_STOP_WORDS = new Set('a an and are as at be can do does for from how i in is it of on or should that the this to use was we what when where which why will with you'.split(' '));

// High-frequency Chinese function/question bigrams that carry no topic signal.
export const CJK_STOP_BIGRAMS = new Set([
  '我们', '你们', '他们', '她们', '它们', '这个', '那个', '这些', '那些',
  '什么', '怎么', '如何', '为什', '什么', '哪个', '哪些', '哪里', '哪儿',
  '多少', '多久', '时候', '一下', '一个', '一些', '可以', '需要', '应该',
  '没有', '不是', '就是', '还是', '或者', '以及', '如果', '因为', '所以',
  '但是', '然后', '现在', '之前', '之后', '以前', '以后', '目前', '是否', '请问', '帮我', '这里',
  '那里', '那样', '这样', '其他', '另外', '一般', '通常', '怎样', '告诉',
  '有没', '是不', '能不', '要不',
]);

// Multi-character Chinese question phrases recognized during segmentation (boundaryBigrams).
export const CJK_STOP_PHRASES = Object.freeze([
  '有没有', '是不是', '能不能', '要不要',
]);

// Pure possessive/modal particles that almost never belong inside a technical noun bigram.
const CJK_PARTICLE_RE = /[的了吗呢啊吧嘛呀哦]/u;

// High-frequency Chinese function characters / measure words that carry no
// topic signal when left behind as isolated `u:` unigrams.
const CJK_STOP_UNIGRAMS = new Set(
  '的了吗呢啊吧嘛呀哦在是有为和与及或对给把被让从向往到里上下中用个条行次点份款种名位些也都就才再又很太更最不没会要能该得去来做看说问改'.split(''),
);

// Keep punctuation in paths, versions, error codes and language names. Also
// keep a whole-identifier key shared by camelCase, snake_case and kebab-case spellings.
// Leave the write-policy tokenizer alone: its overlap is used to detect edits.
const IDENTIFIER = /(?:\.net\b|[a-z0-9_]+(?:[./\\-][a-z0-9_]+)*(?:\+\+|#)?)/giu;

export function isStopTerm(term) {
  if (typeof term !== 'string' || term.length < 3) return false;
  const value = term.slice(2);
  // `s:` keeps one-letter names such as C or R; the pronoun I and article a are not names.
  if (term.startsWith('w:') || term.startsWith('d:') || term.startsWith('m:') || term.startsWith('s:')) {
    return RETRIEVAL_STOP_WORDS.has(value);
  }
  if (term.startsWith('c:')) {
    return CJK_STOP_BIGRAMS.has(value) || CJK_PARTICLE_RE.test(value);
  }
  if (term.startsWith('u:')) {
    return CJK_STOP_UNIGRAMS.has(value);
  }
  return false;
}

/**
 * Conservative English morphological stemmer for pure ASCII words (length >= 4).
 * Maps regular plurals and common verb inflections (snapshots -> snapshot,
 * retries/retried/retrying -> retri, deployed/deploying -> deploy) to a shared
 * `m:` stem key without colliding unrelated technical words (port vs transport,
 * java vs javascript, sum vs resume).
 */
export function stemWord(word) {
  const lower = String(word ?? '').toLowerCase();
  if (lower.length < 4 || !/^[a-z]+$/u.test(lower)) return '';
  let base = lower;
  if (lower.endsWith('ies') && lower.length >= 5) return lower.slice(0, -3) + 'y';
  if (lower.endsWith('ied') && lower.length >= 5) return lower.slice(0, -3) + 'y';
  if (/(?:ches|shes|xes|zes|sses)$/u.test(lower) && lower.length >= 5) {
    base = lower.slice(0, -2);
  } else if (lower.endsWith('ing') && lower.length >= 6) {
    base = lower.slice(0, -3);
    if (/([bcdfghjklmnpqrstvwxz])\1$/u.test(base) && base.length >= 4) base = base.slice(0, -1);
  } else if (lower.endsWith('ed') && lower.length >= 5) {
    base = lower.slice(0, -2);
    if (/([bcdfghjklmnpqrstvwxz])\1$/u.test(base) && base.length >= 4) base = base.slice(0, -1);
  } else if (lower.endsWith('s') && !/(?:ss|us|is|os)$/u.test(lower) && lower.length >= 4) {
    base = lower.slice(0, -1);
  }
  if (base.endsWith('e') && base.length >= 5 && !/[aeiou]e$/u.test(base)) {
    base = base.slice(0, -1);
  }
  return base;
}

export function isSecondaryTerm(term) {
  return typeof term === 'string' && (term.startsWith('m:') || term.startsWith('d:'));
}

function addSubWords(terms, parts) {
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower.length >= 2 && !RETRIEVAL_STOP_WORDS.has(lower)) {
      terms.add('d:' + lower);
      const stem = stemWord(lower);
      if (stem && stem !== lower) terms.add('m:' + stem);
    }
  }
}

function addWordIdentity(terms, spelling) {
  if (spelling.startsWith('_') || spelling.endsWith('_')) return;
  const isSnake = /^[a-z0-9]+(?:_[a-z0-9]+)+$/iu.test(spelling);
  const isCamel = /[a-z\d][A-Z]|[A-Z][A-Z][a-z]/u.test(spelling);
  if (isCamel || isSnake) {
    terms.add('i:' + spelling.toLowerCase().replaceAll('_', ''));
  }
  // Decompose snake_case, UPPER_SNAKE_CASE, and lowerCamelCase into searchable
  // sub-words (`d:`), but do NOT decompose 2-part PascalCase proper nouns such
  // as JavaScript, TypeScript, GraphQL, or PostgreSQL (avoids Java -> JavaScript).
  if (isSnake) {
    addSubWords(terms, spelling.split('_').filter(Boolean));
  } else if (isCamel && /^[a-z]/u.test(spelling)) {
    const parts = spelling
      .replace(/([a-z\d])([A-Z])/gu, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
      .split(/\s+/u)
      .filter(Boolean);
    if (parts.length >= 2) addSubWords(terms, parts);
  }
}

// `[[project_ci_oom]]` in a Wiki page names its subject after the type prefix.
const LINK_TYPE_PREFIX = /\[\[(?:user|feedback|project|reference|wiki)_/giu;

export function retrievalTokens(text) {
  const raw = String(text ?? '').replace(LINK_TYPE_PREFIX, '[[');
  const terms = tokenize(raw);
  // Add morphological stems (`m:`) for exact latin words so plural/verb variants
  // connect at a lower weight than exact word hits.
  for (const term of [...terms]) {
    if (!term.startsWith('w:')) continue;
    const word = term.slice(2);
    const stem = stemWord(word);
    if (stem) terms.add('m:' + stem);
  }
  // A memory filename can use Han or other Unicode letters. Keep the exact
  // filename searchable alongside its word and bigram evidence.
  if (/^[\p{L}\p{N}._-]+\.md$/iu.test(raw)) terms.add('x:' + raw.toLowerCase());
  for (const [spelling] of raw.matchAll(IDENTIFIER)) {
    const lower = spelling.toLowerCase().replaceAll('\\', '/');
    if (/[./#+-]/u.test(lower)) {
      terms.add('x:' + lower);
      // A `path/to/file.js#symbol` source anchor matches `path/to/file.js#` here;
      // also index the bare file path and basename without the trailing `#`.
      const pathPart = lower.endsWith('#') && /[./]/u.test(lower) ? lower.slice(0, -1) : lower;
      if (pathPart !== lower) terms.add('x:' + pathPart);
      // Unify multi-word kebab-case identifiers (e.g. parse-receipt-window) with
      // camelCase and snake_case spellings under `i:`.
      if (/^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)+$/u.test(pathPart)) {
        terms.add('i:' + pathPart.replaceAll('-', ''));
      }
      const basename = pathPart.slice(pathPart.lastIndexOf('/') + 1);
      if (basename !== pathPart && basename.includes('.')) terms.add('x:' + basename);
      for (const part of spelling.split(/[.\/\\#+-]+/u)) addWordIdentity(terms, part);
    } else {
      addWordIdentity(terms, spelling);
      if (lower.length === 1) terms.add('s:' + lower);
    }
  }
  return terms;
}

export function isIdentifierTerm(term) {
  return term.startsWith('x:') || term.startsWith('i:');
}

export function hasRetrievalTerm(terms, key) {
  if (!terms) return false;
  if (terms.has(key)) return true;
  if (key.startsWith('i:') && terms.has('w:' + key.slice(2))) return true;
  if (key.startsWith('w:') && terms.has('d:' + key.slice(2))) return true;
  return false;
}

/**
 * Soft/secondary match check (decomposed sub-word or morphological stem).
 * Returns 1 for exact/identifier hit, 0.75 for decomposed identifier sub-word,
 * 0.55 for morphological stem match, or 0 for no match.
 */
export function retrievalMatchStrength(terms, key) {
  if (!terms) return 0;
  if (terms.has(key) || (key.startsWith('i:') && terms.has('w:' + key.slice(2)))) return 1;
  if (key.startsWith('w:')) {
    const word = key.slice(2);
    if (terms.has('d:' + word)) return 0.75;
    const stem = stemWord(word);
    if (stem && terms.has('m:' + stem)) return 0.55;
  }
  return 0;
}

export function retrievalTermOffset(text, key) {
  const value = key.slice(2);
  const lower = text.toLowerCase();
  if (key.startsWith('i:')) {
    for (const match of lower.matchAll(/[a-z0-9_-]+/gu)) {
      if (match[0].replace(/[_-]/gu, '') === value) return match.index;
    }
    return -1;
  }
  const direct = (key.startsWith('x:') ? lower.replaceAll('\\', '/') : lower).indexOf(value);
  if (direct >= 0) return direct;
  if (key.startsWith('w:')) {
    const stem = stemWord(value);
    if (stem && stem.length >= 3) {
      for (const match of lower.matchAll(/[a-z]+/gu)) {
        if (stemWord(match[0]) === stem) return match.index;
      }
    }
  }
  return -1;
}

/** Only an entire, unambiguous lookup qualifies. Ordinary hyphenated words
 * such as "on-call" can also be written with spaces. */
export function lookupIdentifier(query, terms) {
  const literal = String(query ?? '').trim().toLowerCase().replaceAll('\\', '/');
  for (const term of terms) {
    if (term.startsWith('i:') && term.slice(2) === literal.replaceAll('_', '')) return term;
    if (term.startsWith('x:') && term.slice(2) === literal && /[./#+\d]/u.test(literal)) return term;
  }
  return null;
}

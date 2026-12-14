import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stringifyFrontmatter } from '../../src/frontmatter.js';
import { buildPaths } from '../../src/paths.js';
import { resolveConfig } from '../../src/config.js';
import { notes, queries } from './cases.mjs';
import * as wikiCases from './wiki-cases.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const file = (id) => (id.endsWith('.md') ? id : 'project_' + id + '.md');

async function variant(source, paths, config) {
  const load = (name) => import(pathToFileURL(path.resolve(source, 'src', name + '.js')).href);
  const { MemoryStore } = await load('store');
  const store = new MemoryStore({ paths, getConfig: () => config });
  return { store };
}

async function measure(v, item) {
  const { store } = v;
  const { query, expected, accepted = [], snippet } = item;
  const wanted = expected.map(file);
  const search = await store.search(query, { currentOnly: true, limit: 3 });
  const row = { query, wanted, ...(accepted.length ? { accepted: accepted.map(file) } : {}),
    search: search.map(hit => hit.file) };
  if (snippet) row.snippet = search.some((hit) => wanted.includes(hit.file) && hit.snippets.some((line) => line.includes(snippet)));
  return row;
}

function metrics(rows, field) {
  const positives = rows.filter(({ wanted }) => wanted.length > 0);
  const negatives = rows.filter(({ wanted }) => wanted.length === 0);
  const found = (row) => row[field].filter((id) => row.wanted.includes(id)).length;
  // An accepted file also answers the question: it may rank first and is not noise.
  const relevant = (row, id) => row.wanted.includes(id) || Boolean(row.accepted?.includes(id));
  return {
    top1: positives.filter((row) => relevant(row, row[field][0])).length,
    positives: positives.length,
    meanRecallAt3: positives.reduce((sum, row) => sum + found(row) / row.wanted.length, 0) / positives.length,
      falsePositiveQueries: negatives.filter((row) => row[field].length).length, negatives: negatives.length,
      irrelevantReturned: rows.reduce((sum, row) => sum + row[field].filter((id) => !relevant(row, id)).length, 0),
  };
}

async function writeCorpus(tmp, corpus) {
  const config = resolveConfig({ memoryRoot: path.join(tmp, 'memory') });
  const paths = buildPaths({ memoryRoot: config.memoryRoot, workspaceDir: tmp, homeDir: tmp });
  await fs.mkdir(paths.memoryDir, { recursive: true });
  for (const item of corpus) {
    // Tuples are project notes; objects carry their own file, type and Wiki fields.
    const { file: name, body, ...data } = Array.isArray(item)
      ? { file: file(item[0]), type: 'project', name: item[1], description: item[2], body: item[3] } : item;
    await fs.writeFile(path.join(paths.memoryDir, name), stringifyFrontmatter({ ...data, modified: '2024-01-01' }, body));
  }
  return { paths, config };
}

async function historyCorpora() {
  const cases = JSON.parse(await fs.readFile(new URL('../traps-v2/traps.json', import.meta.url), 'utf8'));
  return cases.filter((c) => !c.question_id.endsWith('_abs')).map((c) => ({
    corpus: c.haystack_sessions.map((turns, i) => ['s' + i, 'Session ' + i, '', turns.map((t) => t.content).join('\n')]),
    cases: [{ query: c.question, expected: [...new Set(c.evidence.map((e) => 's' + e.session))] }],
  }));
}

export async function evaluate({ reference, history = false, wiki = false, heldOut = false, repeats = 1 } = {}) {
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 20) throw new Error('repeats must be an integer from 1 to 20');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-retrieval-'));
  try {
    const results = { current: [], ...(reference ? { reference: [] } : {}) };
    const corpora = history ? await historyCorpora()
      : [wiki ? { corpus: wikiCases.notes, cases: heldOut ? wikiCases.heldOut : wikiCases.queries } : { corpus: notes, cases: queries }];
    for (const [n, dataset] of corpora.entries()) {
      const { paths, config } = await writeCorpus(path.join(tmp, String(n)), dataset.corpus);
      const variants = { current: await variant(root, paths, config) };
      if (reference) variants.reference = await variant(reference, paths, config);
      for (let repeat = 1; repeat <= repeats; repeat++) {
        for (const [i, item] of dataset.cases.entries()) {
          const order = Object.entries(variants);
          if ((i + n + repeat) % 2 === 0) order.reverse();
          for (const [key, v] of order) results[key].push({ repeat, ...await measure(v, item) });
        }
      }
    }
    return Object.fromEntries(Object.entries(results).map(([key, rows]) => [key, {
      search: metrics(rows, 'search'), rows,

    }]));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { parseArgs } = await import('node:util');
  const { values } = parseArgs({ options: { reference: { type: 'string' },
    history: { type: 'boolean' }, wiki: { type: 'boolean' }, 'held-out': { type: 'boolean' }, repeats: { type: 'string', default: '1' }, details: { type: 'boolean' } } });
  const result = await evaluate({ ...values, heldOut: values['held-out'], repeats: Number(values.repeats) });
  console.log(JSON.stringify(result, (key, value) => key === 'rows' && !values.details ? undefined : value, 2));
}

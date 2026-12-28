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
export const file = (id) => (id.endsWith('.md') ? id : 'project_' + id + '.md');

async function variant(source, tmp, corpus, agent) {
  const load = (name) => import(pathToFileURL(path.resolve(source, 'src', name + '.js')).href);
  if (agent) return agentVariant(load, tmp, corpus);
  const config = resolveConfig({ memoryRoot: path.join(tmp, 'memory') });
  const paths = buildPaths({ memoryRoot: config.memoryRoot, workspaceDir: tmp, homeDir: tmp });
  await writeCorpus(paths, corpus);
  const { MemoryStore } = await load('store');
  const store = new MemoryStore({ paths, getConfig: () => config });
  return { search: query => store.search(query, { currentOnly: true, limit: 3 }) };
}

// Exercise each tree's real foreground tool. Only the host services are fixtures.
export async function agentVariant(load, tmp, corpus, review) {
  const [{ MemoryRuntime }, { registerTools }, { resolveConfig }] = await Promise.all([
    load('runtime'), load('tools'), load('config'),
  ]);
  const definitions = new Map();
  const services = {
    ...(review ? { llm: { stream: review.stream } } : {}),
    tools: { register(tool) {
      definitions.set(tool.name, tool);
      return () => definitions.delete(tool.name);
    } },
    workingDirectory: { ensure: async () => tmp },
    sessionQuery: { filterSessions: async () => [] },
  };
  const ctx = { get: name => services[name] };
  const config = resolveConfig({ memoryRoot: path.join(tmp, 'memory'), projectId: 'retrieval', recallMode: 'agent',
    ...(review ? { semanticReview: true } : {}) });
  const runtime = new MemoryRuntime(ctx, config);
  const exec = { agent: { id: 'retrieval' }, sessionId: 'retrieval' };
  if (review) exec.agent.model = { current: () => ({ provider: 'fake', model: 'fake' }) };
  const project = await runtime.forAgent(exec.agent);
  await writeCorpus(project.paths, corpus);
  const dispose = registerTools(ctx, runtime);
  return {
    dispose,
    async search(query) {
      const tool = definitions.get('memory_search');
      if (!tool) throw new Error('memory_search was not registered');
      // No gold metadata, explicit limit or internal flag reaches the tool.
      const result = await tool.execute({ query }, exec);
      if (result?.ok !== true || !Array.isArray(result.items)) {
        throw new Error('memory_search failed: ' + (result?.error ?? 'invalid response'));
      }
      review?.onResult(result);
      return result;
    },
  };
}

async function measure(v, item) {
  const { query, expected, accepted = [], snippet, kind } = item;
  const wanted = expected.map(file);
  const result = await v.search(query);
  const search = Array.isArray(result) ? result : result.items;
  const row = { query, wanted, ...(kind ? { kind } : {}), ...(accepted.length ? { accepted: accepted.map(file) } : {}),
    search: search.map(hit => hit.file) };
  if (!Array.isArray(result)) {
    row.withRelated = [...row.search, ...(result.related ?? []).map(hit => hit.file)];
    row.followUps = search.flatMap(hit => (hit.followUps ?? []).map(link => link.file));
  }
  if (snippet) row.snippet = search.some((hit) => wanted.includes(hit.file) && hit.snippets.some((line) => line.includes(snippet)));
  return row;
}

export function metrics(rows, field) {
  const positives = rows.filter(({ wanted }) => wanted.length > 0);
  const negatives = rows.filter(({ wanted }) => wanted.length === 0);
  const found = (row) => row[field].slice(0, 3).filter((id) => row.wanted.includes(id)).length;
  // An accepted file also answers the question: it may rank first and is not noise.
  const relevant = (row, id) => row.wanted.includes(id) || Boolean(row.accepted?.includes(id));
  const ranks = positives.map(row => row[field].findIndex(id => relevant(row, id)) + 1);
  const falsePositiveQueries = negatives.filter(row => row[field].length > 0).length;
  return {
    top1: positives.filter((row) => relevant(row, row[field][0])).length,
    positives: positives.length,
    meanRecallAt3: positives.length ? positives.reduce((sum, row) => sum + found(row) / row.wanted.length, 0) / positives.length : null,
    falsePositiveQueries, negatives: negatives.length,
    irrelevantReturned: rows.reduce((sum, row) => sum + row[field].filter((id) => !relevant(row, id)).length, 0),
    falsePositiveRate: negatives.length ? falsePositiveQueries / negatives.length : null,
    falseRejectQueries: positives.filter(row => !row[field].length).length,
    missedPositiveQueries: ranks.filter(rank => rank === 0).length,
    mrr: positives.length ? ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / positives.length : null,
    returned: rows.reduce((sum, row) => sum + row[field].length, 0),
  };
}

async function writeCorpus(paths, corpus) {
  await fs.mkdir(paths.memoryDir, { recursive: true });
  for (const item of corpus) {
    // Tuples are project notes; objects carry their own file, type and Wiki fields.
    const { file: name, body, ...data } = Array.isArray(item)
      ? { file: file(item[0]), type: 'project', name: item[1], description: item[2], body: item[3] } : item;
    await fs.writeFile(path.join(paths.memoryDir, name), stringifyFrontmatter({ ...data, modified: '2024-01-01' }, body));
  }
}

async function historyCorpora() {
  const cases = JSON.parse(await fs.readFile(new URL('../traps-v2/traps.json', import.meta.url), 'utf8'));
  return cases.filter((c) => !c.question_id.endsWith('_abs')).map((c) => ({
    corpus: c.haystack_sessions.map((turns, i) => ['s' + i, 'Session ' + i, '', turns.map((t) => t.content).join('\n')]),
    cases: [{ query: c.question, expected: [...new Set(c.evidence.map((e) => 's' + e.session))] }],
  }));
}

async function datasets({ history, independent, transfer, routing, wiki, heldOut }) {
  if (independent || transfer || routing) {
    if (history || wiki || heldOut || [transfer, independent, routing].filter(Boolean).length > 1) throw new Error('choose one corpus');
    const cases = routing ? await import('./routing-cases.mjs')
      : transfer ? await import('./transfer-cases.mjs') : await import('./independent-cases.mjs');
    return [{ corpus: cases.notes, cases: cases.queries }];
  }
  if (history) return historyCorpora();
  return [wiki ? { corpus: wikiCases.notes, cases: heldOut ? wikiCases.heldOut : wikiCases.queries } : { corpus: notes, cases: queries }];
}

export async function evaluate({ reference, history = false, wiki = false, heldOut = false, independent = false, transfer = false, routing = false, agent = false, repeats = 1 } = {}) {
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 20) throw new Error('repeats must be an integer from 1 to 20');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-retrieval-'));
  try {
    const results = { current: [], ...(reference ? { reference: [] } : {}) };
    const corpora = await datasets({ history, independent, transfer, routing, wiki, heldOut });
    for (const [n, dataset] of corpora.entries()) {
      const variants = {};
      try {
        for (const key of Object.keys(results)) {
          const dir = path.join(tmp, String(n), key);
          variants[key] = await variant(key === 'current' ? root : reference, dir, dataset.corpus, agent);
        }
        for (let repeat = 1; repeat <= repeats; repeat++) {
          for (const [i, item] of dataset.cases.entries()) {
            const order = Object.entries(variants);
            if ((i + n + repeat) % 2 === 0) order.reverse();
            for (const [key, v] of order) results[key].push({ repeat, ...await measure(v, item) });
          }
        }
      } finally {
        for (const v of Object.values(variants)) await v.dispose?.();
      }
    }
    return Object.fromEntries(Object.entries(results).map(([key, rows]) => {
      const groups = Map.groupBy(rows.filter(row => row.kind), row => row.kind);
      const byKind = Object.fromEntries([...groups].map(([kind, group]) => [kind, metrics(group, 'search')]));
      const excerpts = rows.filter(row => row.snippet !== undefined);
      return [key, { search: metrics(rows, 'search'), ...(agent ? { withRelated: metrics(rows, 'withRelated') } : {}),
        ...(agent ? { followUpPointers: rows.reduce((sum, row) => sum + row.followUps.length, 0) } : {}),
        ...(excerpts.length ? { snippets: { hits: excerpts.filter(row => row.snippet).length, total: excerpts.length } } : {}),
        ...(groups.size ? { byKind } : {}), rows }];
    }));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { parseArgs } = await import('node:util');
  const { values } = parseArgs({ options: { reference: { type: 'string' },
    agent: { type: 'boolean' }, independent: { type: 'boolean' }, transfer: { type: 'boolean' }, routing: { type: 'boolean' },
    history: { type: 'boolean' }, wiki: { type: 'boolean' }, 'held-out': { type: 'boolean' }, repeats: { type: 'string', default: '1' }, details: { type: 'boolean' } } });
  const result = await evaluate({ ...values, heldOut: values['held-out'], repeats: Number(values.repeats) });
  console.log(JSON.stringify(result, (key, value) => key === 'rows' && !values.details ? undefined : value, 2));
}

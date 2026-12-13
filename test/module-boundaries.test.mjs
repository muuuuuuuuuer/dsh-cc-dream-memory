import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readdir, readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));

async function graphFrom(entry, platform) {
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: [entry], platform, bundle: true,
    packages: 'external', format: 'esm', write: false, metafile: true,
  });
  return new Map(Object.entries(metafile.inputs).map(([file, input]) => [
    file, input.imports.filter(dep => !dep.external).map(dep => dep.path),
  ]));
}

const host = await graphFrom('index.js', 'node');
const web = await graphFrom('web/entry.js', 'browser');

function checkEdges(graph, forbidden) {
  const errors = [];
  for (const [file, deps] of graph) {
    for (const dep of deps) if (forbidden(file, dep)) errors.push(file + ' → ' + dep);
  }
  assert.deepEqual(errors, []);
}

test('both entry points have acyclic local imports, including re-exports', () => {
  const checked = new Set();
  function visit(graph, file, path) {
    if (checked.has(file)) return;
    assert.ok(!path.includes(file), [...path, file].join(' → '));
    for (const child of graph.get(file)) visit(graph, child, [...path, file]);
    checked.add(file);
  }
  visit(host, 'index.js', []);
  visit(web, 'web/entry.js', []);
});

test('host registration and runtime composition belong to index.js', () => {
  const entries = new Set(['commands', 'tools', 'inject', 'scheduler', 'action-checks', 'http', 'runtime']
    .map(name => 'src/' + name + '.js'));
  checkEdges(host, (file, dep) => file !== 'index.js' && entries.has(dep));
});

test('each workflow branch is assembled by its owner, never by a sibling', () => {
  const owners = {
    runtime: ['runtime-background', 'runtime-config'],
    'runtime-background': ['dream-agent', 'dream'],
    state: ['state-dream', 'state-extract', 'state-recall'],
    'dream-agent': ['dream-worker', 'dream-review', 'dream-draft'],
    'dream-worker': ['dream-submit', 'dream-prompt'],
    inject: ['recall'],
    recall: ['recall-model'],
    'recall-model': ['recall-selector', 'recall-pool', 'recall-delivery'],
    tools: ['tool-save', 'tool-update', 'tool-read'],
    status: ['status-notes', 'status-settings', 'status-backups', 'status-dream'],
    store: ['store-catalog', 'store-files', 'store-notes'],
    'verification-ledger': ['store-ledger'],
  };
  const parent = new Map();
  for (const [owner, children] of Object.entries(owners)) {
    for (const child of children) {
      const path = 'src/' + child + '.js';
      const entry = 'src/' + owner + '.js';
      assert.ok(host.get(entry)?.includes(path), entry + ' should assemble ' + path);
      parent.set(path, entry);
    }
  }
  checkEdges(host, (file, dep) => parent.has(dep) && parent.get(dep) !== file);
});

function checkDescendants(graph, start, forbidden) {
  const seen = new Set();
  function visit(file, path) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const child of graph.get(file)) {
      const chain = [...path, child];
      assert.ok(!forbidden(child), chain.join(' → '));
      visit(child, chain);
    }
  }
  visit(start, [start]);
}

test('persistence and shared utilities cannot depend on workflows through an intermediate helper', () => {
  for (const file of host.keys()) {
    if (!/^src\/(?:store(?:-.*)?|rules|metrics|state(?:-.*)?|memory-.*|async-io|atomic-file|session-events|project-sessions|claim-support|citation|tool-results)\.js$/.test(file)) continue;
    checkDescendants(host, file, dep =>
      /^src\/(?:dream(?:-.*)?|auto-extract|scheduler|commands|http|verification-ledger|recall(?:-model|-pool|-delivery|-selector)?|status(?:-.*)?|tools|tool-(?:save|update|read|write)|inject|runtime(?:-.*)?)\.js$/.test(dep)
      || (dep === 'src/store.js' && !file.startsWith('src/store')));
  }
});

test('panel tabs are siblings and only pure Wiki reference parsing crosses the bundle boundary', () => {
  for (const file of web.keys()) {
    if (file.endsWith('-tab.js')) checkDescendants(web, file, dep => dep.endsWith('-tab.js'));
  }
  checkEdges(web, (_, dep) => dep.startsWith('src/') && dep !== 'src/wiki-reference.js');
  checkEdges(host, (_, dep) => dep.startsWith('web/'));
});

test('all source modules are reachable and no module calls another object’s private methods', async () => {
  const leaks = [];
  for (const file of await readdir(new URL('../src/', import.meta.url))) {
    if (!file.endsWith('.js')) continue;
    assert.ok(host.has('src/' + file) || web.has('src/' + file), 'Unreachable source module: ' + file);
    const source = await readFile(new URL('../src/' + file, import.meta.url), 'utf8');
    for (const hit of source.matchAll(/\b(?!this\b)\w+\??\.(_\w+)(?:\?\.)?\s*\(/g)) {
      leaks.push(file + ' → ' + hit[1]);
    }
  }
  assert.deepEqual(leaks, []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { TUNING } from '../src/config.js';
import { buildPaths } from '../src/paths.js';
import { MemoryStore } from '../src/store.js';
import { expandQueryTerms } from '../src/recall-aliases.js';

import { testConfig } from './helpers.mjs';

async function makeTempStore(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-memory-opt-test-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {}));
  const workspaceDir = path.join(tmp, 'ws');
  const memoryRoot = path.join(tmp, 'mem');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(memoryRoot, { recursive: true });
  const config = testConfig({ memoryRoot });
  const paths = buildPaths({ memoryRoot, workspaceDir });
  const store = new MemoryStore({ paths, getConfig: () => config });
  return { paths, store, config };
}

test('expandQueryTerms matches Chinese aliases inside continuous sentences without spaces', () => {
  const res = expandQueryTerms('上次预发布部署报错怎么排查和回滚的？');
  assert.ok(res.matchedAliases.includes('staging'), 'should expand 预发布 -> staging');
  assert.ok(res.matchedAliases.includes('deploy'), 'should expand 部署 -> deploy');
  assert.ok(res.matchedAliases.includes('error'), 'should expand 报错 -> error');
  assert.ok(res.matchedAliases.includes('rollback'), 'should expand 回滚 -> rollback');
  assert.ok(res.expanded.includes('w:staging'));
  assert.ok(res.expanded.includes('w:rollback'));
});

/** Deliver one note through a staging HERON-503 failure recall and return the injected text. */

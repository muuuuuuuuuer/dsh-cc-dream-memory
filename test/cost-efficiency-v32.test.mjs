import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveDreamPreset } from '../src/dream-subagent.js';

import { buildPaths } from '../src/paths.js';
import { MemoryStore } from '../src/store.js';
import { ProjectState } from '../src/state.js';

import { testConfig } from './helpers.mjs';

function ev(seq, type, data, time = Date.UTC(2026, 11, 2, 10, 0, seq)) {
  return { seq, type, time, data };
}

test('resolveDreamPreset chooses minimal when host mounts it and falls back to standard', async () => {
  const withMinimal = { get: (k) => (k === 'agentPresets' ? { list: async () => [{ id: 'standard' }, { id: 'minimal' }] } : undefined) };
  assert.equal(await resolveDreamPreset(withMinimal), 'minimal');

  const withoutMinimal = { get: (k) => (k === 'agentPresets' ? { list: async () => [{ id: 'standard' }] } : undefined) };
  assert.equal(await resolveDreamPreset(withoutMinimal), 'standard');

  assert.equal(await resolveDreamPreset({ get: () => undefined }), 'standard');
});

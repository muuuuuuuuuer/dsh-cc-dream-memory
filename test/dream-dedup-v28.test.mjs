/**
 * Tests for Dream vs. Auto-Extract deduplication optimizations (v0.28).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dreamWorkerTools } from '../src/dream-subagent.js';


import { eventData, mountDreamFixture, playDreamTasks, streamOf, toolsEnv, waitFor } from './v10-helpers.mjs';

const msg = (seq, role, text) => ({
  seq,
  type: `${role}/message`,
  time: Date.UTC(2026, 10, 20, 10, seq),
  data: eventData(`${role}/message`, { role, content: [{ type: 'text', text }] }),
});

const toolCall = (seq, id, name, args = {}) => ({
  seq,
  type: 'tool/call',
  time: Date.UTC(2026, 10, 20, 10, seq),
  data: { name, callId: id, arguments: args },
});

const toolResult = (seq, id, text, extra = {}) => ({
  seq,
  type: 'tool/result',
  time: Date.UTC(2026, 10, 20, 10, seq),
  data: { message: { toolCallId: id, content: [{ type: 'text', text }], ...extra } },
});

// ------------------------------------------------ 1. Clear role boundary

test('Dream advertises only the current scope without changing the next worker', () => {
  const schema = options => dreamWorkerTools(options).find(tool => tool.name === 'dream_submit')
    .parameters.properties.changes;
  const notes = schema({ scope: 'notes', allowDelete: false, retry: true });
  assert.equal(notes.items.properties.type.enum.includes('wiki'), false);
  assert.equal(notes.items.properties.op.enum.includes('delete'), false);
  assert.equal(notes.items.properties.hub, undefined);
  const wiki = schema({ scope: 'wiki' });
  assert.deepEqual(wiki.items.properties.type.enum, ['wiki']);
  assert.equal(wiki.items.properties.use, undefined);
  const mixed = schema({});
  assert.ok(mixed.items.properties.use && mixed.items.properties.hub);
  assert.ok(mixed.items.properties.op.enum.includes('delete'));
  assert.equal(mixed.maxItems, undefined);
});

// ------------------------------------------------ 2. Triage & local settlement

// ------------------------------------------------ 3. Split correctedFiles

// ------------------------------------------------ 4. Fold large read-only exploration outputs

// ------------------------------------------------ 5. Optional rationale on dream_submit

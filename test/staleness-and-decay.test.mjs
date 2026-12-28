import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decayedUsage, orderByUsage } from '../src/store-index.js';
import { indexToolEvidence } from '../src/tool-evidence.js';
import { listDreamNotes } from '../src/dream-workspace.js';
import { toolsEnv } from './v10-helpers.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;

test('decayedUsage preserves fresh notes within 30 days and decays stale high-read notes in opening order', () => {
  const now = Date.UTC(2026, 11, 28);
  assert.equal(decayedUsage(10, now - 10 * DAY_MS, now), 10);
  assert.equal(decayedUsage(10, now - 30 * DAY_MS, now), 10);
  assert.equal(decayedUsage(10, now - 90 * DAY_MS, now), 5);
  assert.ok(decayedUsage(10, now - 210 * DAY_MS, now) < 2);

  const lines = [
    '- [Ancient](project_ancient.md) — very old note',
    '- [Fresh](project_fresh.md) — recent active note',
  ];
  const usage = { 'project_ancient.md': 10, 'project_fresh.md': 3 };
  const modified = new Map([
    ['project_ancient.md', new Date(now - 210 * DAY_MS).toISOString()],
    ['project_fresh.md', new Date(now - 5 * DAY_MS).toISOString()],
  ]);
  const ordered = orderByUsage(lines, usage, modified, now);
  assert.equal(ordered[0], lines[1], 'fresh active note outranks decayed ancient note');
});

test('memory_read flags unrecovered post-modification run failures while respecting privacy, scope and recovery', async t => {
  const { pctx, definitions, host, workspaceDir } = await toolsEnv(t, { userMemory: 'project' });
  const tNote = Date.UTC(2026, 11, 10, 10, 0, 0);
  const tFail = Date.UTC(2026, 11, 15, 10, 0, 0);
  const tPass = Date.UTC(2026, 11, 16, 10, 0, 0);

  await pctx.store.writeRawEntry('project_deploy.md', {
    type: 'project',
    name: 'Staging deploy',
    description: 'Deploy to staging',
    modified: new Date(tNote).toISOString(),
    body: 'Run `pnpm deploy:staging` to ship.',
    use: { kind: 'procedure', env: ['staging'], run: ['pnpm deploy:staging'] },
  });

  const sessions = new Map();
  host.services.sessionQuery = {
    filterSessions: async () => [...sessions.keys()].map(id => ({ header: { id, cwd: workspaceDir, createdAt: tFail } })),
    readSession: async id => ({ session: { id, cwd: workspaceDir }, events: sessions.get(id) ?? [] }),
  };

  // 1. Unrecovered staging failure after note modification -> verify-first + recentRunFailure.
  sessions.set('run-fail', [
    { type: 'tool/call', seq: 0, time: tFail - 10, data: { name: 'shell', callId: 'c1', arguments: '{"command":"pnpm deploy:staging"}' } },
    { type: 'tool/result', seq: 1, time: tFail, data: { message: { toolCallId: 'c1', content: 'Error: gateway timeout\n[exit code: 1]' } } },
  ]);
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'run-fail' });

  const read = (context = 'staging') => definitions.get('memory_read').execute(
    { file: 'project_deploy.md', context },
    { agent: { id: 'reader' }, sessionId: 'reader' },
  );

  const warned = await read('staging');
  assert.equal(warned.applicability.verdict, 'verify-first');
  assert.match(warned.applicability.reason, /run-fail#1/);
  assert.equal(warned.recentRunFailure?.reference, 'run-fail#1');
  assert.equal(warned.recentRunFailure?.exitCode, 1);
  assert.match(warned.recentRunFailure?.errorLine ?? '', /gateway timeout/);

  // 2. Privacy gate: withdrawing the failed session hides the failure immediately.
  await pctx.state.setSessionFlag('run-fail', 'learn', false);
  const hidden = await read('staging');
  assert.equal(hidden.applicability.verdict, 'usable');
  assert.equal(hidden.recentRunFailure, undefined);
  await pctx.state.setSessionFlag('run-fail', 'learn', true);

  // 3. Recovery in a later eligible session clears the warning automatically.
  sessions.set('run-pass', [
    { type: 'tool/call', seq: 0, time: tPass - 10, data: { name: 'shell', callId: 'c2', arguments: '{"command":"pnpm deploy:staging"}' } },
    { type: 'tool/result', seq: 1, time: tPass, data: { message: { toolCallId: 'c2', content: 'Deployed OK\n[exit code: 0]' } } },
  ]);
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'run-pass' });

  const recovered = await read('staging');
  assert.equal(recovered.applicability.verdict, 'usable');
  assert.equal(recovered.recentRunFailure, undefined);

  // 4. Environment mismatch: a production-scoped failure must not flag a staging-only note.
  sessions.set('run-prod-fail', [
    { type: 'tool/call', seq: 0, time: tPass + 1000, data: { name: 'shell', callId: 'c3', arguments: '{"command":"pnpm deploy:staging"}' } },
    { type: 'tool/result', seq: 1, time: tPass + 2000, data: { message: { toolCallId: 'c3', content: 'environment: production\nError: forbidden\n[exit code: 1]' } } },
  ]);
  await indexToolEvidence({ ctx: host, pctx, sessionId: 'run-prod-fail' });

  const stillUsable = await read('staging');
  assert.equal(stillUsable.applicability.verdict, 'usable');
  assert.equal(stillUsable.recentRunFailure, undefined);
});

test('listDreamNotes exposes ageDays for aged notes and scope tags while keeping fresh notes minimal', async t => {
  const { pctx } = await toolsEnv(t, { userMemory: 'project' });
  const now = Date.now();
  await pctx.store.writeRawEntry('project_old.md', {
    type: 'project',
    description: 'Old rule',
    modified: new Date(now - 75 * DAY_MS).toISOString(),
    body: 'Legacy step.',
    use: { env: ['staging'], not_env: ['production'] },
  });
  await pctx.store.writeRawEntry('project_fresh.md', {
    type: 'project',
    description: 'Fresh rule',
    modified: new Date(now - 2 * DAY_MS).toISOString(),
    body: 'New step.',
  });

  const payload = JSON.parse(await listDreamNotes(pctx.store, new Set(['project_old.md', 'project_fresh.md'])));
  const oldRow = payload.items.find(item => item.file === 'project_old.md');
  const freshRow = payload.items.find(item => item.file === 'project_fresh.md');
  assert.ok(oldRow.ageDays >= 74);
  assert.deepEqual(oldRow.env, ['staging']);
  assert.deepEqual(oldRow.not_env, ['production']);
  assert.equal(freshRow.ageDays, undefined);
});

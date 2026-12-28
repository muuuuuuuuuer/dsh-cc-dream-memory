import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toolsEnv } from './v10-helpers.mjs';

function makeSession(id, cwd, createdAt, text, updatedAt = createdAt) {
  return {
    session: { id, cwd, createdAt, updatedAt },
    events: [
      { seq: 1, type: 'user/message', time: createdAt, data: { role: 'user', source: { kind: 'user' }, content: text } },
      { seq: 2, type: 'turn/end', time: updatedAt, data: { reason: { kind: 'stop' } } },
    ],
  };
}

test('Dream tracks reviewed sessions incrementally, resets on undo, and reports duplicate file names', async (t) => {
  const { host, runtime, pctx, workspaceDir } = await toolsEnv(t, { userMemory: 'project' });
  const sessions = new Map([
    ['s1', makeSession('s1', workspaceDir, Date.now() - 60_000, 'Build command is node scripts/verify.mjs.')],
    ['s2', makeSession('s2', workspaceDir, Date.now() - 30_000, 'Errors must use uppercase snake case.')],
  ]);
  host.services.sessionQuery = {
    filterSessions: async () => [...sessions.values()].map(({ session }) => ({ header: session })),
    readSession: async (id) => sessions.get(id),
  };

  let play;
  host.services.subagents = {
    getProvider: (name) => ({ name, continuable: true, inheritsParentContext: false,
      capabilities: { agentPreset: true, agentOptions: true } }),
    async startActivation(spec) {
      const tools = new Map();
      const agent = { id: spec.childId, session: { append() {} }, ctx: {
        tools: { restrict() {}, guard() {}, register(def) { tools.set(def.name, def); return () => {}; } },
      } };
      host.emit('agent/created', { agent });
      const call = async (name, args) => {
        const def = tools.get(name);
        const text = await def.execute(args);
        def.finalizeContent?.({ arguments: args }, { content: [{ type: 'text', text }], isError: false });
        return text;
      };
      const result = play({ spec, call });
      return { childId: spec.childId, result, async dispose() {} };
    },
  };

  // Run 1: both sessions are fresh; also verify duplicate file error names the exact file.
  play = async ({ spec, call }) => {
    const prompt = spec.prompt[0].text;
    assert.match(prompt, /Sessions:/);
    assert.doesNotMatch(prompt, /Already reviewed sessions/);
    await call('dream_read_session', { session_id: 's1' });
    await call('dream_read_session', { session_id: 's2' });
    const dup = await call('dream_submit', {
      done: false,
      changes: [
        { file: 'project_build.md', op: 'write', type: 'project', description: 'Build', body: 'Build command is node scripts/verify.mjs.', citations: [{ session_id: 's1', seq: 1, quote: 'Build command is node scripts/verify.mjs.' }] },
        { file: 'project_build.md', op: 'write', type: 'project', description: 'Build', body: 'Duplicate', citations: [{ session_id: 's1', seq: 1, quote: 'Build command is node scripts/verify.mjs.' }] },
      ],
    });
    assert.match(dup, /duplicate file in one call: project_build\.md/);
    const ok = await call('dream_submit', {
      done: true,
      changes: [
        { file: 'project_build.md', op: 'write', type: 'project', description: 'Build', body: 'Build command is node scripts/verify.mjs.', citations: [{ session_id: 's1', seq: 1, quote: 'Build command is node scripts/verify.mjs.' }] },
      ],
    });
    assert.match(ok, /WROTE project_build\.md/);
    return { stopReason: 'completed', output: [{ type: 'text', text: 'done' }] };
  };

  const r1 = await runtime.dream({ pctx, trigger: 'manual' });
  assert.equal(r1.ready, true, JSON.stringify(r1));
  // Before switch, watermark must NOT advance yet.
  assert.deepEqual(pctx.state.snapshot().dreamReviewedSessions, {});

  const sw = await runtime.switchDream({ pctx, runId: r1.runId, confirm: ['project_build.md'] });
  assert.equal(sw.ok, true, JSON.stringify(sw));
  assert.equal(pctx.state.snapshot().dreamReviewedSessions.s1.seq, 2);
  assert.equal(pctx.state.snapshot().dreamReviewedSessions.s2.seq, 2);

  // Add s3 and update s2 with a later updatedAt -> s1 should stay in already-reviewed, s2 & s3 in new/updated.
  const now = Date.now() + 5_000;
  sessions.set('s3', makeSession('s3', workspaceDir, now, 'Never use floating point for money.'));
  sessions.set('s2', makeSession('s2', workspaceDir, Date.now() - 30_000, 'Errors must use uppercase snake case.', now));

  play = async ({ spec, call }) => {
    const prompt = spec.prompt[0].text;
    assert.match(prompt, /New or updated sessions \(review these\):[\s\S]*- s3 \|[\s\S]*- s2 \|[^\n]*updated \(prior seq 2\)/);
    assert.match(prompt, /Already reviewed sessions \(skip unless verifying a conflict or citation\):[\s\S]*- s1 \|[^\n]*reviewed \(seq 2\)/);
    // Verify short version (16 hex chars) and version-typo diagnostic after reading the note at its current version.
    const rawNote = await call('dream_read_note', { file: 'project_build.md' });
    const actualVersion = JSON.parse(rawNote.split('\n')[0]).version;
    assert.match(actualVersion, /^[0-9a-f]{16}$/u);
    const badVersion = (actualVersion.startsWith('0') ? 'f' : '0') + actualVersion.slice(1);
    const typo = await call('dream_submit', {
      done: false,
      changes: [{
        file: 'project_build.md', op: 'edit', old_text: 'verify.mjs.', body: 'verify.mjs --strict.',
        version: badVersion,
        citations: [{ session_id: 's1', seq: 1, quote: 'Build command is node scripts/verify.mjs.' }],
      }],
    });
    assert.match(typo, new RegExp('project_build\\.md: version string mismatch \\(current version is ' + actualVersion + '\\)'));
    const fixed = await call('dream_submit', {
      done: true,
      changes: [{
        file: 'project_build.md', op: 'edit', old_text: 'verify.mjs.', body: 'verify.mjs --strict.',
        version: actualVersion,
        citations: [{ session_id: 's1', seq: 1, quote: 'Build command is node scripts/verify.mjs.' }],
      }],
    });
    assert.match(fixed, /WROTE project_build\.md/);
    return { stopReason: 'completed', output: [{ type: 'text', text: 'updated' }] };
  };
  const r2 = await runtime.dream({ pctx, trigger: 'manual' });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.ready, true);
  assert.equal((await runtime.discardDream({ pctx, runId: r2.runId })).ok, true);

  // Undo switch 1 -> cited session s1 must be cleared from reviewed watermark.
  const undone = await runtime.undoLastDream(pctx);
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.equal(pctx.state.snapshot().dreamReviewedSessions.s1, undefined);
});

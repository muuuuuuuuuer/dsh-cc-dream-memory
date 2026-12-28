import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wikiConstraintProblems, wikiConstraintWarnings } from '../src/wiki.js';
import { mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const noteCite = (memory_file, quote) => ({ memory_file, quote });

async function dreamSetup(t) {
  const env = await toolsEnv(t, { autoDreamEnabled: false, userMemory: 'project' });
  env.host.services.sessionQuery = {
    filterSessions: async () => [],
    readSession: async () => ({ events: [] }),
  };
  const parent = { id: 'lead-1', session: { header: { id: 'lead-1', cwd: env.workspaceDir } } };
  env.host.services.agents = { get: id => (id === parent.id ? parent : undefined), list: () => [parent] };
  let play = async () => {};
  env.host.services.subagents = {
    async startActivation(spec) {
      const invoke = mountDreamFixture(env.host, spec);
      const result = (async () => {
        await play(invoke, spec);
        return { stopReason: 'completed', output: [], structured: { finished: true } };
      })();
      return { childId: spec.childId, name: spec.name, result, dispose: async () => {} };
    },
  };
  return {
    ...env,
    parent,
    child: fn => { play = fn; },
    run: (options = {}) => env.runtime.dream({ pctx: env.pctx, agent: parent, noSessions: true, ...options }),
  };
}

test('wikiConstraintProblems catches dropped env, not_env and avoid guardrails across EN and ZH', () => {
  const source = {
    file: 'project_deploy.md',
    frontmatter: {
      kind: 'procedure',
      env: ['staging'],
      not_env: ['production'],
      avoid: ['rm -rf /var/cache/app'],
    },
    body: 'Run make deploy.',
  };

  const droppedAll = wikiConstraintProblems('Run make deploy and verify with smoke tests.', [source]);
  assert.equal(droppedAll.length, 1);
  assert.match(droppedAll[0], /env staging/);
  assert.match(droppedAll[0], /not_env production/);
  assert.match(droppedAll[0], /rm -rf \/var\/cache\/app/);

  // Mentioning production without an exclusion cue must still fail.
  const flipped = wikiConstraintProblems('Run in staging and production. Use rm -rf /var/cache/app first.', [source]);
  assert.equal(flipped.length, 1);
  assert.match(flipped[0], /not_env production/);
  assert.match(flipped[0], /rm -rf \/var\/cache\/app/);

  // Explicit English constraints pass.
  assert.deepEqual(
    wikiConstraintProblems(
      'Staging only; do not run in production. Never run `rm -rf /var/cache/app`.',
      [source],
    ),
    [],
  );

  // Explicit Chinese constraints pass too.
  assert.deepEqual(
    wikiConstraintProblems(
      '仅用于预发布环境，禁止在生产环境执行。切勿执行 `rm -rf /var/cache/app`。',
      [source],
    ),
    [],
  );
});

test('wikiConstraintWarnings flags missing distinctive identifiers from Applies when without hard rejection', () => {
  const source = {
    file: 'project_worker.md',
    frontmatter: { kind: 'procedure' },
    body: 'Applies when: Node 22.14 hits AZ-407 on shutdown.\nAwait queue.drain().',
  };
  const missing = wikiConstraintWarnings('Await queue.drain() before shutdown.', [source]);
  assert.equal(missing.length, 1);
  assert.match(missing[0], /22\.14/);
  assert.match(missing[0], /AZ-407/);
  assert.deepEqual(
    wikiConstraintWarnings('Applies on Node 22.14 when error AZ-407 appears: await queue.drain().', [source]),
    [],
  );
});

test('Dream rejects Wiki writes that drop cited env, not_env or avoid rules until revised', async t => {
  const env = await dreamSetup(t);
  await env.pctx.store.writeRawEntry('project_deploy.md', {
    type: 'project',
    name: 'Deploy cache reset',
    description: 'Staging cache reset procedure',
    body: 'Run `make reset-cache` to clear stale bundles.',
    use: {
      kind: 'procedure',
      env: ['staging'],
      not_env: ['production'],
      avoid: ['rm -rf /var/cache/app'],
    },
  });
  await env.pctx.store.writeRawEntry('project_smoke.md', {
    type: 'project',
    name: 'Deploy smoke test',
    description: 'Verify cache reset',
    body: 'Verify deployment with `pnpm smoke:staging`.',
  });

  const replies = [];
  env.child(async invoke => {
    // First attempt drops env/not_env/avoid -> rejected.
    replies.push(await invoke('dream_submit', {
      done: false,
      changes: [{
        file: 'wiki_deploy.md',
        op: 'write',
        name: 'Deploy runbook',
        description: 'Reset cache and smoke test',
        body: 'Run `make reset-cache`, then run `pnpm smoke`. See [[project_deploy]] and [[project_smoke]].',
        citations: [
          noteCite('project_deploy.md', 'Run `make reset-cache` to clear stale bundles.'),
          noteCite('project_smoke.md', 'Verify deployment with `pnpm smoke:staging`.'),
        ],
      }],
    }));
    // Second attempt preserves all structured constraints -> succeeds.
    replies.push(await invoke('dream_submit', {
      done: true,
      changes: [{
        file: 'wiki_deploy.md',
        op: 'write',
        name: 'Deploy runbook',
        description: 'Staging cache reset and smoke test',
        body: [
          'Use only in staging (never in production). Avoid `rm -rf /var/cache/app`.',
          'Run `make reset-cache`, then verify with `pnpm smoke:staging`. See [[project_deploy]] and [[project_smoke]].',
        ].join('\n'),
        citations: [
          noteCite('project_deploy.md', 'Run `make reset-cache` to clear stale bundles.'),
          noteCite('project_smoke.md', 'Verify deployment with `pnpm smoke:staging`.'),
        ],
      }],
    }));
  });

  const result = await env.run();
  assert.equal(result.ready, true, JSON.stringify(result));
  assert.match(replies[0], /ERROR:[\s\S]*dropped source constraint\(s\) from project_deploy\.md: env staging, not_env production[\s\S]*rm -rf \/var\/cache\/app/u);
  assert.match(replies[1], /^WROTE wiki_deploy\.md/u);

  // Adopt and verify that a later Dream edit cannot silently erase the preserved constraints.
  assert.equal((await env.runtime.switchDream({ pctx: env.pctx, runId: result.runId, confirm: ['wiki_deploy.md'] })).ok, true);

  const editReplies = [];
  env.child(async invoke => {
    const { version } = JSON.parse((await invoke('dream_read_note', { file: 'wiki_deploy.md' })).split('\n')[0]);
    editReplies.push(await invoke('dream_submit', {
      done: false,
      changes: [{
        file: 'wiki_deploy.md',
        op: 'edit',
        version,
        old_text: 'Use only in staging (never in production). Avoid `rm -rf /var/cache/app`.',
        body: 'General cache reset workflow.',
        citations: [noteCite('project_smoke.md', 'Verify deployment with `pnpm smoke:staging`.')],
      }],
    }));
    editReplies.push(await invoke('dream_submit', { done: true, changes: [] }));
  });
  const second = await env.run();
  assert.equal(second.ready, false);
  assert.match(editReplies[0], /ERROR:[\s\S]*dropped source constraint\(s\) from project_deploy\.md/u);
});

test('Dream marks omitted Applies when identifiers as high-impact constraint warnings in proof and diff', async t => {
  const env = await dreamSetup(t);
  await env.pctx.store.writeRawEntry('project_worker.md', {
    type: 'project',
    name: 'Worker drain',
    description: 'Draining Cedar CI workers',
    body: 'Applies when: Node 22.14 hits error AZ-407 during shutdown.\nAwait `queue.drain()` before exiting.',
  });
  env.child(async invoke => {
    await invoke('dream_submit', {
      done: true,
      changes: [{
        file: 'wiki_worker.md',
        op: 'write',
        name: 'Worker shutdown guide',
        description: 'How Cedar CI workers shut down cleanly',
        body: 'Always await `queue.drain()` before exiting. See [[project_worker]].',
        citations: [noteCite('project_worker.md', 'Await `queue.drain()` before exiting.')],
      }],
    });
  });

  const result = await env.run();
  assert.equal(result.ready, true, JSON.stringify(result));
  const pending = env.pctx.state.snapshot().dreamPending[0];
  const proof = pending.proofs.find(item => item.file === 'wiki_worker.md');
  assert.equal(proof.highImpact, true);
  assert.ok(proof.impactKinds.includes('constraint-omission'));
  assert.ok(proof.constraintWarnings.some(line => line.includes('AZ-407') && line.includes('22.14')));

  const service = env.mods.status.createStatusService(env.runtime);
  const diff = await service.dreamDiff(env.pctx, result.runId, 'wiki_worker.md');
  assert.equal(diff.highImpact, true);
  assert.ok(diff.impactKinds.includes('constraint-omission'));
  assert.deepEqual(diff.constraintWarnings, proof.constraintWarnings);
});

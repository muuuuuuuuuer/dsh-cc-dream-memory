// Real host delivery and budget checks only. No generated edits or review.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { scheduleStatus } from '../../src/dream-schedule.js';
import { listRunManifests } from '../../src/dream-run.js';

export async function checkSchedule({ ctx, runtime, session, command, turn, events, scripted, report, save, cwd, submitOnly, expectedDream }) {
  const service = ctx.get('schedule');
  const jobs = [];
  let current;
  ctx.on('llm/stream', options => {
    if (!current) return scripted();
    assert.deepEqual(options.tools?.map(tool => tool.name).sort(), expectedDream, 'unexpected scheduled tools');
    current.requests++;
    current.outputLimit = options.maxTokens;
    // Keep requesting another step to exercise the host's refusal at the limit.
    if (current.exhaust && current.requests < 11) return scripted([['dream_list_notes', {}]]);
    if (submitOnly) return current.requests === 1 ? scripted([['dream_submit', { changes: [], done: true }]]) : scripted();
    return scripted([['structured_output', { finished: true }]]);
  });
  report.deliveries = [];
  try {
    for (const exhaust of [false, true]) {
      const dir = cwd + (exhaust ? '-budget' : '');
      await mkdir(dir, { recursive: true });
      const owner = await session(dir);
      await turn(owner, 'Schedule test input.');
      const created = await command(owner, '/memory dream schedule 1');
      const id = created.match(/schedule-[a-f0-9-]+/u)?.[0];
      assert.ok(id, created);
      const task = await service.view({ id });
      jobs.push({ id, owner, project: await runtime.forAgent(owner), exhaust, target: { id: task.target.sessionId } });
    }
    for (let round = 0; round < 3; round++) {
      for (const job of jobs) {
        const { id, owner, project, target, exhaust } = job;
        const task = await service.view({ id });
        const floor = Date.parse(task.deliveryFloorEndsAt);
        if (floor > Date.now()) await wait(floor - Date.now() + 100);
        if (round === 2) await turn(owner, 'Another input arrived.');
        const turns = async () => (await events(target)).filter(e => e.type === 'turn/end').length;
        const before = round ? await turns() : 0;
        current = { round, exhaust, requests: 0 };
        const sent = await service.run({ id }, AbortSignal.timeout(8000));
        assert.ok(!sent.code, sent.code);
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline && !(await turns().catch(() => 0) > before)) await wait(80);
        assert.ok(await turns() > before, 'missing scheduled turn');
        await runtime.drain();
        current.schedule = await scheduleStatus(runtime, project);
        const runs = await listRunManifests(project.paths);
        current.runCount = runs.length;
        current.error = runs[0]?.manifest.error;
        current.budget = runs[0]?.manifest.budget;
        report.deliveries.push(current);
        await save();
        console.log('[host-auto] ' + JSON.stringify(current));
        const normal = submitOnly ? [2, 0, 2] : [1, 0, 1];
        assert.equal(current.requests, (exhaust ? [8, 8, 0] : normal)[round]);
        if (current.requests) {
          assert.equal(current.budget.used, current.requests);
          assert.equal(current.outputLimit, 8192);
        }
        assert.equal(runs.length, (exhaust ? [1, 2, 2] : [1, 1, 2])[round]);
        if (exhaust) {
          assert.equal(current.error, 'schedule-request-limit');
          assert.equal(current.schedule.failures, Math.min(round + 1, 2));
          if (round) assert.ok(current.schedule.retryAt > Date.now());
        } else {
          assert.equal(current.schedule.lastResult, round === 1 ? 'unchanged' : 'done');
        }
        current = undefined;
      }
    }
  } finally {
    for (const job of jobs) await command(job.owner, '/memory dream schedule off');
  }
}

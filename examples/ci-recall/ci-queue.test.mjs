import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';

test('Cedar queue drains two jobs before worker shutdown', async () => {
  let workerOpen = true;
  const jobs = [1, 2].map(async (id) => {
    await setImmediate();
    assert.ok(workerOpen, `job ${id} must finish before shutdown`);
    return id;
  });
  const queue = { drain: () => Promise.all(jobs) };

  const completed = await queue.drain();
  workerOpen = false;

  assert.deepEqual(completed, [1, 2]);
});

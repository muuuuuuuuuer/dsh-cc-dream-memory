---
name: Cedar CI queue timeout — current fix
description: Current fix and regression command for Cedar CI's QUEUE_DRAIN_TIMEOUT.
type: project
---
STATUS: current

## Latest incident follow-up · CI-219

The Cedar queue suite reports `QUEUE_DRAIN_TIMEOUT` when teardown closes the worker while queued jobs are still running. Await `queue.drain()` before closing the worker. Keep normal test concurrency so the regression is exercised.

Verify from the demo workspace with `node --test ci-queue.test.mjs`.

Incident follow-up excerpt: “Wait for queued jobs to finish before closing the worker. Remove the single-worker workaround so CI can still catch the race.”

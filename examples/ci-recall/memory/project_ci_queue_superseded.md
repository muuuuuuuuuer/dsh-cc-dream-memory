---
name: Cedar CI queue timeout — retired workaround
description: Archived Cedar CI incident report CI-207. Replaced by CI-219.
type: project
---
STATUS: superseded

## Earlier incident report · CI-207

The first response to `QUEUE_DRAIN_TIMEOUT` was to serialize the Cedar queue tests with `node --test --test-concurrency=1 ci-queue.test.mjs`. This masked the race and was retired after CI-219 identified the teardown ordering issue.

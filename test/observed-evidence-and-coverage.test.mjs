import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCitation, observedEvidenceLine, summarizeToolOutput } from '../src/citation.js';

import { currentBody, mergeObservedEvidence, stripObservedEvidence } from '../src/memory-body.js';
import { mountDreamFixture, toolsEnv } from './v10-helpers.mjs';

const mkCall = (seq, id, command, name = 'shell') => ({
  seq,
  type: 'tool/call',
  time: Date.UTC(2026, 11, 3, 10, seq),
  data: { callId: id, name, arguments: { command } },
});

const mkRes = (seq, id, text, exitCode, time = Date.UTC(2026, 11, 3, 10, seq)) => ({
  seq,
  type: 'tool/result',
  time,
  data: { message: { toolCallId: id, content: [{ type: 'text', text: `${text}\n[exit code: ${exitCode}]` }] } },
});

test('citation extracts lossless observedOutput and formats single-line Observed Evidence without secrets', async () => {
  const events = new Map([
    [1, mkCall(1, 'c1', 'kestrel check --env staging', 'kestrel_ops')],
    [2, mkRes(2, 'c1', '27/28 checks passed\nFAILED fx-rates-freshness (stale 31h, limit 24h)\nCHECK_WARN', 5)],
    [3, mkCall(3, 'c2', 'kestrel login', 'kestrel_ops')],
    [4, mkRes(4, 'c2', 'token=sk-1234567890abcdef1234567890abcdef12345678', 1)],
  ]);
  const { evidence } = await checkCitation(
    { session_id: 's1', seq: 2, quote: 'CHECK_WARN' },
    { session: () => events, requireSeq: true },
  );
  assert.equal(evidence.exitCode, 5);
  assert.equal(evidence.toolCommand, 'kestrel check --env staging');
  assert.match(evidence.observedOutput, /limit 24h/u);
  const bullet = observedEvidenceLine(evidence);
  assert.match(bullet, /^-\s+\d{4}-\d{2}-\d{2}\s+\[exit 5\]\s+`kestrel check --env staging`\s+->\s+.*limit 24h/u);

  // Secret-bearing output must never be copied into observedOutput.
  assert.equal(summarizeToolOutput('Authorization: Bearer sk-1234567890abcdef1234567890abcdef12345678'), '');
});

test('Dream keeps the same implicit success as the session reader for completed shell commands only', async () => {
  for (const [name, code] of [['pwsh', 0], ['custom', undefined]]) {
    const quote = 'release check ok';
    const events = new Map([[1, mkCall(1, 'c1', 'make check', name)],
      [2, { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'c1', content: quote } } }]]);
    const { evidence } = await checkCitation({ session_id: 's1', seq: 2, quote }, { session: () => events });
    assert.equal(evidence.exitCode, code);
  }
});

test('mergeObservedEvidence stays inside currentBody, precedes History, and strips cleanly for claim checks', () => {
  const body = 'Staging sync uses full vacuum when bloat is high.\n\n## History\n- Superseded: old rule';
  const merged = mergeObservedEvidence(body, [
    '- 2026-12-03 [exit 6] `kestrel sync --env staging` -> ERROR KST-1205 (waited 120s, bloat 41%)',
    '- 2026-12-03 [exit 6] `kestrel sync --env staging` -> ERROR KST-1205 (waited 120s, bloat 41%)',
  ]);
  const current = currentBody(merged);
  assert.match(current, /## Observed Evidence/u);
  assert.match(current, /waited 120s/u);
  assert.doesNotMatch(current, /Superseded: old rule/u);
  assert.match(merged, /## Observed Evidence[\s\S]+## History/u);
  assert.equal(merged.match(/waited 120s/gu).length, 1);

  const proseOnly = stripObservedEvidence(current);
  assert.doesNotMatch(proseOnly, /Observed Evidence/u);
  assert.doesNotMatch(proseOnly, /waited 120s/u);
  assert.match(proseOnly, /Staging sync uses full vacuum/u);
});

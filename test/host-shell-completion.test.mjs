import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCitation } from '../src/citation.js';
import { evidenceEvents, toolResultExitCode } from '../src/session-events.js';
import { physicalToolResults } from '../src/tool-results.js';

// DSH persists the rendered content and isError, omitting the live tool value.
function shellLog(name, text, ptc = false) {
  const args = { command: 'npm test' };
  const content = [{ type: 'text', text }];
  if (!ptc) return [
    { type: 'tool/call', seq: 1, data: { name, arguments: JSON.stringify(args), callId: 'c' } },
    { type: 'tool/result', seq: 2, data: { message: { toolCallId: 'c', content, isError: false } } },
  ];
  const data = { rootCallId: 'p', parentCallId: 'p', subCallId: 'c', name, arguments: args };
  return [
    { type: 'tool/call', seq: 0, data: { name: 'run_code', callId: 'p' } },
    { type: 'tool/ptc-dispatch-start', seq: 1, data },
    { type: 'tool/ptc-dispatch', seq: 2, data: { ...data, content, isError: false } },
  ];
}

const incomplete = [
  'started background job pwsh-0123456789abcdef',
  'preparing tests\r\n[still running after 5000ms; moved to background job bash-0123456789abcdef]',
  '[still running after 5.5ms; moved to background job pwsh-0123456789abcdef]',
  'test started\n[timed out after 50ms]\n[exit code: null]',
  'test started\n[timed out after 50ms]\n[exit code: 1]',
  'test started\n[timed out after 5.5ms]\n[exit code: 1]',
  'test started\n[stopped: tool call aborted]',
  'test started\n[exit code: null]',
];

test('history does not turn background or interrupted shell receipts into completed commands', () => {
  for (const text of incomplete) {
    assert.deepEqual(physicalToolResults(shellLog('pwsh', text)), [], text);
    assert.deepEqual(physicalToolResults(shellLog('bash', text, true)), [], text);
  }
});

test('Dream can quote a job acknowledgement without attaching an exit status', async () => {
  for (const ptc of [false, true]) {
    const events = evidenceEvents(shellLog('pwsh', incomplete[0], ptc));
    const { evidence } = await checkCitation({ session_id: 's1', seq: 2, quote: incomplete[0] },
      { session: () => new Map(events.map(event => [event.seq, event])) });
    assert.equal(evidence.role, 'tool-result');
    assert.equal(evidence.toolCommand, 'npm test');
    assert.equal(evidence.exitCode, undefined);
  }
});

test('structured shell values take precedence over text that looks like a terminal status', () => {
  const code = value => toolResultExitCode({ data: { message: { content: 'done\n[exit code: 0]', value } } },
    { commandTool: 'bash' });
  for (const kind of ['background', 'promoted']) assert.equal(code({ kind }), undefined);
  const completed = { kind: 'foreground', exitCode: 7 };
  for (const extra of [{ stopped: 'tool call aborted' }, { timedOut: true }, { aborted: true },
    { sandbox: { denied: true } }, { sandbox: { runnerFailed: true } }]) {
    assert.equal(code({ ...completed, ...extra }), undefined);
  }
  assert.equal(code(completed), 7);
});

test('completed host commands retain implicit zero and terminal codes when output discusses a job', () => {
  for (const text of incomplete) {
    const output = 'Example receipt:\n' + text + '\nall tests passed';
    assert.equal(physicalToolResults(shellLog('bash', output))[0]?.exitCode, 0);
    assert.equal(physicalToolResults(shellLog('pwsh', output + '\n[exit code: 7]', true))[0]?.exitCode, 7);
  }
});

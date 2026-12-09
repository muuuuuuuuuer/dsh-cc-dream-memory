/**
 * Tests for the argument parser in src/commands.js.
 *
 * The host hands a command handler only the text after the command name.
 * `parseArgs` splits it into positional words and `--flags`; with `stopAtText`
 * (used by `/remember`) flags are read only before the first word and `text`
 * keeps everything from that word on, as typed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadModule } from './helpers.mjs';

let commandsModulePromise;

function commandsModule() {
  if (!commandsModulePromise) {
    commandsModulePromise = loadModule('../src/commands.js', {
      requireExports: ['registerCommands', 'parseArgs'],
    });
  }
  return commandsModulePromise;
}

test('subcommand words and flags are separated', async () => {
  const { parseArgs } = await commandsModule();
  assert.deepEqual(parseArgs('').positional, []);
  assert.deepEqual(parseArgs('status').positional, ['status']);
  const run = parseArgs('dream run --wait --memory-only');
  assert.deepEqual(run.positional, ['dream', 'run']);
  assert.deepEqual({ ...run.flags }, { wait: true, 'memory-only': true });
  assert.deepEqual(parseArgs('dream --wait run').positional, ['dream', 'run']);
});

test('extra whitespace and newlines are tolerated and case is kept', async () => {
  const { parseArgs } = await commandsModule();
  assert.deepEqual(parseArgs('   dream   run  \r\n').positional, ['dream', 'run']);
  assert.deepEqual(parseArgs('DREAM RUN').positional, ['DREAM', 'RUN']);
});

test('empty or non-string input parses to nothing', async () => {
  const { parseArgs } = await commandsModule();
  for (const raw of ['', '   ', '\n', undefined, null]) {
    const result = parseArgs(raw);
    assert.deepEqual(result.positional, []);
    assert.equal(result.text, '');
  }
});

test('value flags accept = or a following word; boolean flags never consume one', async () => {
  const { parseArgs } = await commandsModule();
  assert.equal(parseArgs('dream run --focus=deploy notes').flags.focus, 'deploy');
  const spaced = parseArgs('dream run --focus "fix tests" --wait');
  assert.equal(spaced.flags.focus, 'fix tests');
  assert.equal(spaced.flags.wait, true);
  const overwrite = parseArgs('import --overwrite ./backup');
  assert.equal(overwrite.flags.overwrite, true);
  assert.deepEqual(overwrite.positional, ['import', './backup']);
  assert.equal(parseArgs('export --FORMAT=full out').flags.format, 'full');
});

test('quoted arguments and Windows paths survive tokenization', async () => {
  const { parseArgs } = await commandsModule();
  assert.deepEqual(parseArgs('export "C:\\my backups\\mem"').positional, ['export', 'C:\\my backups\\mem']);
  assert.deepEqual(parseArgs('import C:\\Users\\me\\memory').positional, ['import', 'C:\\Users\\me\\memory']);
  assert.deepEqual(parseArgs("session learn 'off'").positional, ['session', 'learn', 'off']);
});

test('stopAtText keeps the note text exactly as typed', async () => {
  const { parseArgs } = await commandsModule();
  assert.deepEqual(parseArgs('plain note text', { stopAtText: true }).text, 'plain note text');

  const flagged = parseArgs('--type=feedback use tabs for indentation', { stopAtText: true });
  assert.equal(flagged.flags.type, 'feedback');
  assert.equal(flagged.text, 'use tabs for indentation');

  const spaced = parseArgs('--type project never commit secrets', { stopAtText: true });
  assert.equal(spaced.flags.type, 'project');
  assert.equal(spaced.text, 'never commit secrets');

  const multiline = parseArgs('--type=reference line one\nline two', { stopAtText: true });
  assert.equal(multiline.flags.type, 'reference');
  assert.equal(multiline.text, 'line one\nline two');

  const late = parseArgs('--force run it with --force  twice', { stopAtText: true });
  assert.equal(late.flags.force, true);
  assert.equal(late.text, 'run it with --force  twice');
  assert.equal(Object.keys(late.flags).length, 1, 'flags after the text belong to the text');

  assert.equal(parseArgs('', { stopAtText: true }).text, '');
});

/**
 * src/config.js: a profile sets the 14 keys in DEFAULTS; everything else is
 * internal tuning that only code (`tuning`) or an evaluation (`CC_MEMORY_EVAL`) sets.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Config } from '../index.js';
import { DEFAULTS, TUNING, resolveConfig } from '../src/config.js';
import { PLUGIN_ROOT } from './helpers.mjs';

const PUBLIC_KEYS = [
  'autoDreamEnabled', 'autoExtract', 'autoMemoryEnabled', 'dreamAnalyzerModel', 'dreamAnalyzerProvider',
  'enabled', 'memoryRoot', 'projectId', 'recallMode', 'recallModel', 'recallProvider', 'recallWaitMs',
  'subagentMemory', 'userMemory',
];

test('DEFAULTS, the settings schema and the README table list the same 14 keys', async () => {
  assert.deepEqual(Object.keys(DEFAULTS).sort(), PUBLIC_KEYS);
  assert.deepEqual(Object.keys(Config.dict).sort(), PUBLIC_KEYS);
  const readme = await fs.readFile(path.join(PLUGIN_ROOT, 'README.md'), 'utf8');
  const section = readme.split(/^## /mu).find((part) => part.startsWith('Settings'));
  assert.ok(section, 'README has a Settings section');
  const rows = [...section.matchAll(/^\| `([A-Za-z]+)` \|/gmu)].map(([, key]) => key);
  assert.deepEqual([...rows].sort(), PUBLIC_KEYS);
  const schemaDefaults = Config({});
  for (const key of PUBLIC_KEYS) {
    const value = schemaDefaults[key];
    // A volatile key comes back as a getter.
    assert.deepEqual(typeof value?.get === 'function' ? value.get() : value, DEFAULTS[key], `schema default of ${key}`);
  }
});

test('resolveConfig() returns the defaults and the internal tuning, frozen', () => {
  const config = resolveConfig();
  for (const [key, value] of Object.entries({ ...DEFAULTS, ...TUNING })) assert.deepEqual(config[key], value, key);
  assert.equal(config.evalMode, false);
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(DEFAULTS) && Object.isFrozen(TUNING), true);
  for (const raw of [undefined, null, '', 'garbage', 42, [], true]) assert.deepEqual(resolveConfig(raw), config);
});

test('a profile cannot set internal tuning or removed keys', () => {
  const config = resolveConfig({
    minHours: 0, tools: false, secretScan: 'off', recallTimeoutMs: 100, dreamAllowDelete: false,
    autoRecallWholeStore: false, recallAfterToolFailure: false, dreamReasoningEffort: 'high', evalMode: true,
    autoExtractProvider: 'p', autoExtractModel: 'm', dreamMaxFileChars: 10, archiveHintDays: 1, inlineSmallStore: true,
  });
  assert.deepEqual(config, resolveConfig());
});

test('tuning sets internal values, clamped like before', () => {
  const tuned = resolveConfig({}, { tuning: { minHours: 0, tools: false, indexMaxLines: 12.9, recallTimeoutMs: 1, autoRecallMaxFiles: 99, minSessions: 'x' } });
  assert.equal(tuned.minHours, 0);
  assert.equal(tuned.tools, false);
  assert.equal(tuned.indexMaxLines, 12);
  assert.equal(tuned.recallTimeoutMs, 100);
  assert.equal(tuned.autoRecallMaxFiles, 5);
  assert.equal(tuned.minSessions, TUNING.minSessions);
  assert.equal(resolveConfig({}, { tuning: { enabled: false } }).enabled, true, 'tuning does not set public keys');
});

test('CC_MEMORY_EVAL turns on eval mode and can carry tuning for a separate host', () => {
  const on = resolveConfig({}, { env: { CC_MEMORY_EVAL: '1' } });
  assert.equal(on.evalMode, true);
  assert.equal(on.recallTimeoutMs, 30_000, 'an evaluation waits longer for the selector');
  const json = resolveConfig({}, { env: { CC_MEMORY_EVAL: '{"tools":false,"recallTimeoutMs":8000}' } });
  assert.equal(json.evalMode, true);
  assert.equal(json.tools, false);
  assert.equal(json.recallTimeoutMs, 8000);
  assert.equal(resolveConfig({}, { env: { CC_MEMORY_EVAL: '{"tools":false}' }, tuning: { tools: true } }).tools, true, 'code tuning wins');
  for (const value of ['', '0', 'false']) assert.equal(resolveConfig({}, { env: { CC_MEMORY_EVAL: value } }).evalMode, false);
});

test('public settings: invalid values fall back, numbers are clamped, strings trimmed', () => {
  const config = resolveConfig({
    enabled: 'no', autoMemoryEnabled: 'no', autoDreamEnabled: 'on', autoExtract: 0, memoryRoot: 42,
    recallMode: 'lexical', userMemory: 'team', subagentMemory: 'sometimes', recallWaitMs: 'soon',
  });
  assert.deepEqual(config, resolveConfig());
  assert.equal(resolveConfig({ recallWaitMs: -5 }).recallWaitMs, 0);
  assert.equal(resolveConfig({ recallWaitMs: 999_999 }).recallWaitMs, 120_000);
  assert.equal(resolveConfig({ memoryRoot: '  ~/mem  ' }).memoryRoot, '~/mem');
  assert.equal(resolveConfig({ projectId: ` ${'x'.repeat(300)} ` }).projectId.length, 200);
});

test('model choices take effect only as a provider and model pair', () => {
  assert.equal(resolveConfig({ recallProvider: 'p' }).recallProvider, '');
  assert.deepEqual([resolveConfig({ recallProvider: ' p ', recallModel: ' m ' })].map(({ recallProvider, recallModel }) => [recallProvider, recallModel]), [['p', 'm']]);
  const providerOnly = resolveConfig({ dreamAnalyzerProvider: 'local', dreamAnalyzerModel: '' });
  assert.equal(providerOnly.dreamAnalyzerProvider, '');
  const pair = resolveConfig({ dreamAnalyzerProvider: '  local  ', dreamAnalyzerModel: '  small  ' });
  assert.equal(pair.dreamAnalyzerProvider, 'local');
  assert.equal(pair.dreamAnalyzerModel, 'small');
  // An old dreamProvider/dreamModel pair still selects the Dream model; the new keys win.
  assert.equal(resolveConfig({ dreamProvider: 'old', dreamModel: 'old-model' }).dreamAnalyzerModel, 'old-model');
  assert.equal(resolveConfig({ dreamProvider: 'old', dreamModel: 'old-model', dreamAnalyzerProvider: 'new', dreamAnalyzerModel: 'new-model' }).dreamAnalyzerModel, 'new-model');
  assert.equal(Object.hasOwn(resolveConfig({ dreamProvider: 'old', dreamModel: 'm' }), 'dreamProvider'), false);
});

test('subagentMemory is off or shared; an old profile that says own loads as off', () => {
  assert.equal(resolveConfig({ subagentMemory: 'shared' }).subagentMemory, 'shared');
  assert.equal(resolveConfig({ subagentMemory: 'own' }).subagentMemory, 'off');
  assert.doesNotThrow(() => Config({ subagentMemory: 'own' }), 'the host still loads the old profile');
});

test('CLAUDE_CODE_DISABLE_AUTO_MEMORY turns memory and recall off whatever the profile says', () => {
  const config = resolveConfig({ recallMode: 'model', autoMemoryEnabled: true }, { env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } });
  assert.equal(config.autoMemoryEnabled, false);
  assert.equal(config.recallMode, 'off');
});

test('resolveConfig unwraps volatile getters from the host', () => {
  assert.equal(resolveConfig({ enabled: { get: () => false } }).enabled, false);
});

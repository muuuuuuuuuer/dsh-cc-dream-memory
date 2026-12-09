/** The classic dream prompt is deleted; its delete gate default is still live. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './v10-helpers.mjs';
import { testConfig } from './helpers.mjs';

test('v11 config: dreamAllowDelete defaults to true (soft delete to trash) and validates', async (t) => {
  const env = await makeEnv(t);
  assert.equal(env.config.dreamAllowDelete, true, 'v11 flips dreamAllowDelete on by default');
  const disabled = testConfig({ memoryRoot: env.memoryRoot, dreamAllowDelete: false });
  assert.equal(disabled.dreamAllowDelete, false);
});

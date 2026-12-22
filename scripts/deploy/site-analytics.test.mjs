/* The decisions of deploy/site-analytics.py that need no Docker; scripts/analytics/update-e2e.mjs covers the rest. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';

test('site-analytics decides when to pull', () => {
  const { status, stdout, stderr } = spawnSync(
    'python3', ['-B', join(import.meta.dirname, 'site_analytics_test.py')], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(status, 0, `${stdout}${stderr}`);
});

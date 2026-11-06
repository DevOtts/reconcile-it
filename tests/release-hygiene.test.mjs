// T-H1-01 (H1-03): the duplicate root script is gone and the 1.0.1 version is consistent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('T-H1-01 duplicate scripts/reconcile-it.mjs is removed from git and disk', () => {
  const tracked = execFileSync('git', ['ls-files', 'scripts/reconcile-it.mjs'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(tracked.trim(), '', 'scripts/reconcile-it.mjs must not be tracked');
  assert.equal(existsSync(join(ROOT, 'scripts', 'reconcile-it.mjs')), false);
});

test('T-H1-01 version 1.0.1 is consistent across manifests', () => {
  const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
  assert.equal(read('package.json').version, '1.0.1');
  assert.equal(read('plugins/reconcile-it/.claude-plugin/plugin.json').version, '1.0.1');
  const mkt = read('.claude-plugin/marketplace.json');
  assert.equal(mkt.plugins[0].version, '1.0.1');
  assert.match(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), /## \[1\.0\.1\]/);
});

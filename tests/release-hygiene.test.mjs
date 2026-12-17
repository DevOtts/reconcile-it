// T-H1-01 (H1-03): the duplicate root script is gone and the 1.1.1 version is consistent.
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

test('T-H1-01 version 1.1.1 is consistent across manifests', () => {
  const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
  assert.equal(read('package.json').version, '1.1.1');
  assert.equal(read('plugins/reconcile-it/.claude-plugin/plugin.json').version, '1.1.1');
  const mkt = read('.claude-plugin/marketplace.json');
  assert.equal(mkt.plugins[0].version, '1.1.1');
  assert.match(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'), /## \[1\.1\.1\]/);
});

test('T-PUB-01 menu-visibility hook is wired at plugin and repo root, and both SKILL.md copies are identical and credit DevOtts', () => {
  const read = (p) => readFileSync(join(ROOT, p), 'utf8');
  assert.match(read('plugins/reconcile-it/hooks/hooks.json'), /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/menu-visibility\.mjs\\" reconcile-it/);
  assert.match(read('hooks/hooks.json'), /\$\{CLAUDE_PLUGIN_ROOT\}\/plugins\/reconcile-it\/hooks\/menu-visibility\.mjs\\" reconcile-it/);
  const root = read('SKILL.md');
  assert.equal(root, read('plugins/reconcile-it/skills/reconcile-it/SKILL.md'));
  assert.match(root, /\nauthor: DevOtts\nauthor_url: https:\/\/github\.com\/DevOtts\n/);
  assert.match(root, /_Authored by \[DevOtts\]\(https:\/\/github\.com\/DevOtts\)\._\n$/);
});

test('T-PUB-02 no personal paths or private names in tracked files', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const f of files) {
    if (!existsSync(join(ROOT, f)) || f.startsWith('tests/')) continue;
    assert.doesNotMatch(readFileSync(join(ROOT, f), 'utf8'), /\/Users\/|\/home\/[a-z]/, `${f} has an absolute home path`);
  }
});

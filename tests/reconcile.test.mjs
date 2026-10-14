import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkState } from '../plugins/reconcile-it/skills/reconcile-it/scripts/reconcile-it.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'reconcile-it.mjs');
const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const branches = (cwd) => g(cwd, 'for-each-ref', 'refs/heads', '--format=%(refname:short)').split('\n').sort();

// Scratch world: bare origin + clone with landed, squashed, wip, in-flight branches and two worktrees.
function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'reconcile-it-')));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'ignore' });
  g(repo, 'config', 'user.email', 't@t'); g(repo, 'config', 'user.name', 't');
  g(repo, 'checkout', '-q', '-b', 'main');
  const commit = (file, text, msg) => { writeFileSync(join(repo, file), text); g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', msg); };
  commit('base.txt', 'base\n', 'base');
  g(repo, 'push', '-q', '-u', 'origin', 'main');
  g(repo, 'remote', 'set-head', 'origin', 'main');
  // landed: real merge
  g(repo, 'checkout', '-q', '-b', 'feat/landed'); commit('landed.txt', 'l\n', 'landed');
  g(repo, 'checkout', '-q', 'main'); g(repo, 'merge', '-q', '--no-ff', '-m', 'merge landed', 'feat/landed');
  // squashed: same content lands via a different commit
  g(repo, 'checkout', '-q', '-b', 'feat/squashed'); commit('sq.txt', 'sq\n', 'sq1'); commit('sq2.txt', 'sq2\n', 'sq2');
  g(repo, 'checkout', '-q', 'main'); g(repo, 'merge', '--squash', 'feat/squashed'); g(repo, 'commit', '-q', '-m', 'squash sq');
  // wip: unpushed commits, no remote
  g(repo, 'checkout', '-q', '-b', 'feat/wip'); commit('wip.txt', 'w\n', 'wip');
  // inflight: pushed, recent, unmerged
  g(repo, 'checkout', '-q', 'main'); g(repo, 'checkout', '-q', '-b', 'feat/inflight'); commit('fl.txt', 'f\n', 'fl');
  g(repo, 'push', '-q', 'origin', 'feat/inflight');
  g(repo, 'checkout', '-q', 'main'); g(repo, 'push', '-q', 'origin', 'main');
  // worktrees: clean one on a landed branch, dirty one on an in-flight branch
  g(repo, 'branch', 'wt/clean', 'feat/landed');
  g(repo, 'worktree', 'add', '-q', join(root, 'wt-clean'), 'wt/clean');
  g(repo, 'worktree', 'add', '-q', '-b', 'wt/dirty', join(root, 'wt-dirty'), 'main');
  writeFileSync(join(root, 'wt-dirty', 'scratch.txt'), 'uncommitted\n');
  const home = join(root, 'home');
  const run = (...args) => spawnSync('node', [CLI, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, DO_IT_HOME: home } });
  const state = () => JSON.parse(readFileSync(join(home, 'reconcile', 'state.json'), 'utf8'));
  return { root, repo, home, run, state, origin };
}
const act = (state, ref, kind) => state.dispositions.find((d) => d.ref.endsWith(ref) && (!kind || d.kind === kind))?.action;

test('scan is read-only and inventories branches, remotes and worktrees', () => {
  const w = world();
  const before = [branches(w.repo), g(w.repo, 'rev-parse', 'HEAD'), g(w.repo, 'worktree', 'list')];
  const r = w.run('scan');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([branches(w.repo), g(w.repo, 'rev-parse', 'HEAD'), g(w.repo, 'worktree', 'list')], before);
  const s = w.state();
  assert.equal(s.phase, 'scan');
  assert.equal(s.approved_at, null);
  const names = s.inventory.map((i) => `${i.kind}:${i.ref.split('/').slice(-1)[0]}`);
  for (const n of ['branch:landed', 'branch:squashed', 'branch:wip', 'branch:inflight', 'remote-branch:inflight'.replace('remote-branch', 'branch')]) assert.ok(names.includes(n), n);
  assert.equal(s.inventory.filter((i) => i.kind === 'worktree').length, 2);
  assert.ok(s.inventory.some((i) => i.kind === 'remote-branch' && i.ref === 'feat/inflight') === false, 'remote with local twin is not listed twice');
});

test('plan classifies every disposition', () => {
  const w = world();
  w.run('scan');
  const r = w.run('plan');
  assert.equal(r.status, 0, r.stderr);
  const s = w.state();
  assert.equal(s.phase, 'await_approval');
  assert.equal(s.approved_at, null);
  assert.equal(act(s, 'feat/landed', 'branch'), 'delete-landed');
  assert.equal(act(s, 'feat/squashed', 'branch'), 'archive-superseded');
  assert.equal(act(s, 'feat/wip', 'branch'), 'rescue-wip');
  assert.equal(act(s, 'feat/inflight', 'branch'), 'keep-in-flight');
  assert.equal(act(s, 'wt-dirty', 'worktree'), 'rescue-wip');
  assert.equal(act(s, 'wt-clean', 'worktree'), 'delete-landed');
  assert.deepEqual(checkState(s), []);
});

test('apply without --approved exits 2 and deletes nothing', () => {
  const w = world();
  w.run('scan'); w.run('plan'); w.run('approve');
  const before = [branches(w.repo), g(w.repo, 'worktree', 'list')];
  const r = w.run('apply');
  assert.equal(r.status, 2);
  assert.deepEqual([branches(w.repo), g(w.repo, 'worktree', 'list')], before);
  assert.equal(w.state().phase, 'await_approval');
});

test('state gate: approved_at null cannot reach apply, even with --approved', () => {
  const w = world();
  w.run('scan'); w.run('plan');
  const before = branches(w.repo);
  const r = w.run('apply', '--approved');
  assert.equal(r.status, 2);
  assert.deepEqual(branches(w.repo), before);
  assert.ok(checkState({ phase: 'apply', inventory: [], dispositions: [], approved_at: null }).some((e) => /approved_at/.test(e)));
  assert.deepEqual(checkState({ phase: 'await_approval', inventory: [], dispositions: [], approved_at: null }), []);
  assert.ok(checkState({ phase: 'plan', inventory: [] }).length > 0, 'missing keys rejected');
  assert.ok(checkState({ phase: 'plan', inventory: [], dispositions: [{ ref: 'x', action: 'nuke' }], approved_at: null }).length > 0);
  // a hand-forged apply state with null approval is refused at load
  const s = w.state(); s.phase = 'apply';
  writeFileSync(join(w.home, 'reconcile', 'state.json'), JSON.stringify(s));
  assert.equal(w.run('apply', '--approved').status, 2);
});

test('apply --approved executes the plan', () => {
  const w = world();
  w.run('scan'); w.run('plan'); w.run('approve');
  const r = w.run('apply', '--approved');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const b = branches(w.repo);
  assert.ok(!b.includes('feat/landed'));
  assert.ok(!b.includes('feat/squashed'));
  assert.ok(b.includes('feat/wip') && b.includes('feat/inflight'));
  assert.ok(b.includes('rescue/feat-wip'), 'wip rescued');
  assert.ok(g(w.repo, 'tag').includes('archive/feat-squashed'));
  assert.ok(!existsSync(join(w.root, 'wt-clean')), 'clean landed worktree removed');
  assert.ok(existsSync(join(w.root, 'wt-dirty', 'scratch.txt')), 'dirty worktree untouched');
  assert.equal(w.state().phase, 'done');
});

test('apply re-verifies at execution time and skips targets that changed', () => {
  const w = world();
  w.run('scan'); w.run('plan'); w.run('approve');
  // after approval, the landed branch gains a new commit that is not on main
  g(w.repo, 'checkout', '-q', 'feat/landed');
  writeFileSync(join(w.repo, 'late.txt'), 'late\n'); g(w.repo, 'add', '.'); g(w.repo, 'commit', '-q', '-m', 'late work');
  g(w.repo, 'checkout', '-q', 'main');
  const r = w.run('apply', '--approved', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(branches(w.repo).includes('feat/landed'), 'branch with new work survives');
  const res = JSON.parse(r.stdout).find((x) => x.ref === 'feat/landed' && x.kind === 'branch');
  assert.equal(res.outcome, 'skipped');
  assert.match(res.reason, /re-verify failed/);
  // the others still executed
  assert.ok(!branches(w.repo).includes('feat/squashed'));
});

test('dirty worktree is never removed even if forced into delete-landed', () => {
  const w = world();
  w.run('scan'); w.run('plan');
  const s = w.state();
  s.dispositions.find((d) => d.ref.endsWith('wt-dirty')).action = 'delete-landed';
  writeFileSync(join(w.home, 'reconcile', 'state.json'), JSON.stringify(s));
  w.run('approve');
  const r = w.run('apply', '--approved', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(w.root, 'wt-dirty', 'scratch.txt')));
  assert.equal(JSON.parse(r.stdout).find((x) => x.ref.endsWith('wt-dirty')).outcome, 'skipped');
});

test('plugin copies of SKILL.md and the CLI match the root copies', () => {
  const root = join(dirname(CLI), '..');
  const sk = join(root, 'plugins', 'reconcile-it', 'skills', 'reconcile-it');
  assert.equal(readFileSync(join(sk, 'SKILL.md'), 'utf8'), readFileSync(join(root, 'SKILL.md'), 'utf8'));
  assert.equal(readFileSync(join(sk, 'scripts', 'reconcile-it.mjs'), 'utf8'), readFileSync(CLI, 'utf8'));
  const mp = JSON.parse(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.equal(mp.plugins[0].source, './plugins/reconcile-it');
  assert.ok(existsSync(join(root, 'plugins', 'reconcile-it', '.claude-plugin', 'plugin.json')));
});

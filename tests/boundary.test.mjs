// Workspace boundary (1.1.1): reconcile-it never inventories, plans or acts on a path
// outside the workspace the session is in. All fixtures are scratch repos in the OS temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverRepos, isInside, resolveWorkspace } from '../plugins/reconcile-it/skills/reconcile-it/scripts/reconcile-it.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'reconcile-it', 'skills', 'reconcile-it', 'scripts', 'reconcile-it.mjs');
const g = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const branches = (cwd) => g(cwd, 'for-each-ref', 'refs/heads', '--format=%(refname:short)').split('\n').filter(Boolean).sort();

// A repo with an origin, a landed local branch and a landed remote-only branch.
function makeRepo(dir) {
  mkdirSync(dirname(dir), { recursive: true });
  const origin = `${dir}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, dir], { stdio: 'ignore' });
  g(dir, 'config', 'user.email', 't@t'); g(dir, 'config', 'user.name', 't');
  g(dir, 'checkout', '-q', '-b', 'main');
  const commit = (f, msg) => { writeFileSync(join(dir, f), `${f}\n`); g(dir, 'add', '.'); g(dir, 'commit', '-q', '-m', msg); };
  commit('base.txt', 'base');
  g(dir, 'push', '-q', '-u', 'origin', 'main');
  g(dir, 'remote', 'set-head', 'origin', 'main');
  g(dir, 'checkout', '-q', '-b', 'feat/landed'); commit('landed.txt', 'landed');
  g(dir, 'checkout', '-q', 'main'); g(dir, 'merge', '-q', '--no-ff', '-m', 'merge landed', 'feat/landed');
  g(dir, 'push', '-q', 'origin', 'main');
  g(dir, 'push', '-q', 'origin', 'feat/landed:feat/remote-landed');
  return { dir, origin };
}

function universe() {
  const x = realpathSync(mkdtempSync(join(tmpdir(), 'reconcile-boundary-')));
  const wsA = join(x, 'wsA'); const wsB = join(x, 'wsB');
  const r1 = makeRepo(join(wsA, 'repo1'));
  const r2 = makeRepo(join(wsB, 'repo2'));
  const home = join(x, 'home');
  const run = (cwd, args, extraEnv = {}) => {
    const env = { ...process.env, DO_IT_HOME: home, ...extraEnv };
    delete env.CLAUDE_PROJECT_DIR;
    if (extraEnv.CLAUDE_PROJECT_DIR) env.CLAUDE_PROJECT_DIR = extraEnv.CLAUDE_PROJECT_DIR;
    return spawnSync('node', [CLI, ...args], { cwd, encoding: 'utf8', env });
  };
  const sp = join(home, 'reconcile', 'state.json');
  const state = () => JSON.parse(readFileSync(sp, 'utf8'));
  const save = (s) => writeFileSync(sp, JSON.stringify(s, null, 2));
  return { x, wsA, wsB, r1, r2, home, run, sp, state, save };
}

test('isInside uses path segments, not string prefixes', () => {
  const x = realpathSync(mkdtempSync(join(tmpdir(), 'reconcile-inside-')));
  for (const d of ['app', 'app2', '..foo']) mkdirSync(join(x, d));
  assert.equal(isInside(join(x, 'app'), join(x, 'app')), true);
  assert.equal(isInside(join(x, 'app'), join(x, 'app2')), false);
  assert.equal(isInside(join(x, 'app'), join(x, 'app', '..', 'app2')), false);
  assert.equal(isInside(x, join(x, '..foo')), true, 'a directory named ..foo is inside');
  assert.equal(isInside(join(x, 'app'), join(x, 'app', 'gone', 'wt')), true, 'missing tail resolves');
  assert.equal(isInside(join(x, 'app'), '/'), false);
});

test('sibling workspace: scanning from wsA with --repo wsB/repo2 exits 2 and writes nothing', () => {
  const u = universe();
  for (const p of [u.r2.dir, join(u.wsA, '..', 'wsB', 'repo2')]) {
    const r = u.run(u.wsA, ['scan', '--repo', p]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /outside workspace/);
  }
  // from inside a repo of wsA too (boundary = that repo)
  assert.equal(u.run(u.r1.dir, ['scan', '--repo', u.r2.dir]).status, 2);
  // one bad repo among good ones refuses the whole scan
  assert.equal(u.run(u.wsA, ['scan', '--repo', u.r1.dir, '--repo', u.r2.dir]).status, 2);
  assert.equal(existsSync(u.home), false, 'no state file and no it-result written');
});

test('prefix-sibling: root ws/app does not contain ws/app2', () => {
  const x = realpathSync(mkdtempSync(join(tmpdir(), 'reconcile-prefix-')));
  const app = makeRepo(join(x, 'ws', 'app')); const app2 = makeRepo(join(x, 'ws', 'app2'));
  const home = join(x, 'home');
  const env = { ...process.env, DO_IT_HOME: home }; delete env.CLAUDE_PROJECT_DIR;
  const run = (...a) => spawnSync('node', [CLI, ...a], { cwd: x, encoding: 'utf8', env });
  assert.equal(run('scan', '--workspace', app.dir, '--repo', app2.dir).status, 2);
  assert.equal(existsSync(home), false);
  const ok = run('scan', '--workspace', app.dir, '--repo', app.dir);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(readFileSync(join(home, 'reconcile', 'state.json'), 'utf8')).workspace_root, app.dir);
});

test('symlink inside wsA pointing to wsB is refused and never discovered', () => {
  const u = universe();
  symlinkSync(u.r2.dir, join(u.wsA, 'link'));
  const r = u.run(u.wsA, ['scan', '--repo', join(u.wsA, 'link')]);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(existsSync(u.home), false);
  assert.deepEqual(discoverRepos(u.wsA), [u.r1.dir]);
});

test('a worktree of a wsA repo created outside wsA is foreign and apply never removes it', () => {
  const u = universe();
  const outside = join(u.x, 'elsewhere', 'wt-out');
  g(u.r1.dir, 'branch', 'wt/out', 'feat/landed');
  g(u.r1.dir, 'worktree', 'add', '-q', outside, 'wt/out');
  const s0 = u.run(u.wsA, ['scan', '--repo', u.r1.dir]);
  assert.equal(s0.status, 0, s0.stderr);
  assert.match(s0.stdout, /\[foreign: worktree .* is outside workspace/);
  const row = u.state().inventory.find((i) => i.kind === 'worktree');
  assert.equal(row.foreign, true);
  assert.equal('dirty' in row, false, 'no git ran inside the foreign worktree');
  assert.equal(u.run(u.wsA, ['plan']).status, 0);
  const d = u.state().dispositions.find((i) => i.kind === 'worktree');
  assert.equal(d.action, 'review');
  assert.equal(d.foreign, true);
  assert.match(d.evidence, /^foreign: /);
  // tamper: clear the flags and force delete-landed, then approve and apply
  const s = u.state();
  s.inventory.forEach((i) => { delete i.foreign; delete i.foreign_reason; });
  Object.assign(s.dispositions.find((i) => i.kind === 'worktree'), { action: 'delete-landed', foreign: false, evidence: 'forged' });
  u.save(s);
  assert.equal(u.run(u.wsA, ['approve']).status, 0);
  const a = u.run(u.wsA, ['apply', '--approved', '--json']);
  assert.equal(a.status, 0, a.stderr);
  const res = JSON.parse(a.stdout).find((r) => r.kind === 'worktree');
  assert.equal(res.outcome, 'skipped');
  assert.match(res.reason, /^foreign: worktree .* outside workspace/);
  assert.ok(existsSync(join(outside, 'landed.txt')), 'foreign worktree still on disk');
  assert.ok(g(u.r1.dir, 'worktree', 'list').includes(outside));
  assert.ok(!branches(u.r1.dir).includes('feat/landed'), 'in-bounds rows still executed');
});

test('tampered state: outside rows are foreign at plan and skipped at apply; remote deletion only inside', () => {
  const u = universe();
  assert.equal(u.run(u.wsA, ['scan', '--repo', u.r1.dir]).status, 0);
  const s = u.state();
  s.inventory.push(
    { ref: 'feat/landed', kind: 'branch', repo: u.r2.dir, default_branch: 'main', has_remote: false, checked_out: false, worktree: null },
    { ref: 'feat/remote-landed', kind: 'remote-branch', repo: u.r2.dir, default_branch: 'main' },
  );
  u.save(s);
  assert.equal(u.run(u.wsA, ['plan']).status, 0);
  const planned = u.state();
  for (const d of planned.dispositions.filter((i) => i.repo === u.r2.dir)) {
    assert.equal(d.action, 'review'); assert.equal(d.foreign, true);
  }
  // forge them actionable after plan
  planned.dispositions.filter((i) => i.repo === u.r2.dir).forEach((d) => Object.assign(d, { action: 'delete-landed', foreign: false }));
  u.save(planned);
  assert.equal(u.run(u.wsA, ['approve']).status, 0);
  const a = u.run(u.wsA, ['apply', '--approved', '--json']);
  assert.equal(a.status, 0, a.stderr);
  const res = JSON.parse(a.stdout);
  for (const r of res.filter((i) => i.repo === u.r2.dir)) {
    assert.equal(r.outcome, 'skipped'); assert.match(r.reason, /^foreign: repo .* outside workspace/);
  }
  assert.ok(branches(u.r2.dir).includes('feat/landed'), 'outside local branch survives');
  assert.ok(g(u.r2.origin, 'branch', '--list', 'feat/remote-landed').includes('feat/remote-landed'), 'outside remote branch survives');
  // inside repo: the remote-only landed branch was deleted from its origin
  assert.equal(res.find((i) => i.repo === u.r1.dir && i.kind === 'remote-branch').outcome, 'deleted');
  assert.equal(g(u.r1.origin, 'branch', '--list', 'feat/remote-landed'), '');
});

test('tampered workspace_root cannot widen scope; legacy state without it is refused', () => {
  const u = universe();
  assert.equal(u.run(u.wsA, ['scan']).status, 0);
  const s = u.state();
  s.workspace_root = u.x; u.save(s);
  const p = u.run(u.wsA, ['plan']);
  assert.equal(p.status, 2);
  assert.match(p.stderr, /outside the current workspace/);
  // legacy: no workspace_root at all
  delete s.workspace_root; s.phase = 'await_approval'; s.approved_at = new Date().toISOString(); u.save(s);
  const before = branches(u.r1.dir);
  for (const cmd of [['plan'], ['apply', '--approved']]) {
    const r = u.run(u.wsA, cmd);
    assert.equal(r.status, 2, cmd.join(' '));
    assert.match(r.stderr, /no workspace_root.*run scan again/);
  }
  assert.deepEqual(branches(u.r1.dir), before);
});

test('CLAUDE_PROJECT_DIR is the default boundary', () => {
  const u = universe();
  const env = { CLAUDE_PROJECT_DIR: u.wsA };
  assert.equal(u.run(u.r1.dir, ['scan', '--repo', u.r2.dir], env).status, 2);
  const r = u.run(u.r1.dir, ['scan'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(u.state().workspace_root, u.wsA);
  assert.ok(u.state().inventory.every((i) => i.repo === u.r1.dir));
  assert.deepEqual(resolveWorkspace({ cwd: u.r1.dir, env }), { root: u.wsA, source: 'CLAUDE_PROJECT_DIR' });
  assert.deepEqual(resolveWorkspace({ cwd: u.r1.dir, env: {} }), { root: u.r1.dir, source: 'git' });
  assert.deepEqual(resolveWorkspace({ cwd: u.wsA, env: {} }), { root: u.wsA, source: 'cwd' });
  assert.deepEqual(resolveWorkspace({ workspace: u.wsB, cwd: u.wsA, env }), { root: u.wsB, source: '--workspace' });
  assert.throws(() => resolveWorkspace({ cwd: u.wsA, env: { CLAUDE_PROJECT_DIR: join(u.x, 'nope') } }), /not a directory/);
});

test('multi-repo root discovery finds repos only under the root, depth-limited', () => {
  const u = universe();
  const nested = makeRepo(join(u.wsA, 'group', 'repo3'));
  makeRepo(join(u.wsA, 'node_modules', 'pkg'));
  makeRepo(join(u.wsA, '.hidden', 'repo4'));
  makeRepo(join(u.wsA, 'a', 'b', 'too-deep'));
  g(u.r1.dir, 'worktree', 'add', '-q', '-b', 'wt/in', join(u.wsA, 'wt-in'), 'main');
  assert.deepEqual(discoverRepos(u.wsA), [nested.dir, u.r1.dir].sort());
  const r = u.run(u.wsA, ['scan']);
  assert.equal(r.status, 0, r.stderr);
  const repos = [...new Set(u.state().inventory.map((i) => i.repo))].sort();
  assert.deepEqual(repos, [nested.dir, u.r1.dir].sort());
  assert.equal(u.state().workspace_root, u.wsA);
  assert.ok(!u.state().inventory.some((i) => i.foreign), 'worktree inside wsA is not foreign');
  // --all from inside a repo with the boundary widened explicitly
  const all = u.run(u.r1.dir, ['scan', '--all', '--workspace', u.wsA]);
  assert.equal(all.status, 0, all.stderr);
  // an empty root refuses
  const empty = join(u.x, 'empty'); mkdirSync(empty);
  assert.equal(u.run(empty, ['scan']).status, 2);
});

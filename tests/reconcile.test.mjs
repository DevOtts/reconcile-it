import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkState } from '../plugins/reconcile-it/skills/reconcile-it/scripts/reconcile-it.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'reconcile-it', 'skills', 'reconcile-it', 'scripts', 'reconcile-it.mjs');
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
  const run = (...args) => spawnSync('node', [CLI, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, DO_IT_HOME: home, CLAUDE_PROJECT_DIR: root } });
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

test('plugin layout matches the sibling pattern', () => {
  const root = join(dirname(CLI), '..', '..', '..', '..', '..');
  const mp = JSON.parse(readFileSync(join(root, '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.equal(mp.plugins[0].source, './plugins/reconcile-it');
  assert.ok(existsSync(join(root, 'plugins', 'reconcile-it', '.claude-plugin', 'plugin.json')));
  assert.ok(existsSync(join(root, 'plugins', 'reconcile-it', 'skills', 'reconcile-it', 'SKILL.md')));
});

// ---------- it-result/1 ----------
import { readdirSync } from 'node:fs';
import { buildItResult, writeItResult, resolveHome } from '../plugins/reconcile-it/skills/reconcile-it/scripts/reconcile-it.mjs';
const FIELDS = ['schema', 'stage', 'run_id', 'slice_id', 'version', 'head_sha', 'status', 'exit_code', 'verdicts', 'run_verdict', 'next', 'pending_human', 'artifacts', 'resume', 'tokens'];
const results = (w) => readdirSync(join(w.home, 'results')).filter((f) => /^reconcile-.+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(w.home, 'results', f), 'utf8')));

test('it-result/1: plan writes needs_human with all fields and no temp files', () => {
  const w = world();
  w.run('scan');
  assert.ok(!existsSync(join(w.home, 'results')), 'scan writes no result');
  assert.equal(w.run('plan').status, 0);
  const [r] = results(w);
  assert.deepEqual(Object.keys(r), FIELDS);
  assert.equal(r.schema, 'it-result/1');
  assert.equal(r.stage, 'reconcile');
  assert.equal(r.status, 'needs_human');
  assert.equal(r.exit_code, 2);
  assert.ok(r.pending_human.length === 1 && r.verdicts.length > 0);
  assert.match(r.head_sha, /^[0-9a-f]{40}$/);
  assert.ok(readdirSync(join(w.home, 'results')).every((f) => !f.includes('.tmp-')));
  assert.equal(w.state().phase, 'await_approval', 'result write never touches the state contract');
});

test('it-result/1: apply --approved writes ok result with verdicts', () => {
  const w = world();
  w.run('scan'); w.run('plan'); w.run('approve');
  assert.equal(w.run('apply', '--approved').status, 0);
  const done = results(w).find((r) => r.status === 'ok');
  assert.ok(done);
  assert.equal(done.exit_code, 0);
  assert.equal(done.next, 'plan-waves');
  assert.ok(['VERIFIED', 'IMPLEMENTED-NOT-VERIFIED', 'BLOCKED'].includes(done.verdicts[0].verdict));
  assert.ok(done.verdicts.some((v) => v.verdict === 'VERIFIED'));
  assert.ok(['DONE_ALL_VERIFIED', 'DONE_WITH_RESIDUALS'].includes(done.run_verdict));
});

test('it-result/1: refused apply writes blocked/3 while the CLI still exits 2', () => {
  const w = world();
  w.run('scan'); w.run('plan');
  assert.equal(w.run('apply', '--approved').status, 2);
  const blocked = results(w).find((r) => r.status === 'blocked');
  assert.ok(blocked);
  assert.equal(blocked.exit_code, 3);
  assert.equal(blocked.run_verdict, 'BLOCKED');
  assert.match(blocked.pending_human[0], /refused/);
});

test('it-result/1: pure builders map statuses and write atomically', () => {
  const failed = buildItResult({ phase: 'apply', state: { phase: 'done' }, results: [{ ref: 'a', outcome: 'error', reason: 'boom' }] }, { runId: 'r1' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exit_code, 1);
  assert.equal(failed.run_verdict, 'BLOCKED');
  assert.equal(failed.verdicts[0].verdict, 'BLOCKED');
  const resid = buildItResult({ phase: 'apply', state: { phase: 'done' }, results: [{ ref: 'a', outcome: 'deleted' }, { ref: 'b', outcome: 'kept', planned: 'review' }] }, { runId: 'r2' });
  assert.equal(resid.run_verdict, 'DONE_WITH_RESIDUALS');
  const home = mkdtempSync(join(tmpdir(), 'rec-res-'));
  const file = writeItResult(resid, home);
  assert.equal(file, join(home, 'results', 'reconcile-r2.json'));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), resid);
  assert.deepEqual(readdirSync(join(home, 'results')), ['reconcile-r2.json']);
});

test('it-result/1: DO_IT_HOME resolution; --result writes without DO_IT_HOME in a main checkout', () => {
  const w = world();
  assert.equal(resolveHome(w.repo), join(realpathSync(w.repo), '.do-it'));
  const env = { ...process.env, CLAUDE_PROJECT_DIR: w.root }; delete env.DO_IT_HOME;
  w.run('scan');
  const wt = join(w.root, 'wt-clean');
  const r = spawnSync('node', [CLI, 'scan', '--repo', w.repo], { cwd: wt, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(realpathSync(w.repo), '.do-it', 'reconcile', 'state.json')), 'linked worktree resolves to main checkout .do-it');
  const p = spawnSync('node', [CLI, 'plan', '--result'], { cwd: wt, encoding: 'utf8', env });
  assert.equal(p.status, 0, p.stderr);
  assert.ok(readdirSync(join(realpathSync(w.repo), '.do-it', 'results')).some((f) => f.startsWith('reconcile-')));
});

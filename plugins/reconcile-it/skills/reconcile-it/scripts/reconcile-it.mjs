#!/usr/bin/env node
// reconcile-it: scan -> plan -> approve -> apply --approved. Dependency-free.
// Exit codes: 0 ok, 1 error, 2 gate refused (nothing changed).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';

export const PHASES = ['scan', 'plan', 'await_approval', 'apply', 'done'];
export const ACTIONS = ['delete-landed', 'archive-superseded', 'keep-in-flight', 'rescue-wip', 'review'];
const RECENT_DAYS = 14;

function git(repo, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} failed in ${repo}: ${String(e.stderr || e.message).trim()}`);
  }
}
const ok = (repo, args) => git(repo, args, { allowFail: true }) !== null;

export function resolveHome(cwd = process.cwd()) {
  if (process.env.DO_IT_HOME) return resolve(process.env.DO_IT_HOME);
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true });
  if (common) return join(dirname(common), '.do-it');
  return join(cwd, '.do-it');
}
export const statePath = (cwd) => join(resolveHome(cwd), 'reconcile', 'state.json');

// ---------- workspace boundary ----------
// Every path reconcile-it reads from or acts on must sit inside one boundary root.
// Containment is by path segment after realpath, so symlinks, `..` and prefix-siblings
// (/ws/app vs /ws/app2) cannot escape.

// realpath that tolerates a missing tail (a pruned worktree): resolve the nearest
// existing ancestor, then re-append the rest.
export function realpathLoose(p) {
  let cur = resolve(p);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  let real;
  try { real = realpathSync(cur); } catch { real = cur; }
  return tail.length ? join(real, ...tail) : real;
}

export function isInside(root, p) {
  if (typeof root !== 'string' || typeof p !== 'string' || !root || !p) return false;
  const rel = relative(realpathLoose(root), realpathLoose(p));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

// The repository's main checkout (worktrees and subdirectories normalise to it), or null.
export function mainCheckout(dir) {
  const common = git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true });
  if (!common) return null;
  if (basename(common) === '.git') return realpathLoose(dirname(common));
  const top = git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  return realpathLoose(top || common);
}

// Boundary root: --workspace, else CLAUDE_PROJECT_DIR, else the main checkout of the
// cwd's repo, else (cwd is not in a repo, e.g. a multi-repo workspace root) cwd itself.
export function resolveWorkspace({ workspace = null, cwd = process.cwd(), env = process.env } = {}) {
  const pick = (dir, source) => {
    if (!isDir(dir)) throw Object.assign(new Error(`workspace ${dir} (from ${source}) is not a directory`), { gate: true });
    return { root: realpathSync(dir), source };
  };
  if (workspace) return pick(resolve(cwd, workspace), '--workspace');
  if (env.CLAUDE_PROJECT_DIR) return pick(resolve(env.CLAUDE_PROJECT_DIR), 'CLAUDE_PROJECT_DIR');
  const main = mainCheckout(cwd);
  if (main) return { root: main, source: 'git' };
  return pick(cwd, 'cwd');
}

const SKIP_DIRS = new Set(['node_modules']);

// An implicit boundary is unconfirmed when nothing says where the workspace is: cwd is
// not a repo and CLAUDE_PROJECT_DIR is unset (the session may have started ABOVE the
// workspace, e.g. a folder holding several workspaces), or it is the home dir or `/`.
// scan then refuses and lists what it would have scanned; the user picks --workspace.
export function unconfirmedBoundary(ws) {
  if (ws.source === '--workspace') return null;
  if (ws.source === 'cwd') return 'the current folder is not a git repo and CLAUDE_PROJECT_DIR is unset, so the workspace may be a sub-folder of it';
  return null;
}

const hasGitDir = (d) => { try { return statSync(join(d, '.git')).isDirectory(); } catch { return false; } };
const subdirs = (d) => { try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => join(d, e.name)); } catch { return []; } };

// Why a boundary root is too wide to be one workspace, or null (same rule as do-it's
// scripts/reconcile.mjs): the filesystem root; the home directory or an ancestor of it;
// or a folder holding several workspaces (two or more child dirs, other than
// node_modules, that are not repos themselves but contain repos), unless the root is
// itself a git repo. Applies to every source, --workspace included;
// only --allow-wide, after the user confirms, gets past it.
export function wideRootReason(root, home = homedir()) {
  const r = realpathLoose(root);
  if (dirname(r) === r) return `the boundary ${r} is the filesystem root`;
  if (home && isInside(r, home)) return `the boundary ${r} is the home directory or one of its ancestors`;
  // A root that is itself a git repo is one workspace, however it groups nested repos
  // (services/, libs/). Folders of workspaces are never repos.
  if (existsSync(join(r, '.git'))) return null;
  const nested = subdirs(r).filter((d) => !SKIP_DIRS.has(basename(d)) && !hasGitDir(d) && subdirs(d).some(hasGitDir));
  if (nested.length >= 2) return `the boundary ${r} holds several workspaces (${nested.map((d) => basename(d)).join(', ')})`;
  return null;
}

// Repos under root only: root, its children and grandchildren. Never walks upward and
// never follows symlinks. Linked worktrees dedupe to their main checkout; a repo whose
// main checkout is outside the root is skipped.
export function discoverRepos(root, depth = 2) {
  const found = new Set();
  const walk = (dir, d) => {
    if (existsSync(join(dir, '.git'))) {
      const main = mainCheckout(dir);
      if (main && isInside(root, main)) found.add(main);
    }
    if (d >= depth) return;
    let ents = [];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      walk(join(dir, e.name), d + 1);
    }
  };
  walk(root, 0);
  return [...found].sort();
}

// Why a row is out of bounds, or null if it is inside. Recomputed from paths every time;
// a stored `foreign` flag is never trusted in either direction.
export function outOfBounds(root, row) {
  if (!root) return 'no workspace_root recorded';
  if (!isInside(root, row.repo)) return `repo ${row.repo} is outside workspace ${root}`;
  if (row.kind === 'worktree' && !isInside(root, row.ref)) return `worktree ${row.ref} is outside workspace ${root}`;
  return null;
}

export function checkState(state) {
  const errs = [];
  if (!state || typeof state !== 'object') return ['state: not an object'];
  for (const k of ['phase', 'inventory', 'dispositions', 'approved_at']) if (!(k in state)) errs.push(`state: missing ${k}`);
  if (errs.length) return errs;
  if (!PHASES.includes(state.phase)) errs.push(`phase: invalid ${state.phase}`);
  if (!Array.isArray(state.inventory)) errs.push('inventory: not an array');
  if (!Array.isArray(state.dispositions)) errs.push('dispositions: not an array');
  else state.dispositions.forEach((d, i) => {
    if (!d || typeof d.ref !== 'string' || !d.ref) errs.push(`dispositions[${i}].ref: required string`);
    if (!d || !ACTIONS.includes(d.action)) errs.push(`dispositions[${i}].action: invalid`);
  });
  if (state.approved_at !== null && typeof state.approved_at !== 'string') errs.push('approved_at: string or null');
  if (['apply', 'done'].includes(state.phase) && !state.approved_at) errs.push('phase: apply requires approved_at (fail closed)');
  return errs;
}

function readState(path) {
  if (!existsSync(path)) throw new Error(`no state file at ${path}; run scan first`);
  const state = JSON.parse(readFileSync(path, 'utf8'));
  return state;
}
function writeState(path, state) {
  const errs = checkState(state);
  if (errs.length) throw new Error(`refusing to write invalid state: ${errs.join('; ')}`);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, path);
}

function defaultBranch(repo) {
  const head = git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { allowFail: true });
  if (head) return head.replace(/^origin\//, '');
  for (const b of ['main', 'master']) if (ok(repo, ['rev-parse', '-q', '--verify', `refs/heads/${b}`])) return b;
  return git(repo, ['branch', '--show-current']);
}
const baseRef = (repo, def) => (ok(repo, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${def}`]) ? `origin/${def}` : def);

// Squash merges make patch-ids lie, so landed = ancestor or cherry-clean; superseded = every touched file identical on base.
function landState(repo, base, ref) {
  if (ok(repo, ['merge-base', '--is-ancestor', ref, base])) return { landed: true, superseded: false, news: 0, evidence: `ancestor of ${base}` };
  const cherry = git(repo, ['cherry', base, ref], { allowFail: true }) || '';
  const news = cherry.split('\n').filter((l) => l.startsWith('+')).length;
  if (news === 0) return { landed: true, superseded: false, news, evidence: `cherry=0 vs ${base}` };
  const mb = git(repo, ['merge-base', base, ref], { allowFail: true });
  const files = mb ? git(repo, ['diff', '--name-only', `${mb}..${ref}`]).split('\n').filter(Boolean) : [];
  if (files.length && ok(repo, ['diff', '--quiet', base, ref, '--', ...files])) {
    return { landed: false, superseded: true, news, evidence: `${files.length} touched file(s) identical on ${base}` };
  }
  return { landed: false, superseded: false, news, evidence: `${news} unique patch(es) not on ${base}` };
}
const ageDays = (repo, ref) => {
  const t = Number(git(repo, ['log', '-1', '--format=%ct', ref], { allowFail: true }) || 0);
  return (Date.now() / 1000 - t) / 86400;
};
const dirtyCount = (wt) => (git(wt, ['status', '--porcelain'], { allowFail: true }) || '').split('\n').filter(Boolean).length;

export function scan(repos, root) {
  const inventory = [];
  for (const repo of repos) {
    const def = defaultBranch(repo);
    const cur = git(repo, ['branch', '--show-current'], { allowFail: true });
    const wts = git(repo, ['worktree', 'list', '--porcelain']).split('\n\n').map((blk) => {
      const o = {};
      for (const l of blk.split('\n')) { const [k, ...v] = l.split(' '); o[k] = v.join(' '); }
      return o;
    }).filter((o) => o.worktree);
    const wtByBranch = new Map(wts.slice(1).filter((w) => w.branch).map((w) => [w.branch.replace('refs/heads/', ''), w.worktree]));
    const locals = git(repo, ['for-each-ref', 'refs/heads', '--format=%(refname:short)']).split('\n').filter(Boolean);
    for (const b of locals) {
      if (b === def) continue;
      inventory.push({ ref: b, kind: 'branch', repo, default_branch: def, has_remote: ok(repo, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${b}`]), checked_out: b === cur, worktree: wtByBranch.get(b) || null });
    }
    const remotes = git(repo, ['for-each-ref', 'refs/remotes/origin', '--format=%(refname:short)'], { allowFail: true }) || '';
    for (const r of remotes.split('\n').filter(Boolean)) {
      const b = r.replace(/^origin\//, '');
      if (b === 'HEAD' || b === 'origin' || b === def || locals.includes(b)) continue;
      inventory.push({ ref: b, kind: 'remote-branch', repo, default_branch: def });
    }
    for (const w of wts.slice(1)) {
      const branch = w.branch ? w.branch.replace('refs/heads/', '') : null;
      if (!isInside(root, w.worktree)) {
        // Record only path and reason; never run git inside a foreign path.
        inventory.push({ ref: w.worktree, kind: 'worktree', repo, default_branch: def, branch, detached: !w.branch, foreign: true, foreign_reason: `worktree ${w.worktree} is outside workspace ${root}` });
        continue;
      }
      inventory.push({ ref: w.worktree, kind: 'worktree', repo, default_branch: def, branch, dirty: dirtyCount(w.worktree), detached: !w.branch });
    }
  }
  return inventory;
}

// Classify one inventory row against live repo state. Used by plan and again at apply time.
export function classify(row) {
  const { repo, kind } = row;
  const base = baseRef(repo, row.default_branch);
  if (kind === 'worktree') {
    if (!existsSync(row.ref)) return { action: 'review', evidence: 'worktree path missing (prunable)' };
    const dirty = dirtyCount(row.ref);
    if (dirty) return { action: 'rescue-wip', evidence: `${dirty} uncommitted file(s) in worktree` };
    if (row.detached || !row.branch) return { action: 'review', evidence: 'clean detached worktree' };
    const ls = landState(repo, base, row.branch);
    if (ls.landed) return { action: 'delete-landed', evidence: `clean worktree; branch ${ls.evidence}` };
    return { action: 'keep-in-flight', evidence: `clean worktree; ${ls.evidence}` };
  }
  const ref = kind === 'remote-branch' ? `origin/${row.ref}` : row.ref;
  if (!ok(repo, ['rev-parse', '-q', '--verify', ref])) return { action: 'review', evidence: `ref ${ref} no longer exists` };
  if (kind === 'branch' && (row.checked_out || row.worktree)) {
    return { action: 'keep-in-flight', evidence: row.worktree ? `checked out in worktree ${row.worktree}` : 'checked out in main checkout' };
  }
  const ls = landState(repo, base, ref);
  if (ls.landed) return { action: 'delete-landed', evidence: ls.evidence };
  if (ls.superseded) return { action: 'archive-superseded', evidence: ls.evidence };
  if (kind === 'branch' && !ok(repo, ['rev-parse', '-q', '--verify', `refs/remotes/origin/${row.ref}`])) {
    return { action: 'rescue-wip', evidence: `${ls.news} unpushed commit(s), no remote backup` };
  }
  if (ageDays(repo, ref) <= RECENT_DAYS) return { action: 'keep-in-flight', evidence: `recent activity; ${ls.evidence}` };
  return { action: 'review', evidence: `stale and unproven; ${ls.evidence}` };
}

export function plan(state) {
  const dispositions = state.inventory.map((row) => {
    const why = outOfBounds(state.workspace_root, row);
    if (why) return { ref: row.ref, repo: row.repo, kind: row.kind, action: 'review', foreign: true, evidence: `foreign: ${why}; never actionable` };
    return { ref: row.ref, repo: row.repo, kind: row.kind, ...classify(row) };
  });
  return { ...state, phase: 'await_approval', dispositions, approved_at: null };
}

const slug = (s) => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
const ORDER = { 'rescue-wip': 0, worktree: 1, branch: 2, 'remote-branch': 3 };

export function apply(state) {
  const results = [];
  const rows = state.dispositions.map((d) => ({ d, row: state.inventory.find((r) => r.ref === d.ref && r.repo === d.repo && r.kind === d.kind) }));
  const key = ({ d }) => (d.action === 'rescue-wip' ? 0 : ORDER[d.kind] ?? 9);
  rows.sort((a, b) => key(a) - key(b));
  for (const { d, row } of rows) {
    const rec = { ref: d.ref, repo: d.repo, kind: d.kind, planned: d.action };
    if (!row) { results.push({ ...rec, outcome: 'skipped', reason: 'not in inventory' }); continue; }
    // Boundary first: before keep/review, before re-verify, before any git call.
    const why = outOfBounds(state.workspace_root, row) || outOfBounds(state.workspace_root, d);
    if (why) { results.push({ ...rec, outcome: 'skipped', reason: `foreign: ${why}` }); continue; }
    if (['keep-in-flight', 'review'].includes(d.action)) { results.push({ ...rec, outcome: 'kept' }); continue; }
    let now;
    try { now = classify(row); } catch (e) { results.push({ ...rec, outcome: 'skipped', reason: `re-verify error: ${e.message}` }); continue; }
    const okNow = now.action === d.action || (d.action === 'rescue-wip' && now.action === 'rescue-wip');
    if (!okNow) { results.push({ ...rec, outcome: 'skipped', reason: `re-verify failed: now ${now.action} (${now.evidence})` }); continue; }
    try {
      results.push({ ...rec, ...execute(d, row, state.workspace_root), verified: now.evidence });
    } catch (e) {
      results.push({ ...rec, outcome: 'error', reason: e.message });
    }
  }
  return results;
}

function execute(d, row, root) {
  const { repo } = row;
  // Defence in depth: no mutation (local ref, worktree or `push origin --delete`) outside the boundary.
  const why = outOfBounds(root, row);
  if (why) throw new Error(`refusing to act outside the workspace: ${why}`);
  if (d.action === 'rescue-wip') {
    const src = row.kind === 'worktree' ? git(row.ref, ['rev-parse', 'HEAD']) : row.kind === 'remote-branch' ? `origin/${row.ref}` : row.ref;
    const name = `rescue/${slug(row.kind === 'worktree' ? row.ref.split('/').slice(-2).join('-') : row.ref)}`;
    if (!ok(repo, ['rev-parse', '-q', '--verify', `refs/heads/${name}`])) git(repo, ['branch', name, src]);
    const pushed = ok(repo, ['push', 'origin', `${name}:${name}`]);
    return { outcome: 'rescued', rescue_ref: name, pushed, note: row.kind === 'worktree' ? 'uncommitted files are left in place; commit them manually' : undefined };
  }
  if (d.action === 'archive-superseded') {
    const ref = row.kind === 'remote-branch' ? `origin/${row.ref}` : row.ref;
    const tag = `archive/${slug(row.ref)}`;
    if (!ok(repo, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`])) git(repo, ['tag', tag, ref]);
    if (row.kind === 'branch') git(repo, ['branch', '-D', row.ref]);
    return { outcome: row.kind === 'branch' ? 'archived-and-deleted' : 'archived', archive_tag: tag };
  }
  if (row.kind === 'worktree') { git(repo, ['worktree', 'remove', row.ref]); return { outcome: 'deleted' }; }
  if (row.kind === 'branch') { git(repo, ['branch', '-D', row.ref]); return { outcome: 'deleted' }; }
  git(repo, ['push', 'origin', '--delete', row.ref]);
  return { outcome: 'deleted' };
}

// ---------- it-result/1 ----------
const EXIT = { ok: 0, failed: 1, needs_human: 2, blocked: 3 };
const DONE = new Set(['deleted', 'archived', 'archived-and-deleted', 'rescued']);

export function buildItResult({ phase, state = null, results = [], reason = null }, { runId = randomUUID(), headSha = null } = {}) {
  let status, verdicts = [], pending_human = [], next;
  if (phase === 'plan') {
    status = 'needs_human';
    verdicts = state.dispositions.map((d) => ({ id: d.ref, verdict: 'IMPLEMENTED-NOT-VERIFIED', evidence: `${d.action}: ${d.evidence ?? ''}`.trim() }));
    pending_human = [`approve the reconcile plan (${state.dispositions.length} disposition(s)), then run approve and apply --approved`];
    next = 'approve';
  } else if (phase === 'apply') {
    status = results.some((r) => r.outcome === 'error') ? 'failed' : 'ok';
    verdicts = results.map((r) => ({
      id: r.ref,
      verdict: DONE.has(r.outcome) || (r.outcome === 'kept' && r.planned === 'keep-in-flight') ? 'VERIFIED' : r.outcome === 'kept' ? 'IMPLEMENTED-NOT-VERIFIED' : 'BLOCKED',
      evidence: r.reason ?? r.verified ?? r.outcome,
    }));
    next = status === 'ok' ? 'plan-waves' : 'resolve';
  } else {
    status = 'blocked';
    pending_human = [reason];
    next = 'resolve';
  }
  const run_verdict = status === 'ok'
    ? (verdicts.every((v) => v.verdict === 'VERIFIED') ? 'DONE_ALL_VERIFIED' : 'DONE_WITH_RESIDUALS')
    : 'BLOCKED';
  return {
    schema: 'it-result/1', stage: 'reconcile', run_id: runId, slice_id: null, version: 1, head_sha: headSha,
    status, exit_code: EXIT[status], verdicts, run_verdict, next, pending_human,
    artifacts: [], resume: { phase: state?.phase ?? null }, tokens: null,
  };
}

export function writeItResult(result, home) {
  const dir = join(home, 'results');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `reconcile-${result.run_id}.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n');
  renameSync(tmp, file); // atomic: temp in same dir, then rename. This stage never writes the spine's state.json.
  return file;
}

function parseArgs(argv) {
  const o = { _: [], repo: [], workspace: null, flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo') o.repo.push(resolve(argv[++i]));
    else if (a === '--workspace') o.workspace = argv[++i];
    else if (a.startsWith('--')) o.flags.add(a);
    else o._.push(a);
  }
  return o;
}

export function main(argv, out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n')) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  const json = args.flags.has('--json');
  const wantResult = args.flags.has('--result') || !!process.env.DO_IT_HOME;
  const emit = (info) => {
    if (!wantResult) return;
    try {
      const headSha = git(process.cwd(), ['rev-parse', 'HEAD'], { allowFail: true });
      writeItResult(buildItResult(info, { headSha }), resolveHome(process.cwd()));
    } catch (e) { err(`reconcile-it: could not write it-result/1: ${e.message}`); }
  };
  try {
    if (cmd === 'apply' && !args.flags.has('--approved')) {
      err('reconcile-it: apply requires --approved; nothing was changed.');
      emit({ phase: 'gate', reason: 'apply refused: --approved missing; nothing was changed' });
      return 2;
    }
    if (!['scan', 'plan', 'approve', 'apply'].includes(cmd)) {
      err('usage: reconcile-it <scan [--repo P]...|scan --all|plan|approve|apply --approved> [--workspace DIR] [--allow-wide] [--json] [--result]');
      return 1;
    }
    let ws;
    try { ws = resolveWorkspace({ workspace: args.workspace }); } catch (e) {
      if (!e.gate) throw e;
      err(`reconcile-it: ${e.message}; nothing was changed.`);
      return 2;
    }
    const sp = statePath(process.cwd());
    if (cmd === 'scan') {
      const wide = args.flags.has('--allow-wide') ? null : wideRootReason(ws.root);
      if (wide) {
        const seen = discoverRepos(ws.root);
        const msg = `ROOT_TOO_WIDE: ${wide}. Ask the user which workspace to use, then re-run scan with --workspace <that dir>. ` +
          'Pass --allow-wide only if the user explicitly confirms this wide root. Nothing was changed.\n' +
          `Candidate repos under ${ws.root} (${seen.length}):\n${seen.map((r) => `  - ${r}`).join('\n') || '  (none)'}`;
        if (json) out(JSON.stringify({ outcome: 'ROOT_TOO_WIDE', workspace_root: ws.root, workspace_source: ws.source, reason: wide, message: msg }, null, 2));
        err(`reconcile-it: ${msg}`);
        return 2;
      }
      const unsure = unconfirmedBoundary(ws);
      if (unsure) {
        const seen = discoverRepos(ws.root);
        err(`reconcile-it: refusing to scan: ${unsure}.\n` +
          `Candidate repos under ${ws.root} (${seen.length}):\n${seen.map((r) => `  - ${r}`).join('\n') || '  (none)'}\n` +
          'Ask the user which folder is the workspace, then re-run scan with --workspace <dir>. Nothing was changed.');
        return 2;
      }
      // Validate every repo before scanning anything; a refusal writes nothing.
      let repos;
      if (args.repo.length) {
        if (args.flags.has('--all')) { err('reconcile-it: use either --repo or --all, not both; nothing was changed.'); return 2; }
        repos = [];
        for (const p of args.repo) {
          const real = isDir(p) ? realpathSync(p) : null;
          if (!real || !isInside(ws.root, real)) {
            err(`reconcile-it: --repo ${p} is outside workspace ${ws.root} (from ${ws.source}); refusing to scan. Nothing was changed.`);
            return 2;
          }
          const main = mainCheckout(real);
          if (!main) { err(`reconcile-it: --repo ${p} is not inside a git repository; nothing was changed.`); return 2; }
          // git walks upward and worktrees point at their main checkout: the repo actually touched must be inside too.
          if (!isInside(ws.root, main)) {
            err(`reconcile-it: --repo ${p} belongs to repository ${main}, outside workspace ${ws.root}; refusing to scan. Nothing was changed.`);
            return 2;
          }
          if (!repos.includes(main)) repos.push(main);
        }
      } else {
        const here = mainCheckout(process.cwd());
        if (!args.flags.has('--all') && here) {
          if (!isInside(ws.root, here)) {
            err(`reconcile-it: current repository ${here} is outside workspace ${ws.root} (from ${ws.source}); nothing was changed.`);
            return 2;
          }
          repos = [here];
        } else {
          repos = discoverRepos(ws.root);
          if (!repos.length) { err(`reconcile-it: no git repositories found under workspace ${ws.root}; nothing was changed.`); return 2; }
        }
      }
      const state = { phase: 'scan', workspace_root: ws.root, workspace_source: ws.source, repos, inventory: scan(repos, ws.root), dispositions: [], approved_at: null };
      writeState(sp, state);
      const foreign = state.inventory.filter((r) => r.foreign).length;
      const header = `workspace: ${ws.root} (from ${ws.source})\nrepos (${repos.length}):\n${repos.map((r) => `  - ${r}`).join('\n')}\n`;
      out(json
        ? JSON.stringify({ workspace_root: ws.root, workspace_source: ws.source, repos, inventory: state.inventory }, null, 2)
        : header + state.inventory.map((r) => `${r.kind.padEnd(13)} ${r.ref}  (${r.repo})${r.foreign ? `  [foreign: ${r.foreign_reason}]` : ''}`).join('\n') + `\n${state.inventory.length} row(s)${foreign ? `, ${foreign} foreign (never actionable)` : ''}; state: ${sp}\nConfirm the workspace and repo list with the user before running plan.`);
      return 0;
    }
    const state = readState(sp);
    const errs = checkState(state);
    if (errs.length) { err(`reconcile-it: invalid state: ${errs.join('; ')}`); return 2; }
    // Legacy (pre-1.1.1) state has no workspace_root: its scope cannot be proven, so refuse.
    if (typeof state.workspace_root !== 'string' || !state.workspace_root) {
      err('reconcile-it: state has no workspace_root (written before the workspace boundary); run scan again. Nothing was changed.');
      emit({ phase: 'gate', state, reason: 'state predates the workspace boundary; re-run scan; nothing was changed' });
      return 2;
    }
    // A hand-edited workspace_root cannot widen scope beyond this session's boundary.
    if (!isInside(ws.root, state.workspace_root)) {
      err(`reconcile-it: state workspace_root ${state.workspace_root} is outside the current workspace ${ws.root} (from ${ws.source}); re-run scan, or pass the same --workspace used at scan. Nothing was changed.`);
      emit({ phase: 'gate', state, reason: `state workspace_root outside current workspace ${ws.root}; nothing was changed` });
      return 2;
    }
    if (cmd === 'plan') {
      const next = plan(state);
      writeState(sp, next);
      emit({ phase: 'plan', state: next });
      out(json ? JSON.stringify(next.dispositions, null, 2) : next.dispositions.map((d) => `${d.action.padEnd(19)} ${d.kind.padEnd(13)} ${d.ref}  -- ${d.evidence}`).join('\n') + `\nawaiting approval; run approve, then apply --approved`);
      return 0;
    }
    if (cmd === 'approve') {
      if (state.phase !== 'await_approval') { err(`reconcile-it: cannot approve from phase ${state.phase}; run plan first`); return 2; }
      writeState(sp, { ...state, approved_at: new Date().toISOString() });
      out('approved; run apply --approved');
      return 0;
    }
    // apply --approved
    if (state.phase !== 'await_approval' || !state.approved_at) {
      err(`reconcile-it: apply needs phase await_approval with approved_at set (phase=${state.phase}, approved_at=${state.approved_at}); nothing was changed.`);
      emit({ phase: 'gate', state, reason: `apply refused: needs phase await_approval with approved_at set (phase=${state.phase}); nothing was changed` });
      return 2;
    }
    const results = apply({ ...state, phase: 'apply' });
    writeState(sp, { ...state, phase: 'done', results });
    emit({ phase: 'apply', state: { ...state, phase: 'done' }, results });
    out(json ? JSON.stringify(results, null, 2) : results.map((r) => `${r.outcome.padEnd(20)} ${r.kind.padEnd(13)} ${r.ref}${r.reason ? '  -- ' + r.reason : ''}`).join('\n'));
    return results.some((r) => r.outcome === 'error') ? 1 : 0;
  } catch (e) {
    err(`reconcile-it: ${e.message}`);
    return 1;
  }
}

import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));

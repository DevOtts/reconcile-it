#!/usr/bin/env node
// reconcile-it: scan -> plan -> approve -> apply --approved. Dependency-free.
// Exit codes: 0 ok, 1 error, 2 gate refused (nothing changed).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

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

export function scan(repos) {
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
      inventory.push({ ref: w.worktree, kind: 'worktree', repo, default_branch: def, branch: w.branch ? w.branch.replace('refs/heads/', '') : null, dirty: dirtyCount(w.worktree), detached: !w.branch });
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
  const dispositions = state.inventory.map((row) => ({ ref: row.ref, repo: row.repo, kind: row.kind, ...classify(row) }));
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
    if (['keep-in-flight', 'review'].includes(d.action)) { results.push({ ...rec, outcome: 'kept' }); continue; }
    let now;
    try { now = classify(row); } catch (e) { results.push({ ...rec, outcome: 'skipped', reason: `re-verify error: ${e.message}` }); continue; }
    const okNow = now.action === d.action || (d.action === 'rescue-wip' && now.action === 'rescue-wip');
    if (!okNow) { results.push({ ...rec, outcome: 'skipped', reason: `re-verify failed: now ${now.action} (${now.evidence})` }); continue; }
    try {
      results.push({ ...rec, ...execute(d, row), verified: now.evidence });
    } catch (e) {
      results.push({ ...rec, outcome: 'error', reason: e.message });
    }
  }
  return results;
}

function execute(d, row) {
  const { repo } = row;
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
  const o = { _: [], repo: [], flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo') o.repo.push(resolve(argv[++i]));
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
      err('usage: reconcile-it <scan [--repo P]...|plan|approve|apply --approved> [--json] [--result]');
      return 1;
    }
    const sp = statePath(process.cwd());
    if (cmd === 'scan') {
      const repos = args.repo.length ? args.repo : [git(process.cwd(), ['rev-parse', '--show-toplevel'])];
      const state = { phase: 'scan', inventory: scan(repos), dispositions: [], approved_at: null };
      writeState(sp, state);
      out(json ? JSON.stringify(state.inventory, null, 2) : state.inventory.map((r) => `${r.kind.padEnd(13)} ${r.ref}  (${r.repo})`).join('\n') + `\n${state.inventory.length} row(s); state: ${sp}`);
      return 0;
    }
    const state = readState(sp);
    const errs = checkState(state);
    if (errs.length) { err(`reconcile-it: invalid state: ${errs.join('; ')}`); return 2; }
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

---
name: reconcile-it
description: >-
  Take stock of a workspace that has drifted into a pile of local branches, remote
  branches and worktrees, then close it out safely. Backed by the persisted CLI
  `scripts/reconcile-it.mjs` (inside this skill folder) with three stages: scan (read-only inventory), plan
  (dispositions: delete-landed, archive-superseded, keep-in-flight, rescue-wip,
  review) and apply --approved (executes, re-verifying each target at execution time;
  without --approved it exits 2 and deletes nothing). Use when the user says
  "/reconcile-it", "reconcile the repos", "which branches can I delete", "clean up
  stray branches/worktrees", or "what's the status of all my branches".
author: DevOtts
author_url: https://github.com/DevOtts
---

# /reconcile-it

Inventory, recommend, gate, execute. State persists in `.do-it/reconcile/state.json`
(root from `DO_IT_HOME`, else the main checkout's `.do-it`), so the stages can run in
separate invocations.

## Scope

The workspace is the boundary root, and nothing outside it is ever inventoried, planned
or touched. The CLI resolves it, in order: `--workspace <dir>`; else `CLAUDE_PROJECT_DIR`;
else the main checkout of the current directory's repo; else (the current directory is
not in a repo, e.g. a folder holding several repos) the current directory. It is stored
in the state file as `workspace_root`.

- `ROOT_TOO_WIDE`: if the boundary root is the filesystem root, the home directory or
  an ancestor of it, or a folder holding several workspaces (two or more child folders
  that are not repos but contain repos, e.g. `~/Workspace` holding `wsA/` and `wsB/`;
  this last rule is skipped when the root is itself a git repo, and `node_modules`
  never counts), `scan` refuses with exit 2, writes nothing and lists the candidate repos. This applies
  even when the root came from `CLAUDE_PROJECT_DIR` or `--workspace`. Ask the user which
  workspace to use and re-run `scan --workspace <that dir>`. Pass `--allow-wide` only
  after the user explicitly confirms they want the whole wide root.
- If nothing says where the workspace is (the current folder is not a repo and
  `CLAUDE_PROJECT_DIR` is unset), `scan` also refuses with exit 2 and lists the
  candidate repos. Show that list to the user, ask which folder is the workspace, and
  re-run `scan --workspace <dir>`. Never pick one yourself.

- Never pass a `--repo` from outside the workspace, not even a sibling workspace next to
  it. The CLI refuses with exit 2 and writes nothing; symlinks and `..` do not get around it.
- Never widen the scope on your own. Only after the user explicitly says yes, run a fresh
  `scan` with an explicit `--workspace <dir>`, and pass the same `--workspace` to `plan`,
  `approve` and `apply`.
- A worktree that lives outside the workspace (or any row whose path is outside it) is a
  `foreign` row: shown with its reason, disposition fixed to `review`, never actionable.
  `plan` and `apply` recompute this from the paths, so editing the state file cannot
  change it.
- A state file written before 1.1.1 has no `workspace_root`; `plan`, `approve` and
  `apply` refuse it with exit 2. Run `scan` again.

## Flow

1. `node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs scan [--repo <path> ...]`
   Read-only. Records every local branch, remote branch and worktree. With no `--repo`
   it scans the current repo, or, from a folder holding several repos (or with `--all`),
   every repo under the workspace root (root, children, grandchildren; skips dot-dirs,
   `node_modules` and symlinks). Phase `scan`. It prints the boundary root and the
   exact list of repos it inventoried (`--json`: `workspace_root`, `workspace_source`,
   `repos`, `inventory`).
2. STOP. Show the user the workspace root and the repo list, and get an explicit
   confirmation that this is the right scope before running `plan`. If it is wrong,
   re-scan with the right `--repo` or `--workspace`; never widen it without a yes.
3. `node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs plan`
   Assigns each row a disposition with cited evidence. Phase `await_approval`,
   `approved_at` null.
4. STOP. Show the user the table (`node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs plan --json` or read the
   state file), grouped by disposition, with evidence. Invite corrections; edit
   `dispositions` in the state file for any the user overrides. Never approve on the
   user's behalf.
5. After the user approves: `node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs approve` (stamps `approved_at`),
   then `node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs apply --approved`.
   Every target is re-verified at execution time; any that no longer verifies is skipped
   with a reason, never deleted.

## Dispositions

| Disposition | Meaning | apply does |
|---|---|---|
| delete-landed | patches already on the default branch | deletes ref (and removes a clean worktree) after re-verify |
| archive-superseded | content shipped another way (squash) | tags `archive/<name>`, deletes the local ref, keeps remotes |
| keep-in-flight | checked out, recent, or owned by a live session | nothing |
| rescue-wip | unpushed commits or a dirty worktree | creates `rescue/<slug>` ref (pushes if origin exists); never deletes |
| review | cannot prove landed or superseded | nothing |

## Laws

- No force-push, no history rewrite, no `git clean`.
- Exit 2 means the gate refused; nothing was changed.
- Nothing outside the workspace root is ever deleted, archived, rescued or pushed.
- A squash merge makes patch-ids lie; the planner confirms by file content, and
  anything unproven is `review`, not a guess.

## Phase 5: plan what is left

After `apply`, the CLI is done; this phase is model-led. Take the rows left as
`keep-in-flight`, `rescue-wip` and `review`, plus any backlog the user names, and group
them into waves: by category, by dependency, and by exclusive-resource contention
(two items that need the same checkout, environment or shared resource never share a
wave). Emit one copy-paste kickoff prompt per wave. Use `/plan-it` and
`/next-session-prompt` for the specs and prompts where they are available. Planning
changes nothing in any repo.

---
_Authored by [DevOtts](https://github.com/DevOtts)._

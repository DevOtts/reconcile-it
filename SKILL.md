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

## Flow

1. `node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs scan --repo <path> [--repo <path> ...]`
   Read-only. Records every local branch, remote branch and worktree. Phase `scan`.
2. `node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs plan`
   Assigns each row a disposition with cited evidence. Phase `await_approval`,
   `approved_at` null.
3. STOP. Show the user the table (`node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs plan --json` or read the
   state file), grouped by disposition, with evidence. Invite corrections; edit
   `dispositions` in the state file for any the user overrides. Never approve on the
   user's behalf.
4. After the user approves: `node ${CLAUDE_PLUGIN_ROOT}/skills/reconcile-it/scripts/reconcile-it.mjs approve` (stamps `approved_at`),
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
- A squash merge makes patch-ids lie; the planner confirms by file content, and
  anything unproven is `review`, not a guess.
- Plan the remaining work into waves with `/plan-it` and `/next-session-prompt` where available.

---
_Authored by [DevOtts](https://github.com/DevOtts)._

<div align="center">

<h1>/reconcile-it</h1>

<h3>
  <strong>Take stock of a drifted workspace. Close it out safely.</strong>
</h3>

<p>
  Branches, remote branches and worktrees pile up until nobody knows what is landed, what is live and what is lost.<br>
  <strong>reconcile-it inventories all of it, proves each call with evidence, and deletes nothing until you approve.</strong>
</p>

<img src="assets/reconcile-it-flow.svg" alt="reconcile-it flow: inventory, classify with evidence, human approval gate, apply with re-verification and WIP rescue, plan the remaining work into waves" width="100%">

<p>
  <a href="#installation"><img src="https://img.shields.io/badge/Quick%20Start-Install-blue?style=for-the-badge" alt="Quick Start"></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge" alt="License: MIT"></a>
</p>

<p>
  <a href="#installation">Install</a>
  &nbsp;·&nbsp;
  <a href="#why">Why</a>
  &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a>
  &nbsp;·&nbsp;
  <a href="#whats-bundled">What's bundled</a>
  &nbsp;·&nbsp;
  <a href="#cli-reference">CLI reference</a>
  &nbsp;·&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

</div>

## Why

After a burst of feature and bugfix work, a workspace looks like this: dozens of local
branches, remote branches nobody remembers, and worktrees scattered across several
repos. Some are merged. Some were squash-merged, so git itself cannot tell. Some hold the
only copy of unpushed work. The usual answer is a nervous afternoon of `git branch -d`,
or leaving the pile to grow.

Both are costly in your terms: the first risks deleting the one branch that mattered, the
second means you stop trusting your own branch list at all.

reconcile-it replaces guesswork with a ritual. It builds one table of everything, says
what it can prove about each row, and **refuses to touch anything you have not approved**.
A squash merge makes git's patch-ids lie, so the planner confirms by file content, and
anything it cannot prove stays `review` instead of becoming a guess.

## Installation

```bash
# 1. Add the DevOtts marketplace (once, shared with the whole family)
/plugin marketplace add DevOtts/do-it

# 2. Install
/plugin install reconcile-it@devotts
```

Or from this repo's own marketplace:

```bash
/plugin marketplace add DevOtts/reconcile-it
/plugin install reconcile-it@reconcile-it
```

> **Slash menu.** When the do-it conductor plugin is installed and enabled, reconcile-it
> runs as `/do-it:reconcile` and hides its own `/reconcile-it` entry from the slash menu
> so you see one command, not two. Standalone installs are unaffected and keep
> `/reconcile-it`. A SessionStart hook does this on the installed copy only; set
> `IT_COMPANION_MENU=show` or `hide` to override.

Then ask for it:

```
/reconcile-it                          # or /do-it:reconcile when do-it is installed
"which branches can I delete?"
"I have a bunch of worktrees and don't know their status"
```

## How it works

Five phases. State persists in `.do-it/reconcile/state.json`, so the phases can run in
separate sessions.

1. **Inventory.** `scan` records every local branch, remote branch and worktree across
   the repos you name, into one table. Read-only.
2. **Classify.** `plan` gives each row a disposition with the evidence behind it.
3. **Approval gate.** The run stops and shows you the table grouped by disposition. You
   correct what you disagree with. It never approves on your behalf, and the gate is
   fail-closed: `apply` without approval exits 2 and changes nothing.
4. **Apply.** `apply --approved` re-verifies every target at execution time. A target that
   no longer verifies is skipped with a reason, never deleted. Unpushed commits and dirty
   worktrees are rescued to a `rescue/<slug>` ref before anything else happens.
5. **Plan what is left.** The open work and any backlog you name are grouped into
   parallelizable waves by category, dependency and exclusive-resource contention, with a
   copy-paste kickoff prompt per wave. This phase is led by the model (using `/plan-it` and
   `/next-session-prompt` where installed) and changes nothing in any repo.

### Dispositions

| Disposition | Meaning | apply does |
|---|---|---|
| `delete-landed` | patches already on the default branch | deletes the ref (and removes a clean worktree) after re-verify |
| `archive-superseded` | content shipped another way (squash) | tags `archive/<name>`, deletes the local ref, keeps remotes |
| `keep-in-flight` | checked out, recent, or owned by a live session | nothing |
| `rescue-wip` | unpushed commits or a dirty worktree | creates `rescue/<slug>` (pushes if origin exists); never deletes |
| `review` | cannot prove landed or superseded | nothing |

**Laws:** no force-push, no history rewrite, no `git clean`.

## What's bundled

| Piece | Path | Job |
|---|---|---|
| Skill | `plugins/reconcile-it/skills/reconcile-it/SKILL.md` | the five-phase ritual and its laws |
| CLI | `plugins/reconcile-it/skills/reconcile-it/scripts/reconcile-it.mjs` | dependency-free Node: `scan`, `plan`, `approve`, `apply --approved` |
| Menu hook | `plugins/reconcile-it/hooks/` | hides the slash entry when do-it is installed |
| Tests | `tests/` | scratch git repos in the OS temp dir; never touches real repos |

## The family

| Plugin | Job |
|---|---|
| [`prompt-it`](https://github.com/DevOtts/prompt-it) | rough ask to an optimized, context-grounded prompt |
| [`plan-it`](https://github.com/DevOtts/plan-it) | idea to a complete spec set and agile delivery package |
| [`build-it`](https://github.com/DevOtts/build-it) | goal and Definition of Done to delivery |
| [`review-it`](https://github.com/DevOtts/review-it) | contract to verified verdicts |
| [`deploy-it`](https://github.com/DevOtts/deploy-it) | ship it and prove it is live |
| [`conclude-it`](https://github.com/DevOtts/conclude-it) | close the session honestly |
| `reconcile-it` | take stock of branches and worktrees, close out the drift |
| [`do-it`](https://github.com/DevOtts/do-it) | one conductor that runs the whole lifecycle |

## Security

reconcile-it is read-only until you approve. It never force-pushes, rewrites history or
runs `git clean`. `apply` re-verifies each target at execution time and skips anything
that changed since the plan. Its only network use is `git push` to your own `origin`:
a rescue ref when one is needed, and a plain (non-force) `push --delete` for a remote
branch you approved as `delete-landed`. It stores no credentials. Besides git refs, the
only file it writes is `.do-it/reconcile/state.json`.

**Scope guarantee (1.1.1).** reconcile-it never inventories, plans or deletes anything
outside the workspace the session is in. The boundary root is `--workspace <dir>`, else
`CLAUDE_PROJECT_DIR`, else the current repo's main checkout, else the current folder when
it is not a repo (a folder holding several repos). A root that is too wide to be one
workspace is refused with `ROOT_TOO_WIDE` (exit 2, nothing written), whatever its
source: the filesystem root, your home directory or an ancestor of it, or a folder
holding several workspaces (two or more child folders that are not repos but contain
repos, e.g. `~/Workspace` holding `wsA/` and `wsB/`; skipped when the root is itself a git repo, so a repo grouping nested repos under `services/` and `libs/` is fine). The skill then asks you which
workspace to use; `--allow-wide` gets past the check only after you confirm. When nothing
says where the workspace is (not a repo and no `CLAUDE_PROJECT_DIR`), `scan` also
refuses, lists the candidate repos and asks for `--workspace <dir>`. `scan` always prints
the boundary root and the exact repo list, and the skill confirms both with you before
`plan`. Every `--repo` is resolved with
realpath and checked by path segment, so a sibling workspace, a symlink or `..` cannot
get out (`/ws/app2` is not inside `/ws/app`); an out-of-bounds `--repo` exits 2 and
writes nothing. Worktrees that live outside the boundary are recorded as `foreign` rows:
listed with the reason, never actionable. `plan` and `apply` re-check every row against
the recorded `workspace_root`, and refuse a state whose root is wider than the current
workspace, so a hand-edited state file cannot widen the scope. Remote-branch deletion
(`git push origin --delete`) only ever runs for a repo inside the boundary.

## CLI reference

Dependency-free Node (>= 18): `plugins/reconcile-it/skills/reconcile-it/scripts/reconcile-it.mjs`.

| Command | Does |
|---|---|
| `scan [--repo P]... [--json]` | Read-only inventory of local branches, remote-only branches and worktrees. Writes only the state file. Every `--repo` must be inside the workspace boundary (else exit 2). |
| `scan --json` | Prints `{ workspace_root, workspace_source, repos, inventory }` (since 1.1.1; was the bare inventory array). |
| `scan --all` | Same, for every repo under the boundary root (root, children, grandchildren; skips dot-dirs, `node_modules`, symlinks). The default when run from a folder that holds repos but is not one. |
| `plan [--json]` | Assigns each row a disposition with evidence. Phase becomes `await_approval`. |
| `approve` | Stamps `approved_at`. Run it only after the human has read the plan. |
| `apply --approved` | Executes. Re-verifies each target at execution time and skips any that changed. |

`scan --allow-wide` accepts a root that would otherwise be refused as `ROOT_TOO_WIDE`; use it only after the user confirms. Every command accepts `--workspace <dir>` to set the boundary root explicitly (default: `CLAUDE_PROJECT_DIR`, else the current repo's main checkout, else the current folder).

Exit codes: 0 ok, 1 error, 2 gate refused (nothing changed). `apply` without `--approved` exits 2 and deletes nothing.

## State file

`.do-it/reconcile/state.json`, rooted at `DO_IT_HOME` if set, else the main checkout's `.do-it`.

```json
{ "phase": "await_approval", "workspace_root": "/ws", "inventory": [], "dispositions": [], "approved_at": null }
```

`workspace_root` (since 1.1.1) is the boundary the scan was taken in. A state without it
predates the boundary: `plan`, `approve` and `apply` refuse it with exit 2; run `scan` again.

Required keys: `phase`, `inventory`, `dispositions`, `approved_at`. A state with `approved_at` null cannot reach phase `apply`; the CLI refuses to load or write one.

## Tests

`npm test` (node --test). Tests build scratch git repos in the OS temp dir and never touch real repos.

## License

MIT, see [LICENSE](LICENSE).

---
_Authored by [DevOtts](https://github.com/DevOtts)._

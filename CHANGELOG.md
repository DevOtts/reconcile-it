# Changelog

All notable changes to `reconcile-it`.

## [1.1.1] - 2026-12-17

### Fixed
- Safety: reconcile-it could inventory, plan and (after approval) delete branches and worktrees outside the workspace the session was in. `scan --repo` accepted any path, `git worktree list` could return worktrees elsewhere, and `apply` re-verified refs but not location. It now enforces a workspace boundary.

### Added
- Workspace boundary root: `--workspace <dir>`, else `CLAUDE_PROJECT_DIR`, else the main checkout of the current repo, else the current folder when it is not a repo. Recorded as `workspace_root` in the state file.
- `scan` refuses (exit 2, nothing written) any `--repo` whose realpath, or whose repository's main checkout, is not inside the boundary. Containment is by path segment, so symlinks, `..` and prefix-siblings (`/ws/app2` vs `/ws/app`) cannot escape.
- `scan --all`, and the default from a multi-repo folder: discovers repos only under the boundary root (root, children, grandchildren; skips dot-dirs, `node_modules`, symlinks). Never walks upward.
- `foreign` rows: worktrees or rows outside the boundary are listed with a reason, get disposition `review` with `foreign: true`, and are never actionable. No git command runs inside a foreign path.
- `plan` and `apply` recompute the boundary for every row from its paths (a stored `foreign` flag is never trusted), and refuse a state whose `workspace_root` is outside the current workspace. `apply` skips any out-of-bounds row with a reason; remote-branch deletion runs only for repos inside the boundary.
- `tests/boundary.test.mjs`: several workspaces under one parent, home ancestor, `--allow-wide`, sibling workspace, prefix-sibling, symlink escape, foreign worktree, tampered state, `CLAUDE_PROJECT_DIR` default, multi-repo discovery.
- `ROOT_TOO_WIDE`: `scan` refuses (exit 2, nothing written) a boundary root that is the filesystem root, the home directory or an ancestor of it, or a folder holding several workspaces (two or more child folders, other than `node_modules`, that are not repos but contain repos; this rule is skipped when the root is itself a git repo, so an outer repo grouping nested repos under `services/` and `libs/` is one workspace). This applies to every source, including `CLAUDE_PROJECT_DIR` and `--workspace`; the message lists the candidate repos and tells the model to ask the user which workspace to use. `--allow-wide` gets past it after the user confirms. Same rule as do-it's `scripts/reconcile.mjs`.
- `scan` also refuses when the boundary is unconfirmed: the current folder is not a repo and `CLAUDE_PROJECT_DIR` is unset. It lists the candidate repos and asks for `--workspace <dir>`.
- `scan` prints the boundary root and the exact repo list it inventoried; the state file records `workspace_source` and `repos`. SKILL.md has the model show that list and get the user's confirmation before `plan`.
- Incident test: an outer workspace that is itself a git repo with nested service repos and a sibling workspace next to it, run from a nested repo and from the outer root.
- SKILL.md "Scope" section; README Security section states the scope guarantee.

### Changed
- `scan --json` now prints `{ workspace_root, workspace_source, repos, inventory }` instead of the bare inventory array.
- A state file without `workspace_root` (written by 1.1.0 or earlier) is refused by `plan`, `approve` and `apply` with exit 2 and a request to re-run `scan`: its scope cannot be proven.
- Version bumped to 1.1.1 in `package.json`, `.claude-plugin/marketplace.json` and `plugins/reconcile-it/.claude-plugin/plugin.json`.

## [1.1.0] - 2026-12-17

### Added
- Public release. Marketing README (why, install, how it works, family, security), flow diagram `assets/reconcile-it-flow.svg`.
- `menu-visibility` SessionStart hook (plugin and repo-root `hooks/hooks.json`), byte-identical to the family copy: with the do-it conductor installed and enabled, `/reconcile-it` hides itself from the slash menu and is offered as `/do-it:reconcile`; standalone installs keep it. Override with `IT_COMPANION_MENU=show|hide`.
- Menu-visibility tests (`tests/menu-visibility.test.mjs`) run by `npm test`; hygiene tests for hook wiring, SKILL.md attribution and absolute-path leaks.
- `SKILL.md` documents phase 5 (plan what is left into waves with kickoff prompts) and credits DevOtts in frontmatter.
- `package.json` `repository`, `homepage`, `author`.

### Changed
- Version bumped to 1.1.0 in `package.json`, `.claude-plugin/marketplace.json` and `plugins/reconcile-it/.claude-plugin/plugin.json`.

## [1.0.1] - 2026-11-06

### Removed
- Duplicate root `scripts/reconcile-it.mjs`. It was byte-identical to `plugins/reconcile-it/skills/reconcile-it/scripts/reconcile-it.mjs`, which is the only copy now (the package `bin`, tests and SKILL.md all point there).

### Changed
- Version bumped to 1.0.1 in `package.json`, `.claude-plugin/marketplace.json` and `plugins/reconcile-it/.claude-plugin/plugin.json`.

## [0.1.0] - 2026-10-14

### Added
- `scripts/reconcile-it.mjs`, a dependency-free Node CLI with `scan`, `plan`, `approve` and `apply --approved`.
- Persisted state file `.do-it/reconcile/state.json` (`phase`, `inventory`, `dispositions`, `approved_at`), root resolved via `DO_IT_HOME`.
- Fail-closed gate: `apply` without `--approved`, or with `approved_at` null, exits 2 and changes nothing.
- Execution-time re-verification of every target before it is touched.
- Sibling layout: root marketplace, plugins/reconcile-it/ plugin, root SKILL.md. Plugin manifest, `/reconcile-it` skill, node --test suite on scratch git repos.

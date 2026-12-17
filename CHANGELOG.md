# Changelog

All notable changes to `reconcile-it`.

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

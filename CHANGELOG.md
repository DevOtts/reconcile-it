# Changelog

All notable changes to `reconcile-it`.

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

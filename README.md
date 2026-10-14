# reconcile-it

Take stock of a workspace that has drifted into a pile of branches, remote branches and worktrees, and close it out safely. Part of the DevOtts `*-it` family.

## Install

```
/plugin marketplace add DevOtts/reconcile-it
/plugin install reconcile-it@reconcile-it
```

## CLI

Dependency-free Node (>= 18): `plugins/reconcile-it/skills/reconcile-it/scripts/reconcile-it.mjs`.

| Command | Does |
|---|---|
| `scan [--repo P]... [--json]` | Read-only inventory of local branches, remote-only branches and worktrees. Writes only the state file. |
| `plan [--json]` | Assigns each row a disposition with evidence. Phase becomes `await_approval`. |
| `approve` | Stamps `approved_at`. Run it only after the human has read the plan. |
| `apply --approved` | Executes. Re-verifies each target at execution time and skips any that changed. |

Exit codes: 0 ok, 1 error, 2 gate refused (nothing changed). `apply` without `--approved` exits 2 and deletes nothing.

## Dispositions

`delete-landed`, `archive-superseded`, `keep-in-flight`, `rescue-wip`, `review`. See `skills/reconcile-it/SKILL.md` for what `apply` does for each. Nothing is force-pushed, rewritten or cleaned; unproven rows stay `review`.

## State file

`.do-it/reconcile/state.json`, rooted at `DO_IT_HOME` if set, else the main checkout's `.do-it`.

```json
{ "phase": "await_approval", "inventory": [], "dispositions": [], "approved_at": null }
```

Required keys: `phase`, `inventory`, `dispositions`, `approved_at`. A state with `approved_at` null cannot reach phase `apply`; the CLI refuses to load or write one.

## Tests

`npm test` (node --test). Tests build scratch git repos in the OS temp dir and never touch real repos.

---
_Authored by [DevOtts](https://github.com/DevOtts)._

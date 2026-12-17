# reconcile-it

Branch and worktree reconciliation for Claude Code: read-only `scan`, evidence-based `plan`, and an approval-gated `apply --approved` that re-verifies every target at execution time. Part of the DevOtts `*-it` family.

```
/plugin marketplace add DevOtts/do-it
/plugin install reconcile-it@devotts
```

See the [repository README](https://github.com/DevOtts/reconcile-it#readme) for install, usage and the CLI reference. The skill lives in `skills/reconcile-it/SKILL.md`; the CLI is `skills/reconcile-it/scripts/reconcile-it.mjs`. The `hooks/` folder holds the slash-menu visibility hook shared across the family.

---
_Authored by [DevOtts](https://github.com/DevOtts)._

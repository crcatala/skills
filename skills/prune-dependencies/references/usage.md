# Using `prune-dependencies`

Show this guide when the skill is invoked with `help`. Offer `config summary`
for the user's own effective settings.

```text
/prune-dependencies [mode] [scope] [flags] [notes]
/prune-dependencies help          this guide, nothing runs
/prune-dependencies               preview of what would run, then confirm
```

## Modes

| Mode | Flag | What it does |
| --- | --- | --- |
| **audit-only** | `--audit-only` | Read-only Phase A audit across 1 repo or a fleet. Writes `inventory.md`, `report.md`, offline `report.html`, and structured state (`repos/<repoKey>/state.json`). No edits, branches, or GitHub writes. |
| **dry-run** *(default)* | `--dry-run` | Full Phase A + Phase B in ephemeral worktrees (proof + Blind Verifier). Blocks all GitHub pushes and draft PRs. |
| **draft-pr** | `--mode draft-pr` | Full Phase A + Phase B through pushing verified branches and opening draft PRs. **Never merges.** |

## Scope

| Flag | Covers |
| --- | --- |
| *(none, inside a repo)* | **Current repo** via bare-mirror worktree at `origin/<default>` |
| `--here` | Current local checkout as-is (uncommitted changes included) |
| `--repo owner/repo`, `--repos a,b` | Specific repositories |
| `--owner <owner>` | All non-fork, non-archived repos of `<owner>` (respecting `scope.exclude_repos`) |
| `--all` | Same, using `scope.default_owner` from config |

## Monthly two-step fleet flow

1. **Audit your fleet:** `/prune-dependencies --audit-only --owner <owner>`
   Produces a unified shortlist across all repos plus OSV upgrade handoffs and
   ledger re-checks.
2. **Execute selected wins later:** `/prune-dependencies --mode draft-pr --from-audit <auditRunId>`
   Loads shortlisted candidates from the saved audit without re-auditing, lets
   you pick which ones to pursue, and runs Workers → Blind Verifiers → Draft PRs.

## Other flags

- `--worker <spec>`, `--verifier <spec>`: `self` (worker only), `native`, or an
  agent CLI as `harness[:model][@effort]` (e.g. `codex:gpt-6.2-sol@high`).
- `--parallel N`: max concurrent candidates in Phase B (default `3`).
- `--max-candidates N`: research cap per repo in Phase A (default `15`).
- `--ledger-dir PATH`: override `docs/dependency-decisions/`.
- `--set key=value` (repeatable): per-run override without editing `config.json`
  (`node {baseDir}/scripts/cli.ts config keys` lists valid keys).

## Outside a run

- `node {baseDir}/scripts/cli.ts config summary [flags]`: read-only preview.
- `node {baseDir}/scripts/cli.ts monitor [--run <id>] [--once]`: live ANSI TUI for a run.
- `node {baseDir}/scripts/cli.ts monitor --web [--run <id>] [--port <N>]`: localhost (`127.0.0.1`) SSE web dashboard.
- `node {baseDir}/scripts/cli.ts monitor --web --demo [--no-sim]`: preview the fleet dashboard with a synthetic multi-stack fixture (no GitHub/XDG writes).
- `node {baseDir}/scripts/cli.ts monitor --stop`: stop a recorded background web monitor.
- `node {baseDir}/scripts/cli.ts report --run-dir <dir> [--finalize]`: render executive `report.md` and self-contained offline `report.html`.
- `node {baseDir}/scripts/cli.ts spawn --check [--probe]`: verify external CLIs.
- `node {baseDir}/scripts/cli.ts version`: build id to spot stale installs.
- Config: `~/.config/prune-dependencies/config.json` (see `config-schema.md`).
- State: `~/.local/state/prune-dependencies/runs/<runId>/`.

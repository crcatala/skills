# Configuration & State Schema (`prune-dependencies`)

## Paths

- **Global config:** `${XDG_CONFIG_HOME:-~/.config}/prune-dependencies/config.json`
- **Repo-local config (tighten-only):** `<repoRoot>/.prune-dependencies.json`
- **Run state:** `${XDG_STATE_HOME:-~/.local/state}/prune-dependencies/runs/<runId>/`
  - `run.json` — run metadata (mode, scope, agents, skill build id, leftovers, usage, `finishedAt`)
  - `config.json` — immutable snapshot of global config at run start
  - `discovery.json` — resolved repos, busy leases, existing `prune-deps/*` PRs
  - `events.ndjson` — append-only structured run log
  - `report.md`, `report.html` — executive markdown report and self-contained offline HTML report
  - `repos/<repoKey>/state.json`, `inventory.md` — per-repo audit state, shortlisted candidates, OSV upgrades, ledger re-checks
  - `candidates/<candKey>/state.json`, `verifier.json`, `verifier.md`, `worker.log`, `verifier.log`, `proof/` (including `proof/used-surface.md`)
  - `pr/<candKey>.md` — draft PR body (kept outside `proof/` so the verifier stays blind)
- **Mirror & worktree cache:** `${XDG_CACHE_HOME:-~/.cache}/prune-dependencies/`
  - `repos/<owner>/<repo>.git` — full-history bare mirrors (protected by `.lock`)
  - `worktrees/<runId>/` — ephemeral audit, worker, and verify worktrees
  - `preflight-cache.json` — 7-day cache for live harness probes

## Precedence

1. Built-in defaults (`mode: "dry-run"`, `max_parallel: 3`, `max_parallel_repos: 3`,
   `max_candidates: 15`, `max_review_rounds: 2`, `ledger_dir: "docs/dependency-decisions"`,
   `forbid_paths: [".github/workflows/**"]`, `ignore_scripts: true`,
   `agents.roles.worker/verifier: { harness: "native" }`).
2. Global `config.json` (or `<runDir>/config.json` once a run has started).
3. `repos["owner/repo"]` entry in global `config.json`.
4. Repo-local `.prune-dependencies.json` — **tighten-only** (may add to
   `forbid_paths`, lower `max_candidates`/`max_review_rounds`, or enforce
   `ignore_scripts: true`; cannot disable `ignore_scripts` and cannot override
   `ledger_dir`, which controls the `--ledger-only` verifier bypass).
5. Per-run `--set key=value` overrides (recorded in `run.json` alongside
   `init-run` CLI flags `--worker`, `--verifier`, `--parallel`,
   `--max-candidates`, `--ledger-dir`). `--set` blocks loosening
   `policy.ignore_scripts` and rejects `verifier=self`; mode, parallelism, and
   other non-safety keys may be overridden per run.
6. Direct CLI flags (`--audit-only`, `--dry-run`, `--mode`, `--worker`, `--verifier`,
   `--parallel`, `--max-candidates`, `--ledger-dir`).

## Example `config.json`

```json
{
  "scope": {
    "default_owner": "your-github-owner",
    "exclude_repos": ["your-github-owner/archived-experiment"],
    "include_forks": false,
    "include_archived": false
  },
  "orchestration": {
    "mode": "dry-run",
    "max_parallel": 3,
    "max_parallel_repos": 3,
    "max_candidates": 15,
    "max_review_rounds": 2
  },
  "policy": {
    "ledger_dir": "docs/dependency-decisions",
    "forbid_paths": [".github/workflows/**"],
    "ignore_scripts": true
  },
  "agents": {
    "roles": {
      "worker": { "harness": "native" },
      "verifier": { "harness": "codex", "model": "gpt-6.2-sol", "effort": "high" }
    }
  },
  "monitor": {
    "keep_runs": 50,
    "web_port": 0,
    "auto_launch": "none"
  }
}
```

`monitor.auto_launch` accepts `"none"` (default; print commands only) or `"web"`
(auto-start a detached `127.0.0.1` monitor on `init-run`, stopped with
`cli.ts monitor --stop`). Pass `--no-auto-launch` on `init-run` to skip it for a single run.

## Guarded Verifier Isolation

Unlike read-only verifiers, a `prune-dependencies` Blind Verifier runs in its
own detached verify worktree (`workspace verify-prepare`) so it can check out
Commit 1, install the old dependency, and run characterization or differential
tests. `cli.ts spawn --role verifier` enforces three harness-independent guards:

1. **No GitHub write credentials:** strips `GH_TOKEN`/`GITHUB_TOKEN`/registry
   secrets, isolates `GH_CONFIG_DIR` to an empty temp dir, disables global/system
   git config, and sets `GIT_SSH_COMMAND=false` (applied to external workers too,
   since the orchestrator owns all GitHub writes).
2. **Pre/post tamper snapshots:** hashes the **worker's** worktree (`HEAD`,
   tracked/untracked tree, index), git config/hooks/excludes on both git-dir and
   common-dir, and `candidates/<candKey>/proof/`. Any mutation discards the verdict.
3. **Exact SHA & verdict contract:** verifies worker and verify worktrees sit at
   `--head-sha` before launch, clears any stale output file, and requires a unique
   `VERDICT: APPROVE | REQUEST_CHANGES | REJECT` plus an explicit 40-char `HEAD_SHA`
   matching `--head-sha` before persisting `verifier.json`. Native subagent
   verifiers persisted via `emit --verifier-file` enforce the same `VERDICT`/`HEAD_SHA`
   contract and record `isolation: "none"`.

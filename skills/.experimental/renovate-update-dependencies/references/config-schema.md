# Configuration Schema

`renovate-update-dependencies` works with zero configuration using built-in
defaults. Customize it with an optional two-layer JSON config:

1. **Global config**: `$RENOVATE_UPDATE_DEPENDENCIES_CONFIG`, else
   `${XDG_CONFIG_HOME:-~/.config}/renovate-update-dependencies/config.json`
2. **Per-repo overrides**: either under `repos["owner/repo"]` in the global
   config, or in `.renovate-update-dependencies.json` at a repository root.

> **Security precedence**: A repo-local `.renovate-update-dependencies.json` can
> tighten security guardrails (higher `min_action_age_days`,
> `require_verified_action_timestamp: true`, extra `forbid_paths`, extra
> `high_scrutiny_patterns`) and add repo-specific `verify` commands or
> `runtime_constraints`, but it **cannot** disable global safety gates
> (`respect_stability_days`, `verify_pinned_action_age`,
> `require_verified_action_timestamp`, `ignore_scripts`,
> `require_blind_verifier_on_edits`).
>
> The helpers read `.renovate-update-dependencies.json` from the repository
> containing the current directory, and only when that repository is the one
> being acted on (`--repo`). Run them from inside the target checkout for the
> repo-local file to apply.

## Inspect & Validate

```bash
node {baseDir}/scripts/cli.ts config path
node {baseDir}/scripts/cli.ts config show [--repo owner/repo]
node {baseDir}/scripts/cli.ts config validate
```

## Full Example (`config.json`)

```json
{
  "scope": {
    "default_owner": "owner",
    "include_repos": [],
    "exclude_repos": ["archived-*"],
    "prioritize_osv": true
  },
  "orchestration": {
    "mode": "dry-run",
    "max_parallel_repos": 3,
    "max_parallel_per_repo": 1,
    "ci_timeout_minutes": 30,
    "ci_grace_seconds": 20,
    "worker_timeout_minutes": 45,
    "max_ci_retries": 3,
    "max_review_rounds": 2
  },
  "agents": {
    "default_harness": "native",
    "roles": {
      "worker": { "harness": "native" },
      "verifier": { "harness": "native" },
      "triage": { "harness": "native" }
    }
  },
  "policy": {
    "bias": "upgrade",
    "auto_merge_source_migrations": true,
    "require_blind_verifier_on_edits": true,
    "respect_stability_days": true,
    "verify_pinned_action_age": true,
    "require_verified_action_timestamp": false,
    "min_action_age_days": 7,
    "ignore_scripts": true,
    "merge_strategy": "squash",
    "forbid_paths": [".github/workflows/**"],
    "high_scrutiny_patterns": ["stripe*", "*auth*", "*crypto*", "prisma*", "drizzle*"]
  },
  "github": {
    "post_comments": "never",
    "attach_proof": true,
    "hold_label": ""
  },
  "monitor": {
    "auto_launch": "none",
    "web_port": 0,
    "keep_runs": 20
  },
  "repos": {
    "owner/example-app": {
      "merge_strategy": "squash",
      "github": {
        "post_comments": "migrated-and-holds"
      },
      "runtime_constraints": {
        "production_node": "22.x"
      },
      "verify": {
        "commands": ["pnpm test", "pnpm build"],
        "start": "pnpm dev",
        "url": "http://localhost:3000",
        "smoke_flows": ["Load homepage with zero console errors"]
      }
    }
  }
}
```

## Multi-Harness Role Configuration

Each role under `agents.roles` (`worker`, `verifier`, `triage`) accepts:
- `"harness": "native"` — use the host agent's built-in subagent/delegation tool.
- `"harness": "codex" | "claude" | "pi" | "antigravity"` with optional `"model"` and `"effort"` — invoke headlessly via `node {baseDir}/scripts/cli.ts spawn` (also overridable per invocation with `--spec harness[:model[:effort]]`).

Verify configured harness availability before a run:

```bash
node {baseDir}/scripts/cli.ts spawn --check
```

## Environment Variable Overrides

| Variable | Purpose |
| --- | --- |
| `RENOVATE_UPDATE_DEPENDENCIES_CONFIG` | Override global `config.json` path |
| `RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR` | Override XDG state root (runs, `events.ndjson`, `holds.json`) |
| `RENOVATE_UPDATE_DEPENDENCIES_CACHE_DIR` | Override XDG cache root (bare mirrors and ephemeral worktrees) |
| `ANTIGRAVITY_CLI` | Explicit path to standalone Antigravity CLI binary (`agy`) |
| `RENOVATE_UPDATE_DEPENDENCIES_CHECK_TIMEOUT` | Override Antigravity CLI `--check` timeout in seconds (default `60`) |

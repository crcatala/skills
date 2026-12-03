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

Omitting `model` or `effort` uses that CLI's own default, which can change
when the CLI updates; reports then show `cli default`. Pin both when you want
results you can compare across runs.

`model` and `effort` map to Codex `-m` / `model_reasoning_effort`, Claude
`--model` / `--effort`, pi `--model` / `--thinking`, and Antigravity
`--model` / `--effort`. Preflight checks them in two layers:

| Layer | Codex | Claude Code | pi | Antigravity |
| --- | --- | --- | --- | --- |
| **Free** (no inference, every check) | `codex login status`; model and per-model effort against `codex debug models` | `claude auth status` (skipped when an API key/OAuth token env var is set); effort against `low, medium, high, xhigh, max` | model via `pi --list-models` (its fuzzy search); thinking against `off … max` | sign-in via `models` |
| **Live** (one tiny request) | plan entitlement, quota | the model (Claude has no model list), quota | provider auth, quota | model, effort |

Only a definite free-check failure blocks on its own: a missing CLI or a
"signed out" answer. A sign-in check that times out or cannot run is a note,
left to the live probe. A model or effort missing from a CLI's list is a
*suspect*, not a failure, because the lists can be stale or incomplete (custom
Codex providers, pi patterns such as `sonnet`, a newer Claude effort level).
A suspect forces a live probe that ignores the cache, and the probe decides;
an invalid model is rejected before any tokens are spent. The live probe also
fails when Claude Code or pi print that they are ignoring an unknown effort
level (both otherwise fall back to their default silently). The free-check
timeout is `RENOVATE_UPDATE_DEPENDENCIES_CHECK_TIMEOUT` seconds (default 30).

```bash
# Free checks only
node {baseDir}/scripts/cli.ts spawn --check [--role verifier | --spec codex:<model>:high]

# Free checks + a live request (always sent; a pass refreshes the cache below)
node {baseDir}/scripts/cli.ts spawn --check --probe [--role verifier | --spec codex:<model>:high]
```

`init-run` runs both layers for every external role, sharing one check between
roles with identical settings, and refuses to create a run when any fails
(`plan-only` records problems without failing or probing; an unknown harness
name is recorded as a failed role). A passing live probe is cached in
`<cache root>/preflight-probes.json` for 7 days per harness, model, effort,
CLI path, CLI version, and a hashed sign-in fingerprint (Codex login mode,
Claude auth method and org, and which API-key variables are set — hashed, never
stored). Normal runs send no request; changing a setting, updating the CLI, or
signing in differently triggers a new one. A failed probe evicts the cached
pass for the same key. A cached pass does not prove the plan still has quota
today. `--fresh-preflight` ignores the cache; `--skip-preflight` runs only the
free layer and reports suspects as unconfirmed notes instead of probing.
Subscription sign-ins (ChatGPT, claude.ai) spend a little plan quota per probe
rather than API dollars.

**Verifier sandbox.** A Codex verifier runs with `--sandbox read-only`, so it
can read and run commands but not change files. On Linux the sandbox is
bubblewrap, which needs unprivileged user namespaces. Preflight (`init-run`
and `spawn --check`) runs `codex sandbox -- true` for a Codex verifier on every
run, never cached, and fails with `setup needed` when the sandbox cannot start;
without it the verifier could not run any command. To allow it:

- **Ubuntu 24.04+ (or a host with AppArmor's restriction on)**:
  `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`, persisted in
  `/etc/sysctl.d/`. Older Debian kernels use
  `kernel.unprivileged_userns_clone=1` instead.
- **Inside a Docker container**: the host setting above applies (containers
  share the host kernel), and the container must also allow creating
  namespaces. Docker's default seccomp and `docker-default` AppArmor profiles
  block it, so the container needs
  `--security-opt seccomp=unconfined --security-opt apparmor=unconfined` (or
  custom profiles that allow `unshare`/`clone` of a user namespace and
  `mount` inside it). That loosens the container's own isolation: decide
  whether the container is your outer sandbox before changing it.
- Check with `unshare -Ur true` and then `codex sandbox -- true`.

If you can't allow it, use another verifier harness (`claude` or `pi`); those
run without an OS sandbox.

Each run's `run.json` records the resolved `agents` (`harness`, `model`,
`effort`, `cliPath`, `cliVersion`, `preflight` — `live`, `cached` (with
`probedAt`), `offline`, `failed`, or `native` — and for Claude the
`resolvedModels` that actually served the probe). Per-PR `state.json` records
`harness`/`model`/`effort` and `verifierHarness`/`verifierModel`/`verifierEffort`;
`verifier.json` records the Verifier's `harness`, `model`, `effort`, and
`resolvedModels`.

Native roles record the host agent in `agents.<role>.host` (`name`, `version`,
`sessionId`, `sessionFile`, and where `model`/`effort` came from:
`config`, `env`, `session`, or `declared`). Detection is best-effort and never
fails a run:

| Host | Identified by | Model | Effort | Version |
|------|---------------|-------|--------|---------|
| Claude Code | `CLAUDECODE=1` / `AI_AGENT` | latest assistant message in `<CLAUDE_CONFIG_DIR>/projects/*/<CLAUDE_CODE_SESSION_ID>.jsonl` | latest `perTurnEffort` (else `effort`) in the same transcript, else `CLAUDE_EFFORT` | `AI_AGENT` |
| Codex | `CODEX_THREAD_ID` | latest `turn_context` in the rollout under `$CODEX_HOME/sessions` | same | rollout `session_meta.cli_version` |
| pi | `PI_CODING_AGENT` / `AI_AGENT=pi` | `PI_PROVIDER`/`PI_MODEL`, else `PI_SESSION_FILE` | `PI_REASONING_LEVEL`, else session file | — |
| other | `AI_AGENT` | `--host-model` | `--host-effort` | `AI_AGENT` |

`CLAUDE_EFFORT` is fixed when Claude Code starts, so it misses a mid-session
`/effort` change; the transcript records the effort each request was sent
with.

**Running cheaper.** The skill sets no model or effort of its own: native roles
use whatever the session was started with. To spend fewer tokens, start the
session at a lower effort (`claude --effort low`, `/effort low` before invoking
the skill, or the effort picker in your client). Spawned roles take `model` and
`effort` from their role config, for example a `low`-effort Worker spawned
from a `high`-effort host.

A model or effort pinned in the role config wins; `--host-model` /
`--host-effort` on `init-run` fill only what detection missed (shown as
"self-reported" in reports). When the run's worker is native, an `emit` for a
native PR (`--harness native`, or no harness recorded once a worker has
started) without `--model`/`--effort` fills in the run's worker model and
effort, but only where the PR has none yet, so an explicit `--model` from an
earlier emit is kept. A native `--verifier-verdict` likewise inherits the
run's verifier settings. Per-PR labels therefore name the model too; the TUI
and web dashboard headers name the host agent and its version.

A `codex` Verifier (and every probe) runs with `--sandbox read-only`; Codex
workers keep full access so they can edit and run installs. Claude, pi, and
Antigravity have no OS-level sandbox flag and run unsandboxed in every role.
Claude Code does offer tool restrictions (`--disallowedTools`,
`--permission-mode`), which the skill does not yet apply to its Verifier.

### Session stats

Reports end with **6. Agent Usage**: model responses, tool calls, tokens
(uncached input, output, cache read, cache write) and models, read from each
harness's own transcript. Nothing extra is sent to any model.

- **External spawns** (`cli.ts spawn`): after every run that started a
  harness process (passed, failed or timed out), the session the spawn
  recorded is read and summed into the PR's `state.json` `usage.<role>`
  (`spawns`, `measured`, `stats`, `gaps`). Runs that never started (setup
  needed, a `native` role) are not counted.
  Claude reads `<CLAUDE_CONFIG_DIR>/projects/*/<session>.jsonl` and takes cost
  from the `-p` result. Codex reads the thread's rollout. pi reads
  `~/.pi/agent/sessions/*/*_<session>.jsonl`. Antigravity reads
  `brain/<conversation>/.system_generated/logs/transcript_full.jsonl`.
- **Native roles**: `report` reads the host session found by `init-run`
  (`agents.<role>.host.sessionFile`) between the run's start and finish,
  including Claude Code subagents. Native work is counted per run, not per
  PR, and includes anything else done in that session during the run.
  With no native role the host session is not read, and the report says the
  totals exclude the orchestrating agent.
- `report --finalize` stores the totals in `run.json` `usage`. Reports
  before that compute them fresh; reports after it reuse the stored totals,
  so cleaning up transcripts later does not change them.

Formats change between releases, so readers skip lines they don't recognize.
A missing or unreadable transcript is recorded as a gap and never fails a
run. Fallbacks, used when the transcript is missing, unreadable or has no
model responses: the Claude `-p` result JSON (no tool-call count) and
`codex exec --json` events, both marked `partial`; the note carries over
into any total that includes them. A reported cost
(Claude `-p`, pi) is API-equivalent; subscription plans are not billed it.

## Live Monitor & Demo Mode

Watch a real run in the terminal or browser (binds strictly to `127.0.0.1`):

```bash
# Terminal live dashboard (ANSI TUI; add --once for a single frame)
node {baseDir}/scripts/cli.ts monitor [--run <runId>]

# Localhost web dashboard (SSE timeline, live logs, briefs, proof gallery, run switcher)
node {baseDir}/scripts/cli.ts monitor --web [--run <runId>] [--port <p>]

# Stop a detached monitor started via monitor.auto_launch: "web"
node {baseDir}/scripts/cli.ts monitor --stop
```

### Previewing & Iterating on the UI with `--demo`

Use `--demo` to spin up a realistic synthetic multi-repo fleet in an isolated
temporary directory (automatically deleted on exit; never touches real XDG state
or GitHub). The fixture seeds two runs (an active `autonomous` run across 3
repos plus a finished historical `dry-run`), covering every priority badge
(`OSV`, `RUNTIME`, `Major`, `0.x`, `STUCK`, `Group`), every phase (`migrating`,
`ci-wait`, `migrated-merged`, `ready-for-human-merge`, `held`, `merged-clean`,
`failed`, `skipped`, `queued`), a red default branch alert banner, Decision
Briefs (`assessment.md`), research/verifier briefs, live logs, and inline
SVG/PNG/text proof artifacts.

```bash
# Live web UI with simulated SSE phase transitions, timeline events, and log streaming
node {baseDir}/scripts/cli.ts monitor --web --demo

# Static web UI snapshot (best when iterating on dashboard.html CSS/layout so rows stay still)
# Note: monitor reads scripts/assets/dashboard.html on every page load—just refresh the browser
# after editing CSS/JS without restarting the server.
node {baseDir}/scripts/cli.ts monitor --web --demo --no-sim

# Interactive ANSI TUI preview (add --once for a single non-scrolling frame or width checks)
node {baseDir}/scripts/cli.ts monitor --demo [--once]
```

## Environment Variable Overrides

| Variable | Purpose |
| --- | --- |
| `RENOVATE_UPDATE_DEPENDENCIES_CONFIG` | Override global `config.json` path |
| `RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR` | Override XDG state root (runs, `events.ndjson`, `holds.json`) |
| `RENOVATE_UPDATE_DEPENDENCIES_CACHE_DIR` | Override XDG cache root (bare mirrors and ephemeral worktrees) |
| `ANTIGRAVITY_CLI` | Explicit path to standalone Antigravity CLI binary (`agy`) |
| `RENOVATE_UPDATE_DEPENDENCIES_CHECK_TIMEOUT` | Override Antigravity CLI `--check` timeout in seconds (default `60`) |

# Implementation Plan: `renovate-update-dependencies`

> **Status:** Phases 0, 1, 2, and 3 implemented (core primitives, playbooks, security/multi-harness runner, state-backed gates, executive reports, and live TUI/`--web` SSE observability). Phase 4 (dogfooding, hardening & graduation) pending. December 2026
> **Target skill path:** `skills/.experimental/renovate-update-dependencies/`
> **Lifecycle note:** This is a temporary design and implementation plan used to guide initial build-out and dogfooding. Once `renovate-update-dependencies` is implemented, dogfooded, and promoted to `skills/renovate-update-dependencies/`, this document should be removed (or condensed into a permanent ADR under `docs/decisions/`) and subsequent work tracked in GitHub Issues.

---

## 1. Problem & Vision

Shared Renovate presets with `platformAutomerge: true` already handle low-risk minor/patch bumps, GitHub Actions, and monthly lockfile maintenance. What stays open in the queue are the **non-trivial PRs**:

- Major version bumps across ecosystems (npm/pnpm/bun, Bundler/Ruby, Python/uv, Go, Rust, containers)
- `0.x` minor bumps (semver-breaking)
- `typescript` and runtime/toolchain bumps (e.g. grouped Ruby or Node updates)
- OSV vulnerability alert PRs
- Stuck automerge PRs (failing CI or merge conflicts)

`renovate-update-dependencies` is a **manually invoked, portable Agent Skill** (`disable-model-invocation: true`) where a capable orchestrator LLM supervises isolated worker and verifier agents across one repo or a fleet of repos—backed by thin, zero-dependency TypeScript helper scripts for deterministic I/O, safety invariants, and live monitoring.

### Core Philosophy
1. **Intelligence in the skill and models; invariants in thin scripts.** LLMs handle research, refactoring, behavioral proof, and risk judgment. Deterministic scripts handle GitHub GraphQL discovery, isolated worktrees, SHA-pinned CI waiting, secret-scrubbed command execution, safe merging, event logging, and live UI rendering.
2. **Bias toward upgrading, guarded by proof and independent verification.** Agents attempt even high-effort migrations (preserving behavior and fixing/adding tests) and merge once verified and CI-green—never punting solely because a refactor is large, while enforcing hard supply-chain checks and a blind independent verifier on every code/config/test edit.
3. **Rare, high-signal human escalations.** Only hold a PR when a genuine product, infrastructure, security, or verification boundary is crossed, producing a concise executive Decision Brief with concrete options and a recommendation.
4. **Decoupled, harness-independent observability.** An append-only `events.ndjson` + per-PR artifact directory powers an executive `report.md`, a static `report.html`, a live CLI/TUI monitor, and a localhost SSE web dashboard—regardless of which agent harness runs the skill.

---

## 2. Key Decisions & Rationale

| # | Decision | Choice | Rationale |
|---|---|---|---|
| 1 | **Skill name & home** | `renovate-update-dependencies` in `skills/.experimental/renovate-update-dependencies/` | Descriptive name makes slash-command autocomplete unambiguous. Starts in `.experimental/` per `docs/authoring.md` until dogfooded; self-contained with zero cross-skill imports. |
| 2 | **v1 scope** | Renovate PRs only | Keeps discovery, branch-ownership rules, and policy gates crisp. Config and discovery schemas leave room for future sources (`dependabot`, direct sweeps) without a rewrite. |
| 3 | **Default invocation scope** | Single current repo when invoked inside a git repo with no scope args | Safe, fast default for daily use. Fleet-wide runs require explicit flags (`--all`, `--owner <owner>`, `--repos a,b`). |
| 4 | **Unit of work** | Renovate's own PR branches (not a single mega integration branch) | Preserves per-upgrade blast-radius isolation, clean `git revert`, and clear independent review. Tightly coupled peer pairs (e.g. `eslint` + `eslint-plugin-*`) can be coordinated explicitly. |
| 5 | **Concurrency model** | Parallel across repos (default `3`), serialized per repo (`1` mutating worker) | Cross-repo work shares no git/CI state. Intra-repo merges invalidate lockfiles on sibling PRs; serializing mutating work avoids cascading conflicts and wasted CI. (Read-only research prefetch within a repo is optional.) |
| 6 | **Workspace isolation** | Bare-repo mirror cache + ephemeral worktrees in XDG cache | Never touches or dirties the user's local clones. Fast after the initial mirror clone; clean teardown on exit. |
| 7 | **Helper script runtime** | Zero-dependency Node.js 22.18+ native TypeScript (`.ts`) | Zero `npm install` bootstrap delay, matches `skills/.experimental/release-standard`, integrates cleanly with `scripts/test.sh` via `node --test test/*.test.ts`, and provides clean async subprocess/SSE/HTTP primitives. |
| 8 | **Independent Verifier trigger** | Run on **every PR where source, config, or test files are modified** | Because autonomous merging of source migrations is enabled, every non-trivial code edit deserves a blind, fresh-context check (ideally on a different model family/harness) rather than trusting a LOC threshold. |
| 9 | **Blind Verifier design** | Give Verifier diff + upstream breaking-change summary + test/proof outputs—**not** the worker's rationale | Counters DepBench's #1 failure mode (incomplete migrations passing existing tests) and prevents confirmation bias from persuasive worker write-ups. |
| 10 | **GitHub audit trail** | **Local-only by default**; configurable globally and per-repo (`never` \| `holds-only` \| `migrated-and-holds` \| `all`) | Avoids unwanted PR comment noise by default while supporting full PR summaries + `gh pr comment --attach` proof uploads and machine-readable hold markers when opted in. |
| 11 | **Live monitor launch** | **Do not auto-launch by default**; print exact TUI and `--web` commands at run start; configurable (`auto_launch: "none" \| "web"`) | Keeps invocation unobtrusive (especially in headless/SSH sessions) while making live watching a single copy-paste command—or opt-in automatic. |
| 12 | **Portability** | User-invoked (`disable-model-invocation: true`), no Claude-only syntax (`$ARGUMENTS`, `context: fork`, `` !`cmd` ``, `${CLAUDE_*}`), `SKILL.md` < 500 lines | Complies with `docs/authoring.md` and `scripts/validate.sh` so the skill runs cleanly in Claude Code, pi, T3 Code, Codex, and other spec-compliant harnesses. |

### Explicitly Deferred / Out of Scope for v1
- **Non-Renovate sources** (Dependabot PRs, ad-hoc direct dependency sweeps).
- **Per-repo mega integration branches** (`agent-merge-<ts>`).
- **Dedicated OS user isolation** for package installs (keep the public skill portable without root setup; use secret-scrubbed subprocesses + `ignoreScripts: true` + cooldowns, and document optional container hardening).
- **Competing multi-model worker races** (one strong worker + one blind cross-model verifier captures most of the quality gain at a fraction of cost/latency).
- **Autonomous "remove/rewrite dependency" lane** and **auto-committing expiring `renovate.json` hold rules** (workers may mention removing/replacing a tiny abandoned package as an option in a Hold brief, but never rewrite libraries in-house or mutate `renovate.json` unasked).

---

## 3. Architecture Overview

```text
User invokes skill (/renovate-update-dependencies [args])
  │
  ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ SKILL.md + references/ (Orchestrator LLM in current harness)            │
│ • Loads config + parses scope/mode flags                                │
│ • Runs discover → filters cooldown/held/automerge-green → prioritizes   │
│ • Prints monitor commands (TUI & --web) and run directory path          │
│ • Schedules cross-repo concurrency + per-repo serialization             │
│ • Dispatches Worker → Blind Verifier → CI Wait → Safe Merge             │
│ • Synthesizes executive report.md + static report.html                  │
└──────────────────┬──────────────────────────────────┬───────────────────┘
                   │ native subagents OR              │ JSON-in / JSON-out
                   │ `spawn` cross-harness CLI        │ deterministic scripts
                   ▼                                  ▼
┌────────────────────────────────────┐  ┌─────────────────────────────────┐
│ Worker & Blind Verifier Agents     │  │ Thin TypeScript CLI (scripts/)  │
│ • Worker: research → plan →        │  │ • discover.ts  (GraphQL + base) │
│   codemod/migrate → call-site      │  │ • workspace.ts (bare + worktree)│
│   audit → proof → push             │  │ • spawn.ts     (multi-harness)  │
│ • Verifier: blind diff + breaking  │  │ • ci-wait.ts   (SHA-pinned)     │
│   changes + proof audit            │  │ • safe-merge.ts (invariants)    │
│ • Runs in isolated worktree        │  │ • emit.ts      (event/state log)│
└──────────────────┬─────────────────┘  │ • report.ts    (md + html)      │
                   │                    └─────────────────┬───────────────┘
                   └──────────────────┬───────────────────┘
                                      ▼
       ┌─────────────────────────────────────────────────────────────┐
       │ Run State Directory                                         │
       │ ${XDG_STATE_HOME:-~/.local/state}/                          │
       │   renovate-update-dependencies/runs/<YYYYMMDD-HHMMSS>-<id>/ │
       │ • run.json, events.ndjson, report.md, report.html           │
       │ • prs/<owner>__<repo>__<num>/                               │
       │     state.json, research.md, assessment.md, verifier.md,    │
       │     worker.log, proof/*                                     │
       └──────────────────────────────┬──────────────────────────────┘
                                      │ fs.watch + tail
                                      ▼
       ┌─────────────────────────────────────────────────────────────┐
       │ Decoupled Monitor (`scripts/monitor.ts`)                    │
       │ • TUI mode (default): zero-dep ANSI table + live heartbeats │
       │ • Web mode (`--web`): 127.0.0.1 HTTP + SSE live stream,     │
       │   inline proof viewer, log drawer, historical run switcher  │
       └─────────────────────────────────────────────────────────────┘
```

### Skill Directory Layout

```text
skills/.experimental/renovate-update-dependencies/
├── SKILL.md                        # Concise orchestrator instructions (< 500 lines)
├── references/
│   ├── worker-playbook.md          # Research, codemods, call-site audit, migration, proof ladder
│   ├── verifier-playbook.md        # Blind adversarial review rubric & anti-shortcut checklist
│   ├── hold-policy.md              # Explicit Hold vs. Do-Not-Hold boundaries & Decision Brief template
│   ├── supply-chain.md             # Untrusted-input delimiting, cooldowns, ignoreScripts, secret scrubbing
│   └── config-schema.md            # Config file locations, precedence, and full example
├── scripts/
│   ├── cli.ts                      # Unified entrypoint (`node scripts/cli.ts <subcommand> ...`)
│   ├── lib/
│   │   ├── config.ts               # XDG + repo-local config loading & validation
│   │   ├── state.ts                # Run store, events.ndjson writer/reader, lock-protected state & hold index
│   │   ├── github.ts               # gh GraphQL/REST wrappers, paginated rollups, server-verified Action ages
│   │   ├── harnesses.ts            # codex / claude / pi / antigravity headless adapters + readiness check
│   │   ├── security.ts             # Secret scrubbing env helper, untrusted delimiting, verifier parser
│   │   ├── demo-fixture.ts         # Synthetic multi-repo demo state + live simulation for `monitor --demo`
│   │   └── types.ts                # Shared TypeScript interfaces
│   ├── commands/
│   │   ├── discover.ts             # Fleet/single-repo Renovate PR discovery + preflight signals
│   │   ├── workspace.ts            # Bare-repo mirror cache + ephemeral worktree create/rebase/push/cleanup
│   │   ├── spawn.ts                # Launch worker/verifier on configured harness + stream logs
│   │   ├── ci-wait.ts              # Deterministic SHA-pinned CI polling + failing log tails
│   │   ├── safe-merge.ts           # State-backed SHA, verifier, Action-age, CI gates + optional PR comment
│   │   ├── emit.ts                 # Update per-PR state.json, persist verifier verdicts, record holds
│   │   ├── report.ts               # Render executive report.md + self-contained offline report.html
│   │   └── monitor.ts              # Live ANSI TUI + `--web` localhost SSE dashboard
│   └── assets/
│       └── dashboard.html          # Single-file HTML/CSS/JS live & historical viewer (no build step)
└── test/
    ├── cli.test.ts
    ├── config.test.ts
    ├── discover.test.ts
    ├── state.test.ts
    ├── workspace.test.ts
    ├── ci-wait.test.ts
    ├── safe-merge.test.ts
    ├── security.test.ts
    ├── report.test.ts
    ├── harnesses.test.ts
    └── monitor.test.ts
```

---

## 4. Per-PR Lifecycle & Operational Invariants

Every PR moves through persisted phases reflected in `state.json` and `events.ndjson`:

```text
queued → preflight → researching → planning → migrating → proving
       → verifying (blind) → ci-wait
       → merged-clean | migrated-merged | ready-for-human-merge
         | held | skipped | failed
```

### 4.1 Discovery & Preflight (`discover.ts`)
- **Renovate detection**: PR author `renovate[bot]` / `app/renovate` or `renovate/*` head branch.
- **Priority ordering**: OSV vulnerability alerts (`osvVulnerabilityAlerts`) first, then stuck/red/conflicted PRs, then grouped/runtime/TypeScript/major/`0.x` updates.
- **Base-branch CI subtraction**: Fetch the default branch's latest check runs and record any already-failing checks so workers ignore pre-existing baseline failures (while flagging red default branches in the executive report).
- **Early skips**:
  - `skipped:cooldown`: `renovate/stability-days` is pending/failing (unless `--ignore-cooldown` is explicitly passed). Also verify SHA-pinned GitHub Action ages directly (since Renovate's `timestamp-optional` skips cooldown checks for them), combining GitHub server-side timestamps (release `publishedAt`, associated merged PR `mergedAt`, earliest `checkSuite.createdAt`) with `committedDate` via conservative `max` to defeat committer-date backdating (with optional tighten-only `policy.require_verified_action_timestamp: true`).
  - `skipped:already-held`: `(repo, pr, headSha)` is recorded as held in local state (or via PR hold marker comment if GitHub trail is enabled), unless `--recheck` is passed.
  - `skipped:automerge-green`: GitHub platform auto-merge is armed and CI is passing/pending with no conflicts. (Red or conflicted automerge PRs *are* picked up.)
- **Branch-protection inspection**: Detect required external human approvals or mandatory commit signing up front so workers know whether the terminal state will be `ready-for-human-merge` rather than an autonomous merge.

### 4.2 Supply-Chain & Prompt-Injection Guardrails
Applied **before** executing any dependency code:
1. **Untrusted input boundary**: PR bodies, embedded release notes, external changelogs, and issue threads are explicitly wrapped as untrusted data in prompts. Workers must never run shell commands or curl-piped scripts suggested by release notes.
2. **Release-age & anomaly checks**: Honor `renovate/stability-days` and check SHA-pinned Action commit dates; flag suspicious maintainer transfers, retracted versions, unexpected lifecycle script additions, or unexplained obfuscated diffs.
3. **Preserve `ignoreScripts: true`**: Workers run installs with lifecycle scripts disabled by default (matching the fleet preset) and use strict CI-equivalent lockfile installs (no `--legacy-peer-deps` hacks).
4. **Secret scrubbing**: `spawn.ts` and test/install helpers strip `GH_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`, `PYPI_API_TOKEN`, `SSH_AUTH_SOCK`, and similar credentials from dependency-executing subprocesses. Workers have no merge authority—only the orchestrator calling `safe-merge.ts` merges.

### 4.3 Worker Loop (Research → Planning Checkpoint → Migrate → Proof)
1. **Rebase first**: Because pushing a non-Renovate commit stops Renovate from auto-rebasing or automerging that branch, the worker fetches `origin/<default-branch>` and rebases the Renovate branch cleanly *before* making migration edits.
2. **Deep research**: Pull full upstream changelogs, migration guides, and release diffs (never rely only on Renovate's truncated PR body).
3. **Planning checkpoint**: Short structured plan written to `research.md` / `assessment.md`. If the research hits a clear Hold boundary (e.g. out-of-repo infra requirement or product ambiguity), pivot to Hold immediately instead of burning the full wall-time budget.
4. **Track A (Fast-path)**: No breaking surface affects the repo and checks pass → run proportional local verification if needed, wait for CI, merge.
5. **Track B (Full Migration)**:
   - **Run official codemods first** whenever upstream provides one (React, Next.js, ESLint, Vitest, Rails, etc.) before hand-editing.
   - **Exhaustive call-site & reachability audit**: Map every upstream breaking change against every call site and reachability path (compile/bundle/build graph, not naive import `grep`) to prevent incomplete migrations that slip past existing unit tests.
   - **Grouped PR partial breakage**: Identify the specific culprit package in a grouped PR; fix forward if clean, or hold cleanly naming the culprit rather than silently downgrading one package on Renovate's branch.
   - **Runtime-floor check**: Verify `engines`, `.node-version`, `.ruby-version`, `Dockerfile`, CI matrices, and per-repo `runtime_constraints` (e.g. `production_node`).
   - **Tests**: Update and add tests exercising migrated paths. Never delete/skip tests, weaken assertions, or insert `@ts-ignore` / `any` / lint-disable shortcuts just to go green.
6. **Proportional Proof Ladder** (artifacts saved in `prs/<id>/proof/`):
   - **Web / Frontend / UI**: Boot app locally, exercise affected routes/flows with headless browser tooling (using `agent-browser` if installed, or Playwright/available browser CLI), assert zero console/page/5xx errors, capture screenshots.
   - **CLI / TUI**: Build/run representative end-to-end commands; capture output traces (or terminal SVG captures for TUI apps).
   - **Backend / API / Library**: Strict install, build, typecheck, lint, unit + integration tests, and local endpoint/consumer-import smoke checks where runnable.
   - **Infra / Runtime / GH Actions**: Build container/runtime target, run suite on bumped runtime, verify pinned SHAs, rely on live CI.
   - *Graceful degradation*: If local verification cannot boot an external DB or secret-backed service, document exactly what was vs. wasn't locally verified and rely on CI—escalating to Hold only if the unverified surface is high-risk for the changed package.

### 4.4 Independent Blind Verifier (Mandatory on All Code/Config/Test Edits)
Triggered automatically whenever the worker modifies any file beyond Renovate's original commit (source, config, or tests):
- **Fresh context**, ideally routed via config to a different model family/harness than the worker.
- **Inputs (blind)**: Full `git diff`, upstream breaking-change summary, test execution results, and proof artifacts (including viewing captured screenshots). **Excluded**: the worker's narrative rationale.
- **Audit checklist**:
  1. Were all upstream breaking changes addressed across every reachable call site?
  2. Was existing behavior preserved without silent regressions?
  3. Any shortcuts? (deleted/skipped tests, loosened assertions, `@ts-ignore`/`any`, disabled lint rules, altered `.github/workflows/**`, silently downgraded dependencies)
  4. Does the proof genuinely exercise the affected surface?
  5. Any unaddressed runtime-floor or deployment mismatches?
- **Loop**: Verifier outputs `APPROVE` or `CHANGES_REQUESTED` with concrete file/line findings. Up to `max_review_rounds` (default `2`) remediation cycles with the worker; unresolved disagreement escalates to `held`.

### 4.5 CI Wait & Safe Merge (`ci-wait.ts` + `safe-merge.ts`)
- **`ci-wait.ts`**:
  - Enforces a short post-push grace window (e.g. 15–30s) so newly triggered Actions workflows register before checks are evaluated.
  - Polls checks strictly matching the pushed `headSha`.
  - Distinguishes real CI checks from Renovate policy gates (`renovate/stability-days`, `renovate/merge-confidence`) and subtracts known baseline `main` failures.
  - On red CI, returns compact failing check log tails for up to `max_ci_retries` (default `3`) worker fix cycles.
- **`safe-merge.ts`**:
  - Re-verifies remote `headSha === expectedHeadSha` (aborts if Renovate or a human pushed mid-run).
  - Verifies required checks are green and (if source/config/tests were edited) Verifier approved the exact `headSha`.
  - Enforces the 4-rung execution mode ladder:
    - `plan-only` (`--plan-only`): discovery, preflight, and read-only research/classification only; no code edits, pushes, comments, or merges.
    - `dry-run` (`--dry-run`): full local loop (worktree, migration, tests/proof, blind Verifier, local reports); blocks all GitHub writes (no push, no PR comments, no merge).
    - `pr-only` (`--mode pr-only`): pushes verified migration commits and waits for real GitHub CI, then finishes in `ready-for-human-merge` without merging.
    - `autonomous` (`--mode autonomous`): full end-to-end execution through `safe-merge` (still yields `ready-for-human-merge` when branch protection requires external human approval).
  - Default mode is `dry-run` until the Phase 2 worker and verifier playbooks exist; revisit making `autonomous` the default at Dogfooding Checkpoint 2.
  - A run's mode recorded in `run.json` is binding: `safe-merge --run-dir` uses the more restrictive of that mode and its own flags, and every helper rejects unknown flags.
  - Merges using configured strategy (`squash` default, or `merge`/`rebase`/`auto`).
  - If GitHub audit comments are enabled for this repo/outcome, posts concise summary and attaches proof via `gh pr comment --attach` (never committing proof files to git).

### 4.6 Rare "Hold for Human" Bar
- **Do NOT hold for**: large mechanical/structural refactors, 1:1 API renames, test updates for changed internals, resolvable lockfile/peer conflicts, rebase conflicts on Renovate branches.
- **DO hold for**:
  1. Product, UX, or architecture ambiguity (upstream removed a feature with multiple valid replacement paths).
  2. Out-of-repo infrastructure contracts (DB/OS/hosting runtime bump needed outside the repo) or material license change (e.g. MIT → BSL/AGPL).
  3. Supply-chain or security red flags (unaged release, lifecycle script escalation, maintainer/tarball anomaly, unresolved CVE introduced by bump).
  4. Confirmed upstream regression with no clean workaround.
  5. Unverifiable high-blast-radius runtime path (auth, crypto, payments, DB schema/ORM migrations) where tests + smoke checks cannot meaningfully prove equivalence.
  6. Unresolved Verifier objection or CI deadlock after retry/wall-time caps.

Every hold writes a standardized **Decision Brief** (`assessment.md` + top section of `report.md`): what changed, evidence/call sites, exact risk, 2–3 concrete options with effort/trade-offs, and a clear **Recommendation + Rationale**.

---

## 5. Configuration & Harness Routing

Two-layer JSON config (zero-config defaults work out of the box):
1. **Global**: `$RENOVATE_UPDATE_DEPENDENCIES_CONFIG` or `${XDG_CONFIG_HOME:-~/.config}/renovate-update-dependencies/config.json`
2. **Per-repo overrides**: either under `repos["owner/repo"]` in global config or an optional `.renovate-update-dependencies.json` inside a repository (repo-local files can add verify commands, runtime constraints, merge strategy, or stricter hold patterns, but cannot weaken global security gates like `respect_stability_days` or `ignore_scripts`).

```json
{
  "scope": {
    "default_owner": "",
    "include_repos": [],
    "exclude_repos": [],
    "prioritize_osv": true
  },
  "orchestration": {
    "mode": "dry-run",
    "max_parallel_repos": 3,
    "max_parallel_per_repo": 1,
    "ci_timeout_minutes": 30,
    "worker_timeout_minutes": 45,
    "max_ci_retries": 3,
    "max_review_rounds": 2
  },
  "agents": {
    "default_harness": "native",
    "roles": {
      "worker": { "harness": "native" },
      "verifier": { "harness": "claude", "model": "claude-fable-5-2", "effort": "medium" },
      "triage": { "harness": "native" }
    }
  },
  "policy": {
    "bias": "upgrade",
    "auto_merge_source_migrations": true,
    "require_blind_verifier_on_edits": true,
    "respect_stability_days": true,
    "verify_pinned_action_age": true,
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
      "github": { "post_comments": "migrated-and-holds" },
      "runtime_constraints": { "production_node": "22.x" },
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

### Multi-Harness Dispatch Contract (`scripts/lib/harnesses.ts`)
- **`harness: "native"`**: Orchestrator uses its own built-in subagent/delegation tool (Claude Code `Agent`, T3 Code `delegate_task`, Antigravity `invoke_subagent`, etc.).
- **External CLI harnesses (`codex`, `claude`, `pi`, `antigravity`)**: Orchestrator invokes `node scripts/cli.ts spawn --role <role> --worktree <path> --prompt-file <path>` using the `harness:model[:effort]` convention proven in `independent-pr-review`, with `--check` preflight readiness verification and timeout enforcement.

---

## 6. Executive Report & Live Monitor Specification

### Executive `report.md` (Inverted Pyramid — 30-Second Read)
1. **Scoreboard**: Single-line summary (`Merged: 12 (9 clean, 3 migrated) · Ready for Human Merge: 1 · Held: 1 · Skipped: 2 · Failed: 0 · Duration: 18m`).
2. **1. Decisions Needed (Held PRs)** *(always first)*: One scannable card per PR with PR link, `from → to`, exact risk, **Recommended option + rationale**, options A/B, and local `assessment.md` link.
3. **2. Ready for Human Merge** *(branch protection / human review required)*: Verified & CI-green PRs awaiting a 1-click approval/merge.
4. **3. Migrated & Merged**: Table with Repo/PR, dependency, 1-line refactor summary, diff stats, Blind Verifier badge, and proof links/thumbnails.
5. **4. Routine Upgrades (Merged Cleanly)**: Dense one-row-per-PR table.
6. **5. Skipped, Red Base Branches & Failed**: Cooldown remaining, already-held SHAs, repos with red default branches, or failures with log paths.

### Live Monitor (`scripts/commands/monitor.ts`)
- **CLI / TUI** (`node scripts/cli.ts monitor [--run <id>]`):
  - Zero-dependency ANSI live dashboard (works cleanly in `tmux` and over SSH).
  - Top bar: run ID, elapsed time, active concurrency, scoreboard counts.
  - Per-PR table: Repo/PR, Dependency (`from → to`), Priority badge (`OSV`/`Major`/`0.x`), Phase, Harness/Model, CI state, Elapsed, latest heartbeat line.
- **Local Web UI** (`node scripts/cli.ts monitor --web [--port <p>] [--run <id>]`):
  - Binds `127.0.0.1` (ephemeral port by default unless configured).
  - Serves `scripts/assets/dashboard.html` with `GET /api/runs`, `GET /api/runs/:id`, `GET /api/runs/:id/events` (SSE live stream), `GET /api/runs/:id/prs/:prId/log`, and `GET /api/runs/:id/prs/:prId/proof/:file`.
  - Three views over the same run (Board, Stage matrix, Waterfall; switched from a settings menu with a light/dark/system theme), a sticky header with run steps and the run clock, a repo filter, and one PR modal: per-step timing bars derived from `pr.phase` events, decision briefs with options, verifier findings, CI notes, proof gallery and live `worker.log`/`verifier.log` streams. A historical run switcher sits in the header.
- **Demo Fixture Mode** (`node scripts/cli.ts monitor [--web] --demo [--no-sim]`): Seeds an isolated temporary multi-repo fleet with historical runs, briefs, logs, and proofs (plus optional live SSE simulation) for previewing and iterating on TUI/dashboard layout without touching real state or GitHub.
- **Static Archive (`report.html`)**: Generated at run end by `report.ts`: the dashboard page with the run embedded as JSON (state, events, briefs, log tails, proof images as data URIs) and a CSP that allows no network, so any run is browsable offline in the same UI without starting a server.

---

## 7. Phased Implementation Plan

Build and test incrementally inside `skills/.experimental/renovate-update-dependencies/`. Run `scripts/validate.sh` and `scripts/test.sh` at the end of every phase.

### Phase 0 — Skill Scaffold, Config & State Foundation
- Create directory layout under `skills/.experimental/renovate-update-dependencies/`.
- Write initial `SKILL.md` (frontmatter with `disable-model-invocation: true`, compatibility line requiring `node >= 22.18`, `gh`, `git`, standard invocation-text note, `{baseDir}` convention).
- Implement `scripts/cli.ts`, `scripts/lib/types.ts`, `scripts/lib/config.ts`, `scripts/lib/state.ts`, and `scripts/commands/emit.ts`.
- Wire `skills/.experimental/renovate-update-dependencies/test/*.test.ts` into the repo's `scripts/test.sh` (following `release-standard`'s pattern).
- **Exit criteria**: `scripts/validate.sh` and `scripts/test.sh` pass; config loading, defaults, per-repo overrides, and `events.ndjson` state persistence have unit tests.

### Phase 1 — Deterministic Core Primitives & Single-Repo Dry-Run
- Implement `scripts/lib/github.ts` + `scripts/commands/discover.ts`:
  - Single-repo auto-detection from `cwd` + explicit `--repo` / `--owner` / `--all` flags.
  - GraphQL PR query, OSV detection, `renovate/stability-days` & `renovate/merge-confidence` parsing, SHA-pinned Action commit-age check, base-branch CI snapshot, branch-protection detection, local/GitHub hold-marker matching.
- Implement `scripts/commands/workspace.ts`: bare-repo mirror cache in XDG cache + ephemeral worktree creation, rebase helper, and guaranteed cleanup.
- Implement `scripts/commands/ci-wait.ts`: post-push grace window, exact `headSha` matching, baseline CI subtraction, policy-gate separation, failing log tail extraction.
- Implement `scripts/commands/safe-merge.ts`: exact `headSha` check, required-check verification, verifier-approval check on edited PRs, `plan-only` / `dry-run` / `pr-only` / `autonomous` modes, optional PR comment + `gh pr comment --attach`.
- Unit tests with stubbed `gh` and local temporary `git` repos (no network required).
- **Exit criteria / Dogfooding Checkpoint 1**: Can run discovery, worktree creation, CI inspection, and `--plan-only` / `--dry-run` reporting end-to-end against real repositories with zero GitHub mutations to validate classification, cooldown/Action-age checks, baseline CI subtraction, and mirror/worktree isolation.

### Phase 2 — Playbooks, Multi-Harness Runner, Blind Verifier & Reports
- Author concise, high-signal playbooks in `references/`:
  - `worker-playbook.md` (untrusted input rules, codemods first, call-site & reachability audit, grouped PR culprit rule, proof ladder).
  - `verifier-playbook.md` (blind inputs, anti-shortcut rubric, structured verdict contract).
  - `hold-policy.md` (Do-Not-Hold vs. Hold matrix + Decision Brief template).
  - `supply-chain.md` & `config-schema.md`.
- Implement `scripts/lib/security.ts` (secret-scrubbed env builder, cooldown/script-escalation guards).
- Implement `scripts/lib/harnesses.ts` + `scripts/commands/spawn.ts`:
  - Support `codex`, `claude`, `pi`, `antigravity` headless invocation (`harness:model[:effort]`), `--check` readiness probe, timeout handling, and live stdout/stderr streaming to `worker.log`.
- Implement `scripts/commands/report.ts`: executive `report.md` and self-contained `report.html`.
- Complete `SKILL.md` orchestration workflow (staying well under 500 lines), including cross-repo parallelism + per-repo serialization and monitor launch instructions.
- Unit tests for harness adapters (fake CLIs, mirroring `tests/test-independent-pr-review.sh`), secret scrubbing, and report generation.
- **Exit criteria / Dogfooding Checkpoint 2**: End-to-end run succeeds on a real repo stepping through `--dry-run` → `--mode pr-only` → `--mode autonomous` (covering Track A clean merge, Track B migration verified by the blind Verifier, and a Hold brief).

### Phase 3 — Live Observability (`monitor` TUI + `--web` SSE Dashboard)
- Implement `scripts/commands/monitor.ts`:
  - Live ANSI TUI watching `events.ndjson` and `prs/*/state.json`.
  - Localhost HTTP + SSE server (`--web`) with `scripts/assets/dashboard.html`: live fleet scoreboard, per-PR progress cards, live `worker.log` tail drawer, rendered markdown briefs, inline proof gallery, and historical run switcher.
  - Optional `monitor.auto_launch: "web"` hook when explicitly enabled in user config.
- Unit/integration tests for SSE streaming, run discovery/pruning (`keep_runs`), and HTTP static/proof path traversal safety.
- **Exit criteria / Dogfooding Checkpoint 3**: Live TUI and `--web` dashboard stream real-time updates during a multi-repo run and cleanly browse historical runs afterward.

### Phase 4 — Dogfooding, Hardening & Graduation
- Dogfood across multiple repositories and ecosystems (JS/TS, Ruby, Python, GitHub Actions, OSV alerts, grouped PRs, conflicted PRs).
- Tune worker/verifier prompts, retry caps, proof-ladder instructions, and hold criteria based on real failures or false holds.
- Promote via `git mv skills/.experimental/renovate-update-dependencies skills/renovate-update-dependencies`, add catalog entry to `README.md`, note under `[Unreleased]` in `CHANGELOG.md`, and run `scripts/validate.sh` + `scripts/test.sh`.
- Remove this temporary plan (or distill lasting architectural choices into `docs/decisions/renovate-update-dependencies.md`) and track follow-up enhancements in GitHub Issues.

# Refactoring Plan: `renovate-update-dependencies` Architecture & Seams

> **Status:** PR 1 (Phases 1 & 2: progressive disclosure and layering/deletability) implemented; PR 2 (Phases 3 & 4: remote executor and PR-source seams) next. December 2026.
> **Target skill path:** `skills/renovate-update-dependencies/`
> **Lifecycle note:** Working architectural plan tracking a four-phase seam cleanup across two PRs. Once all four phases land, condense the lasting module boundaries into `docs/decisions/renovate-update-dependencies.md` and remove this file.

---

## 1. Purpose & Context

`renovate-update-dependencies` works well in production because it combines two complementary planes:

- **Reasoning plane (`SKILL.md` + `references/`):** LLM orchestration, changelog research, codemods, call-site audits, behavioral proof, blind independent verification, and hold judgment.
- **Deterministic control plane (`scripts/`, zero-dependency Node 22.18+ native TypeScript):** GitHub GraphQL/REST gates, bare-mirror worktrees, rebase anchoring, concurrency leases, SHA-pinned CI polling and merges, optional `boat.dev` remote execution, scrubbed PR comments, live TUI/web monitoring, and offline HTML/Markdown reports.

Rapid dogfooding (Runs 1–11 + boat dogfooding) delivered resilience and strong test coverage (~12.5k lines of tests for ~23.7k lines of runtime scripts), but left two structural pressures:

1. **`SKILL.md` hit the repository's 500-line ceiling** (`scripts/validate.sh` `MAX_SKILL_LINES=500`), leaving zero headroom and packing rare recovery procedures into always-loaded prompt context.
2. **Organic coupling blurred module boundaries:** `lib/` and `commands/` have cross-layer imports, reporting owns run-finalization side effects, `monitor.ts` bundles three concerns in 2,168 lines, `lib/boat.ts` is imported directly across five files, and `lib/github.ts` (2,066 lines) interleaves generic GitHub transport, bot-agnostic Action-age verification, and Renovate-specific parsing/classification.

### Goals

1. **Preserve 100% of existing features, safety invariants, and CLI behavior.** This is a boundary and structure refactor, not a feature cut.
2. **Restore progressive disclosure in `SKILL.md`** (comfortably under the 500-line validator cap, ratcheted at `<= 400` lines in `test/architecture.test.ts`) so the orchestrator keeps the core loop and invariants sharp in context and loads rare recovery docs on demand.
3. **Enforce strict layering and feature deletability:** `lib/` never imports `commands/`; `commands/` never imports another `commands/` module; zero circular imports; optional features (TUI, web monitor, `--demo`, session stats, reporting, a remote executor) can be deleted or swapped without breaking core run execution or cleanup.
4. **Establish explicit extension seams** so future additions—such as **Dependabot PRs** (or another dependency bot) and **another remote cloud/VM executor** alongside `boat.dev`—slot in as clean adapters rather than invasive edits across 10–20 files.

### Non-Goals

- Implementing Dependabot or a second remote VM provider in these two PRs (only establishing the clean seams for them).
- Removing any existing feature (TUI, web monitor, `--demo`, session stats, PR comments, `boat.dev`).
- Introducing third-party npm dependencies or a build step.
- Extracting `scripts/` into an external package/repo (remains a clean future graduation path if scope keeps growing, enabled by the seams built here).

---

## 2. Baseline Coupling Inventory (Pre-Refactor)

At commit `b062421` (`main`), `skills/renovate-update-dependencies/` totaled 38,441 lines across 85 files (23,737 runtime `scripts/`, 12,563 `test/`, 500 `SKILL.md`, 1,641 `references/`). Specific coupling issues audited:

- **Inverted layer (`lib/` → `commands/`):** `lib/pr-comment.ts` imports `extractAssessmentHighlights` from `commands/report.ts`.
- **Command-to-command coupling:**
  - `commands/monitor.ts` → `commands/report.ts` (shared view-model helpers)
  - `commands/report.ts` → `commands/discover.ts` (`formatUnrecognizedBodies`)
  - `commands/workspace.ts` → `commands/safe-merge.ts` (`mostRestrictiveMode`)
- **Circular import:** `lib/types.ts` ↔ `lib/workflow-coverage.ts`.
- **Side effects inside reporting:** `commands/report.ts` owns both Markdown/HTML rendering and run finalization (`releaseRunLeases`, `sweepRunWorktrees`, `sweepRunSandboxes`, `collectHostStats`).
- **Monolithic `commands/monitor.ts` (2,168 lines):** mixes read-only state/event projection, ANSI TUI rendering, HTTP+SSE web server, and eager `demo-fixture.ts` import.
- **Direct `boat.ts` imports (5 files):** `cli.ts`, `commands/report.ts`, `commands/sandbox.ts`, `commands/workspace.ts`, `lib/sandbox.ts` all import `lib/boat.ts` directly.
- **Monolithic `lib/github.ts` (2,066 lines) + Renovate leakage:** mixes generic GitHub transport, bot-agnostic Action-age verification, and Renovate-specific parsing/gates; `commands/summary.ts` also hardcodes `--author app/renovate`.

---

## 3. Phased Delivery Plan

Work is split into **two focused PRs** so each is straightforward to review and verify.

### PR 1: Progressive Disclosure & Layering / Deletability (Phases 1 & 2)

#### Phase 1 — `SKILL.md` Progressive Disclosure
- Slim `SKILL.md` from 500 lines to ~340 lines (ratcheted at `<= 400` lines in `test/architecture.test.ts`) while keeping every non-negotiable invariant, scope/mode rule, no-arg wizard, and the happy-path Phases 1–4 commands intact.
- Replace the flat reference list at the top of `SKILL.md` with a **"When to read"** reference table so agents know the exact trigger for each playbook.
- Create `references/orchestrator-recovery.md` for rare mid-run scenarios:
  - Rebase conflicts (`status: "conflict"`), `priorCommits`, `anchorRematched`, `anchorMissing`, and `core.hooksPath=/dev/null`
  - Mid-run Renovate branch re-pushes (`workspace refresh`, `replayed` vs `adopted`, `pr-only` rebase-only push skip)
  - CI retry exhaustion / `sha-mismatch` / timeout escalation and Renovate re-push after our push
  - External merge/close mid-run (`--phase skipped`), `repo-busy` lease contention, `totals.unrecognizedBodies` fallback reordering
  - Review-round counting (`max_review_rounds` counts fix cycles, not harness/setup failures)
- Fold detailed config/preflight/host-effort/auto-launch prose into `references/config-schema.md`, and step-log `--message` cadence + `.baseline` process-cleanup details into `references/worker-playbook.md` (which already covers both).
- Emit concise `hint` pointers to `references/orchestrator-recovery.md` in `workspace` recovery outputs when branch/rebase edge cases occur (`workspace rebase` conflicts/anchor warnings, `workspace refresh` conflicts, `workspace push` moved-branch errors).

#### Phase 2 — Strict Layering & Independently Deletable Observability
Target invariant: **strict DAG `cli.ts` → `commands/*` → `lib/*` → `lib/types.ts`**, with zero `lib/` → `commands/`, zero `commands/` → `commands/`, and zero cycles.

- **Break cycles & cross-command edges:**
  - Move `WorkflowCoverage` interface into `lib/types.ts` (removing `lib/types.ts` → `lib/workflow-coverage.ts`).
  - Move `mostRestrictiveMode` from `commands/safe-merge.ts` into `lib/config.ts`.
  - Extract shared pure view-model & formatting helpers out of `commands/report.ts` and `commands/discover.ts` into `lib/run-view.ts` (`extractAssessmentHighlights`, `verifierConcerns`, `formatRunAgents`, `formatUnrecognizedBodies`, `describeDependency`, `indexDiscoveredPrs`, `buildPrViewExtras`, `buildRunViewExtras`, `formatDuration`, `formatTokenCount`, `formatStatsLine`, `formatRunUsageSummary`, `computeRunUsage`, `prKeyForWorkerDescription`, `creditNativeWorkers`, `leftoverProcessLines`, `baseRedDuringRun`, `listProofFiles`).
  - Update `lib/pr-comment.ts`, `lib/monitor/data.ts`, `lib/monitor/tui.ts`, `commands/report.ts`, and `commands/discover.ts` to consume `lib/run-view.ts`.
- **Decouple run finalization from report rendering:**
  - Extract `lib/finalize.ts` (`finalizeRunState`, `sweepRunWorktrees`, `sweepRunSandboxes`, `sweepRunResources`) so releasing leases, sweeping leftover processes/worktrees, reaping sandboxes, and freezing session stats are lifecycle primitives independent of Markdown/HTML report rendering.
  - `commands/report.ts` calls `lib/finalize.ts` when `--finalize` is passed and focuses purely on rendering `report.md` and `report.html`.
- **Split `commands/monitor.ts` along natural feature boundaries:**
  - `lib/monitor/data.ts`: read-only state/event/artifact readers, path containment, `listRuns`, `buildRunDetail`, `resolveTargetRun`, `RunWatcher`.
  - `lib/monitor/tui.ts`: ANSI terminal renderer (`renderTuiFrame`, `priorityBadge`, `stripTerminalControlChars`, `runMonitorTui`).
  - `lib/monitor/web.ts`: localhost HTTP+SSE server (`startMonitorWebServer`, `stopRecordedWebMonitor`, `writeReadyFile`).
  - `commands/monitor.ts`: thin CLI entrypoint that dispatches to TUI or Web and **lazily imports `lib/demo-fixture.ts`** only when `--demo` is passed.

---

### PR 2: Extension Seams for Remote Executors & PR Sources (Phases 3 & 4)

Planned follow-up PR once PR 1 is reviewed and merged.

#### Phase 3 — Remote Executor Provider Seam (`SandboxProvider`)
Goal: support adding another remote VM/container executor (e.g., Modal, Fly, Sprites, E2B, Docker) without touching `cli.ts`, `workspace.ts`, `report.ts`, `finalize.ts`, or the git-bundle sync engine.

- **`scripts/lib/executors/provider.ts`:** Provider-agnostic `SandboxProvider` interface:
  - `id: string`
  - `checkReadiness(cfg): Promise<ReadinessResult>`
  - `create(spec): Promise<RemoteSandboxInfo>`
  - `exec(id, command, opts): Promise<CommandResult>`
  - `upload(id, localPath, remotePath): Promise<void>`
  - `download(id, remotePath, localPath): Promise<void>`
  - `extend?(id, ttlSeconds): Promise<string | undefined>`
  - `delete(id): Promise<void>`
  - `list(): Promise<RemoteSandboxInfo[]>`
  - `info?(id): Promise<RemoteSandboxInfo | null>`
  - `estimateCostUsd?(type, minutes): number | undefined`
- **`scripts/lib/executors/boat.ts`:** Wraps current `lib/boat.ts` CLI transport + boat-specific readiness checks, environment/snapshot validation, `--allow-from me` handling, and list-price estimates behind `SandboxProvider`.
- **`scripts/lib/executors/index.ts`:** Registry mapping `execution.backend` (`"local"` | `"boat"` | future providers) to a `SandboxProvider` instance (`resolveSandboxProvider`, `configUsesRemoteExecution`).
- **`scripts/lib/sandbox.ts`:** Keeps the generic git-bundle sync protocol (deterministic tree hash, shallow seed + thin incremental bundles, binary sync-back patches, 256 MB RAM health probe, TTL renewal, orphan reaping) talking **only** to `SandboxProvider`.
- **Callers (`cli.ts`, `commands/workspace.ts`, `commands/sandbox.ts`, `lib/finalize.ts`, `lib/verifier-guard.ts`):** Import only `lib/sandbox.ts` / `lib/executors/index.ts`; zero direct imports of `boat.ts`. Generalize `SandboxRecord.provider` from `"boat"` to `string` (still defaulting to `"boat"`) and make `verifier-guard.ts` phrasing provider-agnostic (`remoteExecution: boolean`).

#### Phase 4 — PR Source Seam (`PrSource`) & Split `lib/github.ts`
Goal: support adding Dependabot (or other dependency-update bots) without duplicating discovery, CI polling, rebase anchoring, or safe-merge gates.

- **Extract `scripts/lib/action-age.ts`:** Move SHA-pinned GitHub Action patch parsing and server-verified timestamp resolution (~500 lines) out of `lib/github.ts`. It is already 100% bot-agnostic.
- **`scripts/lib/sources/source.ts`:** Define `PrSource` interface:
  - `id: string` (e.g. `"renovate"`, future `"dependabot"`)
  - `displayName: string`
  - `queryAuthors: string[]` (used by `summary.ts` and `listOwnerRepos`)
  - `matchesPr(pr: { author?: string | null; headRefName?: string | null }): boolean`
  - `isBotCommit(commit): boolean` (used by `countPriorNonBotCommits` and rebase anchoring)
  - `isBotGateCheck(checkName: string): boolean`
  - `cooldownGatePrefixes: string[]` / `artifactGatePrefixes: string[]`
  - `parseUpdates(body: string): { format: PrBodyFormat; rows: DependencyUpdateRow[]; botVersion?: string }`
  - `classifyPr(input): PrPriority`
- **`scripts/lib/sources/renovate.ts`:** Implements `PrSource` with all existing Renovate table parsing, quoted Ruby Bundler ranges, version/OSV/runtime/0.x/grouped classification, and `renovate/*` gate rules.
- **`scripts/lib/sources/index.ts`:** Registry resolving active source(s) (defaulting to `[renovateSource]` in v1).
- **Thin `scripts/lib/github.ts`:** Focuses strictly on GitHub GraphQL/REST transport, check-run normalization, log tails, SHA-pinned merge, and generic PR discovery delegated through `PrSource`.
- **Callers (`commands/discover.ts`, `commands/summary.ts`, `commands/workspace.ts`, `commands/ci-wait.ts`, `commands/safe-merge.ts`):** Query `PrSource` instead of hardcoding `app/renovate` or `isRenovateGateName`.

---

## 4. Deletability Litmus Test (Post-Refactor)

A feature is well-decoupled when removing it touches only its own files plus a thin wiring hook:

| Feature | How to delete cleanly after refactor |
| --- | --- |
| **Demo mode (`--demo`)** | Delete `lib/demo-fixture.ts` + 1 lazy `import()` branch in `commands/monitor.ts`. |
| **ANSI TUI monitor** | Delete `lib/monitor/tui.ts` + TUI branch in `commands/monitor.ts`. |
| **Web SSE monitor** | Delete `lib/monitor/web.ts` + web branch in `commands/monitor.ts` + auto-launch helper in `cli.ts`. |
| **Report rendering** | Delete `commands/report.ts` and invoke `lib/finalize.ts` from a thin CLI command (`pr-comment.ts` and `monitor` read `lib/run-view.ts`; finalization logic already lives in `lib/finalize.ts`). |
| **Session/token stats** | Delete `lib/session-stats.ts` + `lib/host.ts` + optional hooks in `lib/finalize.ts`, `commands/spawn.ts`, and `lib/preflight.ts`. |
| **`boat.dev` executor** *(after PR 2)* | Delete `lib/executors/boat.ts` + `scripts/boat/` + 1 registry entry in `lib/executors/index.ts`. |
| **Renovate source** *(after PR 2)* | Swap or remove `lib/sources/renovate.ts` in `lib/sources/index.ts`. |

---

## 5. Verification Bar (Every PR)

- `scripts/validate.sh` passes with 0 errors and 0 warnings (`SKILL.md` comfortably under 500 lines).
- `scripts/test.sh` passes 100% of unit, integration, and CLI tests.
- Automated import-graph check confirms zero `lib/` → `commands/`, zero `commands/` → `commands/`, and zero circular imports.

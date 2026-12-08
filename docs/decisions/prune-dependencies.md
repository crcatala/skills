# Decision record: `prune-dependencies`

Status: accepted and graduated, December 2026. Implemented as the
[`prune-dependencies`](../../skills/prune-dependencies/SKILL.md) skill.

## Problem

Dependency automation (`renovate-update-dependencies`, Renovate, Dependabot)
answers *how do I upgrade?* — not *should this dependency exist at all?*
Packages added for a single call site accumulate across repositories, outlive
the feature that needed them, get superseded by native platform APIs (`fetch`,
`util.styleText`, `tomllib`), or become unmaintained supply-chain liabilities
carrying install scripts and native build requirements.

## Goals

1. **Ask "why do we have this?" on a monthly cadence across one repo or a fleet.**
   Inventory direct dependencies in any language or stack, measure published
   runtime closure weight and OSV advisories without executing project code,
   and classify each candidate with an evidence-backed rubric.
2. **Behavior preservation backed by proof and guarded blind verification.**
   Every code-changing PR pins observable behavior first (characterization
   tests or differential harness), runs clean script-free reinstalls, and passes
   an independent Blind Verifier in a separate detached worktree before push.
3. **Draft PRs only, enforced in deterministic scripts.** Never auto-merge;
   enforce `draft-pr` mode, repo leases, zero forbidden-path touches, exact
   40-char `HEAD_SHA`, and persisted `VERDICT: APPROVE` in a zero-dependency
   Node 22.18+ TypeScript CLI.
4. **Split monthly audit/execute workflow with live and offline observability.**
   Run a read-only `--audit-only` fleet sweep first, inspect `report.html` or
   `monitor --web`, and resume later with `--from-audit <runId>` carrying the
   shortlist forward.

## Decisions

### Separate from `renovate-update-dependencies`, user-invoked only

- **Separate skill:** different question (*keep?* vs *upgrade?*), cadence
  (monthly vs continuous), input (manifests vs open PRs), and risk (rewriting
  code vs bumping versions).
- **User-invoked (`disable-model-invocation: true`):** deliberate workflow that
  can audit a fleet or open multiple draft PRs; never triggered unasked.
- **Draft PRs only (no `safe-merge` or `ci-wait`):** one draft PR per
  dependency (or tightly coupled group) keeps blast radius and human review
  small.

### Two-phase workflow with human gate and `--from-audit` resumption

- **Phase A (read-only audit):** runs in ephemeral bare-mirror audit worktrees
  (or read-only `--here`) and executes no project code. Config-evaluating tools
  (Knip, `bundle`, Maven/Gradle) require explicit user agreement and run only
  in the throwaway worktree.
- **Gate:** the user picks which candidates to pursue, parallelism, mode
  (`dry-run` vs `draft-pr`), and whether to open a separate ledger PR for
  researched `keep` / `not-pursued` entries.
- **Phase B (execution):** runs fresh Worker subagents (or external CLIs) per
  candidate, records `workspace diff-scope`, runs the Guarded Blind Verifier in
  a separate detached `verifyWorktree`, and pushes only through `workspace push`.

### Stack-agnostic core, nine verdicts, never-home-roll list, license rules

- **Generic method + optional accelerators:** static manifest/lockfile analysis,
  import/implicit-usage checklists, `git log -S`, and registry/OSV checks work
  for any stack; ecosystem tools (Knip, deptry, `go mod why`) serve as evidence,
  not verdicts.
- **Nine verdicts:** `remove`, `trim`, `replace-native`, `swap`, `regroup`,
  `inline`, `vendor`, `keep`, `keep-core`. Ordinal rubric (`low`/`medium`/`high`)
  for payoff, effort, risk, and confidence — no numeric scores.
- **Published runtime closure matters:** payoff weighs what ships to users
  (`Runtime Δ`), not just repo-wide exclusive counts where dev tools mask a
  runtime dependency's true footprint.
- **Never home-roll core domains:** cryptography, TLS, auth/sessions, HTML/SQL
  sanitization, time zones/calendars, complex format parsers, DB drivers/ORMs,
  framework cores, native bindings, payments, and codecs allow only `remove`,
  `replace-native`, `swap`, `trim`, `regroup`, or `keep-core` unless the user
  explicitly overrides per package.
- **Interactive TTY caution:** spinners/prompts/terminal-control libraries
  rarely fit under the ~50-line `inline` target when preserving real PTY
  behavior; prefer `keep` or `swap`.
- **Licenses:** `inline`/`vendor` require permissive licenses with preserved
  copyright/license notices; copyleft or unknown licenses force `keep` or `swap`.

### Thin zero-dep Node 22.18+ TS CLI + stdlib `lockweight.py`

- **Layering:** strict acyclic DAG (`cli.ts` → `commands/*` → `lib/*` →
  `lib/types.ts`) with lazy `--demo` loading and `SKILL.md <= 400` lines,
  enforced by `test/architecture.test.ts`.
- **`scripts/lockweight.py` (Python 3.11+ stdlib):** parses npm, pnpm, yarn,
  bun, uv, poetry, Bundler, and Go lockfiles without evaluating project code;
  reports `Closure`, `Exclusive`, and per-dependency `Runtime Δ`; and emits
  batched OSV `/v1/querybatch` payloads via `--format osv --osv-chunk <N>`
  (covering monorepo workspaces and private registry mirrors).
- **Isolation & supply-chain hygiene:** bare-repo mirror cache under
  `${XDG_CACHE_HOME:-~/.cache}/prune-dependencies/`, ephemeral worktrees,
  per-repo write leases, scrubbed subprocess environments with lifecycle
  scripts disabled, leftover process cleanup, and before/after tamper hashing
  of the worker worktree, git metadata, and `proof/` directory around external
  verifiers.
- **Decision ledger:** one file per dependency under
  `docs/dependency-decisions/<ecosystem>--<package-slug>.md` (overridable via
  `--ledger-dir`) so parallel PRs never conflict and future runs remember prior
  decisions and re-check inlined/vendored advisories.

## Dogfooding validation

Validated end-to-end across real multi-stack repositories before graduation:

1. **Multi-stack `--audit-only` fleet sweep** across TypeScript (Bun + npm) and
   Python (`uv`) CLIs (`raindrop-cli`, `strong-cli`, `mymacros-cli`,
   `monarch-cli`): surfaced cross-repo duplicates (`keytar`, `ora`), respected
   existing open `prune-deps/*` PRs, and motivated built-in `Runtime Δ` and
   `--format osv --osv-chunk` in `lockweight.py`.
2. **Resumed `--from-audit --dry-run --verifier codex` run:** Codex Blind
   Verifier caught inaccurate proof metrics, PTY/stdin/resize regressions on
   inlining `ora`, and Linux/Windows credential-schema incompatibility on
   swapping `keytar` to `@napi-rs/keyring`, proving the verification boundary.
3. **Resumed `--from-audit --mode draft-pr --verifier codex` run:** ran 3
   parallel native Worker subagents across Python (`uv`), Bun, and npm, caught
   a forbidden `.github/workflows/ci.yml` edit via `diff-scope` before
   verification, passed Codex approval, and opened 3 verified draft PRs with
   clean worktree and lease teardown.

## Deferred

- **Remote execution (`boat.dev` / `SandboxProvider` seam):** revisit if large
  heterogeneous fleet runs show local-machine contention.
- **Auto-applying prevention guardrails** (Knip in CI, `min-release-age`,
  `AGENTS.md` dependency rules): v1 reports suggestions without applying them.
- **Language-server-based precise usage analysis:** v1 uses static search,
  implicit-usage checklists, and optional ecosystem tools.
- **Audit-only host attribution when both Phase B roles are external CLIs:**
  requires persisting host identity independently of `agents.{worker,verifier}`.

# Design Plan: `prune-dependencies`

> **Status:** Phases 0, 1, 2a, 2b, and 3a done (scaffold, audit dogfooded on three repos, `lockweight.py` + `remove`/`replace-native` dogfooded to draft PRs in PR #29, thin Node 22.18+ TypeScript CLI core, and decoupled observability/live monitor/offline `report.html`). Phase 3b next: fleet audit dogfooding. December 2026.
> **Target skill path:** `skills/.experimental/prune-dependencies/`
> **Lifecycle note:** Temporary design plan to guide build-out and dogfooding.
> When the skill is promoted to `skills/prune-dependencies/`, remove this file
> (or condense the lasting choices into `docs/decisions/prune-dependencies.md`)
> and track follow-up work in GitHub Issues.

---

## 1. Background

### 1.1 The shift: "why do I have this dependency at all?"

Most dependency tooling answers *how do I upgrade?* (Renovate, Dependabot,
and this repo's `renovate-update-dependencies` skill). A growing share of
developers now ask an earlier question: *should this package be in the tree at
all?* Three things changed in 2025–2026:

1. **Supply-chain attacks made each package a liability.** In September 2025 a
   single phished maintainer led to malicious releases of 18 tiny, popular npm
   packages (`chalk`, `debug`, `strip-ansi`, `color-convert`, …, roughly two
   billion weekly downloads combined). A week later the Shai-Hulud worm
   compromised 180+ packages through install scripts and stolen tokens, with a
   "2.0" wave in December 2025 and a further resurgence in May 2026. Every
   package on the install path brings its own publish key; a one-line helper
   is as dangerous as a framework if its maintainer's credentials leak.
2. **Writing it yourself got cheap.** Coding agents can inline a micro-utility,
   swap a package for a platform API, or reimplement a narrow slice of a library
   in minutes. Armin Ronacher: "with AI I strongly prefer more code generation
   over using more dependencies." Antirez replaced Redis's ~3,800-line
   `fast_float` C++ parser with ~360 lines of C plus a `strtod` fallback.
3. **The cleanup is now organized.** The e18e community's
   `module-replacements` dataset sorts JS packages into *native* (the platform
   does it now), *micro-utility* (inline it), and *preferred* (a lighter,
   maintained alternative). typescript-eslint went from 44 to 26 dependencies
   this way. James Garbutt's "Three Pillars of JavaScript Bloat" (March 2026)
   names the question directly: "why do I have this package?"

### 1.2 The counterweight

Removing dependencies is not free, and the same sources are clear about where
it goes wrong:

- **AI-written replacements carry bugs.** Veracode's 2025 GenAI code security
  report found an OWASP Top 10 flaw in 45% of model-completed tasks.
- **You leave the patch stream.** A vendored or rewritten library no longer
  receives upstream CVE fixes unless someone notices and re-applies them.
- **Licensing gets murky.** The March 2026 `chardet` 7.0 rewrite (LGPL → MIT,
  produced with Claude Code) drew a public dispute with the original author.
  Copied or regenerated code keeps whatever obligations the original carried,
  and manifest-based SBOM scanners no longer see it.
- **Attention is the real limit.** Ronacher notes that generating code is cheap
  but living with it is not; a private fork has no other users to find its
  next bug.
- **Some domains must not be home-rolled.** Cryptography, TLS, auth, HTML
  sanitization, time zones and complex parsers fail in ways a same-day test
  suite will not catch ("don't vibe-code your own crypto").

The consensus across these write-ups is a **sort, not a ban**: keep the
packages whose bugs are subtle and whose fixes you would not reproduce; replace
what the platform already does; inline one-liners; vendor only with a plan for
how the next fix arrives; and review an agent-written replacement like a
junior's first implementation.

### 1.3 Sources

- James Garbutt, [The Three Pillars of JavaScript Bloat](https://43081j.com/2026/03/three-pillars-of-javascript-bloat) (Mar 2026)
- e18e, [module-replacements](https://github.com/e18e/module-replacements) and [replacements.fyi](https://e18e.dev/blog/replacements-fyi-launch/)
- AWS Security, [Defending against supply chain attacks like Chalk/Debug and the Shai-Hulud worm](https://aws.amazon.com/blogs/security/defending-against-supply-chain-attacks-like-chalk-debug-and-the-shai-hulud-worm/)
- Microsoft Security, [Shai-Hulud 2.0 guidance](https://www.microsoft.com/en-us/security/blog/2025/12/09/shai-hulud-2-0-guidance-for-detecting-investigating-and-defending-against-the-supply-chain-attack/)
- Armin Ronacher, [Agentic Coding Recommendations](https://lucumr.pocoo.org/2025/6/12/agentic-coding/) and [A Year of Vibes](https://lucumr.pocoo.org/2025/12/22/a-year-of-vibes/)
- Redis, [PR #14661: replace fast_float](https://github.com/redis/redis/pull/14661)
- Geoffrey Huntley, [libraries](https://ghuntley.com/libraries/)
- Ben Visness, [Microlibraries](https://bvisness.me/microlibraries/)
- Simon Willison, [chardet relicensing](https://simonwillison.net/2026/Mar/5/chardet/)
- Joey Hess, [No LLM code in dependencies](https://joeyh.name/blog/entry/no_LLM_code_in_dependencies/)
- Veracode, [2025 GenAI Code Security Report](https://www.veracode.com/resources/analyst-reports/2025-genai-code-security-report/)
- Ory, [Please don't vibe code your own crypto](https://www.ory.com/blog/cloudflare-please-dont-vibe-code-your-own-crypto)
- Tooling: [Knip](https://knip.dev), [deps.dev](https://docs.deps.dev/), [OSV](https://osv.dev), [OpenSSF Scorecard](https://scorecard.dev/), [`go mod why`](https://go.dev/ref/mod#go-mod-why), [deptry](https://github.com/fpgmaas/deptry)

---

## 2. Problem to Solve

Nobody re-asks "do we still need this?" on a schedule. Dependencies get added
for a single call site, outlive the feature that needed them, or get superseded
by the platform (`fetch`, `structuredClone`, `util.styleText`, Python's
`tomllib`, Go generics). Agents make this worse: they add packages freely (and
sometimes hallucinate names, which "slopsquatting" attackers then register).

We want a **manually invoked, roughly monthly** skill that works on a **single
repository or across a GitHub owner's fleet** and:

1. **Audits** one or many repositories' dependencies in *any* stack, using
   ecosystem-specific tools when present and a generic method when not.
2. **Classifies** each direct dependency with a shared vocabulary of verdicts
   and an evidence-backed rubric (payoff, effort, risk, confidence).
3. **Researches** only the ambiguous candidates, not the whole tree.
4. **Presents live and offline visibility** (a localhost SSE web dashboard,
   ANSI TUI, and a self-contained `report.html` + `report.md`) so the user can
   review ranked prune opportunities across all their repos and inspect proofs,
   metric deltas, and verifier findings in one place.
5. **Lets the user choose** which candidates to act on — either immediately at
   the gate or in a follow-up run (`--from-audit <runId>`).
6. **Executes** the chosen ones as isolated workers, each verified by a
   guarded, preflighted **blind verifier** and producing a **draft PR** (never
   merged automatically) with behavior-preserving proof: characterization or
   differential tests, before/after test runs, metric deltas, and screenshots
   or terminal captures when the change is user-visible.
7. **Remembers** its decisions between runs, so the next month starts from
   prior conclusions, avoids re-proposing open/rejected `prune-deps/*` PRs, and
   re-checks vendored or inlined code for new upstream advisories.

### Non-goals (v1)

- Upgrading dependencies (that is `renovate-update-dependencies`).
- Merging anything. Every output is a draft PR for human review; no `safe-merge`
  or `autonomous` merge lane.
- Overriding or pinning transitive dependencies directly.
- Rewriting anything in the "never home-roll" domains (§4.3), unless the user
  explicitly overrides for a specific package.
- Installing linters/CI guardrails on its own (it may *suggest* them).

---

## 3. Key Decisions & Rationale

| # | Decision | Choice | Rationale |
|---|---|---|---|
| 1 | **Separate skill** | `prune-dependencies`, separate from `renovate-update-dependencies` | Different question (*keep?* vs *upgrade?*), cadence (monthly vs continuous), input (manifests vs open PRs), and risk (rewrites code vs bumps versions). Fewer dependencies also means fewer Renovate PRs. |
| 2 | **Name** | `prune-dependencies` | Verb–noun like the rest of the repo (`review-branch`, `create-pr`). "Prune" states the intent. "Audit" was rejected because it collides with `npm audit` / `bundle audit`. |
| 3 | **Invocation** | User-invoked only (`disable-model-invocation: true`) | Occasional, deliberate workflow that can inspect a fleet or open several PRs; never triggered unasked. Keeps description out of model context. |
| 4 | **Two phases with a human gate + split runs** | Phase A: read-only audit → report, running no project code in the user's checkout (config-loading tools like Knip, `bundle`, Maven only in a throwaway worktree with agreement). Gate: user picks candidates and parallelism — either inline or later via `--from-audit <runId>`. Phase B: workers → blind verifier → draft PRs. | Audit is cheap and safe; execution rewrites code. Supporting `--from-audit <runId>` lets monthly fleet sweeps run `--audit-only --owner <owner>` first, review the unified `report.html`, and then execute selected wins without re-auditing. |
| 5 | **Stack-agnostic core, optional accelerators** | Generic method (manifests → usage surface → implicit usage → lockfile weight → registry signals) works for any language; per-ecosystem tools (Knip, deptry, `go mod why`, …) are optional speed-ups whose output is evidence, not verdicts | Repos span JS/TS, Ruby, Python, Go, and whatever stack an agent builds in. Phase 1 confirmed raw Knip/deptry output had 15+ false removals while the generic method had zero. |
| 6 | **Unit of analysis** | Direct dependencies only; transitive weight is reported as a payoff signal | You can only act on what you declare. Swapping a direct dependency is how a transitive subtree goes away. |
| 7 | **Verdict vocabulary** | Nine verdicts: `remove`, `trim`, `replace-native`, `swap`, `regroup`, `inline`, `vendor`, `keep`, `keep-core` (never home-roll) | Mirrors e18e's native/micro-utility/preferred buckets, adds unused, vendored, `trim` (unused framework components), and `regroup` (narrower dependency scope). |
| 8 | **Rubric** | Ordinal levels (low/medium/high) for payoff, effort, risk and confidence, each with one line of evidence; no weighted numeric score | Models are poorly calibrated with numbers; ordinal levels with cited evidence are easier to review and harder to game. |
| 9 | **Hard "never home-roll" list** | Crypto, TLS, auth/sessions/tokens, HTML/SQL sanitization, time zones and calendars, complex format parsers, DB drivers, framework cores, native bindings | Subtle-bug domains where an upstream fix *is* the product. Allowed verdicts: `remove`, `replace-native`, `swap`, `trim`, `regroup`, or `keep-core`. `inline`/`vendor`/hand rewrites need an explicit per-package user override. |
| 10 | **Research on demand** | Web/registry research only for candidates, capped (default 15 per repo), and package text delimited as `<untrusted_input>` | A repo can have hundreds of dependencies; obvious keeps need no research. Package READMEs and changelogs can carry prompt injection. |
| 11 | **Proof standard** | Commit 1 adds characterization tests passing against the *current* dependency; commit 2 replaces it and those tests must pass unchanged. Without a test harness, a differential harness runs outside the repo. Plus clean-reinstall before/after suite results, metric deltas, and screenshots/terminal captures when user-visible | Behavior preservation is the whole claim, and tests pinned before the swap are the strongest evidence. The commit split makes weakening checkable by the verifier. |
| 12 | **Blind verifier on every PR** | Fresh-context reviewer in its own detached verify worktree gets diff, used-surface inventory, and proof — never the worker's rationale or PR body; must persist `VERDICT: APPROVE` for the exact 40-char `HEAD_SHA` before `workspace push` allows pushing; without a fresh-context reviewer, the branch stays local as `unverified` | Every Phase B PR rewrites code. Pinning the SHA in persisted `verifier.json` prevents stale approvals from covering later commits, and running in a separate detached verify worktree lets the verifier check out Commit 1 and install the old dependency without touching the worker's tree. |
| 13 | **Draft PRs only, one per dependency** | Never merge; one draft PR per dependency (or tightly coupled group) | Keeps blast radius, review, and `git revert` small. Because nothing merges automatically, Renovate's `safe-merge` and `ci-wait` machinery is unnecessary here. |
| 14 | **Decision ledger in the target repo** | One Markdown file per dependency under `docs/dependency-decisions/` (path overridable), plus a provenance header on inlined/vendored code | Avoids re-litigating prior `keep` decisions across monthly runs; one file per dependency avoids merge conflicts between parallel PRs; provenance enables upstream advisory re-checks and keeps license notices intact. |
| 15 | **Thin zero-dep Node 22.18+ TS CLI + bundled `lockweight.py`** | Intelligence stays in playbooks; deterministic invariants, state, bare-mirror workspaces, harness preflight/spawning, guarded verification, push gates, and live/static dashboards live in zero-dependency Node 22.18+ TypeScript under `scripts/`. Keep `scripts/lockweight.py` (Python 3.11+ stdlib, 14 unit tests) for lockfile weight parsing. | Dogfooding `renovate-update-dependencies` proved that script-enforced state, preflight, guarded verifier spawning, process cleanup, and dashboards dramatically improve reliability and reviewability. Keeping `lockweight.py` preserves 847 lines of tested stdlib TOML/YAML lockfile parsing without rewriting it. |
| 16 | **Isolation & supply-chain hygiene** | Bare-repo mirror cache (`${XDG_CACHE_HOME:-~/.cache}/prune-dependencies/`) + ephemeral worktrees, mirror locks, per-repo leases for `draft-pr` runs, leftover process cleanup, scrubbed subprocess envs with lifecycle scripts off, clean reinstall before final tests, vendored code copied from locked registry artifacts | Never dirties local checkouts, enables safe fleet runs across repos not checked out locally, prevents concurrent writing runs on the same repo, and cleans up forgotten dev servers/watchers. |
| 17 | **License guardrails** | Inline/vendor only permissive licenses and keep the notice; copyleft (GPL/LGPL/AGPL/MPL/EPL) or unknown licenses force `keep` or `swap`, never inline/vendor or "clean-room" rewrite | Avoids contested relicensing (e.g. the `chardet` dispute). |
| 18 | **Portability & progressive disclosure** | Self-contained skill (no cross-skill imports), no Claude-only syntax, `SKILL.md <= 400` lines with a references table, strict acyclic layering DAG (`cli.ts` → `commands/*` → `lib/*` → `lib/types.ts`) verified by `test/architecture.test.ts` | Required by `docs/authoring.md` and keeps the skill maintainable and fast to load across Claude Code, pi, Codex, and Antigravity. |
| 19 | **Fresh mirror worktrees by default; `--here` for local checkout** | Phase A audits a detached worktree at `origin/<default>` (full history) from the bare-mirror cache; `--here` audits the current local checkout read-only | Works identically for local single-repo runs and remote fleet sweeps (`--owner` / `--all`), guarantees local working trees are untouched, and keeps full git history for `git log -S`. |
| 20 | **Payoff counts the tree that ships** | Published runtime closure for packages on a registry; production install for apps | Dev tools sharing transitive packages must not hide a runtime dependency's real footprint. |
| 21 | **Advisory scan, upgrades handed off** | One OSV `querybatch` over every lockfile package; advisories in unused components raise removal payoff; advisories that need an upgrade go in an "Out of scope: upgrades" section | Cheap and high-signal while keeping upgrade work cleanly separated in Renovate / `renovate-update-dependencies`. |
| 22 | **Script-backed agent preflight, spawning & guarded verifier isolation** | `--worker` / `--verifier` accept `harness[:model][@effort]` (or `harness[:model[:effort]]`), defaulting from `~/.config/prune-dependencies/config.json`. `cli.ts spawn` runs free offline checks + 7-day cached live probes, scrubs credentials, strips GitHub write access from verifiers, tamper-checks the worker worktree + common git dir + `proof/` dir before/after verification, and persists `verifier.json`. | Replaces fragile prose CLI flags (`references/agents.md`) with deterministic, tested harness control and tamper detection tailored to `prune-dependencies`'s two-worktree verifier model. |
| 23 | **Fleet scope & per-run config** | Default scope is current repo; `--repo`, `--repos`, `--owner`, `--all` (`scope.default_owner`) enable monthly fleet sweeps. Global config in `~/.config/prune-dependencies/config.json`, optional tighten-only repo-local `.prune-dependencies.json`, per-run `--set key=value` overrides snapshotted into `<runDir>/config.json`, plus `help` and no-arg `config summary` preview. | Lets monthly fleet runs reuse saved preferences (owner, excluded repos, verifier spec) without editing shared config files mid-run, and gives a clear preview before launching. |
| 24 | **Durable state, live monitor & offline `report.html`** | Append-only `events.ndjson` + per-repo and per-candidate `state.json` under `${XDG_STATE_HOME:-~/.local/state}/prune-dependencies/runs/<runId>/` power a zero-dep ANSI TUI (`monitor`), localhost SSE web dashboard (`monitor --web`), `--demo` fixture mode, inverted-pyramid `report.md`, and self-contained `report.html` (with build stamp & usage attribution). | Makes monthly fleet triage and Phase B monitoring visual, inspectable, and archival without needing external tools. |
| 25 | **State-backed draft-PR push gate** | `cli.ts workspace push` enforces: run mode is `draft-pr` (blocks `audit-only`/`dry-run`), repo lease held, `HEAD === expectedSha`, persisted `verifier.json` has `VERDICT: APPROVE` at `expectedSha` (except `--ledger-only` which verifies only `ledgerDir` files changed), and `diffScope` has zero `forbiddenTouches`. | Mirrors Renovate's `safe-merge` discipline at the exact boundary that matters for `prune-dependencies`: nothing reaches GitHub unverified or in dry-run. |

### Explicitly deferred

- **Remote execution (`boat.dev` / `SandboxProvider` seam):** optional later
  phase once monthly fleet execution across heterogeneous stacks (Ruby native
  gems, Python wheels, Node floors, browsers) shows local-machine contention.
- **Auto-adding prevention guardrails** (Knip in CI, e18e ESLint rule,
  `AGENTS.md` "justify new dependencies" rule, `min-release-age`). v1 only
  suggests them in the report.
- **Language-server-based precise usage analysis** (v1 uses search + tooling).
- **In-repo tests for inlined code in repos without a test framework** (v1 keeps
  the differential harness in the run dir; revisit after Phase 4 evidence).
- **Scrubbed PR comment posting:** `prune-dependencies` authors the draft PR
  body directly (a lightweight redaction check before `gh pr create` suffices).

---

## 4. Design

### 4.1 Execution Modes & Two-Step Fleet Flow

| Mode | Flag | What It Does |
|---|---|---|
| `audit-only` | `--audit-only` | Phase A read-only audit across 1 repo or a fleet. Produces `audit.json`, `inventory.md`, `report.md`, and `report.html`. No edits, branches, or GitHub writes. |
| `dry-run` *(default for Phase B)* | `--dry-run` | Full Phase B in ephemeral worktrees (characterization/removal/differential proof, Blind Verifier, reports). Blocks all GitHub pushes and draft PR creation. |
| `draft-pr` | `--mode draft-pr` | Full Phase B through `workspace push` and `gh pr create --draft` once all gates pass. Never merges. |

```text
/prune-dependencies [help | --audit-only | --dry-run | --mode draft-pr]
                    [--repo o/r | --repos a,b | --owner owner | --all | --here]
                    [--from-audit <runId>] [--worker SPEC] [--verifier SPEC]
                    [--set key=value ...] [notes]
  │
  ▼ Step 0 — Preflight & Run Init (scripts/cli.ts)
  • No args → `config summary` preview + confirm before starting
  • `init-run`: snapshot config, preflight external harnesses, stamp skill build,
    create ~/.local/state/prune-dependencies/runs/<runId>/ + print monitor cmds
  • `discover`: resolve target repos (single or fleet), check leases (`repo-busy`),
    record open/recent `prune-deps/*` PRs
  │
  ▼ Phase A — Audit (read-only, parallel across repos; skipped if --from-audit)
  1. `workspace audit-prepare`: bare-mirror cache → detached worktree at origin/<default>
  2. Inventory: manifests → direct deps by role → `scripts/lockweight.py` →
     used surface, implicit usage, why added (`git log -S`), framework components,
     optional audit-safe accelerators
  3. Triage & classify: rubric + capped research + ledger re-checks + OSV `querybatch`
  4. `emit` audit findings per repo → `report --finalize` (`report.md` + `report.html`)
  │
  ▼ Gate — User selects candidates + mode (`dry-run` / `draft-pr`) + agents
    (Stops here on `--audit-only`; resume later with `--from-audit <runId>`)
  │
  ▼ Phase B — Execute (per chosen candidate, parallel across repos/independent candidates)
  1. `workspace prepare`: branch `prune-deps/<slug>` off `origin/<default>` (detects leftover branch)
  2. Worker (`native` or `cli.ts spawn --role worker`):
     characterization / removal / differential commits + clean reinstall proof + ledger commit
  3. `workspace diff-scope`: record diff stats, commits, forbidden paths, lifecycle-script check
  4. `workspace verify-prepare` + Blind Verifier (`native` or `cli.ts spawn --role verifier`):
     detached verify worktree, GitHub write creds stripped, worker tree & `proof/` tamper-checked,
     persists `verifier.json` (`APPROVE` | `REQUEST_CHANGES` (max 2 fix cycles) | `REJECT`)
  5. `draft-pr` only: `workspace push` (enforces mode, lease, exact SHA, `APPROVE`, diff-scope)
     → `gh pr create --draft` → confirm `headRefOid === HEAD_SHA`
  6. `workspace cleanup`: stops leftover processes, removes worker & verifier worktrees
  │
  ▼ Finalize & Report
  • Optional separate draft ledger PR for researched `keep` / `not-pursued` entries
  • `cli.ts finalize` (or `report --finalize` in Phase 3): release leases, sweep leftover
    processes, render executive `report.md` + offline `report.html`
```

### 4.2 Script Architecture & Layering DAG

Scripts live under `skills/.experimental/prune-dependencies/scripts/` and run
directly on Node.js **22.18+** (native TypeScript, zero external dependencies),
alongside the existing Python 3.11+ stdlib `scripts/lockweight.py`.

Strict acyclic DAG enforced by `test/architecture.test.ts`:
`cli.ts` → `commands/*` → `lib/*` → `lib/types.ts` (zero relative imports).
`lib/` never imports `commands/` or `cli.ts`; `commands/` never imports sibling
`commands/` modules; zero import cycles.

| Layer | Module | Responsibility |
|---|---|---|
| Entry | `cli.ts` | Root command router (`config`, `init-run`, `discover`, `workspace`, `spawn`, `emit`, `report`, `monitor`, `finalize`, `version`) |
| Commands | `commands/summary.ts` | Read-only `config summary` preview of mode, scope, agents, and settings |
| | `commands/discover.ts` | Resolve single repo or owner fleet via git/`gh`, apply `exclude_repos`, check leases, list open/recent `prune-deps/*` PRs |
| | `commands/workspace.ts` | `audit-prepare`, `prepare`, `verify-prepare`, `diff-scope`, state-backed `push`, `cleanup` |
| | `commands/spawn.ts` | `--check [--probe]` preflight & worker/verifier harness invocation with guarded isolation |
| | `commands/emit.ts` | Append `events.ndjson`, upsert repo/candidate state, record audit results and native verifier verdicts |
| | `commands/finalize.ts` | Release repo leases, sweep leftover worktree processes, mark run finished |
| Core libs | `lib/types.ts` | Shared types and constants (zero relative imports) |
| | `lib/args.ts`, `lib/exec.ts` | Strict CLI flag parser (`UsageError` exit 2) and async subprocess runner |
| | `lib/config.ts` | Layered XDG config (`~/.config/prune-dependencies/config.json`), tighten-only repo-local `.prune-dependencies.json`, `--set` overrides, immutable run snapshot |
| | `lib/state.ts` | Atomic JSON, advisory file locks, `run.json`, `events.ndjson`, per-repo & per-candidate state, `--from-audit` reader |
| | `lib/security.ts` | Env scrubbing (`dependency-exec` / `harness`), `<untrusted_input>` wrapping, lifecycle-script diff detection, secret redaction, strict `VERDICT:` / `HEAD_SHA:` parser (`APPROVE` \| `REQUEST_CHANGES` \| `REJECT`) |
| | `lib/git.ts` | Bare-mirror cache, mirror locks, audit/worker/verifier worktrees, leftover branch detection, diff-scope, SHA-pinned push |
| | `lib/leases.ts`, `lib/processes.ts`, `lib/finalize.ts` | Per-repo writing leases, leftover worktree process termination, run finalization |
| | `lib/harnesses.ts`, `lib/preflight.ts`, `lib/verifier-guard.ts` | Harness spec parsing (`harness[:model][@effort]` and `harness[:model[:effort]]`), offline checks + 7-day cached live probes, non-interactive CLI spawning (`codex`, `claude`, `pi`, `antigravity`), worker/proof tamper snapshots |
| | `lib/skill-build.ts` | Content hash build id across `SKILL.md`, `references/`, `scripts/` |
| Lockfiles | `lockweight.py` | Existing Python 3.11+ stdlib lockfile weight parser (npm, pnpm, Yarn, Bun, uv, Poetry, Bundler, Go) |

### 4.3 Generic inventory method (any stack)

Tools speed this up; the method does not depend on them.

1. **Find manifests.** Look for known manifests (`package.json`, `Gemfile`,
   `pyproject.toml`, `requirements*.txt`, `go.mod`, `Cargo.toml`, `composer.json`,
   `pom.xml`, `build.gradle*`, `*.csproj`, `mix.exs`, `Package.swift`, …) and
   their lockfiles. For an unfamiliar stack, read the build files and README to
   learn how dependencies are declared, and say so in the report.
2. **Group by role.** Runtime vs dev/test vs build/tooling vs optional/peer.
   Workspaces/monorepos are inventoried per package.
3. **Measure the used surface.** Search for import/require/use statements of
   each package and list the symbols actually used and the number of call
   sites.
4. **Find implicit usage before calling anything unused.** Framework autoloading
   (Rails `Bundler.require`), plugin names in config files (ESLint, Babel,
   PostCSS, pytest, Jest presets), CLI binaries in `scripts`, Makefiles, CI
   workflows, Dockerfiles, Procfiles, entry points, type-only packages, and
   peer dependencies.
5. **Weigh it.** Transitive count, exclusive count, published runtime closure,
   and install-script signals via `scripts/lockweight.py`.
6. **Registry & health signals.** Last release, maintainer count, deprecation
   notices, open advisories (OSV `querybatch`), OpenSSF Scorecard, and license.

### 4.4 Classification

| Verdict | Use when | Typical evidence |
|---|---|---|
| `remove` | Nothing references it, directly or implicitly | Empty usage search + implicit-usage checklist clear (+ Knip/deptry agreement) |
| `replace-native` | The language/runtime/standard library now does it | Supported runtime floor has the API (e.g. `fetch`, `structuredClone`, `tomllib`, `slices`) |
| `swap` | A lighter or better-maintained library does the same job | Smaller transitive tree, active maintenance, compatible API (e.g. `fast-glob` → `tinyglobby`) |
| `inline` | Micro-utility or narrow slice of a larger library, testable, permissive license | Small used surface, few call sites, ≤ ~50 lines to reimplement |
| `vendor` | Upstream abandoned or needs a local patch, small, permissive license, and we accept owning updates | Stale upstream, no maintained alternative, used surface too big to inline |
| `keep` | Earns its place | Broad use, healthy upstream, no lighter alternative |
| `trim` | The package stays, but unused components of it are loaded | Rails frameworks in `config/application.rb`, Django `INSTALLED_APPS`, Spring starters |
| `regroup` | Used, but declared in a wider scope than needed | Deploy tool in production group; dev tools published as a package extra |
| `keep-core` | Never home-roll domain (decision 9) | Domain match; `remove`, `replace-native`, `swap`, `trim`, and `regroup` remain possible |

Each candidate gets ordinal **payoff**, **effort**, **risk**, and **confidence**
(low/medium/high) with a one-line reason.

### 4.5 Observability & Reports (Phase 3)

Written under `${XDG_STATE_HOME:-~/.local/state}/prune-dependencies/runs/<runId>/`:

- **`monitor` / `monitor --web`:** live ANSI TUI and localhost (`127.0.0.1`)
  HTTP + SSE dashboard watching `events.ndjson` and per-repo/per-candidate
  `state.json`, with `--demo` fixture mode for iterating on the UI.
- **`report.md` & offline `report.html`:** inverted-pyramid fleet or single-repo
  report containing:
  1. Headline scoreboard (repos audited, candidates by verdict, draft PRs opened,
     total direct/transitive packages removable, urgent OSV & ledger alerts).
  2. **Recommended shortlist** (filterable in HTML by repo, verdict, payoff, risk)
     sorted by payoff vs effort+risk, including cross-repo duplicate opportunities.
  3. **Phase B Execution Cards** (per pursued candidate: draft PR link, metric
     deltas, proof outputs, embedded terminal captures/screenshots, verifier
     verdict + all review rounds & non-blocking warnings, token/cost usage).
  4. **Out of scope: upgrades** (OSV advisories handed off to Renovate).
  5. **Ledger re-checks** & **Previously decided** summaries.
  6. **Kept dependencies** (collapsed) and **Suggested guardrails** (not applied).

### 4.6 Execution, Proof, Verifier & Ledger

See `references/worker-playbook.md`, `references/verifier-playbook.md`, and
`references/report-and-ledger.md` for full contracts:

- **Three proof paths:** Characterization (commit 1 tests on old dep → commit 2
  change without touching commit 1 tests → commit 3 ledger), Removal (change +
  ledger + implicit-usage checklist + clean build/test/boot check), Differential
  (throwaway old-vs-new harness in run dir, confidence lowered one level).
- **Clean reinstall** before final test run; metric deltas from `lockweight.py`;
  pseudo-terminal capture or screenshots when user-visible.
- **Guarded Blind Verifier:** runs in its own detached verify worktree with
  GitHub write credentials stripped; worker worktree, common git dir, and
  `proof/` are tamper-checked before and after; `VERDICT: APPROVE |
  REQUEST_CHANGES | REJECT` + exact 40-char `HEAD_SHA` persisted in
  `verifier.json`. Max 2 fix cycles (`REQUEST_CHANGES`), setup failures do not
  consume a round.
- **Ledger:** `docs/dependency-decisions/<ecosystem>--<package-slug>.md` (plus
  `--<workspace-slug>` when workspace-scoped), committed with each draft PR
  (never includes `pr:` so HEAD stays at the verified SHA). Researched `keep`
  and `not-pursued` entries go into one optional separate draft ledger PR via
  `workspace push --ledger-only`.

---

## 5. Implementation Phases

### Phase 0 — Design plan + experimental scaffold *(done, PR #27)*
- Initial design plan and `skills/.experimental/prune-dependencies/SKILL.md` +
  reference playbooks.

### Phase 1 — Dogfood the audit *(done, PR #28)*
- Audited three repos read-only by hand: a published TypeScript CLI (`hotella`,
  337 npm packages), a Python CLI (`monarch-cli`, 67 packages), and a private
  Rails + Svelte app (127 gems, 342 npm packages).
- Zero false `remove` verdicts vs 15+ false positives from raw Knip/deptry.
- Folded in decisions 7, 15, 19, 20, and 21 (`trim`/`regroup`, fresh audit
  worktree, published runtime closure, OSV `querybatch`, `git log -S`,
  framework components, "Out of scope: upgrades").

### Phase 2a — Lockfile helper + initial execution dogfooding *(done, PR #29)*
- Built zero-dependency `scripts/lockweight.py` (Python 3.11+ stdlib) with 14
  unit tests (`test_lockweight.py`), verified against Phase 1 repos and real
  lockfiles from npm, pnpm, Yarn classic/Berry, Bun, uv, Poetry, Bundler, and Go.
- Ran `remove` and `replace-native` end-to-end through blind verifiers to draft
  PRs on three repos (`hotella#82`, `monarch-cli#107`, private Rails app),
  capturing 11 execution learnings (lockfile header drift, check-only baselines,
  rendered-output characterization, PTY CLI proof, Rails `variant_processor`,
  keeping PR bodies out of verifier inputs, reading PR URL from `gh pr view`).
- Added configurable `--worker` / `--verifier` specs (`references/agents.md`).

### Phase 2b — Thin Node 22.18+ TypeScript CLI core *(done)*
- Revise this design plan for monthly fleet cadence, two-step `--from-audit`
  workflow, durable state, guarded verifiers, and dashboard/HTML reporting.
- Implement the zero-dependency Node 22.18+ TypeScript CLI core under
  `skills/.experimental/prune-dependencies/scripts/`:
  - `config` (`show`, `path`, `validate`, `keys`, `summary`) + `--set` overrides
  - `init-run` (config snapshot, agent preflight, skill build stamp, `--from-audit`)
  - `discover` (single repo or owner fleet, `exclude_repos`, repo leases, existing `prune-deps/*` PR detection)
  - `workspace` (`audit-prepare`, `prepare` with leftover-branch detection, `verify-prepare`, `diff-scope`, state-backed `push`, `cleanup` with leftover process sweep)
  - `spawn` (`--check [--probe]`, worker/verifier invocation with scrubbed envs, write-lock, worker/proof tamper guard, `verifier.json` persistence)
  - `emit` (append `events.ndjson`, persist repo/candidate state and native verifier verdicts)
  - `finalize` (release repo leases, sweep leftover worktree processes, stamp `finishedAt`)
  - `version` (build content hash)
- Unit test suite under `skills/.experimental/prune-dependencies/test/` including
  `architecture.test.ts` enforcing the strict DAG and `SKILL.md <= 400` lines;
  wire into `scripts/test.sh`.
- Update `SKILL.md` (progressive disclosure, `<= 400` lines) and `references/`
  (`usage.md`, `config-schema.md`, updated `agents.md` / playbooks) to use the
  CLI while keeping `scripts/lockweight.py`.

### Phase 3a — Live Monitor, Usage Attribution & Offline `report.html` *(done)*
- Implemented `lib/session-stats.ts`, `lib/run-view.ts`, lazily loaded
  `lib/demo-fixture.ts`, `lib/monitor/{data,tui,web}.ts`,
  `scripts/assets/dashboard.html`, `commands/monitor.ts`, and
  `commands/report.ts` (rendering inverted-pyramid `report.md` and
  self-contained offline `report.html` with cross-repo duplicate detection,
  filterable fleet shortlist, Phase B detail cards with proofs/verifier rounds,
  OSV upgrade handoffs, ledger re-checks, leftover processes, and usage stats).
- Added unit tests for `session-stats`, `report`, and `monitor` plus strict
  layering/lazy-demo checks in `architecture.test.ts`.

### Phase 3b — Fleet Audit Dogfooding *(next)*
- Dogfood a real monthly `--audit-only --owner <owner>` fleet run across
  multiple repos (including a Go repo and a repo in a stack with no listed
  accelerators) and iterate on the web UI / HTML report using `monitor --demo`.

### Phase 4 — Remaining Execution Lanes & Second-Run Ledger Flow
- Dogfood `--from-audit <runId>` execution across `trim`, `regroup`, `inline`,
  `swap`, and `vendor` lanes (characterization + differential harnesses) using
  both native and external CLI verifiers (e.g. `codex`).
- Validate second-run ledger re-checks and skipping/noting existing open or
  closed-unmerged `prune-deps/*` PRs across monthly runs.

### Phase 5 — Harden, Optional Remote Execution & Graduate
- Evaluate adding a `SandboxProvider` / `boat.dev` remote-execution seam if
  fleet Phase B runs show local resource/toolchain contention.
- Decide whether a small ledger parser helper is warranted.
- Run routing checks against `renovate-update-dependencies` (`docs/routing-checks.md`).
- Promote to `skills/prune-dependencies/`, add to `README.md` and `CHANGELOG.md`,
  and condense this plan into `docs/decisions/prune-dependencies.md`.

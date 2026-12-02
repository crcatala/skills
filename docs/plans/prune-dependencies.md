# Design Plan: `prune-dependencies`

> **Status:** Phases 0 and 1 done (scaffold; audit dogfooded on three repos and tuned). Phase 2 in progress: lockfile helper done; `remove` and `replace-native` lanes run end to end on three repos. December 2026.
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

We want a **manually invoked, roughly quarterly** skill that:

1. **Audits** a repository's dependencies in *any* stack, using
   ecosystem-specific tools when present and a generic method when not.
2. **Classifies** each direct dependency with a shared vocabulary of verdicts
   and an evidence-backed rubric (payoff, effort, risk, confidence).
3. **Researches** only the ambiguous candidates, not the whole tree.
4. **Lets the user choose** which candidates to act on.
5. **Executes** the chosen ones as isolated workers, each producing a **draft
   PR** that removes or replaces the dependency with behavior-preserving proof:
   characterization or differential tests, before/after test runs, metric
   deltas, and screenshots when the change is user-visible.
6. **Remembers** its decisions between runs, so the next quarter starts from
   last quarter's conclusions and re-checks vendored or inlined code for new
   upstream advisories.

### Non-goals (v1)

- Upgrading dependencies (that is `renovate-update-dependencies`).
- Merging anything. Every output is a draft PR for human review.
- Fleet-wide runs across many repositories.
- Overriding or pinning transitive dependencies directly.
- Rewriting anything in the "never home-roll" domains (§4.3), unless the user
  explicitly overrides for a specific package.
- Installing linters/CI guardrails on its own (it may *suggest* them).

---

## 3. Key Decisions & Rationale

| # | Decision | Choice | Rationale |
|---|---|---|---|
| 1 | **Separate skill** | New `prune-dependencies`, not a mode of `renovate-update-dependencies` | Different question (*keep?* vs *upgrade?*), cadence (quarterly vs continuous), input (manifests vs open PRs) and risk (rewrites code vs bumps versions). The Renovate plan explicitly defers a "remove/rewrite dependency" lane; this is that lane, owned separately. Fewer dependencies also means fewer Renovate PRs. |
| 2 | **Name** | `prune-dependencies` | Verb–noun like the rest of the repo (`review-branch`, `create-pr`). "Prune" states the intent. "Audit" was rejected because it collides with `npm audit` / `bundle audit` (vulnerability scanning). |
| 3 | **Invocation** | User-invoked only (`disable-model-invocation: true`) | It is an occasional, deliberate workflow that can open several PRs; it should never trigger from an unrelated prompt. Keeps the description out of the model's context. |
| 4 | **Two phases with a human gate** | Phase A: read-only audit → report, running no project code in the user's checkout (tools that load config or build files, such as Knip, `bundle` or Maven, only in a throwaway worktree with the user's agreement). Gate: user picks candidates and parallelism. Phase B: workers → draft PRs. | The audit is cheap and safe; execution rewrites code. Splitting them lets the user run `--audit-only` and decide later. Asking before spawning workers also satisfies "only use subagents when the user asks" rules common in agent instructions. |
| 5 | **Stack-agnostic core, optional accelerators** | A generic method (manifests → usage surface → implicit usage → lockfile weight → registry signals) works for any language; per-ecosystem tools (Knip, deptry, `go mod why`, …) are optional speed-ups whose output is evidence, not verdicts | The user's repos are mostly JS/TS, then Ruby and Python, occasionally Go, and agents now build in whatever stack. A skill that only works with Knip would miss half the repos. Tools are also often absent or misconfigured, so the generic path must stand alone. |
| 6 | **Unit of analysis** | Direct dependencies only; transitive weight is reported as a payoff signal | You can only act on what you declare. Swapping a direct dependency is how a transitive subtree goes away. |
| 7 | **Verdict vocabulary** | Nine verdicts: `remove`, `trim`, `replace-native`, `swap`, `regroup`, `inline`, `vendor`, `keep`, `keep-core` (never home-roll) | Mirrors e18e's native/micro-utility/preferred buckets, adds the unused and vendored cases, and gives "keep" two flavors so the report shows *why* something stays. `trim` (stop loading unused parts of a meta-package, such as Rails frameworks) and `regroup` (move to a narrower scope, such as a deploy tool out of the production group) were added after Phase 1: both were real findings with no category. |
| 8 | **Rubric** | Ordinal levels (low/medium/high) for payoff, effort, risk and confidence, each with one line of evidence; no weighted numeric score | Models are poorly calibrated with numbers; ordinal levels with cited evidence are easier to review and harder to game. The report sorts by payoff vs effort+risk. |
| 9 | **Hard "never home-roll" list** | Crypto, TLS, auth/sessions/tokens, HTML/SQL sanitization, time zones and calendars, complex format parsers, DB drivers, framework cores, native bindings | Subtle-bug domains where an upstream fix *is* the product. Allowed verdicts: `remove` (unused), `replace-native` (the platform's maintainers own the bugs, e.g. `node-fetch` → `fetch`, `pytz` → `zoneinfo`), `swap` to another maintained library, or `keep-core`. `inline`/`vendor`/hand rewrites need an explicit per-package user override. |
| 10 | **Research on demand** | Web/registry research only for candidates, capped (default 15), and package text treated as untrusted data | A repo can have hundreds of dependencies; researching all of them is slow and expensive. Obvious keeps (frameworks, test runners in use) need no research. Package READMEs and changelogs can carry prompt injection. |
| 11 | **Proof standard** | Commit 1 adds characterization tests that pass against the *current* dependency; commit 2 replaces it and those tests must pass unchanged. When no test harness exists, a differential harness (old vs new over edge-case and generated inputs) runs outside the repo and its output is attached. Plus before/after suite results, metric deltas, and screenshots only when the change is user-visible | Behavior preservation is the whole claim, and tests pinned *before* the swap are the strongest evidence. The commit split makes it checkable: the verifier confirms commit 1 is green on the old code and that commit 2 does not touch those tests. Screenshots prove little for a string helper, so they are conditional. |
| 12 | **Blind verifier on every PR** | A fresh-context reviewer gets the diff, the used-surface inventory and the proof, but not the worker's rationale; it must return `VERDICT: APPROVE` for the exact HEAD SHA being pushed before a draft PR is opened; without a fresh-context reviewer the branch stays local as `unverified` | Every Phase B PR rewrites code by definition. A persuasive worker write-up is the main source of confirmation bias, and an agent reviewing its own work is the extreme case. Pinning the SHA stops a stale approval from covering later commits. |
| 13 | **Draft PRs only, one per dependency** | Never merge; one PR per dependency (or one per tightly coupled group, such as a plugin family) | Keeps blast radius, review and `git revert` small. Nothing merges without a human, so the heavy merge-gate machinery from the Renovate skill is unnecessary here. |
| 14 | **Decision ledger in the target repo** | One Markdown file per dependency under `docs/dependency-decisions/` (path overridable), plus a provenance header on inlined/vendored code | The skill runs quarterly; without memory it re-litigates last quarter's "keep" decisions. One file per dependency avoids merge conflicts between parallel PRs. Provenance (source package, version, license, date) is what lets the next run re-check upstream advisories and keeps license notices intact. Committing it makes the reasoning reviewable by the team, not just the agent. |
| 15 | **Prose first; one helper where dogfooding proved it** | Prose skill plus reference playbooks; the agent runs ecosystem commands directly | Unlike the Renovate skill, nothing here merges, so there are no merge-time invariants that scripts must enforce. Inventory logic varies by stack and is better left to the agent while the rubric is still being tuned. **Revisited after Phase 1:** computing per-dependency closure meant hand-writing a parser per lockfile format (pnpm v9 multi-document, package-lock v3, uv.lock, Gemfile.lock), the slowest and most error-prone part of each audit. A zero-dependency lockfile-weight helper is now planned for Phase 2. |
| 16 | **Isolation & supply-chain hygiene** | Each worker uses its own `git worktree` off the default branch; installs are frozen, run with lifecycle scripts disabled where the package manager supports it, keep virtualenvs and gem paths in the run dir, and are redone from scratch before the final test run; vendored code is copied from the registry artifact at the *locked* version (checksum checked against the lockfile where possible), never from a repo's default branch | Workers must not dirty the user's checkout or run untrusted install scripts. Copying from the locked artifact ensures the vendored code is what was already running, not newer unreviewed code. |
| 17 | **License guardrails** | Inline/vendor only permissive licenses and keep the notice; copyleft (GPL/LGPL/AGPL/MPL/EPL) or unknown licenses force `keep` or `swap`, never inline/vendor or "clean-room" rewrite | The `chardet` dispute shows that agent rewrites of copyleft code are contested; the skill should not create that question for the user. |
| 18 | **Portability** | No Claude-only syntax, `SKILL.md` < 500 lines, detail in `references/`; harness-native subagents when available, otherwise sequential in-session execution | Required by `docs/authoring.md`; the skill must run in Claude Code, pi and other harnesses. |
| 19 | **Audit a fresh worktree by default** | Phase A reads a detached worktree at `origin/<default>` in the run dir; `--here` audits the current checkout | Phase 1 audits ran on fresh copies because local checkouts were behind; it is also the only way to guarantee the audit never touches the user's working tree, and it gives config-loading tools (Knip) a throwaway place to run. Full history is required to explain why a dependency was added (a shallow clone hid it). |
| 20 | **Payoff counts the tree that ships** | Published runtime closure for packages on a registry; production install for apps | In a published CLI a runtime dependency (`ora`) looked free in the repo ("exclusive 0", because dev tools shared its packages) yet added 16 of ~47 packages for users. |
| 21 | **Advisory scan, upgrades handed off** | One OSV `querybatch` over every lockfile package; advisories in unused components raise removal payoff; advisories that need an upgrade go in an "Out of scope: upgrades" section | Cheap (hundreds of packages per request) and it surfaced an urgent framework security release in Phase 1. Upgrading stays with Renovate / `renovate-update-dependencies` to keep the two skills' scopes apart. |
| 22 | **Configurable worker and verifier agents** | `--worker` and `--verifier` take `harness[:model][@effort]` (`native`, `self`, or an agent CLI such as `claude`, `codex`, `pi`), shown at the gate and recorded in the PR footer; defaults unchanged; an unavailable choice is reported, never silently replaced | Cross-model review is the point of a blind verifier, and which model is strongest at review changes faster than the skill. Mapping to CLI flags lives in `references/agents.md` so `SKILL.md` stays harness-neutral. |

### Explicitly deferred

- Fleet / multi-repo runs (`--owner`, `--all`).
- Helper scripts and machine-readable state (see decision 15).
- Auto-adding prevention guardrails (Knip in CI, e18e ESLint rule, AGENTS.md
  "justify new dependencies" rule, `min-release-age`). v1 only suggests them in
  the report.
- Language-server-based precise usage analysis (v1 uses search + tooling).
- Tested runs with external-harness workers or verifiers. `--worker` and
  `--verifier` accept agent CLIs (decision 22), but only the native subagent
  verifier has been dogfooded so far.
- Recognizing open or closed-unmerged `prune-deps/*` PRs from earlier runs, so
  they are not re-proposed (Phase 3, with the second-run ledger work).
- Reusing or cleaning up branches left by earlier runs; v1 stops and asks
  when `prune-deps/<slug>` already exists (Phase 2).
- In-repo tests for inlined code in repos without a test framework; v1 keeps
  the differential harness local (revisit with Phase 3 evidence).

---

## 4. Design

### 4.1 Flow

```text
/prune-dependencies [--audit-only] [--here] [--max-candidates N] [--parallel N] [notes]
  │
  ▼ Phase A — Audit (read-only)
  1. Preflight: default branch, run dir, detached audit worktree at
     origin/<default> (full history), read ledger
  2. Inventory: manifests → direct deps (runtime/dev/build/optional), workspaces
  3. Evidence per dep: usage surface, implicit usage, why it was added,
     framework components, transitive/published weight, source, install
     scripts, registry/maintenance signals, license; OSV scan of every
     lockfile package
  4. Triage: obvious keeps out; candidates classified with rubric
  5. Research (capped): ambiguous candidates only
  6. Ledger re-checks: vendored/inlined items vs upstream advisories
  7. Report → run dir (report.md + inventory.md)
  │
  ▼ Gate — user picks candidates + parallelism (or stops: --audit-only)
  │
  ▼ Phase B — Execute (per chosen dependency, in parallel up to N)
  1. Worktree + branch prune-deps/<slug>
  2. Worker: characterization tests (commit 1) → replace (commit 2) → ledger (commit 3)
  3. Proof: suite before/after, metric deltas, screenshots if user-visible
  4. Blind verifier → APPROVE / REQUEST_CHANGES (max 2 rounds) / REJECT
  5. Push + draft PR (approved) or record as not-pursued in ledger
  │
  ▼ Summary: PR links, rejections, suggested guardrails
```

### 4.2 Generic inventory method (any stack)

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
   sites. "Uses 3 of lodash's ~300 functions in 4 files" is the signal that
   makes `inline` realistic.
4. **Find implicit usage before calling anything unused.** Packages are often
   used without an import: framework autoloading (Rails `Bundler.require`),
   plugin names in config files (ESLint, Babel, PostCSS, pytest, Jest
   presets), CLI binaries in `scripts`, Makefiles, CI workflows, Dockerfiles,
   Procfiles, entry points, type-only packages, and peer dependencies required
   by another package. A dependency is `remove` only when none of these
   reference it.
5. **Weigh it.** Transitive count from the lockfile, presence of install
   scripts / native extensions, and (when measurable) install or bundle size.
6. **Registry & health signals.** Last release, maintainer count, deprecation
   notices, open advisories (OSV covers every major ecosystem), OpenSSF
   Scorecard and license (deps.dev where supported).

### 4.3 Classification

| Verdict | Use when | Typical evidence |
|---|---|---|
| `remove` | Nothing references it, directly or implicitly | Empty usage search + implicit-usage checklist clear (+ Knip/deptry agreement) |
| `replace-native` | The language/runtime/standard library now does it | Supported runtime floor has the API (e.g. `fetch`, `structuredClone`, `tomllib`, `slices`) |
| `swap` | A lighter or better-maintained library does the same job | Smaller transitive tree, active maintenance, compatible API (e.g. `fast-glob` → `tinyglobby`) |
| `inline` | Micro-utility or narrow slice of a larger library, testable, permissive license | Small used surface, few call sites, ≤ ~50 lines to reimplement |
| `vendor` | Upstream abandoned or needs a local patch, small, permissive license, and we accept owning updates | Stale upstream, no maintained alternative, used surface too big to inline |
| `keep` | Earns its place | Broad use, healthy upstream, no lighter alternative |
| `trim` | The package stays, but unused components of it are loaded | Rails frameworks required in `config/application.rb`, Django `INSTALLED_APPS`, Spring starters with no models/routes/config using them |
| `regroup` | Used, but declared in a wider scope than needed | Deploy tool in the production group; dev tools published as a package extra |
| `keep-core` | Never home-roll domain (decision 9) | Domain match; `remove`, `replace-native`, `swap`, `trim` and `regroup` remain possible |

Each candidate gets **payoff** (supply-chain exposure removed, transitive
weight, runtime vs dev, install scripts), **effort** (used surface, call sites),
**risk** (domain subtlety, test coverage of call sites, user-visible behavior)
and **confidence** (how complete the evidence is), each low/medium/high with a
one-line reason. Runtime dependencies and ones with install scripts weigh more
than dev-only tooling, but an unused dev dependency is still a near-free win.

### 4.4 Report

Written to the run dir (`${XDG_STATE_HOME:-~/.local/state}/prune-dependencies/<owner>-<repo>/<timestamp>/`),
inverted-pyramid:

1. One-paragraph summary: direct deps by role, candidates by verdict, the
   expected reduction if all quick wins land.
2. **Recommended shortlist** table sorted by payoff vs effort+risk.
3. Ledger re-checks (vendored/inlined code with new upstream advisories).
4. Previously decided (honored from the ledger, with re-open triggers met or not).
5. Kept dependencies, collapsed, with one-line reasons.
6. Suggested guardrails (not applied).

### 4.5 Execution, proof and verification

See `references/worker-playbook.md` and `references/verifier-playbook.md` in
the skill for the full contracts. Summary:

Three proof paths:

- **Characterization** (default): commit 1 adds characterization tests for
  the used surface, run against the current dependency (must pass). Commit 2
  makes the change and must not modify commit 1's tests. Commit 3 adds the
  ledger entry. If a commit-1 test was wrong about the *old* behavior, the
  worker may fix it, but must log the change with base-run evidence; the
  verifier compares the log against the saved first version.
- **Removal** (`remove`): change + ledger commits; proof is the
  implicit-usage checklist plus a clean build/typecheck/test run.
- **Differential** (no test harness in the repo): change + ledger commits; a
  throwaway harness in the run dir compares old vs new over edge cases and
  generated inputs, the verifier re-runs it, and confidence is lowered one
  level.

The "after" test run always comes from a clean reinstall, so a removed package
left in `node_modules` or a virtualenv cannot keep tests passing.
- **Metric deltas:** direct and transitive dependency counts from the lockfile,
  install/bundle size when measurable.
- **Visual proof** only when behavior is user-visible (UI components,
  formatting shown to users, CLI output).
- **Blind verifier:** fresh context in its own detached worktree, gets diff +
  used-surface inventory + proof outputs + the HEAD SHA under review; checks
  the path's behavior evidence, that tests were not weakened,
  all call sites migrated (including implicit ones), license/provenance header
  present, no never-home-roll violation. Returns `VERDICT: APPROVE`,
  `REQUEST_CHANGES` (back to worker, max two rounds) or `REJECT` (no PR;
  recorded as `not-pursued` with the reason in the run summary, and in the
  ledger PR if the user opted in). A draft PR is pushed only if the
  verdict's `HEAD_SHA` equals the worktree HEAD and the PR's head. If no
  fresh-context reviewer is available (no subagent tool and no other agent CLI
  the user allows), the branch stays local as `unverified`; the agent never
  verifies its own work.

### 4.6 Ledger

`docs/dependency-decisions/<ecosystem>--<package-slug>.md` (directory
overridable with `--ledger-dir`), one per dependency the skill has decided on,
including `keep` decisions that took research. A `--<workspace-slug>` suffix and
`workspace:` field scope a decision to one workspace of a monorepo:

```markdown
---
package: lodash
ecosystem: npm
workspace: packages/web    # optional
verdict: inline            # remove | replace-native | swap | inline | vendor | keep | keep-core | not-pursued
decided: 2026-12-02
source_version: 4.17.21    # for inline/vendor: what the code was derived from
license: MIT
replacement: src/lib/collections.ts
revisit: 2027-06-01        # or a trigger, e.g. "if runtime floor reaches Node 24"
---
One paragraph: why, the used surface, and what would change the decision.
```

There is no `pr:` field: the entry is committed before the PR exists, and
adding it later would move the branch past the verified commit. Each draft PR
carries its own ledger entry. Researched `keep` decisions and
`not-pursued` results go into one separate draft "ledger" PR at the end of the
run, only if the user opts in at the gate; obvious keeps are never recorded.
Inlined/vendored files carry a short provenance header naming the source
package, version, license and ledger file.

---

## 5. Implementation Phases

### Phase 0 — Design plan + experimental scaffold *(done)*
- This plan.
- `skills/.experimental/prune-dependencies/SKILL.md` with the end-to-end flow.
- `references/`: classification rubric, ecosystem accelerators, worker
  playbook, verifier playbook, report and ledger templates.

### Phase 1 — Dogfood the audit *(done)*
- Run `--audit-only` on at least one JS/TS, one Ruby and one Python repo (plus
  a Go repo if handy) and one repo in a stack without accelerators listed.
- Tune the rubric, the implicit-usage checklist (false `remove`s are the
  biggest risk), the research cap, and report readability.

**Results (2026-12-02).** Audited three repos read-only, following the skill
by hand: a published TypeScript CLI (hotella, 337 npm packages), a Python CLI
(monarch-cli, 67 packages) and a private Rails + Svelte app (127 gems, 342 npm
packages). Go and a stack without accelerators were not covered.

- *Outcomes matched expectations:* the lean Python CLI came back mostly
  `keep` (one unused dev dependency); the TypeScript CLI had three real wins
  (a spinner library adding 16 packages for users, a pinned compiler preview
  redundant with the stable compiler, a color library replaceable by
  `util.styleText`); the template-born Rails app had the most (unused Rails
  frameworks with open advisories and the gems/system libraries kept for them,
  a git-sourced gem tracking `master`, two unused npm packages).
- *No false `remove` by the skill.* Cross-checking in throwaway clones, Knip
  and deptry agreed on every `remove` (or missed it through their peer
  heuristics), while their raw output would have produced 15+ false removals
  (Vite Ruby entry points, CSS-only usage, CLI tools, config-registered
  plugins, name mapping without an installed environment). This confirms
  decision 5.
- *Changes made from the findings:* decisions 7, 15, 19, 20 and 21; a
  "why was it added" step (`git log -S`, manifest comments); a framework
  components section; git sources as a payoff signal; known tool false
  positives in `ecosystems.md`; an "Out of scope: upgrades" report section.
- The research cap never came into play; registry and OSV lookups were
  enough. Leave the default at 15 until a run hits it.

### Phase 2 — Lockfile helper + dogfood low-risk execution
- Zero-dependency lockfile-weight helper (decision 15): per direct dependency,
  closure, exclusive count, published runtime closure, install scripts and
  source, for pnpm, npm, Yarn, Bun, uv, Poetry, Bundler and Go; with tests.
  *Done:* `scripts/lockweight.py` (Python 3.11+ standard library, reads files
  only) with `test_lockweight.py`. It reproduces the Phase 1 hand counts on all
  three repos, and gave the same `ora` closure (16) on real lockfiles generated
  by npm, pnpm, Yarn classic and Berry, and bun. Known limits: pnpm v9 and Yarn/bun
  lockfiles do not record install scripts; Python environment markers are not
  evaluated; the Go closure is module-level.
- `remove`, `trim`, `regroup` and `replace-native` lanes end to end: worktree
  → proof → verifier → draft PR.
  *Done for `remove` and `replace-native`:* three candidates from the Phase 1
  shortlists, each ending in a draft PR after a blind verifier (a fresh-context
  agent on a different model) returned APPROVE at the pushed SHA:

  | Repo | Candidate | Lane / proof | Result |
  |---|---|---|---|
  | hotella (TS, pnpm) | kleur → `util.styleText` | replace-native / characterization (vitest) | 20 characterization tests pass on base and after; CLI help rendered identically cell by cell; suite also passes on the Node 22.22.2 floor; −1 runtime package |
  | monarch-cli (Python, uv) | drop `pytest-cov` | remove / removal (pytest) | suite, mypy, ruff and wheel smoke install pass from a fresh venv; −2 locked packages |
  | a private Rails + Svelte app | drop `image_processing` + `ruby-vips` (+ `libvips` in the image) | remove / removal + boot check (minitest) | 690 runs unchanged; boots in all three environments; routes identical; −3 gems |

  What the runs changed in the skill:
  - **Lockfile header drift:** the local uv (0.9) rewrote `uv.lock`
    `revision = 5` to `3`. The worker now checks the lockfile header is
    unchanged and relocks with a matching tool run in user space.
  - **Machine-specific baseline failures:** one test failed only at 80
    columns. Such variables are now pinned for both runs and noted in the
    proof.
  - **Check scripts that write:** hotella's `format` script rewrites files.
    The baseline now uses check variants and confirms `git status` is clean.
  - **Rendered output, not bytes:** kleur and `styleText` emit equivalent
    but different bytes (reset order). Characterization now asserts rendered
    meaning (text plus per-character style) and leaves out incidental
    old-library behavior that no call site relies on (kleur's global
    `enabled` flag), listing it in the PR body instead.
  - **Terminal proof:** pseudo-terminal captures compared per character
    beat screenshots for CLI output.
  - **Framework defaults:** removing the Active Storage image gems needs
    `variant_processor = :disabled` app-wide, or production logs a
    missing-gem warning on every boot. This was found by the boot check and
    added to the Ruby notes.
  - **Verifier blindness:** the PR body had sat in `proof/`, where the
    verifier reads. It now lives in `<run-dir>/pr/`.
  - **Gate consent:** the gate question now says it also approves the
    verifier agents, for users whose rules allow subagents only on request.
  - **`gh pr create` output:** it can print notices after the URL, and the
    search index lags, so B4 reads the URL from `gh pr view`.
  - **Runtimes:** missing runtimes (Ruby 4.0.10, Node 22.22.2) came prebuilt
    from mise in seconds; no system installs were needed.
  - **No container runtime:** without one, the Dockerfile change is checked
    by the repo's PR image-build workflow, and the PR says so.
- Still to run: the `trim` and `regroup` lanes (candidates exist in the
  Phase 1 reports: unused Rails frameworks, `kamal` in the default group).
- Confirm the commit-split proof works across test frameworks. *Partly done:*
  vitest (characterization), pytest and minitest (removal).
- Settle leftover-branch handling (the audit now reads the default branch by
  default; decision 19).
- Audit a Go repo and a repo in a stack with no listed accelerators.

### Phase 3 — Inline / swap / vendor lanes
- Characterization and differential harnesses on real candidates.
- Ledger re-check flow on a second run, including recognizing earlier
  `prune-deps/*` PRs that are still open or were closed without merging.

### Phase 4 — Harden and graduate
- Decide whether a ledger parser is warranted.
- Routing check against `renovate-update-dependencies` if both are promoted.
- Promote to `skills/prune-dependencies/`, add to README catalog and
  CHANGELOG, remove or condense this plan.

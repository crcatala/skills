# Report, Ledger and Provenance

## Run directory

`${XDG_STATE_HOME:-$HOME/.local/state}/prune-dependencies/<owner>-<repo>/<UTC timestamp>/`

```text
inventory.md        every direct dependency with evidence
report.md           the audit report (template below)
proof/<slug>/       per-candidate proof, PR body, differential harness
worktrees/<slug>/   worker worktrees (removed after each PR)
summary.md          end-of-run summary: PRs, not-pursued, re-check hits
```

Nothing in the run directory is committed to the target repo.

## `report.md` template

Inverted pyramid: the first screen should be enough to decide.

```markdown
# Dependency audit: <repo> (<date>)

<2–4 sentences: direct deps by role (e.g. 42 runtime, 61 dev), candidates by
verdict, expected reduction if the quick wins land (direct and transitive),
and anything urgent (ledger re-check hits, deprecated or advisory-laden
runtime deps).>

## Recommended shortlist

| # | Package | Role | Verdict | Payoff | Effort | Risk | Confidence | Why |
|---|---|---|---|---|---|---|---|---|
| 1 | node-fetch | runtime | replace-native | high | low | low | high | 3 call sites; Node 20 floor has fetch; 5 transitive pkgs |

## Ledger re-checks
<inlined/vendored code whose source package has advisories after source_version; or "None.">

## Previously decided
<package: verdict (date) — revisit trigger met? one line each>

## Other candidates
<lower-priority candidates, same columns, and what would raise their priority>

## Kept
<collapsed list: package — keep | keep-core — one-line reason>

## Suggested guardrails (not applied)
- <e.g. unused-dependency check in CI (Knip / deptry / go mod tidy diff)>
- <e.g. a line in the repo's agent instructions: prefer platform APIs; justify any new dependency in the PR>
- <e.g. minimum release age for new package versions; lifecycle scripts off by default>

## Method notes
<stacks found, tools used or unavailable, research cap, anything that lowered confidence>
```

## Ledger

Default directory `docs/dependency-decisions/` (override with
`--ledger-dir`). One file per decided dependency, named
`<ecosystem>--<package-slug>.md` (`npm--lodash.md`,
`npm--at-babel-core.md`, `rubygems--httparty.md`, `pypi--requests.md`,
`go--github.com-pkg-errors.md`), so parallel PRs never conflict.

```markdown
---
package: lodash
ecosystem: npm
verdict: inline            # remove | replace-native | swap | inline | vendor | keep | keep-core | not-pursued
decided: 2026-12-02
source_version: 4.17.21    # inline/vendor: the version the code was derived from; else the version removed or kept
license: MIT
replacement: src/lib/collections.ts   # inline/vendor path, swap target, or native API
revisit: 2027-06-01        # a date, or a trigger such as "runtime floor reaches Node 24"
pr: https://github.com/org/repo/pull/123
---

<One paragraph: the evidence behind the decision (used surface, payoff),
and what would change it.>
```

How entries reach the repo:

- Each draft PR includes its own ledger entry (worker commit 3).
- `keep` decisions that took research and `not-pursued` results (worker
  stopped or verifier rejected) go into one separate draft PR at the end of
  the run, only if the user said yes at the gate. Otherwise they stay in
  `summary.md`.
- Obvious keeps (framework, test runner) are never written to the ledger.

## Provenance header

At the top of every inlined or vendored file, in the language's comment
syntax:

```text
Derived from <package>@<version> (<license>), <upstream repository URL>.
Copyright <holder as stated in the original license>.
Only the APIs this project uses are implemented. Decision record:
<ledger path>. Re-check upstream advisories when the ledger says to.
```

For vendored directories, keep the original `LICENSE` (and `NOTICE` for
Apache-2.0) files next to the code and put the header in a `README` inside
the vendor directory.

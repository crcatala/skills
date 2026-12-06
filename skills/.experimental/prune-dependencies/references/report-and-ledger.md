# Report, Ledger and Provenance

## Run directory

`${XDG_STATE_HOME:-$HOME/.local/state}/prune-dependencies/<owner>-<repo>/<UTC timestamp>/`

```text
inventory.md        every direct dependency with evidence
report.md           the audit report (template below)
proof/<slug>/       per-candidate proof and differential harness (the verifier reads this)
pr/<slug>.md        PR body (kept out of proof/ so the verifier stays blind)
audit/              detached worktree at origin/<default> the audit reads (removed at the end)
worktrees/<slug>/   worker worktrees (removed after each PR, stop or reject)
verify/<slug>/      verifier worktrees (removed after each verdict)
agents/             prompts and full output of agents run through a CLI (--worker/--verifier)
env/<slug>/         virtualenvs, gem paths and other install state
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
runtime deps, upgrades to hand off). For a published package, give the
reduction in the published runtime closure too.>

## Recommended shortlist

| # | Package | Role | Verdict | Payoff | Effort | Risk | Confidence | Why |
|---|---|---|---|---|---|---|---|---|
| 1 | node-fetch | runtime | replace-native | high | low | low | high | 3 call sites; Node 20 floor has fetch; 5 transitive pkgs |

## Out of scope: upgrades
<advisories that need an upgrade, from the OSV lockfile scan: package@version, advisory ids, fixed version,
and which tool should handle it (Renovate, Dependabot, an upgrade skill); or "None.">

## Ledger re-checks
<inlined/vendored code whose source package has advisories affecting source_version, published since the entry's decided date; or "None.">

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
`--ledger-dir`). One file per decided dependency, so parallel PRs never
conflict.

**File name:** `<ecosystem>--<package-slug>.md`, where the slug is the
package name lowercased, a leading `@` replaced by `at-`, and every character
outside `[a-z0-9.-]` replaced by `-` (`npm--lodash.md`,
`npm--at-babel-core.md`, `rubygems--httparty.md`, `pypi--requests.md`,
`go--github.com-pkg-errors.md`).

- **Scoped to a workspace:** when a package is declared in more than one
  workspace and the decision applies to only one, append
  `--<workspace-slug>` (the manifest's directory, slugged the same way) and
  set `workspace:`. A file without `workspace:` applies repo-wide.
- **Coupled group** (for example a plugin family removed together): name the
  file after the primary package and list the others in `packages:`.
- **Second vendored copy:** if the same package is inlined or vendored twice
  at different versions, use one file per workspace as above, each with its
  own `source_version`.

```markdown
---
package: lodash
ecosystem: npm
workspace: packages/web    # optional; omit when the decision is repo-wide
packages: []               # optional; other packages in a coupled group
verdict: inline            # remove | trim | replace-native | swap | regroup | inline | vendor | keep | keep-core | not-pursued
decided: 2026-12-02
source_version: 4.17.21    # inline/vendor: the version the code was derived from; else the version removed or kept
license: MIT
replacement: src/lib/collections.ts   # inline/vendor path, swap target, or native API
revisit: 2027-06-01        # a date, or a trigger such as "runtime floor reaches Node 24"
---

<One paragraph: the evidence behind the decision (used surface, payoff),
and what would change it.>
```

There is no `pr:` field: the entry is committed before its PR exists, and
adding the link afterwards would move the branch past the verified commit.
Find the PR from history (`git log --format=%H -1 -- <ledger file>`, then
`gh pr list --search <sha> --state all`).

How entries reach the repo:

- Each draft PR includes its own ledger entry (the worker's last commit).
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

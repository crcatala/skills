# Report, Ledger and Provenance

## Run directory & `audit.json` schema

Run state lives under `${XDG_STATE_HOME:-$HOME/.local/state}/prune-dependencies/runs/<runId>/`
(see `references/config-schema.md`). Nothing in the run directory is committed to
the target repo.

In Phase A, write `<runDir>/repos/<repoKey>/audit.json` and pass it to
`cli.ts emit --repo-phase audited --audit-json <path>`, then run
`cli.ts report --run-dir <runDir>` to generate `report.md` and self-contained
offline `report.html`:

```json
{
  "shortlist": [
    {
      "slug": "node-fetch",
      "packageName": "node-fetch",
      "ecosystem": "npm",
      "role": "runtime",
      "verdict": "replace-native",
      "payoff": "high",
      "effort": "low",
      "risk": "low",
      "confidence": "high",
      "exclusivePackages": 6,
      "runtimeClosureDelta": -6,
      "reason": "3 call sites; Node 22 floor has native fetch; drops 6 transitive pkgs",
      "summary": "Use Node's built-in fetch: 3 call sites, drops 6 packages",
      "changeReason": "Kept last time as 'needed for Node 18'; the engines floor is now Node 22",
      "interactions": [{ "with": "undici", "note": "Moot if undici is removed first" }]
    }
  ],
  "osvUpgrades": [
    {
      "packageName": "vite",
      "version": "6.2.1",
      "ecosystem": "npm",
      "advisories": ["GHSA-xxxx"],
      "fixedVersion": "6.2.6",
      "handoffTo": "Renovate / upgrade workflow",
      "summary": "Keep Vite and upgrade to >= 6.2.6"
    }
  ],
  "ledgerRechecks": [
    {
      "packageName": "ms",
      "ecosystem": "npm",
      "verdict": "inline",
      "sourceVersion": "2.1.2",
      "decidedAt": "2026-08-14",
      "advisories": ["GHSA-yyyy"],
      "ledgerPath": "docs/dependency-decisions/npm--ms.md",
      "note": "Check input-length cap in src/lib/duration.ts"
    }
  ],
  "previouslyDecided": [
    {
      "packageName": "date-fns",
      "ecosystem": "npm",
      "verdict": "keep",
      "decidedAt": "2026-09-01",
      "revisitTriggered": false,
      "note": "Revisit when Temporal ships in Node LTS"
    }
  ],
  "keptDeps": [
    { "packageName": "zod", "ecosystem": "npm", "verdict": "keep", "reason": "Used in 38 handlers" }
  ],
  "suggestedGuardrails": ["Add knip check in CI", "Keep ignore-scripts=true in .npmrc"],
  "stacks": ["TypeScript (pnpm)"],
  "methodNotes": "Optional method/tool notes"
}
```

`cli.ts report` renders both `report.md` and a self-contained offline
`report.html`, ordered around what the user has to decide:

1. **Needs you** (Phase B): draft PRs to review, unverified or failed candidates.
2. **Decide**: shortlist items not yet taken into Phase B, one entry per package
   and verdict across repos, in tiers (quick wins / worth a look / risky, from
   payoff against effort, risk and confidence), numbered as the gate numbers
   them, with the `--from-audit <runId>` command to pursue them. Only items
   from finished audits are numbered (`--from-audit` loads nothing else).
3. **Since the last audit**: new, still open and resolved items, comparing each
   repo with its own latest earlier audit (found in the sibling run
   directories; runs that only reused an audit are skipped). An item's
   identity is its package and workspace.
4. Other Phase B results, run health, and the full numbered shortlist with
   `Excl` and `Runtime Δ` explained.
5. **Reference** (folded in `report.html`; empty sections left out): OSV
   upgrade handoffs, ledger re-checks, previously decided, kept deps, suggested
   guardrails, and agent usage.

`changeReason` is set only when the verdict differs from the repo's last audit
(`cli.ts previous-audit`): the new evidence or code change that justifies it.
A `keptDeps` entry takes it too, when the last audit had flagged the package.
The report shows it under the item, and labels items the last audit had kept
as "kept last time" (with the old reason) instead of "new", and repos audited at
the same commit as last time. `interactions` lists other shortlist items in the
same repo this one affects (`with` is their slug or package name); the report
shows them by gate number.

`summary` is optional: one plain-English line (what to do and why it pays, under
about 120 characters) shown in the Decide section. Without it the report uses
the first sentence of `reason`. For a group of packages, set `slug` to a short
name (`bundled-runtime-deps-to-dev`) or write `packageName` as
`"<group name> (<pkg>, <pkg>, …)"`: the report labels the group by that name and
its package count. For `swap` verdicts, populate `runtimeClosureDelta` with the
estimated **net** change (or explicitly note gross vs net in `reason` when the
replacement pulls in its own packages).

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

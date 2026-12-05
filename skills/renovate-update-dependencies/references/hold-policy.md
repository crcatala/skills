# Hold Policy & Executive Decision Brief Template

The default bias is **upgrade, migrate, prove, and merge** (`policy.bias: "upgrade"`).
Holding a PR for a human should be **rare and high-signal**—reserved for
genuine product, infrastructure, security, or verification boundaries, never
for effort size.

## 1. Do NOT Hold For

Work through these autonomously (Worker + Blind Verifier + CI):
- Large mechanical or structural refactors across many files, including a
  framework major with its official codemod and coupled bumps (adapter,
  compiler, plugin). Size alone is never a reason to hold; the owner accepts
  unattended merges of these once the Verifier approves and CI is green.
- A fix for a failure already red on the base branch (a date-dependent test, a
  flaky check) that blocks proving the upgrade. Keep it in its own commit,
  name it in `research.md` and the refactor summary, and keep it minimal; it
  goes through diff-scope and the Verifier like any other edit.
- Promoting a package that is **already in the lockfile at the diff base**
  (Renovate's last commit, before any of the skill's own commits) because the
  upgraded package depends on it (for example a migration that imports
  `@mswjs/interceptors`, which `msw` already installs) to a direct
  dependency. Pin it to the version the lockfile already resolves, and say in
  `research.md` which package brought it in.
- A Renovate PR that itself changes `.github/workflows/**` (a `node-version`,
  an Action bump). `policy.forbid_paths` limits only the agent's own edits;
  it doesn't make a PR need a human merge. Pinned Action ages are checked by
  `discover` and `safe-merge`.
- A changed workflow that **never ran on the PR** (a deploy, release or
  scheduled workflow; the green checks come from other workflows). Merge it;
  `discover` and `safe-merge` add a note naming the file, since its first
  real run comes after merge. One exception, handled by `safe-merge`, not by
  you: a workflow that publishes or deploys (secrets beyond `GITHUB_TOKEN`, a
  deployment `environment`, write permissions, a publish or deploy command)
  whose change is more than an Action ref or a version value ends as
  `ready-for-human-merge`. That is not a hold; the PR is still verified.
  The check works per run: a workflow that ran on the PR counts as run even
  if a job inside it was skipped by an `if:` (a deploy job gated on
  `refs/heads/main`). When the change is in such a job, say so in
  `research.md` and the summary.
- 1:1 API renames, import path moves, option restructurings, or type signature
  updates with clear behavioral equivalents.
- Test updates required because internal mocks/fixtures changed (while
  preserving behavioral assertions).
- Resolvable lockfile, peer-dependency, or rebase conflicts on Renovate's
  branch.
- Upgrading a tightly coupled peer pair that requires coordinated migration
  steps documented upstream.
- Dev-only typings or tooling whose major is newer than the repo's lowest
  supported runtime, for example `@types/node` 26 while `engines` still allows
  Node 22. Nothing changes at runtime; typecheck just stops catching newer
  APIs. Merge it when CI passes on every supported runtime. `discover` adds a
  note to the PR when it can read the floor (`engines.node`, else `.nvmrc` /
  `.node-version`), and `workspace prepare` / `rebase` recompute it from the
  PR's own tree, so a floor a sibling PR raised (or a non-default target
  branch) is reflected. The report and the PR comment show it with the
  Renovate rule that would cap the types. If discovery found no floor but CI or docs
  show one, say the same in `research.md` and the refactor summary. When the
  same run has a PR that raises the floor (`engines`, CI matrix), finish that
  one first so the typings bump is routine. Follow an existing cap (a Renovate
  `allowedVersions` rule, or typings deliberately pinned to the floor) if the
  repo already has one. Don't add a cap or close the PR on your own.
- Any choice that maintainers could reasonably make either way without
  breaking users. Pick the sensible default, record why in `research.md`, and
  continue. Hold only when a wrong guess would break users or commit the
  project to something it can't easily undo.

## 2. DO Hold For

Escalate to `held` immediately (at the Planning Checkpoint when detected early,
or after retry/review caps) when **any** of these six boundaries is crossed:

1. **Product, UX, or architecture ambiguity**: Upstream removed or
   fundamentally changed a feature with multiple valid replacement paths that
   change user-visible behavior or system architecture.
2. **Out-of-repo infrastructure contract or license change**: The upgrade
   requires bumping a database, OS image, cloud hosting runtime (violating
   `runtime_constraints`), or introduces a material license change (e.g.
   MIT/Apache → BSL/SSPL/AGPL). Something outside the repository has to
   change. Narrowing the repo's own supported range (`engines`, CI matrix,
   `.node-version`) is not this boundary: if it really needs a maintainer, it
   is boundary 1.
3. **Supply-chain or security red flag**: Unaged release or SHA-pinned Action
   violation, unexpected lifecycle script escalation (`preinstall`/`postinstall`),
   maintainer/tarball anomaly, lost npm provenance that Sigstore's log
   doesn't account for (`supply-chain.md` §2), retracted version, or a new unresolved CVE
   introduced by the bump. Also a migration that adds a direct dependency on a
   package **not in the lockfile at the diff base** (a commit from an earlier
   round doesn't make it pre-existing): in `autonomous` mode hold it and
   name the package (a new package needs an owner's yes); in `pr-only` finish
   it as ready for human merge and name the new package in the summary.
4. **Confirmed upstream regression with no clean workaround**: Reproducible
   upstream bug in the target version with no safe shim or patch.
5. **Unverifiable high-blast-radius runtime path**: High-scrutiny dependency
   (`policy.high_scrutiny_patterns`: auth, crypto, payments, ORM/DB schema
   migrations) where automated tests and local smoke checks cannot meaningfully
   prove behavioral equivalence.
6. **Unresolved Verifier objection or CI deadlock**: the Blind Verifier still
   requests changes on the commit with the last allowed fix
   (`orchestration.max_review_rounds` fix cycles; that last fix is always
   re-verified, so a fixed-but-unreviewed commit is never a reason to hold), or
   CI still fails after `orchestration.max_ci_retries` / `worker_timeout_minutes`.

> **Note on grouped PRs**: If a single package inside a grouped Renovate PR
> hits a Hold boundary, hold the PR cleanly and name the **exact culprit
> package** in the Decision Brief. Never silently downgrade one package on
> Renovate's branch.

## 3. Standardized Decision Brief (`prs/<id>/assessment.md`)

Every held PR must write `prs/<id>/assessment.md` following this exact
structure so `scripts/commands/report.ts` can extract the risk, options, and
recommendation directly into the top section of `report.md` and `report.html`:

```markdown
# Decision Brief: <owner/repo>#<pr> — <dependency from -> to>

- **PR:** <url>
- **Head SHA:** `<headSha>`
- **Hold Boundary:** <1–6 category from Hold Policy>
- **Culprit Package (if grouped):** <package name or N/A>

## What Changed
<2–3 sentences summarizing the upstream breaking change or boundary hit, with links to upstream release notes/issues.>

## Evidence & Call Sites
- `<path/to/file.ts:line>` — <why this call site or constraint is affected>
- <test/CI/proof evidence or runtime constraint reference>

## Exact Risk
<1–2 crisp sentences stating what breaks or what decision cannot be made autonomously.>

## Options
- **Option A (Recommended):** <concrete action> — Effort: <S/M/L>. Trade-offs: <concise pros/cons>.
- **Option B:** <alternative concrete action, e.g. defer/pin/replace> — Effort: <S/M/L>. Trade-offs: <concise pros/cons>.
- **Option C (optional):** <third concrete option if genuinely distinct>.

## Recommendation
<1–2 sentences naming the recommended option and why it is the best path forward.>
```

Every option must be something a maintainer could accept as is. Never offer a
shortcut the Worker playbook forbids (weakening or deleting a test, an
assertion, a type check or a lint rule to get green) as an option, not even a
discouraged one: offer a real alternative, or fewer options.

## 4. Recording a Hold

Always record holds via `emit --phase held --record-hold`. In `plan-only` and
`dry-run` runs the same command records the phase (the report still shows the
Decision Brief) but never writes `holds.json` (its output says
`holdNotRecorded`): those holds are rehearsals that never reach the PR, so the
next real run must still pick the PR up.

```bash
node {baseDir}/scripts/cli.ts emit \
  --run-dir <runDir> --repo <owner/repo> --pr <num> \
  --phase held --head-sha <sha> \
  --hold-reason "<concise 1-line reason>" --record-hold
```

This atomically updates `holds.json` (lock-protected across parallel repos) so
subsequent runs skip `(repo, pr, headSha)` as `already-held` until Renovate
pushes a new commit or the user passes `--recheck`. Then run
`cli.ts comment --run-dir <runDir> --repo <owner/repo> --pr <num>`. It posts
the scrubbed hold comment, with the hold marker, only when
`github.post_comments` is `holds-only`, `migrated-and-holds` or `all`
(`pr-comments.md`). Never post a hold comment by hand.

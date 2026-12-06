# Orchestrator Recovery & Edge-Case Playbook

Read this document when a command returns a non-happy-path status during a run:
discovery warnings or leases, rebase conflicts, moving branches, Verifier setup
failures, CI retries, or PRs closed externally mid-run.

## 1. Discovery Anomalies

### Busy Repositories (`repo-busy`)
In `pr-only` and `autonomous`, `discover` claims a per-repo lease for this run.
- Any repo currently held by another live writing run on this machine is skipped
  (its PRs get `skipReason: "repo-busy"`, and `--human` prints a `Busy:` line
  naming the holding run).
- Tell the user which repo(s) were skipped and why. **Never work around a busy
  repo.**
- `report --finalize` releases claims; an abandoned run's claim lapses after 2
  hours idle (`references/config-schema.md`).

### Unrecognized Renovate Bodies (`totals.unrecognizedBodies > 0`)
Priorities come from Renovate's update table (versions per package, row count
for groups), with title and branch hints as fallback.
- Every `queue[]` entry with `bodyFormat: "unrecognized"` (`--human` marks it
  `[body-unparsed]` under a `Warning:` line) had a body the parser did not
  understand.
- Read those PR bodies yourself before scheduling and reorder them if the
  fallback priority is wrong. The final report repeats the warning so a new
  fixture can be added to the parser.

## 2. Worktree, Rebase & Branch Movement

### PR Closed or Merged Since Discovery
If `workspace prepare` returns `skipped: true` (and no worktree), the PR closed
or merged after discovery; `prepare` already marked it `skipped`. Move on to the
next PR.

### PRs Carrying Prior Non-Renovate Commits (`priorCommits > 0`)
When a PR already has non-Renovate commits (an earlier run's migration or a
human's commit), `workspace prepare` anchors `diffBaseSha` on Renovate's last
commit and reports `priorCommits`. If you then run `workspace rebase`, use the
new `diffBaseSha` that `rebase` returns as `rebasedBaseSha` (or `prepare`'s
`diffBaseSha` if no rebase was needed), so `workspace diff-scope`,
forbidden-path checks, and the Blind Verifier inspect those prior commits too.

### Rebase Conflicts (`status: "conflict"`)
- Hand the conflict file list to the Worker—**do not hold solely for a
  resolvable rebase conflict**.
- The Worker resolves *only* the conflict inside Renovate's commit and continues
  with `git -c core.hooksPath=/dev/null rebase --continue` so local git hooks
  cannot rewrite Renovate's commit message (for example appending trailers).
- Any migration fix goes in the Worker's own commit on top.
- Re-run `workspace rebase` afterward to record the updated `diffBaseSha`.

### Target Branch Moved Mid-PR
If another PR merges into the target branch while a PR is in progress, run
`workspace rebase` again:
- It locates Renovate's rebased commit by author, date, and subject and anchors
  `diffBaseSha` on it so every commit above it is diffed (`ownCommits` reports
  how many). Use the new `diffBaseSha` for `workspace diff-scope`.
- It **refuses** if Renovate's commits now change files they did not touch
  before (a fix accidentally folded into Renovate's commit during conflict
  resolution).
- A re-dated copy of Renovate's commit matches on author and subject
  (`anchorRematched: true`).
- If Renovate's commit is gone completely, `diffBaseSha` drops safely to the
  target branch (`anchorMissing: true`) so more is diffed, never less.

### Renovate Pushed to the PR Branch Mid-PR (`workspace refresh`)
If `workspace push` refuses because the remote branch moved since `prepare`:
1. Make sure all local worktree edits are committed first.
2. Run `workspace refresh` (same flags as `rebase` plus `--head-ref`):

   ```bash
   node {baseDir}/scripts/cli.ts workspace refresh \
     --worktree <worktreeDir> --head-ref <headRef> --base-ref <baseRef> \
     --run-dir <runDir> --repo <repo> --pr <num>
   ```

3. Act on its `status`:
   - `replayed`: this run's commits were replayed onto Renovate's new head. Run
     `workspace diff-scope` with the new `diffBaseSha` and (with edits) a new
     Blind Verifier round before pushing.
   - `adopted`: HEAD is Renovate's own new head (nothing to push); wait for CI
     on it.
   - `conflict`: nothing changed and `push` still refuses. Clean up and give the
     Worker a fresh worktree (or hold if unresolvable).

### Rebase-Only Push Skipped in `pr-only`
In `pr-only`, pushing a rebase without edits makes Renovate stop maintaining the
branch. `workspace push` therefore returns `skipped: true` with `prHeadSha`
(the PR's current GitHub head). Wait for CI on `prHeadSha` instead of the local
rebased SHA.

## 3. Blind Verifier Fix Cycles & Setup Failures

- `orchestration.max_review_rounds` (default `2`) limits **fix cycles**, not
  total reviews: the commit carrying the last allowed fix is always verified,
  and the PR is held only if that review still returns `CHANGES_REQUESTED`.
- Each round is saved as `prs/<id>/verifier-r<N>.md`; `verifier.md` is always
  the latest.
- A review that failed to run (harness error, timeout, missing/malformed
  verdict) **does not consume a round**. Fix the setup and retry, or hold naming
  the setup problem.
- If the Verifier reports that it cannot run commands, stop and fix the setup
  rather than telling it in the prompt to relax its checklist or accept evidence
  it could not re-run.

## 4. CI Failures, Retries & Post-Push Renovate Re-Pushes

- On `ci-wait` `status: "failed"`, send `failingLogs` back to the Worker, then
  re-run `workspace diff-scope` → Blind Verifier → `workspace push` → `ci-wait`
  (up to `orchestration.max_ci_retries`, default `3`).
- Escalate to `held` (with `assessment.md`, `emit --phase held --record-hold`,
  and `comment`) on:
  - CI retry exhaustion,
  - a real `sha-mismatch` (`ci-wait` already waits out short GitHub propagation
    lag after your push), or
  - `timeout`.
- If Renovate re-pushes the branch *after* your push, wait for CI on Renovate's
  new head: `safe-merge` merges it only when its git tree matches what you
  pushed and tested, and otherwise refuses so you re-run the PR.

## 5. PRs Merged or Closed Externally Mid-Run

Before running `report --finalize`, if any queued PR was merged or closed
externally during the run (for example, Renovate auto-merged it after an earlier
fix landed), mark it `skipped` so the report never leaves it as `In Progress`:

```bash
node {baseDir}/scripts/cli.ts emit --run-dir <runDir> --repo <repo> --pr <num> \
  --phase skipped --message "Merged/closed externally mid-run"
```

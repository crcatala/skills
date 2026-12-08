# Blind Verifier Playbook

A fresh-context reviewer checks each worker's branch before any draft PR is
opened. The orchestrator picks it with `--verifier` (`agents.md`); by default
it is a different model from the worker if the host allows.

## Inputs (blind)

Give the verifier:

1. Package, ecosystem, version in use, verdict, and proof path
   (characterization, removal or differential; see `worker-playbook.md`).
2. Base SHA, branch name, the HEAD SHA under review, and the commit SHAs for
   that proof path.
3. `git diff <base>..HEAD` and `git log --stat <base>..HEAD`.
4. `used-surface.md` and the original inventory entry for the package.
5. Proof outputs in `<run-dir>/candidates/<candKey>/proof/` (tests before/after, characterization
   output, `characterization-rewrites.md` and `characterization-v1.patch` if
   present, differential harness and its output, metrics, screenshots).
   Inspect images directly.
6. Its own detached worktree at the HEAD SHA
   (`git worktree add --detach <run-dir>/verify/<slug> <HEAD_SHA>`), with
   installs following the "Installing in a worktree" rules in
   `ecosystems.md`, so it can check out earlier commits and install the old
   dependency without touching the worker's worktree. Remove it when done.
7. `classification.md` (verdicts, never-home-roll list, licenses).

All referenced playbooks are in the skill's `references/` directory; the
orchestrator passes their absolute paths.

Do **not** give it the worker's narrative, self-assessment, PR body
(`<run-dir>/pr/<slug>.md`) or chat history.
Judge from code, diff and evidence only.

## Checklist

Any failed item is blocking. Items 1–2 depend on the proof path.

1. **Behavior evidence is real.**
   - *Characterization path:* check out commit 1, do a frozen install from
     that commit's lockfile (the old dependency), and run the new tests: they
     pass. They exercise the used surface, including edge cases the call
     sites rely on, and do not just assert that a function exists.
   - *Removal path:* no characterization tests are expected. The
     implicit-usage checklist in `ecosystems.md` is clear on your own search,
     and the full suite, build and typecheck pass at HEAD from a clean
     install. For `trim`/`regroup`, the boot check passes at HEAD in every
     environment the project defines, the route/endpoint diff contains only
     the trimmed component, and a production-style install without the
     regrouped package still boots.
   - *Differential path:* re-run the differential harness yourself against
     the base (old dependency) and HEAD (new code). It must cover the used
     surface and edge cases, and report no mismatches.
2. **Tests were not weakened.** The change commit does not modify commit 1's
   tests or any other existing test, except removing tests that only tested
   the removed package's own integration and are replaced by equivalents. If
   `characterization-rewrites.md` exists, compare `characterization-v1.patch`
   with the final commit 1: every changed or removed assertion must be listed
   there with base-run output showing the original assertion was wrong about
   the *old* behavior. An assertion dropped or loosened without that evidence
   is blocking. No new skips, `xit`, `.only`, `pytest.mark.skip`,
   `@ts-ignore`, `@ts-expect-error`, `as any`, `# type: ignore`,
   `eslint-disable`, `rubocop:disable`, or `//nolint` that silence real
   problems.
3. **Every use migrated.** Search the whole repo (not only touched files) for
   the package's import name, constants, CLI name and config strings. Walk the
   implicit-usage checklist in `ecosystems.md`. Nothing still depends on the
   removed package, including types, peer requirements and phantom imports of
   its transitive packages.
4. **Behavior preserved.** Compare old and new for the used surface: return
   shapes, defaults, error types, encoding, ordering, timing, mutation. Delete
   installed dependencies, do a frozen install from HEAD's lockfile, run the
   full suite and compare with the baseline: no new failures.
5. **Runtime floor.** Native APIs exist on every supported runtime/browser
   target the project declares.
6. **Verdict rules.** A never-home-roll package is only removed, replaced by
   a native API, swapped for a maintained library, trimmed or regrouped; no `inline`, `vendor` or
   hand-written reimplementation without a recorded user override. No
   `inline`/`vendor` of copyleft or unknown-license code. `swap` targets have
   compatible licenses.
7. **Provenance and ledger.** Inlined/vendored files carry the provenance
   header and license notice; vendored code matches the locked version's
   artifact; the ledger entry exists and matches the change.
8. **Lockfile and supply chain.** The lockfile diff only removes (or, for
   `swap`, replaces) the intended packages. No new install scripts, no
   registry or resolution overrides, no unrelated upgrades or downgrades.
9. **Scope.** No unrelated refactors, formatting churn, CI workflow edits or
   committed proof artifacts.
10. **Proof matches claims.** Metrics in `metrics.md` match the lockfile;
    screenshots (if any) show the rendered result without errors and match
    between base and branch.

## Output contract

Start the response with exactly:

```text
VERDICT: APPROVE | REQUEST_CHANGES | REJECT
HEAD_SHA: <40-character SHA reviewed>
SUMMARY: <one line>
```

Then list findings, each with file:line, what is wrong, and what would fix
it. `REQUEST_CHANGES` means fixable by the worker; `REJECT` means the verdict
itself is wrong (hidden usage, behavior that cannot be matched, a rule in item
6 broken) and no PR should be opened. A missing or unparseable `VERDICT:` line
counts as `REJECT`.

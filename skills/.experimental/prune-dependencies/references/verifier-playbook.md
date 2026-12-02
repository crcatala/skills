# Blind Verifier Playbook

A fresh-context reviewer checks each worker's branch before any draft PR is
opened. Use a different model or harness from the worker if the host allows.

## Inputs (blind)

Give the verifier:

1. Package, ecosystem, version in use, and verdict.
2. Base SHA, branch name, and the three commit SHAs.
3. `git diff <base>..HEAD` and `git log --stat <base>..HEAD`.
4. `used-surface.md` and the original inventory entry for the package.
5. Proof outputs in `proof/<slug>/` (tests before/after, characterization
   output, differential-harness output, metrics, screenshots). Inspect images
   directly.
6. Read access to the worktree to search the code and run commands.
7. `references/classification.md` (verdicts, never-home-roll list, licenses).

Do **not** give it the worker's narrative, self-assessment or chat history.
Judge from code, diff and evidence only.

## Checklist

Any failed item is blocking.

1. **Characterization tests are real.** Check out commit 1 (with the old
   dependency still installed) and run the new tests: they pass. They
   exercise the used surface, including edge cases the call sites rely on,
   and do not just assert that a function exists.
2. **Tests were not weakened.** Commit 2 does not modify commit 1's tests or
   any other existing test, except removing tests that only tested the
   removed package's own integration and are replaced by equivalents. No new
   skips, `xit`, `.only`, `pytest.mark.skip`, `@ts-ignore`,
   `@ts-expect-error`, `as any`, `# type: ignore`, `eslint-disable`,
   `rubocop:disable`, or `//nolint` that silence real problems.
3. **Every use migrated.** Search the whole repo (not only touched files) for
   the package's import name, constants, CLI name and config strings. Walk the
   implicit-usage checklist in `ecosystems.md`. Nothing still depends on the
   removed package, including types and peer requirements.
4. **Behavior preserved.** Compare old and new for the used surface: return
   shapes, defaults, error types, encoding, ordering, timing, mutation. Run
   the full suite at HEAD and compare with the baseline: no new failures.
5. **Runtime floor.** Native APIs exist on every supported runtime/browser
   target the project declares.
6. **Verdict rules.** No `inline`/`vendor` of a never-home-roll package
   without a recorded user override. No `inline`/`vendor` of copyleft or
   unknown-license code. `swap` targets have compatible licenses.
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

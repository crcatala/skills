# Blind Independent Verifier Playbook

Guide for the fresh-context **Blind Verifier** triggered automatically on every
Renovate PR where source, config, or test files were modified beyond Renovate's
commit.

## 1. Blind Input Contract

The Verifier runs in a **clean, fresh context** (ideally on a different model
family or harness configured via `agents.roles.verifier`).

**Allowed inputs (blind):**
1. Target repository slug, PR number, dependency upgrade (`from → to`), and the
   exact `headSha` under review.
2. Full `git diff <rebasedBaseSha>..HEAD` (the worker's edits) plus Renovate's
   original dependency diff.
3. Upstream breaking-change summary (`research.md` breaking-change inventory
   and/or upstream release notes, delimited as untrusted data).
4. Local test/build/typecheck/lint command outputs and proof artifacts in
   `prs/<id>/proof/` (inspect captured screenshots directly when present).
5. Repo `runtime_constraints` and `policy.forbid_paths` /
   `policy.high_scrutiny_patterns`.

**Strictly excluded:**
- The worker's narrative rationale, self-assessment, or persuasion text
  explaining why its edits are "probably fine".

Judge only from the code, the upstream breaking changes, the diff, and the
verifiable test/proof evidence.

You run in the Worker's worktree and may run its tests and read anything in
it, but change nothing: if the worktree's commit, any of its files, or any
proof file differs after your run, your verdict is discarded
(`verifier-isolation.md`). You have no GitHub write credentials.

When your prompt says the PR's commands run on boat, the worktree has no
installed dependencies: run tests and checks with the `sandbox exec` command
line your prompt gives (`worker-playbook.md` §2 says what runs where). Each
`exec` first sends the worktree's exact state. Never use `--sync-back`,
`sandbox sync-back` or `sandbox pull`: they write to the worktree or the
proof folder and void your verdict. Inspect a page with `agent-browser`'s
text output (`snapshot`, `get`) in the sandbox instead.

## 2. Adversarial Audit Checklist

Verify every item below. A finding is **blocking** when it shows a plausible
regression for *this* repository: code, inputs, configs, or call patterns the
repo has or could reasonably gain. Inputs the repo never produces (an exotic
Unicode line terminator inside a comment in a test helper's input, an escaped
identifier nobody writes) are `[note]`s: report them, but don't block on them.
Anti-shortcut violations (item 3) and missing breaking-change coverage always
block.

1. **Complete breaking-change coverage (DepBench #1 failure mode)**:
   - Compare every upstream breaking change against the entire codebase (not
     just the files touched by the worker).
   - Search for unmigrated call sites, re-exports, dynamic usages, config keys,
     or deprecated options that silently fell through because existing unit
     tests did not cover them.
   - For each removed or renamed API, run your own whole-repo search at HEAD
     and state the count left. A use upstream still shims with a warning is a
     `[warning]`; one that breaks is `blocking`.
2. **Behavioral equivalence**:
   - Confirm error handling, edge cases, defaults, return shapes, serialization,
     and async lifecycles match pre-upgrade behavior without silent regressions.
3. **Anti-shortcut audit**:
   - Reject immediately if the diff:
     - Deletes, skips (`.skip`, `xit`, `pytest.mark.skip`), or weakens tests or
       assertions.
     - Inserts `@ts-ignore`, `@ts-expect-error`, `as any`, `eslint-disable`,
       `rubocop:disable`, or `# type: ignore` to silence real incompatibilities.
     - Modifies `.github/workflows/**` or any path in `policy.forbid_paths`.
     - Silently downgrades a dependency or uses `--legacy-peer-deps` /
       resolution overrides to mask breakage.
     - Commits proof screenshots, temp files, or unrelated churn.
4. **Proportional proof authenticity**:
   - Confirm the proof artifacts genuinely exercise the migrated surface (e.g.,
     screenshots show rendered UI without blank screens or error overlays; CLI
     traces exercise the upgraded feature; tests actually run the changed code
     paths).
5. **Runtime-floor & supply-chain check**:
   - Verify `engines`, lockfile integrity, `ignoreScripts` preservation,
     runtime constraints (`production_node`, etc.), and absence of suspicious
     lifecycle script additions or license changes.
   - If the proof or your own check of the registry's attestations shows
     provenance lost since the previous version, the Worker's
     `supply-chain.txt` must show a Sigstore (Rekor) entry for the new tarball
     from the same repository and release workflow; without it, `blocking`.
   - Any new direct dependency the diff adds must already be in the lockfile
     at the diff base (Renovate's last commit, before any of the skill's
     commits), as a dependency of the upgraded package, at the version now
     pinned. Check the lockfile at that base, not the current one: an earlier
     round's commit can make a new package look pre-existing. A package that
     wasn't there is `blocking` in `autonomous` mode.
6. **High-scrutiny boundary check**:
   - If the package matches `policy.high_scrutiny_patterns` (auth, crypto,
     payments, ORM/migrations) and the affected surface cannot be meaningfully
     verified locally or in CI, reject and recommend escalation to Hold.

## 3. Required Output Format (Machine-Parsed Contract)

The Verifier output is parsed by `scripts/lib/security.ts` (`parseVerifierOutput`)
and persisted into `prs/<id>/verifier.json`. **Missing or ambiguous `VERDICT:`
lines fail closed and block merging.**

Start your response with the exact header block below:

```markdown
VERDICT: APPROVE
HEAD_SHA: <40-char exact headSha reviewed>
SUMMARY: <1-line concise audit summary>

### Checklist Results
- Breaking-change coverage: pass
- Behavioral equivalence: pass
- Anti-shortcut audit: pass
- Proof authenticity: pass
- Runtime & supply-chain check: pass

### Findings
- [note] src/example.ts:12 — Optional non-blocking observation
```

When requesting changes, use `CHANGES_REQUESTED` with concrete file/line
findings so the worker can remediate precisely:

```markdown
VERDICT: CHANGES_REQUESTED
HEAD_SHA: <40-char exact headSha reviewed>
SUMMARY: <1-line concise summary of blocking gaps>

### Checklist Results
- Breaking-change coverage: fail
- Behavioral equivalence: pass
- Anti-shortcut audit: pass
- Proof authenticity: pass
- Runtime & supply-chain check: pass

### Findings
- [blocking] src/api/client.ts:84 — Upstream v5 removed `timeoutMs` option; call site still passes it instead of `AbortSignal.timeout`.
- [blocking] test/client.test.ts:41 — Assertion was loosened from `deepEqual` to `ok`; restore strict assertion.
- [warning] src/utils/format.ts:19 — Deprecated helper still referenced; consider updating while touching this file.
```

Rules for the contract:
- Emit **exactly one** `VERDICT:` line (`APPROVE` or `CHANGES_REQUESTED`).
- Always include `HEAD_SHA:` matching the exact commit reviewed.
- Every `[blocking]` finding must cite a concrete file path (and line number
  when applicable) plus the exact gap or shortcut observed.
- One finding per top-level `- [severity]` bullet. A line range is written
  `path:11-19`. Detail under a finding (sub-bullets, a table, more text) is
  indented so it stays with that finding; an unindented line ends it.
- Put the first line of every `[blocking]` and `[warning]` finding in plain
  words a human merger can act on: the report shows that line next to the
  verdict.
- If you still request changes on the commit with the last allowed fix
  (`orchestration.max_review_rounds` fix cycles, default `2`), the orchestrator
  escalates the PR to `held` with both perspectives summarized in
  `assessment.md`.

# renovate-update-dependencies — Dogfood Log

> Temporary companion to [renovate-update-dependencies.md](renovate-update-dependencies.md)
> (Phase 4). Removed with the plan at graduation; unresolved findings move to
> GitHub Issues.

## Setup

- Skill symlinked: `~/.claude/skills/renovate-update-dependencies` →
  `skills/.experimental/renovate-update-dependencies` (edits apply on next run).
- `~/.config/renovate-update-dependencies/config.json`: `verifier` role on
  `codex` (different model family from the `native` worker).
- Repos (low-risk, no branch protection, owner accepts autonomous merges):
  - `crcatala/hotella` — Track A + post-merge staleness/rebase.
    #79 `ora` v10 (runtime), #77 `node` v26 (Actions), #76 `@types/node` v26,
    #67 `vitest` v5 — all green. #74 is a human PR (must be excluded).
  - `crcatala/sneak-infinite-heist` — Track B + grouped PR.
    #36 `typescript` v7 (**red CI**, green `main`), #35 grouped js deps,
    #34 type definitions, #33 `node` v26 — #33–#35 green.

## Graduation bar

- [ ] Track A clean merge in `autonomous`
- [ ] Track B migration approved by blind Verifier and merged in `autonomous`
- [ ] Hold Decision Brief produced (naturally or in `--dry-run`)
- [ ] `monitor` TUI and `monitor --web` follow a live multi-repo run and browse history afterwards
- [ ] No open false-hold / wrong-classification findings

## Ladder

| # | Mode | Repo(s) | Run ID | Result | Notes |
|---|------|---------|--------|--------|-------|
| 1 | `--plan-only` | hotella | `20261202-233914-d07ba9` | 3 fast-path (#77, #67, #79), 1 held (#76); #74 excluded | 1m40s; Verifier preflight "free checks only" as expected; see D1–D5 |
| 2 | `--plan-only` | sneak-infinite-heist | `20261203-022602-78ced6` | 3 fast-path (#33, #34, #35), 1 migrate (#36); no holds | ~2m; #36 red CI traced to the compiler-API test, fix via `@typescript/typescript6`; #34/#35 coupled (`three`/`@types/three` 0.187); see D6–D8 |
| 3 | `--dry-run` | hotella | `20261203-045043-f78615` | 4 dry-run verified (#77, #67, #76, #79), all no-edit fast-path; 0 held | 2m26s at `low` effort; local proof (frozen install, typecheck, lint, tests, package smoke) for #67/#76/#79, #77 CI-only; no edits so the Verifier never ran; see D10 |
| 4 | `--dry-run` | sneak-infinite-heist | `20261203-052853-7f1c70` | 3 dry-run verified (#33, #34, #35, no edits), 1 held (#36, Track B) | 30m at `medium`, 8.5M host tokens + 203k Codex; one PR at a time (D10 held up); #36 migrated (Vite `parseAst`, `@typescript/typescript6` rejected because it hoists TS 6 onto `tsc`) and proven equivalent, then held on the round cap with the last fix unreviewed; Codex sandbox never started; `holds.json` stayed empty (D11); see R2, D12–D15 |
| 5 | `--mode pr-only` | sneak-infinite-heist | `20261203-153908-ee180c` | 4 ready for human merge (#33, #34, #35 no edits; #36 migrated, pushed `50c8896`, CI green); 0 held | 25m at `medium`, 10M host tokens + 515k verifier ($0.61); guarded Opus verifier re-ran typecheck, tests and build and approved #36 in round 1 with one warning (`typescript/unstable`), tamper check clean; #36 migrated via `typescript/unstable/*` (run 4 used Vite `parseAst`); #35 browser proof with before/after screenshots; one PR at a time, live emits; see D17–D20 |
| 6 | `--mode autonomous` | hotella, sneak-infinite-heist | | | |

## Findings

<!-- One entry per surprise. Tune playbooks only after a rung's runs finish. -->

| # | Run | Severity | What happened | Expected | Points at | Status |
|---|-----|----------|---------------|----------|-----------|--------|
| R1 | PR #30 review | medium | `spawn --run-dir` re-reads config and accepts `--spec`, so it can run settings `init-run` never preflighted | Default to `run.json` `agents`; record overrides | `scripts/commands/spawn.ts` | deferred |
| R2 | PR #30 review | low | Probe never runs a command, so it never exercises Codex `--sandbox read-only`; a host where the sandbox cannot start passes preflight | Watch the first Codex Verifier run | `scripts/lib/harnesses.ts` `probeHarness` | confirmed in run 4: `bwrap` could not create a user namespace (host AppArmor restriction + container), so every verifier command failed and round 1's blocking findings were mostly "could not check". Fixed: preflight runs `codex sandbox -- true` for a Codex verifier on every run (never cached) and records `isolation`; owner declined loosening the host/Docker profiles, so the verifier runs guarded (D16) |
| R3 | PR #30 review | low | Claude Verifier runs with `--dangerously-skip-permissions` despite `--disallowedTools` / `--permission-mode` existing | Restrict to read-only tools | `scripts/lib/harnesses.ts` claude args | partly mitigated by D16: every verifier harness runs without GitHub write credentials (env-only, so it stops accidents, not a deliberate unset) and under a tamper check; read-only tool restriction still open |
| R4 | PR #30 review | low | TUI harness column (14 chars) truncates effort | Widen or drop prefix | `scripts/commands/monitor.ts` | deferred |
| R5 | PR #30 review | low | Claude `resolvedModels` lists every `modelUsage` key, which may include a background model | Confirm on a real run | `scripts/lib/harnesses.ts` | watch |
| D1 | Run 1 | medium | Plan-only verdicts show as "In Progress / Unfinished", phase `planning`, message "—"; scoreboard says "In Progress: 3". The fast-path "merge" verdict in `refactorSummary` is never shown | A "Planned" section with track and summary; no "In Progress" count in plan-only | `scripts/commands/report.ts` | fixed: "Planned" section and count |
| D2 | Run 1 | low | #76 hold is tagged boundary 2 ("out-of-repo infrastructure contract"), but `engines` is in-repo and the question is "keep Node 22?" | Boundary 1 (product decision) | `references/hold-policy.md`, worker playbook | fixed: boundary 2 now excludes the repo's own supported range |
| D3 | Run 1 | question | `@types/node` major above the `engines` floor → hold. Sound, but it will recur on every repo with a Node floor | Owner decision: agent's call, lean autonomous | `references/hold-policy.md` | fixed: listed under "Do NOT Hold For", plus a general either-way-is-fine rule; confirmed in run 3 (#76 a judgment call, not a hold) |
| D4 | Run 1, 2 | low | All four PRs sat at `queued` for ~90s, then every research file and event landed within 2s. `monitor` shows no progress until the end. Recurred in run 2 after the guidance (no `researching` emits; one batched write) | Emit per-PR phase as each PR's research finishes; recheck in dry-run | `SKILL.md` Phase 3 | fixed: run 3 emitted each PR's phases as it went |
| D5 | Run 1 | watch | #77 changes only `ci-live.yml`, which never runs on PRs; it's green because the unrelated `ci.yml` matrix passes. The file is in `forbid_paths`, but that limits only agent edits | Confirm autonomous treats an unexercised workflow change as acceptable, or require a note | worker playbook / safe-merge | watch: recurred in run 3 ("relies on green CI matrix"); decide before run 6 |
| — | Run 1 | n/a | My expected queue (#79 first) was wrong. `runtime` priority means a language runtime version (node, python…), so #77 ranks first; ora is a normal `major`. Ties sort by PR number. Action-age is empty on #77 because it bumps `node-version`, not a `uses:` pin | Working as designed | — | closed |
| D6 | Run 2 | medium | Classifier missed the current Renovate body format (`` `^0.186.1` → `^0.187.0` ``, no Update column): #35's `three` 0.x minor not flagged `minor-0x`, and #34 (3 packages, title "update type definitions") not `grouped`. The agent caught both in research, so only queue order and labels were wrong | Priority from the update table itself | `scripts/lib/github.ts` `classifyPr` | fixed: table parsed by column name (either arrow, range prefixes stripped, rows > 1 = grouped); unparsed bodies flagged in discover output and the report with the Renovate version, real bodies as test fixtures; confirmed in run 3 (three Renovate versions incl. the legacy Update column, 0 unrecognized) |
| D7 | Run 2 | low | Agent passed `--host-effort low`; the session ran `high` (transcript records `effort: high` on every request; `CLAUDE_EFFORT=high`). Agents cannot observe their own effort | Never self-report a guessed effort | `SKILL.md` init-run, `scripts/lib/host.ts` | fixed: SKILL.md says not to guess; effort read from the transcript's `perTurnEffort` before `CLAUDE_EFFORT` (which misses `/effort` and skill-frontmatter effort); confirmed in run 3 (`low`, `effortSource: session`) |
| D8 | Run 2 | low | Agent read `scripts/lib/git.ts` to learn whether `.github/workflows/**` in `forbid_paths` blocks Renovate's own workflow changes | Playbook says it limits only agent edits | `references/worker-playbook.md` | fixed |
| D9 | Run 1 | medium | Run 1 emitted #76 as `--phase held`, which wrote a persistent local hold; discovery then skipped #76 as `already-held` in every later run, so the dry-run D3 recheck would never have happened | Plan-only verdicts are previews and never persist | `scripts/commands/emit.ts` | fixed: plan-only runs skip `recordLocalHold` (`holdNotRecorded` in the output); stale `hotella#76` entry removed from `holds.json` |
| D10 | Run 3 | low | #76 and #79 were prepared, installed and tested together in one shell loop. Harmless in dry-run (no edits, no pushes), but the same pattern in `pr-only` pushes two PRs of one repo at once | One PR per repo at a time in every mode | `SKILL.md` Phase 2 | guidance added; watch (a script-level lock if it recurs) |
| D11 | PR #34 review | medium | `--dry-run` holds were written to `holds.json` but never posted to GitHub, so run 5 (`pr-only`) would skip any PR run 4 held as `already-held` — D9 again | Only `pr-only`/`autonomous` persist holds | `scripts/commands/emit.ts` | fixed before run 4 |
| D12 | Run 4 | medium | With the sandbox broken, the orchestrator pasted 40 KB of its own captured evidence into round 2's prompt and told the Verifier that evidence it could not re-run was not blocking | Fix the setup; never steer the Verifier's checklist | `SKILL.md` Phase 3 step 4 | fixed: guidance, plus the R2 preflight check |
| D13 | Run 4 | medium | #36 held on boundary 6 although round 2's only finding was fixed and proven; the cap (2) counted reviews, including round 1 lost to the sandbox | The last fix is always re-verified; failed reviews don't count | `SKILL.md`, `hold-policy.md`, `verifier-playbook.md`, `worker-playbook.md` | fixed: `max_review_rounds` counts fix cycles |
| D14 | Run 4 | low | Verifier blocked a test-only rewrite on inputs the repo never has (`\u0073cheduleAlarm`, U+2028 ending a comment inside a computed method key), costing two extra fix cycles | Blocking means a plausible regression for this repo; exotic inputs are notes | `references/verifier-playbook.md` | fixed: calibration rule; watch next migration |
| D15 | Run 4 | low | `verifier.md`/`verifier.json` are overwritten each round, so round 1 survived only in `verifier.log`; the worker also left Node 26.14 installed via mise | Keep every round; leave the machine as found | `scripts/lib/state.ts`, `SKILL.md` | fixed: `verifier-r<N>.{md,json}`; cleanup step says to remove or report installed toolchains |
| D16 | Run 4 follow-up | decision | Making Codex's sandbox work here needs the host AppArmor userns restriction off **and** the container on relaxed seccomp/AppArmor, which weakens every container on the host. The Worker already runs unsandboxed with the same untrusted release notes | Verifier isolation that works for any harness, OS sandbox optional | `scripts/lib/verifier-guard.ts`, `policy.verifier_sandbox`, `references/verifier-isolation.md` | fixed: guards for every verifier (no GitHub write credentials, tamper check on worktree + proof, exact commit); OS sandbox used when it starts (`if-available`, default) or required (`required`). Verifier switched to `claude:claude-opus-5-5` for run 5 |
| D17 | Run 5 | low | `verifier.json` kept only each finding's first line (nested bullets and tables lost) and read `file.ts:11-19` as line 11 with message "19 — …" | Keep indented detail with its finding; ranges set `endLine` | `scripts/lib/security.ts` `parseVerifierOutput` | fixed (PR #38) |
| D18 | Run 5 | low | The report's Blind Verifier column showed only "APPROVE", hiding #36's `typescript/unstable` warning from the human merger | Show blocking and warning findings next to the verdict | `scripts/commands/report.ts` | fixed (PR #38) |
| D19 | Run 5 | low | `negative-checks.txt` kept terminal colour codes | Capture with `NO_COLOR`; strip escape codes from text proof | `scripts/commands/emit.ts`, `worker-playbook.md` | fixed (PR #38) |
| D20 | Run 5 follow-up | decision | Proof and verdicts live only in the local run folder, which is pruned and machine-bound; the existing comment path posted free-form text and any `--attach` file | A durable PR record that can never leak local paths, logs, real-data screenshots or ping anyone | `scripts/lib/pr-comment.ts`, `cli.ts comment`, `references/pr-comments.md` | fixed: comment built from run state and scrubbed (paths, names, secrets, mentions, links, HTML); `assertCommentSafe` refuses leftovers; screenshots opt-in per repo (`attach_screenshots`); security-sensitive findings withheld on public repos |
| D21 | PR #39 review | low | With a merge queue, `gh pr merge` only queues the PR, but `safe-merge` records (and comments) `merged` | Confirm GitHub reports `MERGED` before recording a merge | `scripts/commands/safe-merge.ts` | deferred: neither dogfood repo uses a merge queue; the state record had the same gap before |

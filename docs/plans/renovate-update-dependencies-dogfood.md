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
| 2 | `--plan-only` | sneak-infinite-heist | | | |
| 3 | `--dry-run` | hotella | | | |
| 4 | `--dry-run` | sneak-infinite-heist | | | |
| 5 | `--mode pr-only` | sneak-infinite-heist | | | |
| 6 | `--mode autonomous` | hotella, sneak-infinite-heist | | | |

## Findings

<!-- One entry per surprise. Tune playbooks only after a rung's runs finish. -->

| # | Run | Severity | What happened | Expected | Points at | Status |
|---|-----|----------|---------------|----------|-----------|--------|
| R1 | PR #30 review | medium | `spawn --run-dir` re-reads config and accepts `--spec`, so it can run settings `init-run` never preflighted | Default to `run.json` `agents`; record overrides | `scripts/commands/spawn.ts` | deferred |
| R2 | PR #30 review | low | Probe never runs a command, so it never exercises Codex `--sandbox read-only`; a host where the sandbox cannot start passes preflight | Watch the first Codex Verifier run | `scripts/lib/harnesses.ts` `probeHarness` | watch |
| R3 | PR #30 review | low | Claude Verifier runs with `--dangerously-skip-permissions` despite `--disallowedTools` / `--permission-mode` existing | Restrict to read-only tools | `scripts/lib/harnesses.ts` claude args | deferred |
| R4 | PR #30 review | low | TUI harness column (14 chars) truncates effort | Widen or drop prefix | `scripts/commands/monitor.ts` | deferred |
| R5 | PR #30 review | low | Claude `resolvedModels` lists every `modelUsage` key, which may include a background model | Confirm on a real run | `scripts/lib/harnesses.ts` | watch |
| D1 | Run 1 | medium | Plan-only verdicts show as "In Progress / Unfinished", phase `planning`, message "—"; scoreboard says "In Progress: 3". The fast-path "merge" verdict in `refactorSummary` is never shown | A "Planned" section with track and summary; no "In Progress" count in plan-only | `scripts/commands/report.ts` | fixed: "Planned" section and count |
| D2 | Run 1 | low | #76 hold is tagged boundary 2 ("out-of-repo infrastructure contract"), but `engines` is in-repo and the question is "keep Node 22?" | Boundary 1 (product decision) | `references/hold-policy.md`, worker playbook | fixed: boundary 2 now excludes the repo's own supported range |
| D3 | Run 1 | question | `@types/node` major above the `engines` floor → hold. Sound, but it will recur on every repo with a Node floor | Owner decision: agent's call, lean autonomous | `references/hold-policy.md` | fixed: listed under "Do NOT Hold For", plus a general either-way-is-fine rule; recheck #76 in dry-run |
| D4 | Run 1 | low | All four PRs sat at `queued` for ~90s, then every research file and event landed within 2s. `monitor` shows no progress until the end | Emit per-PR phase as each PR's research finishes; recheck in dry-run | `SKILL.md` Phase 3 | guidance added; watch |
| D5 | Run 1 | watch | #77 changes only `ci-live.yml`, which never runs on PRs; it's green because the unrelated `ci.yml` matrix passes. The file is in `forbid_paths`, but that limits only agent edits | Confirm autonomous treats an unexercised workflow change as acceptable, or require a note | worker playbook / safe-merge | watch |
| — | Run 1 | n/a | My expected queue (#79 first) was wrong. `runtime` priority means a language runtime version (node, python…), so #77 ranks first; ora is a normal `major`. Ties sort by PR number. Action-age is empty on #77 because it bumps `node-version`, not a `uses:` pin | Working as designed | — | closed |

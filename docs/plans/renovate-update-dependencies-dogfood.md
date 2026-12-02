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
| 1 | `--plan-only` | hotella | | | |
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

# Using renovate-update-dependencies

Show this guide when the skill is invoked with `help`. Keep it short; offer
`config summary` for the user's own effective settings.

```
/renovate-update-dependencies [mode] [scope] [flags] [notes]
/renovate-update-dependencies help          this guide, nothing runs
/renovate-update-dependencies               preview of what would run, then a question
```

## Mode: how far it goes

| Mode | Flag | What it does |
| --- | --- | --- |
| **dry-run** *(default)* | `--dry-run` | Full review on your machine: research, fixes, tests, proof, verifier. Writes nothing to GitHub. |
| plan-only | `--plan-only` | Research and verdicts only. No edits, tests or verifier. Fastest triage. |
| pr-only | `--mode pr-only` | Pushes verified fixes, waits for real CI, stops at **ready for human merge**. |
| autonomous | `--mode autonomous` | Merges once every check passes (stops at ready for human merge when branch protection needs approval). |

Usual progression: plan-only, then dry-run, then pr-only, then autonomous.
`orchestration.mode` in your config changes the default.

## Scope: which repos

| Flag | Covers |
| --- | --- |
| *(none, inside a repo)* | **Only the current repo** (default) |
| `--repo owner/repo`, `--repos a,b` | Those repos |
| `--owner <owner>` | Every repo of that owner with open Renovate PRs |
| `--all` | Same, for `scope.default_owner` in your config |

## Other flags

- `--recheck`: also pick up PRs held at the same commit (default: skip them
  until Renovate pushes again).
- `--ignore-cooldown`: skip the release-age and pinned-Action-age waits
  (default: honour them).
- `--set key=value` (repeatable): a setting for this run only, e.g.
  `--set github.post_comments=all`. Saying it in words works too ("post
  comments on all, attach screenshots"); the agent turns it into `--set` and
  never edits your config file. It can tighten safety settings, never loosen
  them.
- Free text after the flags is passed on as instructions, e.g. "skip #74" or
  "focus on runtime bumps".

## Config

`~/.config/renovate-update-dependencies/config.json`; full reference in
`config-schema.md`.

| Setting | Default | Common change |
| --- | --- | --- |
| `orchestration.mode` | `dry-run` | `pr-only` once you trust it |
| `agents.roles.verifier` | `native` (a subagent of the host agent) | `{"harness":"claude","model":"claude-opus-5-5"}`, or codex / pi |
| `policy.verifier_sandbox` | `if-available` | `required`: refuse a verifier without an OS sandbox |
| `github.post_comments` | `never` | `all` or `migrated-and-holds`, often per repo (`repos.<owner/repo>.github`) |
| `github.attach_screenshots` | `false` | `true` per repo, only where screenshots show no real data |
| `policy.merge_strategy` | `squash` | `merge` or `rebase` |
| `policy.forbid_paths` | `.github/workflows/**` | add paths the agent must never edit |
| `orchestration.max_review_rounds` / `max_ci_retries` | `2` / `3` | raise for hard migrations |
| `orchestration.max_parallel_repos` | `3` | lower to save tokens (also the number of Worker subagents at once) |
| `orchestration.worker_dispatch` | `subagents` | `inline`: the agent works each PR itself, one repo at a time |
| `repos.<owner/repo>.verify` | none | test commands, start command, URL and smoke flows for browser proof |

## Outside a run

- `node {baseDir}/scripts/cli.ts config summary [scope flags] [--mode <m>]`:
  what a run would do with your settings.
- `node {baseDir}/scripts/cli.ts config show --repo owner/repo`: every
  effective setting for a repo.
- `node {baseDir}/scripts/cli.ts config keys`: the keys `--set` accepts.
- Several sessions can run at once on different repos. Two writing runs
  (`pr-only`/`autonomous`) never work the same repo together: the second skips
  it as `repo-busy`.
- `node {baseDir}/scripts/cli.ts monitor` (or `--web`): follow a live run or
  browse past runs.
- `node {baseDir}/scripts/cli.ts version`: this copy's build id. Installers
  copy the skill, so compare it with the id from your source checkout; a
  different id means the install is stale. Each run's report names the build
  that ran it.
- Results: `~/.local/state/renovate-update-dependencies/runs/<id>/report.md`
  (and `report.html`).

# Changelog

All notable changes are recorded here. The repository is versioned as a whole
with git tags (`vMAJOR.MINOR.PATCH`); individual skills are not versioned
separately unless they carry `metadata.version` for their own breaking changes.

## [Unreleased]

### Added
- `prune-dependencies`: the web monitor and `report.html` now have Board, Stage matrix and Waterfall views
  (gear menu), covering both repository audits (Phase A) and candidates (Phase B), with a "Needs you" list
  and per-item step detail. Audits record their steps (`emit --repo-phase inventorying | triaging |
  scanning | researching`, `--progress DONE/TOTAL`), and shortlist items can be emitted as research
  finishes. `workspace diff-scope` marks a candidate `scoped`, `verify-prepare` logs the verify step, and a
  persisted `REQUEST_CHANGES` verdict moves the candidate back to `working`. The TUI lists audits in
  progress, and `monitor --demo` adds a live audit-only run.
- `prune-dependencies`: `report.md` and `report.html` are now ordered around decisions: "Needs you" (draft PRs
  to review, unverified or failed candidates), then "Decide" (open candidates, one per package and verdict
  across repos, in quick-win / worth-a-look / risky tiers, numbered like the gate, with the `--from-audit`
  command), then "Since the last audit" (new, still open and resolved items, each repo compared with its own
  previous audit). OSV handoffs, ledger, prior decisions, kept deps, guardrails and usage move to a folded
  Reference area, empty sections are left out, and `Excl` / `Runtime Δ` are explained. Shortlist items take an
  optional one-line `summary`; group candidates get a short label. A `--from-audit` run shows the pick wait as
  the gate and labels its repo count as carried over; the `ledger-<date>` PR is no longer counted as a
  dependency draft PR. Every category label (tiers, verdicts, ratings, statuses, changes, steps, modes) shows a
  plain-language popover on hover (section-level labels such as tier headings and column headers also on
  keyboard focus), and a "What the labels mean" glossary (the ? button or the ? key) lists them all; it can
  open over a detail sheet, and Esc closes the top layer first.
- `prune-dependencies`: promoted from `skills/.experimental/` to `skills/prune-dependencies/`. Periodic,
  stack-agnostic dependency-reduction workflow across one repository or a GitHub owner's fleet (`--audit-only`,
  `--dry-run`, `--mode draft-pr`, and split `--from-audit <runId>` resumption). Bundles a stdlib lockfile weight
  and OSV `querybatch` helper (`scripts/lockweight.py` with `Closure`, `Exclusive`, `Runtime Δ`, and
  `--format osv --osv-chunk`) alongside a zero-dependency Node 22.18+ TypeScript CLI for layered config,
  bare-mirror worktrees, per-repo leases, guarded blind verification in a detached verify worktree, state-backed
  draft-PR push gates (never merges), live TUI/SSE web monitoring (`monitor` / `monitor --web` / `--demo`),
  usage attribution, and self-contained offline `report.html` + `report.md` reports.
- `renovate-update-dependencies`: hovering or focusing a category label in the web monitor or `report.html` now
  shows a plain-language explanation. This covers PR outcomes, the dry run's "would …" chip, priority, steps
  and step states, tracks, run modes, hold boundaries, skip reasons, verifier verdicts and findings, CI states,
  board columns, PR details, sandbox and usage terms. A "What the labels mean" glossary lists every term by
  group, with a filter box and section nav. Priority, run modes and hold boundaries are numbered. It opens from
  the header ? button, the ? key, "What do these mean?" links, or a ? on a PR or run sheet, where it opens on
  top. Esc closes the top layer first. A held PR's sheet shows the decision brief's hold boundary as a chip.
  A skipped PR's sheet shows why it was skipped. A test checks that the glossary covers every outcome, step,
  priority, mode, track, skip reason and CI state, and that every label on the page has an entry. PR sheets no
  longer print a stray "null" when the PR has no sandbox.
- `renovate-update-dependencies`: optional remote execution on boat.dev (`execution.backend: "boat"`). New
  `cli.ts sandbox` helpers create a throwaway `--no-env`, `--no-snapshots` sandbox per PR from a saved
  snapshot, sync the worktree to it as a git bundle (verified by tree hash; the real branch, HEAD and
  `origin/<base>` with history back to the merge base), run commands with live output and
  the remote exit code, bring changed files back (`--sync-back`), pull proof files, and delete it. `init-run`
  checks the boat CLI and image and deletes this host's stale sandboxes; `report --finalize` deletes the run's.
  A repo's own config file can keep its commands local but never send them to boat. `workspace prepare`
  reports where a PR's commands run; with `boat`, the Worker and Verifier playbooks run installs, builds,
  tests, dev servers and the browser through `sandbox exec`, which creates the sandbox on first use and
  applies the same install guards as local commands. `workspace cleanup --run-dir --pr` deletes the PR's
  sandbox, and the report shows each sandbox's machine time and estimated cost. Sandboxes accept inbound
  connections only through boat and from this host (`execution.boat.inbound`). `init-run` refuses a run
  when the boat environment is missing, not visible to the API key, or not marked safe for third parties.
  The monitor and report show each PR's sandbox: commands running now and in the background, the last
  command's exit code, step-log notes for each command, start and delete, and a "boat" chip on the card.
  `sandbox exec` runs under `set -o pipefail`, and `sandbox pull` takes several `--from` in one transfer.
  A new sandbox must pass a health probe (the same random file hashing the same twice) or it is deleted and
  replaced, and replaced sandboxes stay in the report with their host and reason. `scripts/boat/build-image.sh`
  builds the sandbox image; `references/remote-execution.md` has the one-time account setup.

### Changed
- `prune-dependencies`: audits are more consistent from one run to the next. New `cli.ts previous-audit` gives the
  auditor a repo's last verdicts, kept list and whether the commit changed; SKILL.md asks it to start from them and
  record any changed verdict's evidence in a new shortlist field, `changeReason`. The report labels items the last
  audit had kept as "kept last time" (with the old reason) instead of "new", flags repos audited at the same
  commit (including items kept or dropped there), marks a same-commit change with no `changeReason` as
  unexplained, keeps each repo's history apart on a grouped card, and shows new `interactions` between items
  (e.g. "moot if #1 lands"). Every shortlist item should carry a `summary`, including carried-over ones.
- `prune-dependencies`: Phase A steps run in the order inventory → triage → OSV scan → research, so research
  can use the advisories. Research progress emits are required when a repo has more than 3 candidates.
  `used-surface.md` lives in the candidate's `proof/` directory (older runs' location still read).
- `renovate-update-dependencies`: introduced provider-agnostic remote executor (`SandboxProvider` in
  `lib/executors/{provider,boat,index}.ts`) and PR source (`PrSource` in `lib/sources/{source,renovate,index}.ts`)
  extension seams, extracted bot-agnostic SHA-pinned GitHub Action age verification into `lib/action-age.ts`,
  slimmed `lib/github.ts` to generic GitHub GraphQL/REST transport, generalized `SandboxRecord.provider`,
  made `sandboxUsage().costUsd` optional for providers without list-price estimates, generalized
  `lib/verifier-guard.ts` ("remote sandbox") and `safe-merge.ts` cooldown rejection wording, and extended
  `test/architecture.test.ts` to enforce both seams.
- `renovate-update-dependencies`: restructured `SKILL.md` for progressive disclosure (500 → ~345 lines) with a
  "References (read on demand)" trigger table, extracted rare mid-run recovery flows into
  `references/orchestrator-recovery.md` with matching `hint` pointers in `workspace` recovery outputs, and
  enforced a strict `cli.ts → commands/* → lib/* → lib/types.ts` layering DAG (`lib/run-view.ts`,
  `lib/finalize.ts`, `lib/monitor/{data,tui,web}.ts`, lazy `--demo` loading, and `test/architecture.test.ts`).
- `renovate-update-dependencies`: the monitor's and report's step logs are no longer mostly empty. Every state
  update now derives short notes from what it changed (track, proof added, summary, diff stats, diff scope,
  verifier verdict, CI state, hold reason) into a new `details` field on the event, shown under the step the PR
  was in; the PR's own `message` is unchanged. `ci-wait --run-dir` records the wait and its result on the PR
  (`CI green on f8fb2ad: 12 checks passed (4m 08s)`). Each step's log also links to what the step wrote (research
  notes, proof, `verifier.md`, decision brief) and shows the state's track, verdict and CI when no event did, so
  runs recorded before this change read better too. "No messages." is replaced by a wording that fits the step
  ("Working; no notes yet.", "No notes recorded for this step."), and "Slowest step" counts a step still
  running. SKILL.md and the worker playbook now ask for a `--message` on each phase emit and a heartbeat at
  least every 5 minutes. The `--demo` fixture records each fact in the phase it belongs to.
- `grok-research`: new Grok CLI backend. `--backend auto` (the default) runs research through the `grok` CLI
  when it is signed in with grok.com, so usage counts against the plan's weekly limit instead of API credits,
  and falls back to the xAI API when the CLI is missing or signed out (an unclear CLI state stops with exit 3
  rather than moving the run to API credits); it also uses the API, and says why, for `--x-*` filters,
  `--tools web` and models the CLI lacks. `--backend cli|api` forces one. `--check` shows what is ready;
  `--check --check-tools` asks the CLI which tools it has; `--check` reports where a request with the given
  options would go and points out per-model `api_key`/`env_key` lines in the Grok config. CLI runs are confined to web and X tools (denylist,
  no subagents, memory or plan mode, Claude/Cursor compat scanners off, no `XAI_API_KEY`), support
  `--format claims` through `--json-schema` (rejected without a completed search), fail when the run stops
  without an answer after its last tool call (`narration` in `--json` keeps earlier text), and report token usage
  and its API-price equivalent. `--json` gains `backend` (and `cost_usd_equivalent`, `session_id` on the CLI).
  `--model` now defaults per backend; `--max-turns` must be 1 or more.
- `grok-research`: X search filters `--x-handles`, `--x-exclude-handles`, `--x-from`, `--x-to` (whole UTC
  days, both included) and `--x-media` (image and video understanding), passed to xAI's `x_search` tool;
  invalid combinations are rejected before any API call. `--expand-x` (with `--expand-x-limit N`, default 10)
  fetches the text, metrics and media of cited X posts from the public FixTweet API (`x_posts` in `--json`);
  a post it cannot fetch is listed with the error, and a failed lookup never discards the research answer.
  The description now excludes reading a specific post, profile or thread, or listing raw posts, so those
  requests route elsewhere.
- `independent-pr-review`: new `antigravity` harness that runs Google's Antigravity CLI in print mode
  (`--model`, `--effort`, two turns in one conversation), and a built-in `antigravity-neon` preset
  (`gemini-4-neon`, medium). The CLI is found through `ANTIGRAVITY_CLI`, `agy` or `antigravity` on `PATH`,
  or the copy T3 Code manages under `<T3 home>/tools/antigravity-acp/`. Before a run, the script checks the
  CLI is found and signed in, and otherwise fails that reviewer at once with what to do, including that a
  T3 Code sign-in does not carry over to the CLI. A check that fails or times out is reported as such.
  `--list` shows the CLI's path and whether it is ready. `tests/test-independent-pr-review.sh` covers this
  against a fake CLI.
- `github-pr-screenshots`: uploads with the GitHub CLI's built-in `--attach` flag (gh 2.99.0+) instead of the
  `gh-attach` extension, which is no longer installed or used. Files go to GitHub's user-attachments storage, where
  the web editor's uploads go, instead of commits on `refs/uploads/issues/<n>` refs in the repository. The body file
  references files by relative path and `gh` rewrites them to upload URLs. Video renders as a player. Adds when to
  pick a GIF or a video, and `references/gif.md` for making a GIF with ffmpeg from a video or frames (replacing
  gh-attach's `--gif`) and fitting it under the 10 MB image limit.
- `image-gen`: the default OpenAI model is now `gpt-image-2.6-flare`. New options for GPT Image 2.6:
  `--complexity`, SVG output (`--format svg`, `--svg-model`), animated GIF output (`--format gif`,
  `--frames`, `--frame-duration`), and markup-guided edits (`--markup`, also on 2.5). Documents
  that 2.6 uses 3–4x more output tokens than 2.5 at low and medium quality.

### Fixed
- `grok-research`, `x-search`: handle Grok CLI 2.x refusing X search ("X search is not available for this
  account"), which 2.x does for some accounts while still reporting them as signed in. Setup now points to the 1.x
  (legacy) CLI, where X search works, and both skills explain how to go back to it. On a refusal, `x-search` and
  `grok-research --tools x` exit 3 with the fix, and other `grok-research` runs warn that they cover the web only.
  `x-search` gains `check --search`, which tests a real X search; the checks no longer imply on 2.x that X search
  works. Also removes `update_goal`, which grok 1.0.106 left available and which failed the tool checks.
- `grok-research`, `x-search`: work with the unified Grok CLI (2.x). Setup now points to
  `https://x.ai/cli/unified/install.sh` (or `grok update --channel unified`). On 2.x, `grok -p` runs on the
  agent host, where the denylist left `Execute` code cells, goals, agent messaging and mode switching available;
  the scripts now turn those off (`GROK_WORKFLOWS=0`, `GROK_GOAL=0`, `GROK_ACTIVE_AGENT_MESSAGES=0`), and the
  denylist also names the agent host's own tools (`Shell`, `StrReplace`, `CallMcpTool`, `Execute`, `UpdateGoal`,
  `SwitchMode` and others). The tool checks read 2.x's PascalCase tool names (`WebSearch`, `XSearch`) and accept
  its single `XSearch` tool. A warning that a denylist name could not be removed still withholds the result,
  except for the names each CLI version is expected to warn about (picked by `grok --version`). A sign-in
  through a unified (`cursor.com`) account counts as signed in, and messages no longer say "grok.com".
  grok-research's citation rule no longer names 1.x tools. In x-search, the prompt tells Grok not to reconstruct
  post text when `XSearch` returns only a summary, `thread --verify` always re-reads the requested post, and
  `thread` is documented as best effort on 2.x.
- `renovate-update-dependencies`: fixes from a boat.dev dogfood run (13 PRs, 5 repos).
  - `ci-wait` no longer reports `sha-mismatch` when GitHub still shows the head the run's own push replaced.
    `workspace push` records that head, and the wait polls through it for up to 60 s. Before, a check 1 s after
    a push could turn a good PR into a hold. The grace window for checks to register starts when the pushed head
    appears, so a head with no checks yet can't read green on a branch that requires none.
  - New `workspace refresh`: after Renovate pushes to a PR branch mid-PR, it fetches the new head, replays the
    run's commits on top (dropping any the new head already has), or adopts the head when there are none, and
    records the new diff base. It refuses a worktree with uncommitted changes, and a conflict changes nothing. A
    push refused because the branch moved now names this command. Before, recovering meant fetching and
    replaying by hand, and the diff fell back to the target branch, counted Renovate's lockfile commit as the
    skill's edits, forced extra Verifier rounds and labelled a clean merge "migrated".
  - `workspace push --force-with-lease` leases on the branch head the run prepared from or last pushed
    (recorded in state), not on `origin/<branch>`, which a fetch can move. A retried push after a failed refresh
    can no longer overwrite Renovate's newer commit.
  - When Renovate's commit in the worktree was re-made (same author and subject, new date), `workspace rebase`
    still places the diff base on it and reports `anchorRematched`.
  - `ci-wait` returns failing-job logs again when CI prints colour. Newer `gh` refuses to print escape sequences
    unless asked, which left `failingLogs` empty; the log is fetched with `--allow-escape-sequences` when needed
    and stripped of escape codes.
  - `workspace prepare` reports a PR merged or closed after discovery as skipped instead of failing with git's
    "invalid reference", and leaves a PR the run already finished as it was.
  - `sandbox exec --cwd ~/<dir>` runs in a folder under the sandbox home (a baseline checkout).
  - The worker playbook and `references/remote-execution.md` now cover choosing the runtime
    (`mise exec node@<v>`), npm `pre`/`post` hooks and native addons being skipped with lifecycle scripts off,
    colourless output, and the `emit --track` values. SKILL.md asks for Workers that don't block the other repos.

### Added
- `renovate-update-dependencies`: user-invoked skill (graduated from `.experimental`) that triages,
  researches, migrates, verifies, and safely merges open Renovate dependency PRs across the current
  repository or a GitHub owner's fleet (`--plan-only`, `--dry-run`, `--mode pr-only|autonomous`).
  Backed by zero-dependency Node 22.18+ TypeScript helper scripts for GraphQL discovery, bare-mirror
  ephemeral worktrees with per-repo leases and hook-isolated rebase anchoring, release-age cooldown
  and server-verified SHA-pinned GitHub Action age checks, npm provenance regression checks, base-branch
  CI subtraction, a blind independent verifier on every code/config/test edit (guarded isolation with
  tamper checks), SHA-pinned safe merges with scrubbed review comments, a live ANSI TUI and localhost
  SSE web monitor (`monitor --web`), offline self-contained `report.html` and `report.md`, and leftover
  process cleanup.
- `anatomy`: user-invoked skill that builds interactive isometric SVG figures
  explaining an idea as a physical machine, derived from wheresryan22/anatomy at
  `1482e84`. Gallery publishing and session-log reading are removed; built
  example pages and PDFs are not shipped.
- `independent-pr-review`: user-invoked. Runs one or more reviewers (codex, claude or pi,
  each with a configured model and effort) without a UI and in parallel; each reviews the
  branch's PR (Good/Bad/Ugly) and triages its own findings in the same session. The
  invoking agent then assesses the triaged findings as the author. Reviewers come from
  `~/.config/independent-pr-review/config.json` (one default; `all`, named or ad-hoc
  `harness:model:effort` on request). Without a config file, built-in presets `codex-sol`
  (`gpt-6.2-sol`, the default), `codex-astra` (`gpt-6.2-astra`) and `claude-fable`
  (`claude-fable-5-2`), all at medium effort, are available; results are saved under the git common dir (or
  `INDEPENDENT_PR_REVIEW_OUTPUT_DIR`), keeping the newest `keep_runs` runs per branch.
- `terminal-capture`: capture-only workflow for verified terminal output. Produces
  animated plus static SVG by default (scripted PTY recorder to asciicast v2, rendered
  by svgcast built from source at a pinned, hash-checked version), with Charmbracelet
  VHS as the fallback for PNG/GIF/MP4/WebM on request. Includes a secret scan before
  and after recording (built-in rules plus a pinned, source-built Betterleaks engine, run
  with hardened flags) that deletes artifacts and stops on credential-shaped content, a
  scrubbed-environment recorder, and an SVG preview helper.
- `terminal-capture`, `github-pr-screenshots`: the SVG deliverables stay SVG through upload.
  `preview.py` PNGs are documented as inspection-only, format changes need an explicit user
  request, and SVG is documented as uploadable as-is with `gh attach`. Added animated-vs-still
  guidance and a private-repo embed check.
- `terminal-capture`: the recorder sends each `key` step as one write, so arrow keys, Home/End and
  Page keys arrive as a single escape sequence instead of being read as a bare Esc; `preview.py`
  sizes its window to the SVG; documented fixture seeding and the no-overwrite rule.
- `brave-web`: `search.js --context` returns query-focused page passages through
  Brave's LLM Context endpoint (`--max-tokens`, `--threshold`); `BRAVE_SEARCH_API_KEY`
  is accepted as an alternative to `BRAVE_API_KEY`. Plain search snippets no longer
  contain `<strong>` tags or HTML entities.
- Skills no longer point at each other by name (`brave-web`, `exa-code`,
  `github-pr-screenshots`), so each works when installed alone.
- Initial collection of 11 model-invoked skills: `agent-browser`, `brave-web`,
  `exa-code`, `github-pr-screenshots`, `grok-research`, `image-gen`, `ralph`,
  `sentry`, `ticket`, `vexor`, and `youtube-transcript-api`.
- 17 user-invoked workflow skills for code review, pull requests, verification,
  summaries, and API security audits.
- Policy-focused browser QA and read-only Sentry triage, with current command
  syntax delegated to installed CLI guides/help and official documentation.
- Repository authoring/lifecycle conventions, skill validation, bundled tests,
  and CI checks.
- Third-party attribution and portable notices for individually installed skills.

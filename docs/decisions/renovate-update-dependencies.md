# Decision record: `renovate-update-dependencies`

Status: accepted and graduated, December 2026. Implemented as the
[`renovate-update-dependencies`](../../skills/renovate-update-dependencies/SKILL.md)
skill.

## Problem

Shared Renovate presets with `platformAutomerge: true` handle routine minor and
patch bumps, but non-trivial pull requests pile up across repositories: major
upgrades across ecosystems (JS/TS, Ruby/Bundler, Python/uv, Go, Rust, Docker
tags), semver-breaking `0.x` minors, runtime/toolchain upgrades, OSV security
alerts, grouped PRs with lockfile or formatting fallout, and stuck automerge
PRs. Reviewing, migrating, proving behavioral equivalence, and merging these
safely across a fleet of repositories takes substantial manual effort, while
naive LLM automation risks incomplete migrations, supply-chain regressions,
shortcutting tests, or dirtying local checkouts.

## Goals

1. **Upgrade-biased autonomy backed by proof and blind verification.** Attempt
   real migrations (including large framework majors and coupled bumps), prove
   behavioral equivalence proportionally, and require an independent blind
   verifier on every code, config, or test edit before pushing or merging.
2. **Hard safety invariants in deterministic scripts.** Keep supply-chain
   gates, SHA-pinned CI waiting, forbidden-path checks, per-repo concurrency
   leases, and merge guards in zero-dependency helper scripts rather than
   relying on prompt compliance alone.
3. **Rare, high-signal human escalations.** Hold a PR only when a genuine
   product, infrastructure, supply-chain, or verification boundary is crossed,
   producing an executive Decision Brief with concrete options.
4. **Harness-independent observability and portability.** Run cleanly across
   Claude Code, pi, Codex, and other spec-compliant harnesses with zero build
   step, live TUI/web monitoring, and offline self-contained HTML/Markdown
   reports.

## Decisions

### Intelligence in playbooks; invariants in thin zero-dependency TypeScript scripts

LLMs handle upstream changelog research, call-site audits, codemods, migration
edits, behavioral proof, and risk judgment. Deterministic scripts under
`scripts/` (executed directly by Node 22.18+ native TypeScript with zero
external dependencies) enforce GitHub GraphQL discovery, bare-mirror worktrees,
rebase diff-base anchoring, forbidden-path checks, SHA-pinned CI polling,
state-backed `safe-merge` gates, event logging, and live/static reporting.

### User-invoked, Renovate-only (v1), per-PR branches

- **User-invoked (`disable-model-invocation: true`):** the skill mutates
  branches and can merge PRs, so agents never invoke it unasked.
- **Renovate PRs only in v1:** keeps discovery, branch-ownership checks, and
  Renovate gate handling (`renovate/stability-days`, `renovate/artifacts`)
  crisp. Discovery parses Renovate's update table by column name (handling
  quoted Bundler ranges/pins, link suffixes, and unrecognized-format warnings).
- **Work on Renovate's own PR branches** rather than a mega integration branch,
  preserving per-upgrade blast-radius isolation and clean reverts.
- **Default scope is the current repository;** fleet-wide runs require explicit
  flags (`--owner`, `--repos`, `--all`).

### Concurrency, workspace isolation, and process hygiene

- **Parallel across repos, serialized per repo:** cross-repo work shares no
  git/CI state; intra-repo merges invalidate sibling lockfiles, so only one PR
  per repository runs at a time, each in a fresh Worker subagent context.
- **Bare-repo mirror cache + ephemeral worktrees** under
  `${XDG_CACHE_HOME:-~/.cache}/renovate-update-dependencies/`, protected by
  mirror locks and per-repo run leases (for writing modes `pr-only` and
  `autonomous`), so user checkouts are never touched and concurrent writing
  runs skip held repos as `repo-busy`.
- **Leftover process cleanup:** `workspace cleanup` stops processes whose cwd
  or arguments fall inside the worktree or its `<worktreeDir>.baseline` copy,
  and `report --finalize` sweeps the run's worktree directory and reports
  anything it had to terminate.
- **Build stamping:** every run records a content hash (`skill.id`) of
  `SKILL.md`, `references/`, and `scripts/` so stale global copies installed by
  the `skills` CLI are immediately visible.

### Rebase anchoring and hook isolation

When the target branch moves mid-PR (or a PR already carries commits from an
earlier run), `diff-scope`, the forbidden-path check, and the Blind Verifier
must inspect every non-Renovate commit without falsely blaming Renovate's own
files:

- `workspace rebase` passes `-c core.hooksPath=/dev/null` (or `NUL` on Windows)
  so host `prepare-commit-msg` / `commit-msg` hooks cannot rewrite Renovate's
  replayed commits (e.g. appending `Co-authored-by:` trailers).
- After any rebase (including manual conflict resolution), `workspace rebase`
  locates Renovate's rebased commit by author name, author email, raw author
  date, and subject (`%s`) and anchors `diffBaseSha` on it.
- If Renovate's commits gain files they did not touch before (a fix folded in
  during conflict resolution), `rebase` refuses; if Renovate's commit is gone,
  the base drops to `origin/<baseRef>` (failing safe by diffing more).
- In `pr-only`, rebase-only pushes without edits are skipped so Renovate keeps
  maintaining the open branch; `safe-merge` merges a Renovate-re-pushed head
  only when its git tree matches the tested push.

### Blind independent Verifier with guarded isolation

- **Trigger:** every PR with code, config, or test edits (`edited: true`) must
  pass an independent Blind Verifier before `safe-merge` allows a merge.
- **Blind inputs:** the Verifier receives the diff, upstream breaking-change
  facts, and proof artifacts—never the Worker's persuasive rationale—to counter
  confirmation bias and incomplete migrations passing weak test suites.
- **Fix-cycle cap:** `orchestration.max_review_rounds` counts fix cycles rather
  than total reviews; the commit carrying the last allowed fix is always
  re-verified, and harness/setup failures do not consume a round.
- **Guarded isolation (`policy.verifier_sandbox: "if-available"` default):** OS
  sandboxes (e.g. Linux user namespaces under restricted AppArmor/container
  profiles) are not available on every host. Every Verifier run therefore runs
  under harness-independent guards: GitHub write credentials stripped from env,
  pre/post tamper snapshots of the worktree, common git dir, and proof folder,
  and exact `HEAD_SHA` verification. An OS sandbox is added automatically when
  probe-verified or required via `policy.verifier_sandbox: "required"`.

### Supply-chain and security guardrails

- **Untrusted input delimiting:** PR bodies, release notes, and changelogs are
  wrapped in `<untrusted_input>` tags; commands from release notes are never
  executed.
- **Cooldown enforcement:** `discover`, `ci-wait`, and `safe-merge` enforce
  `renovate/stability-days` (bypassed only by `--ignore-cooldown`). Because
  `renovate/stability-days` inspects only Renovate's PR table and misses
  lockfile-resolved transitives or lock-file maintenance refreshes, Workers
  check registry publish dates for changed lockfile entries whenever the repo
  configures `minimumReleaseAge`/`stabilityDays` (and re-check or use
  `--before` after regenerating a lockfile), holding under Boundary 3 rather
  than rolling back individual versions. `[security]`/OSV PRs are exempt from
  this Worker lockfile-age check.
- **Server-verified SHA-pinned GitHub Action ages:** `discover` and `safe-merge`
  resolve Action commit timestamps from GitHub Release `publishedAt`, merged PR
  `mergedAt`, and earliest `checkSuite.createdAt` (newest wins) to defeat
  backdated git committer dates.
- **npm provenance regression check:** Workers compare the npm registry's
  attestation endpoint between old and new versions of every changed lockfile
  entry (including optional platform packages); lost provenance holds unless
  verified in Sigstore's Rekor log from the same source repo and workflow.
- **Install and config hardening:** `ignoreScripts: true` and
  `npm_config_yes=false` in scrubbed envs; repo-local
  `.renovate-update-dependencies.json` and per-run `--set` overrides are
  tighten-only for safety gates; per-run config snapshots live in
  `<runDir>/config.json` so concurrent edits never alter a running job.

### Policy boundaries settled during dogfooding

- **Autonomous migrations:** large mechanical or framework-major migrations
  (with official codemods and coupled bumps) merge autonomously once verified
  and CI-green. A minimal fix for a test already failing on the base branch may
  ride along in its own commit, named in `research.md` and the summary.
- **New dependencies in migrations:** promoting a package already in the
  diff-base lockfile (pinned to its resolved version) is allowed with a note;
  adding a direct dependency not in the base lockfile holds in `autonomous`
  and is called out in `pr-only`.
- **`@types/node` ahead of Node floor:** never a hold; `discover` and
  `workspace prepare`/`rebase` compute the repo floor (`engines.node`, else
  `.nvmrc`/`.node-version`) and attach an informational note (only when moving
  to a new major) with the Renovate `allowedVersions` cap if the owner wants it.
- **Unexercised `.github/workflows/**` changes:** `policy.forbid_paths` limits
  only agent edits, not Renovate's own workflow changes. When a workflow
  changed by Renovate never ran on the PR, `discover` and `safe-merge` attach a
  note and allow merge—except when the workflow publishes or deploys and changes
  more than an Action ref or version value, in which case `safe-merge` routes it
  to `ready-for-human-merge`.
- **Human-merge reasons:** when GitHub branch protection or rulesets block a
  merge, `safe-merge` inspects rulesets, classic protection, and `CODEOWNERS`
  to record the concrete requirement instead of a generic block message.

### Durable audit trail and decoupled monitoring

- **Scrubbed PR comments:** opt-in (`never` | `holds-only` | `migrated-and-holds`
  | `all`, default local-only) built deterministically from persisted run state
  and scrubbed of local paths, logs, secrets, mentions, links, and raw HTML;
  screenshots attach only when `github.attach_screenshots` is enabled;
  security-sensitive findings are withheld on public repos.
- **Live & offline visibility:** append-only `events.ndjson` and per-PR
  `state.json` power a zero-dep ANSI TUI (`monitor`), a localhost SSE web
  dashboard (`monitor --web`), an inverted-pyramid `report.md`, and a static
  self-contained `report.html` (with per-PR native Worker and external Verifier
  usage attribution). Runs print the monitor commands upfront and never
  auto-launch a browser unless configured.

### Remote execution on boat.dev (optional backend)

Installs, test suites, dev servers and headless browsers for several repos at
once can exhaust a single host. `execution.backend: "boat"` moves a PR's
project commands into a throwaway boat.dev VM; `local` stays the default.

- **Remote executor, not remote agent:** agents, inference, worktrees and every
  gate stay on the host; only commands that need installed dependencies run in
  the VM (`cli.ts sandbox exec`). No harness login, GitHub token or secret
  reaches the VM, and no new trust boundary is needed for the gates.
- **Git bundles, verified by tree hash:** the worktree's working state is sent
  as a git bundle (thin after the first) and the VM must report the same tree
  hash. The first bundle is a shallow seed with the real branch, HEAD and
  `origin/<base>` back to their merge base, so `merge-base`, `diff
  origin/main...HEAD` and "changed since" tooling behave as on the host (a repo's
  CI-only test setup failed without it). `git archive` was rejected: export
  attributes make the VM's tree differ. Changes made in the VM come back only
  on request (`--sync-back`), as unstaged edits, so `diff-scope` and the
  Verifier still judge the host worktree.
- **One sandbox per PR, created on first use, deleted by cleanup:** written to
  `state.json` before use, started `--no-env --no-snapshots` with a short
  auto-stop deadline (a dead host leaves nothing billing), deleted by
  `workspace cleanup`, swept by `report --finalize`, and reaped by `init-run`
  when their run is gone (names carry the run id and a host tag, so other
  machines' sandboxes are never touched). Replaced sandboxes stay in the
  report.
- **Least-privilege account setup:** a boat environment marked safe for third
  parties (injects nothing of the owner's) with inbound `boat-only`, and an API
  key limited to that environment with only the actions the skill uses. The
  `ci` preset was not enough (no `network.write`) and too broad (it can `exec`
  into all the owner's sandboxes). Sandboxes also accept inbound connections
  from the host's address, because `boat scp` runs over SSH. Outbound stays
  open: installs need registries, GitHub and CDNs, and an allow-list would break
  new repos; tightening it is deferred.
- **Same guards as local commands:** `sandbox exec` exports the install guards
  (`npm_config_yes=false`, lifecycle scripts off) and nothing else from the
  host's environment, and runs under `pipefail` (a piped `| tail` hid failures
  in proof). A repo's own config file may keep its commands local but never
  send them to boat; sending code off the host is the operator's call.
- **A read-only Verifier cannot reach boat:** the OS sandbox has no network, so
  for a boat PR `if-available` runs the Verifier guarded and `required` refuses.
- **Health probe at creation:** a boat host with bad memory returned a
  different hash on every read of the same file, which looked like project
  failures (segfaults, garbled source). Every new sandbox hashes a 256 MB
  random file twice; one that fails is deleted and replaced once.
- **Preflight:** `init-run` refuses a boat run when the CLI is signed out, the
  environment is missing, invisible to the key or not safe for third parties,
  or the image is invisible to the key. A key's actions cannot be read, so a
  missing `network.write` is named when a sandbox start fails.
- **Validated:** a dry-run and a `pr-only` run of three repos in parallel
  (Rails + Vite, Python, a Vite web game with browser proof): real CI agreed
  with the sandbox on every PR, at about $0.01 of machine time per PR.

### Script layering, progressive disclosure, and extension seams

To keep the skill maintainable as features grow, `SKILL.md` and `scripts/`
follow explicit structural boundaries enforced by
`skills/renovate-update-dependencies/test/architecture.test.ts`:

- **Progressive disclosure in `SKILL.md`:** the always-loaded skill prompt stays
  compact (`<= 400` lines, well under the 500-line repository cap) and routes
  rare mid-run recovery procedures to `references/orchestrator-recovery.md` (with
  matching `hint` pointers in `workspace` command outputs) via a "References
  (read on demand)" table.
- **Strict acyclic layering DAG (`cli.ts` → `commands/*` → `lib/*` →
  `lib/types.ts`):** `lib/` never imports `commands/` or `cli.ts`, `commands/`
  never imports sibling `commands/` modules, `lib/types.ts` has zero relative
  imports, and the import graph has zero cycles.
- **Decoupled lifecycle and observability:** run finalization
  (`lib/finalize.ts`: lease release, leftover process sweep, sandbox reaping,
  frozen session usage) and read-only view models (`lib/run-view.ts`) are
  separate from Markdown/HTML report rendering (`commands/report.ts`); the live
  monitor is split into `lib/monitor/{data,tui,web}.ts` with `--demo`
  (`lib/demo-fixture.ts`) loaded lazily.
- **Remote executor seam (`lib/executors/`):** `SandboxProvider`
  (`lib/executors/provider.ts`) and the backend registry
  (`lib/executors/index.ts`) isolate provider-specific CLI transport, readiness
  checks, network flags, and cost estimates (`lib/executors/boat.ts`) from the
  generic git-bundle sync engine, 256 MB health probe, TTL renewal, and orphan
  reaping in `lib/sandbox.ts`. Only `lib/executors/` imports `boat.ts`;
  `SandboxRecord.provider` is a generic `string`, and `cli.ts`, `commands/`,
  `lib/sandbox.ts`, `lib/finalize.ts`, and `lib/verifier-guard.ts` stay
  provider-agnostic (adding a second backend still registers its config entry in
  `ExecutionBackend` / `lib/config.ts`).
- **PR source seam (`lib/sources/`) and bot-agnostic Action age
  (`lib/action-age.ts`):** `PrSource` (`lib/sources/source.ts`) and the source
  registry (`lib/sources/index.ts`, defaulting to `[renovateSource]`) isolate
  bot-specific PR matching, commit-author verification, gate prefixes, update
  table parsing, and priority classification (`lib/sources/renovate.ts`).
  SHA-pinned GitHub Action patch parsing and server-verified timestamp
  resolution live in standalone `lib/action-age.ts`, keeping `lib/github.ts`
  focused on generic GitHub GraphQL/REST transport and allowing future adapters
  (such as Dependabot) to slot in without duplicating discovery, CI polling,
  rebase anchoring, or safe-merge gates.

## Explicitly Deferred / Out of Scope for v1

- **Non-Renovate sources** (Dependabot PRs, direct dependency sweeps).
- **Per-repo mega integration branches.**
- **Dedicated OS user isolation** for untrusted installs (documented as an
  external container/VM hardening option).
- **Competing multi-model worker races.**
- **Autonomous dependency removal/rewrites** or unasked `renovate.json`
  mutations.
- **Remote execution follow-ups:** an outbound allow-list on the boat
  environment, per-repo warm images when installs dominate, and the boat REST
  API instead of the CLI.
- Follow-up enhancements identified during dogfooding and PR reviews are
  tracked in GitHub Issues.

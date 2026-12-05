# Design Plan: remote execution on boat.dev for `renovate-update-dependencies`

> **Status:** Phases 0-2 done (spike, `renovate-base` image, `cli.ts sandbox` helpers; section 6). Phase 3 wiring done and checked live by hand; the agent-driven dry-run and pr-only runs wait on the `renovate` boat environment. December 2026.
> **Target skill:** `skills/renovate-update-dependencies/` (optional backend; `local` stays the default)
> **Lifecycle note:** Temporary design plan. When the backend ships, condense
> the lasting choices into `docs/decisions/renovate-update-dependencies.md`,
> remove this file, and track follow-up work in GitHub Issues.

---

## 1. Problem

A run works up to `max_parallel_repos` PRs at once. Each Worker may install
dependencies, build, run tests, start a dev server and drive a headless
browser on the host. Several of those at once have exhausted CPU and memory
on the host and locked it up or restarted it. The same limit caps throughput:
more parallel repos means more local processes.

## 2. Goal and non-goals

**Goal.** Optionally run the heavy, project-specific commands of a PR in a
throwaway cloud VM, so the host only does git, file edits and inference.

**Non-goals.**

- No agent or harness runs inside the VM. Workers, the Verifier and the
  orchestrator stay on the host; no model login ever reaches the VM.
- No change to the safety gates. `diff-scope`, the Blind Verifier, push,
  `ci-wait` and `safe-merge` keep working on the local worktree and run state.
- No second provider for now. Keep the seam small enough that another one
  could be added, but build only boat.

## 3. Provider: boat.dev (researched December 2026)

Facts the design relies on (from `docs.boat.dev`, which serves every page as
Markdown at `<url>.md`; index at `https://docs.boat.dev/llms.txt`):

| Need | boat feature |
| --- | --- |
| Full machine | Ubuntu VM, root, Docker, systemd; Node, Bun, Chrome, `gh` preinstalled |
| Cost | Per second while running. `small` 2 vCPU/4 GB $0.018/h, `default` 4/8 $0.036/h, `large` 8/16 $0.072/h. $20 plan buys ~555 h of `default` |
| Run commands from outside | `boat exec <id> -- cmd` (30 s default, 600 s max sync); `--timeout 0` waits with no limit and returns the exit code; `--detach` for servers, then `--status`, `--attach`, `--kill` (kills the process group) |
| Files | `boat scp` (`-r`), file API (paths under `/home/user` or `/tmp`), upload URLs, artifact download |
| Ports without exposure | `boat forward <id> --remote 3000` (no public URL) |
| Templates | Saved snapshots: `boat snapshot <id> <name>`, `boat new --from <name>` |
| No secrets in the VM | `boat new --no-env`: no env vars, secret files, GitHub token, agent logins or boat token of the owner |
| Network limits | Host-enforced policy, root cannot remove: outbound `open`/`deny`/allow-list; inbound `boat-only` (+ own addresses for SSH) |
| Least-privilege key | API key preset `ci`: operate, create and delete only sandboxes this key created; no account admin |
| Naming | `boat new --name <name>`; `boat list --json` (default shows up/running; `--all` for every state) |
| Teardown | `boat delete <id> --yes --json`; deleting also revokes keys scoped to that sandbox. `--no-snapshots` makes any stop (incl. auto-stop) erase the sandbox |
| One-shot | `boat run --from <snap> --push . -- cmd` creates, copies, runs, deletes (too slow per command, useful for the spike) |

Constraints:

- **EU only** (Germany, Finland, France). Every `exec` pays a round trip;
  browser checks made of many small commands feel it. Snapshot copies may be
  stored outside the EU.
- **Stop is not delete.** A stopped sandbox bills no compute but keeps its disk
  (our code) for at least 14 days. The skill always deletes.
- **Auto-stop** (`boat new --ttl <seconds>`) defaults to 1 h after
  create/resume (max 30 days, or off on a paid plan). It is **not** an idle
  timeout: `exec` and SSH do not push it back; `boat extend <id> --hours N`
  does. It is the dead-man's switch if the host dies.
- **`boat new --no-snapshots`**: boat never snapshots the sandbox and a stop
  **erases** it. With a short `--ttl`, a crashed run's sandbox deletes itself.
  `--no-monitoring` additionally keeps no command output or process lists.
- **Start limits** on the $20 plan: 100 concurrent, 12/min, 60/h, 200/day.
  Extra starts cost $0.03-0.07 each from the wallet unless
  `boat billing extra-starts fail`.
- Snapshots do not keep firewall rules, `/tmp`, or memory; check
  `docs.boat.dev/snapshots/whats-saved` for which tool caches survive.

## 4. Design

### 4.1 Remote executor, not remote agent

The host keeps the bare mirror, the worktree, every agent and every gate. The
VM is a dumb executor for commands that need the project's installed
dependencies: install, build, typecheck, lint, tests, codemods, dev server,
browser. When `backend: boat`, all of those run remotely (typecheck needs
`node_modules`, so a split is not worth it); the host runs only git and edits.

### 4.2 Helper commands (`cli.ts sandbox …`)

Agents never call `boat` directly; the scripts enforce lifecycle and scope,
like the existing `workspace` helpers.

As built (Phase 2; every PR action takes `--run-dir --repo --pr`; user-facing
guide in `skills/renovate-update-dependencies/references/remote-execution.md`):

```
sandbox check                       boat signed in, snapshot saved
sandbox up --worktree <path>        create (--from snapshot --no-env --no-snapshots --name --ttl
                                    [--environment]) or reuse the live one; record it in
                                    prs/<id>/state.json first; then sync
sandbox sync                        send the worktree state (no-op when unchanged)
sandbox exec [--cwd d] [--no-sync] [--sync-back] [--detach] -- <cmd>
                                    sync, extend TTL if < 20 min left, run in a bash login
                                    shell, stream output, exit with the remote code; report
                                    files the command changed remotely
sandbox status|kill --process <pid> manage a --detach process
sandbox sync-back                   apply remote changes to the worktree files
sandbox pull --from <path> [--name] proof files into prs/<id>/proof/
sandbox down                        delete; confirm with `boat info` (not_found)
sandbox reap [--run-dir] [--dry-run]
                                    this host's skill sandboxes whose run finished, vanished,
                                    went idle 2 h, or are > 24 h old (with --run-dir: that run's)
```

Hooks: `init-run` (when any backend is boat, outside plan-only) refuses to
create a run unless boat is signed in and the snapshot is saved, then reaps;
`report --finalize` deletes every sandbox the run recorded or named.
Sandbox names: `rud-<runId>-<hostTag>-<repo-slug>-<pr>`; `hostTag` is 6 hex
of sha256(hostname, user), so a reap never touches another machine's
sandboxes (boat has no labels in its CLI; `list` shows an empty `labels`).

v1 wraps the `boat` CLI (`--json`, `--no-update`) because it already handles
SSH keys, host-key pinning and reconnects. The REST API
(`https://boat.dev/api/v1`) via `fetch` is the later, zero-dependency option.

### 4.3 Sync: the local worktree is the source of truth

As built, git bundles rather than `git archive` + patches (`archive` applies
`export-ignore`/`export-subst` attributes, so the VM's tree would not match):

- **Up.** A temporary index (`GIT_INDEX_FILE`: `read-tree HEAD`, `add -A`,
  `rm --cached` for `sync_exclude`, `write-tree`) gives the tree of the
  worktree's working state without touching its index. A clean worktree
  ships its real HEAD commit; uncommitted changes go as a `commit-tree` on top
  of HEAD with fixed author, committer, date and message, so the same tree
  and parent give the same SHA on both sides.
- **History.** The first sync sends a shallow seed: HEAD and
  `origin/<base>` (the PR's `baseRef`, else the mirror's default branch) with
  real history back to their merge base, fetched over `file://` with
  `--shallow-exclude=<merge base's parents>` into a throwaway bare repo and
  bundled whole; the VM appends the boundary to `.git/shallow` before
  fetching. The VM checks out the worktree's branch name, sets
  `origin/<base>` and an `origin` URL without credentials, so `git merge-base
  origin/main HEAD`, `git diff origin/main...HEAD`, commit subjects and
  "changed since" tooling see what they see on the host. Same size as a plain
  tree (110 MB for the test repo), since history to the merge base is a few
  commits. Later syncs send thin bundles (`<new> [<base>] ^<every commit the
  VM holds>`, a few hundred bytes for a small edit), or nothing when the VM
  already has the commits. The VM `reset --hard`, `clean -fd` (ignored files
  such as `node_modules` stay) and must answer with the expected
  `HEAD^{tree}`. A failed thin sync sends the seed again.
- **Down.** `--sync-back` / `sandbox sync-back`: the VM commits its changes
  the same deterministic way, sends `git diff --binary`, and the helper
  applies it to the worktree's files (unstaged). Without it, the next sync
  discards remote-only changes, and `exec` says which files those were.
- Every change therefore lands locally, and `diff-scope`, the Verifier and the
  SHA checks need no changes.

### 4.4 Browser checks run in the VM

Forwarding the dev server and running the browser on the host would keep the
heaviest process local. Instead: `exec --detach` the server, drive
`agent-browser` (installed in the snapshot) with `exec`, `pull` screenshots.

### 4.5 Lifecycle and cost (layered)

1. Write-ahead: the sandbox id goes into run state before the VM is used.
2. Create with `--no-snapshots --ttl <30-45 min>`; `sandbox exec` calls
   `boat extend` when the deadline is near and work continues. If the host
   crashes, the VM stops and, having no snapshot, is erased.
3. `workspace cleanup` and `report --finalize` call `sandbox down`, next to the
   existing "stop leftover processes" step.
4. `init-run` calls `sandbox reap`: list sandboxes with the skill's name
   prefix (`--all`, so stopped ones are included) and delete those whose run
   is finalized or whose lease lapsed. This also removes the disk a stopped VM
   would otherwise keep for 14 days.
5. Account guards: `ci`-preset key (delete-own), no wallet auto-top-up,
   `boat billing extra-starts fail`.

Sandbox name: `rud-<runId>-<repo-slug>-<pr>` (fits the reaper and the dashboard).

### 4.6 Security

- This is likely **safer than local**: dependency install scripts and dev
  servers of an upgraded package run in a disposable VM with `--no-env`,
  instead of on a host where `~/.ssh` and `~/.config/gh` are readable (the
  skill's env scrubbing does not stop that today).
- Inbound `boat-only` (plus own address if SSH is needed); never `boat host`.
  Set on a dedicated boat environment (e.g. `renovate`), because the
  least-privilege `ci` key cannot set network policy per sandbox (spike
  finding 1).
- Outbound allow-list (registries, GitHub, CDNs a repo's tests need) is a
  second step once the spike shows what installs reach.
- Secrets a repo's e2e tests need are a per-repo opt-in, never default.
- The API key lives only on the host, in the boat CLI config or a file passed
  by path; never in prompts, run state, reports or the VM.

### 4.7 Verifier

The Verifier re-runs commands through the same PR sandbox after a fresh
`sync` of the exact head SHA it reviews, without `--sync-back` or `pull`. The
existing "verdict discarded if the worktree or proof changed" guard still
applies. As built: the read-only OS sandbox (Codex) has no network, so for a
PR with `execution: boat` `spawn` treats it as unavailable: `if-available`
runs the Verifier guarded, `required` refuses with `setup needed`.

### 4.8 Configuration

As built:

```json
"execution": {
  "backend": "local",
  "boat": { "snapshot": "renovate-base", "type": "default", "ttl_minutes": 60, "environment": "" }
},
"repos": { "owner/app": { "execution": { "backend": "boat", "sync_exclude": ["assets"] } } }
```

- `backend`: `local` (default) or `boat`; per repo under
  `repos.<owner/repo>.execution`. A repo's own `.renovate-update-dependencies.json`
  may choose `local`, never `boat` (sending code out is the operator's call).
- `environment`: the boat environment that carries the network policy.
- Dropped from the draft: `max_concurrent` (one sandbox per active PR, so
  `max_parallel_repos` bounds it), `network` (needs an admin key; lives on the
  environment), `fallback` (an outage fails the step; revisit with data).

## 5. Phases

| Phase | Work | Exit criterion |
| --- | --- | --- |
| 0. Spike | `docs/plans/remote-execution-spike.sh` by hand on one real Renovate PR of a web repo: create, sync, strict install, tests, dev server, agent-browser screenshot, pull, delete | Works end to end; latency per `exec`, install time and cost recorded in section 6; snapshot cache behavior known |
| 1. Base snapshot | `renovate-base`: mise, corepack pnpm/yarn, agent-browser + Chromium, common build deps (`remote-execution-base-image.sh`) | `boat new --from renovate-base` ready and tools on PATH |
| 2. Helpers (done) | `cli.ts sandbox up/sync/exec/pull/down/reap`, config keys, run-state fields, `init-run` reap, cleanup/finalize hooks; tests with a fake `boat` binary | `scripts/test.sh` green; dry-run on a real repo with `backend: boat` |
| 3. Playbooks | Worker and Verifier playbooks route project commands through `sandbox exec`; report shows sandbox time and cost per PR | A dry-run and a pr-only run with 3+ repos in parallel without host pressure |
| 4. Hardening | Outbound allow-list, REST instead of CLI, per-repo warm snapshots if install time dominates | Decided from Phase 3 data |

## 6. Spike log

_Record results here: date, repo/PR, sandbox type, region, timings
(create→ready, sync, install, tests, server boot, screenshot, delete), median
`exec` round trip, cost, surprises._

### Run 1: 2026-12-05, `crcatala/stimulant-special-forces#139` (Vite 8)

`docs/plans/remote-execution-spike.sh`, boat CLI 1.0.113, trial account,
`default` size (4 vCPU / 7.8 GiB, 79 GB disk), `--no-env --no-snapshots
--ttl 2700`. Every step exited 0; the sandbox was gone from
`boat list --all` right after delete.

| Step | Seconds | Note |
| --- | ---: | --- |
| local shallow clone + `git archive` | 5 + 5.5 | 857 files, **106 MB** gzipped (repo carries large assets) |
| `boat new` → ready | 1.4 | |
| `exec` no-op round trip | 0.2 | ×5, flat |
| upload (`boat scp`) + unpack + `git init` base | 10 + 4 | upload dominated by payload size |
| `npm ci --ignore-scripts` | 11 | 116 packages; Node v24.22.1 / npm 11.19.1 preinstalled |
| typecheck / vitest (145 tests) / `vite build` | 8.4 / 6.8 / 3.5 | |
| dev server ready (`exec --detach` + curl poll) | 5 | |
| `npm i -g agent-browser@0.38.1` | 1.9 | used preinstalled `/usr/bin/google-chrome` via `AGENT_BROWSER_EXECUTABLE_PATH` |
| agent-browser open + screenshot + console/errors | 6.8 + 7.1 | 0 page errors; screenshot pulled back (4.1 s) |
| delete | 0.2 | |

Sandbox lifetime ~74 s → about **$0.0007**. No lockfile drift and an empty
remote diff (nothing to sync back for this PR).

Findings:

1. **A `ci`-preset key cannot set network policy.** `boat new --allow-from`
   (and `--network`/`--inbound`) fail with `403 api_key_action_forbidden`
   (needs `network.write`, admin-only). So the policy belongs on a boat
   **environment**, set once by the account owner (dashboard or an admin
   key), and `sandbox up` passes `--environment <name>`. Spike default is now
   `INBOUND=default` (the sandbox firewall already refuses inbound).
2. **`boat exec` emits JSON Lines when stdout is not a TTY** (`attached`,
   `stdout`/`stderr` chunks, `exit` with `exitCode`). The helper must decode
   it to give agents plain output; exit codes propagate correctly.
3. **Payload size is the main cost of a fresh sandbox.** `git archive` of all
   tracked files was 106 MB here. Options: per-repo `sync.exclude` globs for
   assets tests don't need, a cached base tarball keyed by the base tree, or
   cloning inside the VM with a short-lived read-only token (rejected for now:
   puts a credential in the VM).
4. **Preinstalled Node is v24**; repos pinning another version need mise in
   the base snapshot (Phase 1).
5. npm 11 skips agent-browser's postinstall (`allowScripts`); harmless when
   pointing it at the system Chrome. Bake it into the snapshot anyway.
6. The screenshot caught the app's loading screen (86%): the Worker playbook's
   "wait for a ready selector, not a fixed delay" rule matters remotely too.
7. Trial limits apply until the first payment: 2 sandboxes at once, 25 h
   compute, TTL max 2 h, no `large`. Concurrency testing (Phase 3) needs the
   paid plan active.

### Base image build: 2026-12-05, `renovate-base` (Phase 1)

`docs/plans/remote-execution-base-image.sh` (driver) runs
`remote-execution-base-provision.sh` in a `large`, `--no-env` builder, saves
it as the `renovate-base` saved snapshot, deletes the builder, then verifies
a fresh `--no-env --no-snapshots` sandbox from the image. Paid plan
(standard limits; 10 saved snapshots included). Re-running the driver
replaces the image under the same name.

| Step | Seconds |
| --- | ---: |
| builder create → ready | 1.4 |
| provision (apt, mise, runtimes, corepack, agent-browser, Playwright deps) | 112 |
| save snapshot → `ready` | 13 |
| new sandbox `--from renovate-base` → ready | 5.3 (vs 1.4 for a plain sandbox) |
| `rud-base-check` (17 checks incl. a browser open) | 12.5 |

Image contents (`~/.rud-base.json`): mise 2026.12.2; Node 22.23.5, 24.23.0
(global default), 26.13.1, 26.14.0; Ruby 4.0.10; Python 3.12 / 3.13.18
(global); uv 0.12.0; corepack 0.36.0 with pnpm/yarn shims; agent-browser
0.38.1 with `AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/google-chrome`; Playwright
Chromium system libraries. Preinstalled by boat: Chrome 151, Docker 29.7,
gh 2.97, Bun 1.3.14. Environment comes from `/etc/profile.d/rud-base.sh`, so
commands must run through a login shell (`bash -lc`).

Probe in a fresh sandbox from the image: `.ruby-version` → Ruby 4.0.10,
`.nvmrc` → Node 22, `.python-version` → Python 3.12, `.mise.toml` → Node
26.13.1 + Ruby 4.0.10, `packageManager` → exact pnpm 10.12.1 / yarn 4.9.2 via
corepack, and a missing Node (20) auto-installed in 2.5 s. Outside a project,
`ruby` falls through to the system Ruby 4.0.1 (no global Ruby is set), so
`rud-base-check`'s plain `ruby --version` line is not a test of the mise
Ruby; tighten it when the provision script next changes.

Findings:

1. The saved snapshot records the builder's size (`type: large`); always pass
   `--type` on `boat new --from`.
2. A `ci`-preset key can save and list saved snapshots (no admin needed).
3. Starting from the image adds ~4 s over a plain sandbox but saves the
   runtime installs; worth it for every PR.

### Helpers (Phase 2): 2026-12-05

`cli.ts sandbox` plus `lib/boat.ts` (CLI wrapper) and `lib/sandbox.ts`
(lifecycle, sync, reap). `test/sandbox.test.ts` drives the real CLI against
`test/fake-boat.mjs`, which emulates sandboxes as local folders with the real
CLI's JSON shapes (15 tests: sync fidelity incl. untracked/ignored/deleted
files and exec bits, exit codes, argv quoting, `--cwd` escapes, sync-back,
discarded remote-only changes, `sync_exclude`, pull path limits, detach/kill,
down + finalize, undeletable sandbox reported, plan-only/local refusals,
repo-file cannot enable boat, init-run readiness + host-scoped reap).

Live on `crcatala/stimulant-special-forces#139` (dry-run, isolated state via
`RENOVATE_UPDATE_DEPENDENCIES_{CONFIG,STATE_DIR,CACHE_DIR}`): `init-run` →
`workspace prepare` → `sandbox up` (110 MB full bundle; 20-25 s: tree 0.8 s,
bundle 1.1 s, upload ~10 s, apply 2.6-4.6 s) → `npm ci` 11 s, typecheck 9.4 s,
vitest 145/145, `vite build` 4.1 s, dev server `--detach` + curl wait,
agent-browser open + screenshot, `pull` into `proof/` → incremental sync of a
one-line edit (420-byte bundle) → `npm install --package-lock-only` reported as
2 remote-only changes → `sync-back` applied them as unstaged edits →
`workspace cleanup` → `report --finalize` deleted the sandbox; `boat list
--all` empty.

Findings:

1. **`CI=1` in the image broke a repo's tests.** Its Vitest global setup
   requires `origin/main` when `CI` is set, and the VM copy has no remote. The
   host never sets `CI`, so the image must not either: removed from
   `/etc/profile.d/rud-base.sh`, image rebuilt, `rud-base-check` now asserts
   `CI` is unset (and checks the mise Ruby, not the system one).
2. **No project history in the VM.** Scripts that need `git merge-base
   origin/<base>`, `--changed`, or history behaved as in a shallow checkout.
   Fixed (section 4.3): the seed now carries real history to the merge base,
   `origin/<base>` and the branch name. Live: 110 MB seed (same as before;
   tree 0.7 s, bundle 3.4 s, upload 15.7 s, apply 1.8 s), the VM reports the
   real branch, HEAD and merge base, and the repo's Vitest suite passes even
   with `CI=1` (145/145), which needed `origin/main` before.
3. **One slow `up` (172 s)** right after the image was re-saved; the next two
   took 20-24 s, and a bare create from the image 3.8 s. Likely first-deploy
   hydration of a fresh snapshot; watch for it in Phase 3.
4. The repo validator rejects `/home/<name>` paths in skills, so remote paths
   are home-relative (`.rud/sync.bundle`, `$HOME`); boat's `scp` resolves
   relative paths from the sandbox home.
5. `boat info` answers a deleted sandbox with an error object and exit 0;
   `boat exec` exits with the remote code. The wrapper handles both.
6. Isolating a test run with `XDG_CONFIG_HOME` also hides the boat and `gh`
   logins; use the skill's own env vars instead.

### Playbooks (Phase 3): 2026-12-05

Built: `workspace prepare` resolves and records `execution` and the worktree
in PR state; `sandbox exec`/`sync` create the sandbox on first use (and again
after a TTL erase, never after a deliberate delete); `exec` exports the same
install guards as local commands (`buildScrubbedEnv`); `workspace cleanup
--run-dir --pr` deletes the sandbox; the report and dashboard show machine
time and list-price cost per sandbox and per run; Worker playbook section 2
says what runs where; Verifier playbook and `verifier-isolation.md` cover
the network-less OS sandbox. Tests: 4 new (auto-create, guards, TTL
recreate, cleanup + report, verifier isolation).

Live by hand on `crcatala/stimulant-special-forces#139` (dry-run): prepare →
`execution: boat` → first `exec` created and synced the sandbox and ran
`npm ci` (71 s in all; create to synced 49 s, against 28 s for the same
`up` an hour earlier) → guards present in the VM → Vitest 145/145, build →
dev server (`--detach`), agent-browser title and screenshot, `pull` into
proof, `kill` (SIGTERM) → `workspace cleanup` deleted it → report "1 boat.dev
sandbox, 5 min, est. $0.0030". `boat list --all` empty.

Findings:

1. **`npx --no <tool> --flag` passes the flags to npm, not the tool**
   (`npx --no vite --version` prints npm's version). The Worker playbook
   recommended that form; it now says `npx --no -- <tool>`. Not specific to
   remote execution.
2. **Host env must not leak into the VM.** A first cut passed `FORCE_COLOR`
   and `NO_COLOR` through; the harness's `FORCE_COLOR=1` then overrode a
   command's `NO_COLOR=1`. Now only the guard variables go along.
3. **Create-to-synced time varies** (28-49 s for the same repo). Upload of the
   110 MB seed dominates; a per-repo warm snapshot (Phase 4) would remove
   most of it if this matters at scale.
4. The real `exec --kill` answers `{running:false, signaled:true}`; the fake
   now does too.
5. **The `ci` key cannot start a sandbox in an environment with a network
   policy** (`boat new --environment renovate` → 403 `api_key_action_forbidden`,
   "needs network.write"), with or without `--no-env`. The `renovate`
   environment (safe for third parties, inbound `boat-only`, outbound open)
   needs a key with `network.write`; limit it to that environment
   (`api-key create --env`), which also stops it reaching the owner's other
   sandboxes (the `ci` key has `exec`, `ssh` and `host` on all of them).
6. **`boat scp` and `boat push` run over SSH** (they need `ssh-keygen`), and
   inbound `boat-only` blocks them (`inbound_closed`); `exec` still works.
   Fix: `boat new --allow-from me` (inbound `boat-only` plus this host's
   public address; outbound still follows the environment), now the default
   (`execution.boat.inbound: this-host`). Verified with the scoped key: scp
   both ways, outbound 200, inbound list `[<host IP>]`.
7. **A key limited to an environment sees only snapshots taken there**, and
   cannot save a name an invisible snapshot already holds (404). The image
   script now builds in `ENVIRONMENT` (default `renovate`); the old
   `renovate-base` (built in the default environment) must be removed by the
   owner before the rebuild can take its name. Done: rebuilt in `renovate`
   (provision 115 s, 18/18 checks), and a full check with the scoped key
   passed (sandbox in `renovate`, inbound `boat-only` + host, `npm ci`,
   Vitest 145/145, cleanup deleted it).
8. **The first sandbox from a freshly saved image is slow again**: 2 min 40 s
   from `exec` to synced (172 s after the previous re-save, 20-50 s
   otherwise). Expect it once per image save; watch whether it recurs.

### pr-only run: 2026-12-05

`crcatala/monarch-cli#96`, `crcatala/stimulant-special-forces#139` and
`crcatala/oura-cli#51` in parallel, `--set execution.backend=boat
--set execution.boat.environment=renovate`: all three ready for human merge
in 21 min, 3 sandboxes, est. $0.02. Real CI agreed with the sandbox on every
PR (#96 red → green after the pushed fix; #139 and #51 needed no edits and
stayed green). One sandbox (`box-node-25b79c6c7eef44b7`) corrupted data: the
same 512 MB file hashed differently on every read, a synced git object was
corrupt, Node segfaulted. The Worker found it and stopped; a new sandbox on
another host passed. Follow-ups built: a health probe at creation (256 MB
random file hashed twice; failing sandboxes are deleted and replaced once)
and `sandboxHistory`, so replaced sandboxes stay in the report.

## 7. Open questions

- Which tool caches survive a saved snapshot (pnpm store, Playwright browsers)?
  (`~/.cache` is not saved except `ms-playwright` and `deno`.)
- Is per-PR sandbox (clean) or per-repo sandbox reused across that repo's PRs
  (faster installs) the better default? Per-PR for now.
- Answered: rsync is not needed (bundles); the reaper uses names (no labels);
  project history ships by default, back to the merge base (finding 2).

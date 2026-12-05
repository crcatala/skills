# Remote Execution on boat.dev

With `execution.backend: "boat"` (see `config-schema.md`), a PR's project
commands run in a throwaway boat.dev sandbox instead of on this host. The
host keeps the bare mirror, the worktree, every agent and every gate
(`diff-scope`, the Blind Verifier, push, `ci-wait`, `safe-merge`). Only
commands that need the project's installed dependencies run remotely:
installs, builds, typecheck, lint, tests, codemods, dev servers and the
headless browser. No agent, model login, GitHub token or secret reaches the
sandbox.

## Requirements

- The `boat` CLI, signed in (`boat status --check`).
- A boat environment for the skill, marked safe for third parties (nothing
  of the owner's goes in), named by `execution.boat.environment`.
- An API key limited to that environment (`boat api-key create --env <id>`)
  with `sandbox.create,sandbox.read,sandbox.update,sandbox.delete-own,exec,
  file.read,file.write,ssh,snapshot.read,snapshot.write,environment.read,
  account.read,network.write`. The `ci` preset lacks `network.write`, which
  both an environment network policy and `inbound: this-host` need.
- A saved snapshot named by `execution.boat.snapshot` (default
  `renovate-base`), taken from a sandbox in that environment (a key limited
  to it sees no other snapshots), with the toolchains: mise (Node, Ruby, Python versions
  picked from `.nvmrc`, `.ruby-version`, `.python-version`, `.mise.toml`),
  corepack (pnpm, yarn), agent-browser on the sandbox's Chrome.

`init-run` (and `sandbox check`) verify these and create no run when one is
missing: the CLI is signed in, the environment exists, the key can use it
and it is marked safe for third parties (or, with no environment set, the
key can use the account default), and the image is visible to the key. A
key's actions cannot be read ahead; a start without `network.write` fails
with a message naming it.

## Monitoring

The monitor and report show each PR's sandbox: commands running now (and a
"boat" chip on the PR card), background processes, the last command and its
exit code, machine time and estimated cost. Each command, the sandbox's start
and its deletion also appear as notes in the step log.

## Commands

All take `--run-dir <dir> --repo <owner/repo> --pr <n>`.

```bash
node {baseDir}/scripts/cli.ts sandbox up   ...   # optional: create (or reuse) and sync ahead of time
node {baseDir}/scripts/cli.ts sandbox exec ... -- 'npm ci'
node {baseDir}/scripts/cli.ts sandbox exec ... --sync-back -- 'npx some-codemod'
node {baseDir}/scripts/cli.ts sandbox exec ... --detach -- 'npm run dev -- --host 127.0.0.1 --port 5173'
node {baseDir}/scripts/cli.ts sandbox exec ... -- 'agent-browser open http://127.0.0.1:5173/'
node {baseDir}/scripts/cli.ts sandbox pull ... --from '~/shot.png' --name home.png   # into prs/<id>/proof/
node {baseDir}/scripts/cli.ts sandbox pull ... --from '~/a.png' --from '~/b.png'     # several: one archive, one transfer
node {baseDir}/scripts/cli.ts sandbox kill ... --process <pid>
node {baseDir}/scripts/cli.ts sandbox down ...
```

- `workspace prepare` records the worktree and reports `execution`; the
  first `exec` (or `sync`) creates the sandbox from it, and creates a new one
  when the auto-stop deadline erased the old one. After `sandbox down` or
  `workspace cleanup`, only `sandbox up` starts another.
- `exec` runs in a bash login shell at the repo root (`--cwd <dir>` for a
  subfolder), streams the output and exits with the command's exit code. One
  argument after `--` is a shell script; several are quoted and joined.
- It runs under `set -o pipefail`, so `npm test | tail -50` exits with npm's
  code (a command cut off by `head` can then exit 141; use `tail`).
- It exports the same install guards as local commands: `npm_config_yes=false`
  and, with `policy.ignore_scripts`, lifecycle scripts off for npm, pnpm, yarn
  and bun. Nothing else from this host's environment goes along; set what a
  command needs inside it (`'NO_COLOR=1 npm test'`).
- Before each `exec` the worktree is synced (skip with `--no-sync`), and the
  auto-stop deadline is pushed out when less than 20 minutes remain.
- After an `exec`, the last stderr line reports files the command changed in
  the sandbox. They stay there until `--sync-back` (or `sandbox sync-back`)
  brings them into the worktree, as unstaged changes; the next sync
  otherwise discards them. Use `--sync-back` for anything whose output
  belongs in the PR: lockfile regeneration, codemods, formatters.
- Dev servers: start with `--detach`, wait for the port with an `exec` that
  polls `curl`, then drive the browser with `exec`. Bind to `127.0.0.1`;
  never publish a port.

## Sync model

The worktree is the source of truth. Its working state (tracked files, plus
untracked files `.gitignore` does not exclude, minus `sync_exclude`) is
written as a git tree through a temporary index. A clean worktree is sent as
its real HEAD commit; uncommitted changes as a commit with fixed metadata on
top of HEAD, so the same tree and parent give the same SHA on both sides and
the sandbox proves it holds exactly that tree.

The first sync sends a git bundle with the real history of HEAD and
`origin/<base>` back to their merge base (shallow below it); later syncs send
only the missing objects. The sandbox repo checks out the worktree's branch
name and has `origin/<base>` and an `origin` URL without credentials, so
`git merge-base origin/main HEAD`, `git diff origin/main...HEAD` and
"changed since" tooling behave as on the host. Older history and tags are
not there.

## Lifecycle and cost

1. Creating a sandbox records it in `prs/<id>/state.json` before using it,
   then checks its host: a 256 MB random file must hash the same twice. A
   boat host with bad memory once returned a different hash on every read,
   which looked like project failures (segfaults, garbled source). A sandbox
   that fails is deleted and one replacement is tried; a second failure stops
   with an error. Replaced sandboxes (failed check, erased by the auto-stop
   deadline, deleted) stay in `sandboxHistory`, so the report counts their
   time and names the host.
2. Sandboxes start with `--no-env` (none of the owner's secrets) and
   `--no-snapshots` (a stop erases them) and a `ttl_minutes` auto-stop
   deadline. If this host dies, the sandbox stops and is erased by itself.
3. `workspace cleanup --run-dir … --pr …` (or `sandbox down`) deletes it when
   the PR is done.
4. `report --finalize` deletes every sandbox the run recorded or named.
5. `init-run` deletes this host's skill sandboxes whose run finished,
   vanished, went idle for 2 hours, or that are older than a day. Sandboxes
   are named `rud-<runId>-<hostTag>-<repo>-<pr>`; other hosts' and other
   sandboxes are never touched.

A sandbox that will not delete is reported (`deleteError` in state, `failed`
in the finalize output), never hidden. The report lists each PR's sandbox
with its machine time and an estimated cost at list price, and a run total
(**Remote execution** line).

## Security

- Dependency install scripts and dev servers of the upgraded package run in
  a disposable VM with no owner credentials, instead of on this host.
- The upload holds the worktree's files and the commits of the PR branch and
  base branch back to their merge base: no older history, other branches,
  tags, ignored files (`node_modules`, `.env` when ignored) or anything
  outside the repo.
- The Blind Verifier runs its checks through the same sandbox, without
  sync-back. A read-only OS sandbox has no network, so its Verifier runs
  guarded (`verifier-isolation.md`).
- Inbound: with `execution.boat.inbound: this-host` (default) each sandbox
  accepts connections only through boat and from this host's public address
  (`boat scp` runs over SSH). Nothing inside it can publish a port. Outbound
  follows the environment (open by default: registries, GitHub, CDNs).
- Code is stored in the EU (Germany, Finland, France) while the sandbox
  lives; `--no-snapshots` keeps no copy after it.

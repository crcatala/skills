# Remote Execution on boat.dev

With `execution.backend: "boat"` (see `config-schema.md`), a PR's project
commands run in a throwaway boat.dev sandbox instead of on this host. The
host keeps the bare mirror, the worktree, every agent and every gate
(`diff-scope`, the Blind Verifier, push, `ci-wait`, `safe-merge`). Only
commands that need the project's installed dependencies run remotely:
installs, builds, typecheck, lint, tests, codemods, dev servers and the
headless browser. No agent, model login, GitHub token or secret reaches the
sandbox.

## Setup (one time, by the account owner)

The skill runs on an API key that can only reach one boat environment. The
owner creates both with their own login. A temporary CLI profile keeps that
login out of the profile the skill uses:

```bash
export BOAT_NO_UPDATE=1
export XDG_CONFIG_HOME="$(mktemp -d)"          # temporary profile for the owner's login
boat login                                     # sign in as the account owner

# 1. An environment that injects nothing of the owner's (GitHub access,
#    secrets, agent logins) and accepts no inbound connections.
boat env new renovate --safe-for-third-parties true
boat env set renovate --inbound boat-only
boat env info renovate --json                  # note its "id"

# 2. A key limited to that environment, with only the actions the skill uses.
boat api-key create renovate-skill --ttl 365d --env <environment id> \
  --actions sandbox.create,sandbox.read,sandbox.update,sandbox.delete-own,exec,file.read,file.write,ssh,snapshot.read,snapshot.write,environment.read,account.read,network.write
# copy the secret it prints (shown once)

boat logout; rm -rf "$XDG_CONFIG_HOME"; unset XDG_CONFIG_HOME

# 3. Sign the CLI the skill uses in with that key (paste, then Ctrl-D).
boat login --key-stdin
boat status
```

Why these actions:

- **`network.write`**: starting a sandbox in an environment with a network
  policy needs it, and so does `--allow-from me` (see Security). The `ci` preset
  lacks it.
- **`ssh`**: `boat scp` (the sync and `pull`) runs over SSH.
- **`snapshot.write`**: building the image. Left out: agent prompts,
  desktop, `host` (publishing ports), stop/resume/fork.
- **`--env`**: the key cannot see or touch the owner's other sandboxes (the
  `ci` preset can `exec` and `ssh` into all of them). It also sees only
  snapshots taken in that environment, so build the image with this key.

4. Build the image with the skill's key (about 3 minutes, a fraction of a
   cent; it deletes its builder and verifier sandboxes):

   ```bash
   ENVIRONMENT=renovate {baseDir}/scripts/boat/build-image.sh   # saves "renovate-base"
   ```

   It installs mise with several Node, Ruby and Python versions (a repo's
   `.nvmrc`, `.ruby-version`, `.python-version` or `.mise.toml` picks one),
   uv, corepack (pnpm, yarn), agent-browser with Chrome, Playwright's system
   libraries and Docker's. It sets no `CI` variable, so commands behave as
   on the host. Rebuild to update versions. A key cannot overwrite a name an
   image it cannot see already holds (404): remove the old one with the
   owner's login first.

5. Use it for one run (`init-run --set execution.backend=boat --set
   execution.boat.environment=renovate`), or for good in `config.json`
   (`execution.boat.environment`, then `execution.backend` globally or per
   repo; see `config-schema.md`).

`init-run` (and `sandbox check`) check the setup and create no run when
something is missing: the CLI is signed in, the environment exists, the key can use it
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
  subfolder, `--cwd ~/<dir>` for a folder under the sandbox home such as a
  baseline checkout), streams the output and exits with the command's exit
  code, without a terminal. One argument after `--` is a shell script;
  several are quoted and joined.
- It runs under `set -o pipefail`, so `npm test | tail -50` exits with npm's
  code (a command cut off by `head` can then exit 141; use `tail`).
- It exports the same install guards as local commands: `npm_config_yes=false`
  and, with `policy.ignore_scripts`, lifecycle scripts off for npm, pnpm, yarn
  and bun (which also skips npm's `pre`/`post` hooks for `npm run`). Nothing
  else from this host's environment goes along; set what a command needs
  inside it (`'NO_COLOR=1 npm test'`).
- Runtimes come from the repo's version files (`.nvmrc`, `.node-version`,
  `.tool-versions`, `mise.toml`…); without one the image default runs. Pick
  another with `mise exec node@<version> -- …` (see the worker playbook).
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
top of HEAD, so the same tree and parent give the same SHA on both sides.
After each sync the sandbox must report that tree for its checkout: tracked
and non-ignored files match the worktree at that moment. Ignored files
(`node_modules`, build output) are not synced and persist in the sandbox
between commands, between the Worker and the Verifier, as they would in a
local worktree. A sync with nothing to send still discards files a command
changed only in the sandbox.

The first sync sends a git bundle with the real history of HEAD and
`origin/<base>` back to their merge base (shallow below it); later syncs send
only the missing objects. The sandbox repo checks out the worktree's branch
name and has `origin/<base>` and an `origin` URL without credentials, so
`git merge-base origin/main HEAD`, `git diff origin/main...HEAD` and
"changed since" tooling behave as on the host. Older history and tags are
not there. With `sync_exclude`, real commits would carry the excluded files,
so the sandbox gets the filtered tree as a single commit: no history, no
`origin/<base>`.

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

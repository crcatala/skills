---
name: cloud-machines
description: "Run heavy commands (installs, builds, test suites, browsers, frame renders, parallel jobs) on short-lived cloud machines instead of this computer; boat.dev is the supported provider. Use only when the user explicitly asks: they mention boat, boat.dev, a boat machine or sandbox, a cloud machine, a cloud or remote VM, a cloud sandbox, a swarm, or offloading work to another machine, or want boat set up or checked. Never start machines just because a task looks heavy. Runs commands only, not coding agents. Not for deploying or hosting apps, or for scheduled cloud agents."
compatibility: "Requires python3, network access and the `boat` CLI, signed in (the skill guides setup). jq optional."
---

# Cloud machines

Run a task's heavy commands on throwaway cloud machines. This computer keeps
the agents, the source of truth and every credential. The provider is boat.dev.

`{baseDir}` is the directory containing this `SKILL.md`.

## Rules

1. **Only when the user asked.** Their request must ask for a cloud machine for
   this task. Talking about boat (a question, editing a config) is not a
   request to start one. A yes covers that task, not later ones. If "swarm"
   could mean local subagents only, ask.
2. **Commands only.** Never start a coding agent on a machine (Claude Code,
   Codex, pi, OpenCode, `boat prompt` and so on) or sign one in there. Agents
   run here and send commands.
3. **No credentials.** Keep `--no-env` on (`cloud.py run` enforces `--no-env`
   and rejects `-e`/`--env`/`--keep`). Upload no SSH keys, tokens, `.env`
   files or logins, and don't forward an SSH agent. If a command needs a
   secret, stop and ask the user.
4. **Stay within the limits:** 10 machines at once, 2 hours each, unless the
   user's config says otherwise. Preflight enforces this; go over only after
   the user confirms.
5. **Delete what you start**, also after a failure, and never a machine you
   did not start.
6. **No silent fallback.** If the cloud route fails, say so and ask before
   running the heavy work on this computer.

## 1. Preflight (always first)

```bash
python3 {baseDir}/scripts/cloud.py preflight --machines 3 --hours 1
```

Pass the total this task will have running at once and the longest any one will
run (defaults: 1 machine, the hour limit). When the user names an environment,
snapshot or size, pass `--environment`, `--snapshot` or `--type`: they override
the saved defaults for this run only.

It updates the CLI, then checks the sign-in, the environment, the snapshot, the
plan and the limits, and prints JSON. Act on `status`:

| `status` | Do |
|---|---|
| `ready` | Use the commands in `commands`, filling in the `<placeholders>`. `<task>` is a short name for the job, such as `app-tests-1`: it is how the user recognizes the machine. |
| `setup` | First use, or something is missing. Follow `next` and [references/boat-setup.md](references/boat-setup.md), then run preflight again. |
| `confirm` | **Stop and ask the user.** Show `reasons`, the `estimate` and the plan usage in `usage`. After a clear yes, run it again with `--confirmed`. Never add that flag on your own. |
| `blocked` | Tell the user what `next` says (if it only asks you to wait, wait and retry). |

`commands` already holds the right environment, snapshot and network flags.
Don't rebuild them from memory or try other environments after a refusal.

## 2. Check what will be uploaded

In a git repository, boat uploads tracked files plus **untracked files that are
not ignored**, with uncommitted changes. Look before sending (pass `-C <dir>`
when pushing another folder):

```bash
git -C <dir> ls-files -co --exclude-standard | grep -iE \
  '(^|/)\.(env|npmrc|netrc|pypirc|pgpass|vault-token)|(^|/)\.(aws|docker|kube|ssh)/|\.(pem|key|p12|pfx|jks|keystore|kdbx|tfvars|tfstate)$|id_(rsa|ed25519|ecdsa|dsa)|credential|secret'
```

This matches names only, so look inside each match (an `.npmrc` often holds a
token) and upload no real secrets. `--no-env` does not filter what you upload. Outside a git repository it
uploads *everything* in the folder, so only push a folder made for this task.

## 3. Run

Read [references/boat.md](references/boat.md) before the first command: it has
the recipes and the traps. In short:

- **One job, only its output matters** (tests, build, lint): `commands.run`. One
  command uploads, runs, returns the exit code and deletes the machine.
- **Several steps, files/screenshots to bring back, or a live preview**:
  `commands.new`, then push, exec, copy back (or preview if asked), delete.
- **In parallel**: one machine per independent job, started in the background.
  Related commands share a machine. For identical branches off one prepared
  state, or pausing between iterative runs, see
  [references/boat.md](references/boat.md#pausing-and-forking-a-session).
- **Rendering frames** (an animation, video or 3D scene: many independent
  frames whose files must come back, often re-rendered while the user
  iterates): a frame queue across sessions with `cloud.py frames`. Read
  [references/render-farm.md](references/render-farm.md) first: it says when the
  pattern fits (CPU renderers only; boat has no GPUs), how many machines help
  (it depends on seconds per frame) and how to set up Blender or a browser.
- **Many machines, again and again, with a slow install**: consider a
  lockfile-keyed project snapshot
  ([references/boat.md](references/boat.md#project-snapshots) says when it pays
  off; usually it doesn't).

If subagents are already part of this task, the main agent runs preflight once
for the total, then gives each one its share of machines, its commands, and the
rules above. Subagents don't run preflight to get more.

## 4. Tell the user what is running

As soon as the machines are up, tell the user, with the command from
`commands.watch` so they can follow along in their own terminal:

> Started 3 machines for `app-tests`, about $0.11 if they run the full hour. They
> should be gone by about 4:10 PM.
> Watch live: `python3 …/cloud.py status --watch`

Take the cost from preflight's `estimate` and work out the stop time from
`--hours`. Both are approximate: a one-off job's limit starts once its command
does, after startup and upload. To check on machines yourself, run `status` without `--watch`. It
only lists machines this sign-in can see; the dashboard shows the whole account.

## 5. Clean up and report

Delete machines started with `commands.new` (including any stopped ones) and any
temporary snapshot unless the user asked to keep it. For interrupted or
multi-machine tasks, `python3 {baseDir}/scripts/cloud.py cleanup --task <task>`
shows what is left (dry-run by default; add `--yes` to delete, and `--snapshots`
for `cm-*` snapshots). Never run cleanup without `--task` unless the user asks
to clear older leftovers. Then run `python3 {baseDir}/scripts/cloud.py status`
to confirm that none of yours are left. Report what ran remotely, its result,
and anything you could not delete.

## Not supported yet: agents on the machines

Running an agent inside a machine is off for now, because some providers may
flag one subscription used from many addresses. If the user asks for it (for
example pi or OpenCode on pay-per-use API credits), say the skill doesn't cover
it yet and ask how they want to proceed.

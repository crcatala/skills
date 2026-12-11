# Running work on boat.dev

Checked against boat CLI 1.0.145 (December 2026). `boat <command> --help` and
<https://docs.boat.dev/llms.txt> have the current details. `<flags>` stands for
the flags in the commands preflight printed, `{baseDir}` for the skill's
directory, and `$WORK` for a temporary folder **outside the project** (`mktemp
-d`). Keep logs and other scratch files there: anything left in the project is
uploaded with it. Shell variables may not survive between your commands, so
note the values of `$WORK` and `$ID`.

## One job: `commands.run`

```bash
python3 {baseDir}/scripts/cloud.py run app-tests <flags> --push . -- 'npm ci && npm test'
```

This is `boat run`, plus a name for the machine (`cm-app-tests`).

- Uploads the folder to `~/<folder name>`, runs there, streams plain output and
  exits with the command's code. The last line shows time and cost.
- **Run it in the background** with output to a log file if it may outlast your
  shell tool's time limit. Killing it is safe: the machine stops and is erased
  within about 15 minutes. Ctrl-C deletes it at once.
- `--timeout` (set by preflight) ends the command with exit code 124.
- The machine is gone afterward, with its files. Need a file? Use a session.
- Quote the command as one string so your own shell doesn't expand it.

In parallel (check each exit code; stay under the starts per minute in
`usage.starts`):

```bash
pids=()
for shard in 1 2 3; do
  python3 {baseDir}/scripts/cloud.py run "app-tests-$shard" <flags> --push . -- \
    "npm ci && npm test -- --shard=$shard/3" > "$WORK/shard-$shard.log" 2>&1 & pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid" || echo "a shard failed: $pid"; done
```

## Several steps: `commands.new`

```bash
boat new <flags from preflight> > "$WORK/new.jsonl"          # JSON Lines
ID=$(jq -r 'select(.event=="ready") | .id' "$WORK/new.jsonl") # no jq: read the id from the "ready" line
boat push "$ID" . --to work
boat exec "$ID" --cwd work --timeout 600 -- bash -lc 'npm ci && npm run build'
boat scp -r "$ID:work/dist" "$WORK/dist"              # bring files back
boat delete "$ID" --yes
```

If `boat new` fails after its `created` line, the machine may exist: take the
id from that line and delete it. Use a distinct `<task>` in the name and label,
so `boat delete --label cloud-machines=<task> --yes` removes every machine of
the task and nothing else. At the end of `--ttl` the machine is erased (no
snapshots), so copy results back before that.

### Running commands with `boat exec`

- **The default timeout is 30 seconds.** Always pass `--timeout`: up to 600, or
  `0` for no limit.
- Output is JSON when piped (as it is for agents), with a correct exit code. For
  plain text, keep the code with `pipefail`:

  ```bash
  set -o pipefail
  boat exec "$ID" --cwd work --timeout 0 -- bash -lc 'npm test' | jq -rj '.data // empty'   # --timeout 0
  boat exec "$ID" --cwd work --timeout 600 -- bash -lc 'npm test' | jq -r '.stdout, .stderr' # up to 600
  ```

- Use `bash -lc '…'`, so version managers in the snapshot are on `PATH`.
- Standard input is not forwarded. Send a script with `boat scp`.
- Servers: `boat exec "$ID" --detach -- bash -lc '…'`, then `--status <pid>`,
  `--attach <pid>` or `--kill <pid>`. Test them from inside the machine
  (`curl http://127.0.0.1:…`); don't publish ports unless the user asks.

### Copying files

- `boat push` skips ignored files and `.git`, replaces changed files, and
  **does not remove** files you deleted locally.
- Use `boat scp`, not `boat files get/put`, which fail in locked environments.
- Avoid `boat ssh` for commands: it reports every failure as exit code 1 and
  may find different tool versions.

### Several identical machines

`boat new <flags> --count 5` starts them in one call and prints their ids
without waiting (`created` lines, no `ready`). They share one name and label.
Wait until `boat list --label cloud-machines=<task>` shows each as `idle`, then
push to and use each id. Every machine is a start, so stay under
`usage.starts.minute`. For independent one-command jobs, prefer parallel
`cloud.py run`: those machines delete themselves.

## Project snapshots

A snapshot with a project's dependencies installed, so each machine skips the
install. Building one takes a full install plus about 30 seconds, so it makes a
**single parallel batch slower**, not faster: each machine would have installed
at the same time anyway. It pays off only when both are true:

- the install takes more than about a minute *on a cloud machine* (time it: a
  1.2 GB `npm ci` took 12 seconds there), and
- several batches will use it (fix, rerun, fix), or the user wants it kept.

A snapshot is stored on boat until removed, unlike the machines. So upload only
the files the install needs, never the source:

```bash
SNAP="cm-app-$(date +%s)"    # unique: saving under an existing name replaces that snapshot
mkdir -p "$WORK/app"         # same folder name as the project: it decides the path
git ls-files -z '*package.json' '*package-lock.json' '.nvmrc' | tar -cf - --null -T - | tar -xf - -C "$WORK/app"
boat new <flags, without --no-snapshots> > "$WORK/new.jsonl" # then read the id into ID
boat push "$ID" "$WORK/app"                                  # to ~/app
boat exec "$ID" --cwd app --timeout 600 -- bash -lc 'npm ci && sync'
boat snapshot "$ID" "$SNAP"                                  # then wait until `boat snapshots` shows it ready
boat delete "$ID" --yes
```

Pick the equivalent files for other package managers, and check a tracked
`.npmrc` for tokens before including it. The builder counts toward the machine
limit. Plans include a set number of snapshots (`savedAllowance` in `boat
snapshots`) and extras cost money: ask before using one beyond that.

Then run preflight with `--snapshot <that name>` and start jobs as usual, without
the install step (`npm ci` would reinstall everything). Push from a folder with
the same name. Rebuild it after the lockfile changes. When the task ends, run
`boat snapshot rm <that name>`, unless the user asked to keep it. Remove only
the snapshot this task made.

## Cutting off a machine's internet

Only when the user asks, for example to run code they don't trust. An
environment set to `inbound: boat-only` blocks connections *into* the machine,
not out of it. Install first, then:

```bash
boat network set "$ID" deny          # exec and scp keep working
boat network get "$ID"               # "mode": "deny"
```

It applies at once. A `pending` status is normal for minutes after starting
from a snapshot: until it says `enforced`, boat's own storage servers stay
reachable.
Tests that need the internet will fail. The key needs `network.write`, and the
plan must include network controls. `boat run` has no such option: use a session.

## When the job needs git

An upload has no `.git`. If a tool only needs *a* repository, make one on the
machine: `git init -q && git add -A && git commit -qm base` (set `user.name` and
`user.email` with `-c`). Afterward, `git diff` there gives a patch of what the
job changed.

If it needs real history (changed-files checks, `git diff origin/main`), send
commits instead of pushing. Uncommitted changes are not included:

```bash
git bundle create -q "$WORK/work.bundle" HEAD <base-branch>
boat scp "$WORK/work.bundle" "$ID:work.bundle"
boat exec "$ID" --timeout 120 -- bash -lc 'git clone -q work.bundle work'
```

Give `HEAD` as a branch name if it is on one, and clone it with `-b <branch>`.

## Errors

| Error | Meaning |
|---|---|
| `inbound_closed` on push or scp | The machine was started without `--allow-from me`. Start it with `commands.new`. |
| `api_key_sandbox_forbidden` (403) | The key can't use that environment. Use preflight's command. |
| `api_key_action_forbidden` (403) | The key lacks an action; the message names it. The user must create a wider key (`boat-setup.md`). |
| `plan_required` (403) | The plan lacks a feature or size. Tell the user; never upgrade for them. |
| 402, 429, `no_ready_machine` | Out of included time, too many starts, or no free machine. Wait and retry once, then report. |
| A test fails only there | Often a different tool version. Compare versions (`git --version`, `node -v`) with this computer before calling it a real failure. |
| Odd crashes, garbled files | Rarely, a bad host. Retry once on a new machine before blaming the project. |

Never buy anything or change plans, wallets, API keys or environments to get
past an error.

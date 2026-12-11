# Setting up boat.dev

Guide the user through the first missing step, then run preflight again. Ask
before installing anything. Never ask for an API key in chat: the user types it
into their own terminal, or into a private secret prompt if the harness has one.

## 1. Install the CLI

Show this and run it only after a yes. It downloads boat's installer, adds
`~/.ascii/bin` to the shell profile and may link into `~/.local/bin`:

```bash
curl -fsSL https://boat.dev/install | sh
```

Windows (PowerShell): `irm https://boat.dev/install.ps1 | iex`. A new terminal
may be needed before `boat` is found.

**Don't rerun the installer to update**: it overwrites the CLI's config and
signs out. Use `boat self-update`.

## 2. Sign in

Offer both and let the user choose:

- **Scoped API key (recommended).** The agent can then reach only one
  environment. Create it in the [dashboard](https://boat.dev/dashboard) under
  API Keys, or with the command in step 3. Then, in the user's own terminal:

  ```bash
  boat login --key-stdin     # paste the key, then Ctrl-D
  ```

- **Browser sign-in.** Quicker, but the CLI gets the whole account. Run
  `boat login --json`, give the user the URL and code, then
  `boat onboard --wait --json`.

A new account needs a plan or trial, with a card. The user does that in the
dashboard.

## 3. Environment

An environment decides what each machine starts with. Use one that holds none
of the user's secrets. With a browser sign-in (a scoped key usually can't):

```bash
boat env new <name> --safe-for-third-parties true
boat env info <name> --json       # note the id
boat api-key create <key-name> --ttl 365d --env <id> \
  --actions sandbox.create,sandbox.read,sandbox.update,sandbox.delete-own,exec,file.read,file.write,ssh,snapshot.read,environment.read,account.read
```

Optional actions to add only if needed:

- `network.write`: if the environment only accepts connections from boat
  (`inbound: boat-only`) or you want to cut a machine's internet access.
- `snapshot.write`: if the agent will save project snapshots.
- `sandbox.stop,sandbox.resume,sandbox.fork`: if you want to pause/resume or
  fork sessions.
- `host`: if you want opt-in token-gated HTTPS preview URLs (`boat host`). Not
  needed for local port tunnels (`boat forward`, which uses `ssh`).

`create` shows the key once, so the user should run it themselves. The default
key leaves out `agent.prompt`, `desktop`, and `host` on purpose.

## 4. Snapshot (optional)

A saved snapshot is a machine with tools already installed. Without one, jobs
start on boat's plain Ubuntu image and install what they need. Saving one may
need a higher plan. To make one, if the user wants it:

1. Run preflight with `--snapshot none` and start its `commands.new`, **without
   `--no-snapshots`**.
2. Install runtimes and tools, and clear caches and any private files.
3. `boat snapshot <id> <name>`, wait until `boat snapshots` shows it `ready`,
   then delete the machine.

A scoped key only sees snapshots taken in its own environment.

## 5. Save the defaults

When preflight reports `choices`, show the user the environments and snapshots
and let them pick, suggesting the only one if there is one. Then:

```bash
python3 {baseDir}/scripts/cloud.py config set --environment <name> --snapshot <name>
```

`none` means the account's default environment (if this sign-in can use it), or
the plain image. Also settable: `--type`, `--max-machines`, `--max-hours` (change those
only when the user asks). `config show` prints the file and its location,
`~/.config/cloud-machines/config.json` (or under `$XDG_CONFIG_HOME`). It holds
no secrets.

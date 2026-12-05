# Verifier Isolation

How the Blind Verifier is kept from changing what it judges, why an OS sandbox
is optional, and what each setting protects against. Set with
`policy.verifier_sandbox` (see `config-schema.md`).

## What isolation is for

The Verifier reviews the Worker's edits, and its prompt contains untrusted
text: upstream release notes and changelogs. Isolation exists for two reasons:

1. **An honest review.** The Verifier must not be able to change the code or
   the proof it is judging. An approval is only worth something if the reviewed
   commit and evidence are exactly what was handed over.
2. **Planted instructions.** Release notes can be edited at any time by anyone
   with write access upstream, so they can carry prompt-injection text. A
   minimum release age (Renovate's `minimumReleaseAge`, `respect_stability_days`)
   protects against freshly published malicious *packages*. It does not help
   here: the text in the prompt is not the package.

## Guards (every verifier harness)

`spawn --role verifier` always applies these, whatever the harness:

| Guard | What it does | Stops |
| --- | --- | --- |
| No GitHub write credentials | Token variables are scrubbed; the harness gets an empty `GH_CONFIG_DIR`, no global or system git config (so no credential helper), and `GIT_SSH_COMMAND=false` | Accidental `gh` writes, `git push` and merges. These are environment variables, so a Verifier that follows planted instructions can unset them and reach `~/.config/gh/hosts.yml`, `~/.git-credentials` or the SSH agent |
| Tamper check | Snapshots the worktree's commit, every tracked and untracked (not ignored) file, the PR's `proof/` files, and the git config, hooks, `info/exclude` and staged index (worktree git dir and shared common dir) before the run, and compares after, whether the run succeeded or not | Changes to what it reviews and to git metadata that later runs or gets committed with credentials: its verdict is discarded and nothing is recorded. Not ignored files: an edit under `node_modules` (the installed code the tests run against) goes unnoticed |
| Exact commit | `HEAD_SHA:` in the verdict must equal the commit under review and the worktree's `HEAD` | Approving a different commit |

The Verifier runs in the Worker's worktree so it can re-run the installed test
suite. A test run that writes a non-ignored file (a new snapshot, say) trips
the tamper check; restore the file and re-run the Verifier.

The guards do not stop a Verifier from *reading* files outside the worktree
(SSH keys, `~/.config/gh/hosts.yml`) and sending them over the network, nor
from deliberately undoing the credential lock. Nothing short of an OS sandbox
with no network does. See "Accepted risk".

## OS sandbox (when the harness has one)

Codex can run read-only under its own OS sandbox (`--sandbox read-only`;
bubblewrap on Linux). It adds kernel-enforced prevention on top of the guards'
detection: no file writes at all, and no network for the commands it runs.

On Linux, bubblewrap needs unprivileged user namespaces. Ubuntu 24.04+
restricts them through AppArmor
(`kernel.apparmor_restrict_unprivileged_userns=1`), and Docker's default
seccomp and AppArmor profiles block them inside containers. Enabling them means
loosening the host setting and running the container with relaxed seccomp and
AppArmor profiles. That weakens the isolation of every container on the host,
which costs more than a read-only Verifier gains. So the skill does not require
it.

Claude Code's own sandbox also uses bubblewrap on Linux. pi and Antigravity
have none the skill can drive. Only Codex is run in an OS sandbox today.

## Settings

| `policy.verifier_sandbox` | Codex, sandbox works | Codex, sandbox blocked | Claude, pi, Antigravity | `native` |
| --- | --- | --- | --- | --- |
| `if-available` *(default)* | OS sandbox + guards | guards only | guards only | host permissions |
| `required` | OS sandbox + guards | preflight fails (`setup needed`) | preflight fails | preflight fails |

Preflight (`init-run`, `spawn --check`) runs `codex sandbox -- true` for a
Codex verifier on every run and records the outcome as `isolation`
(`os-sandbox` or `guarded`) in `run.json`. The report's Agents line shows it.
The check is never cached, because the host can change under a cached probe.
Without it a broken sandbox goes unnoticed: every command the Verifier tries
fails, while the cached model probe (which runs no command) still passes.

A `native` verifier (a subagent of the host agent) runs under the host's own
permissions; the script cannot wrap it, so `required` refuses it.

A PR whose commands run on boat.dev (`execution.backend: boat`,
`remote-execution.md`) needs the network for `sandbox exec`, which the
read-only OS sandbox blocks. For such a PR, `spawn` treats the OS sandbox as
unavailable: `if-available` runs the Verifier guarded, `required` refuses
(`setup needed`). The commands themselves still run away from this host, in
the PR's disposable sandbox.

## Accepted risk

Under `if-available` without an OS sandbox, a Verifier that follows planted
instructions could read files and send them out. The Worker already has that
exposure, and more: it reads the same release notes, runs without an OS
sandbox, and holds the run's credentials. So the guarded Verifier adds no new
kind of exposure. The defences are the same for both: untrusted text is
delimited and marked as data (`supply-chain.md`), lifecycle scripts stay off
(`ignore_scripts`), token variables are scrubbed, and the machine or container
the run lives in is the outer boundary.

Two gaps remain with or without the sandbox setting. The credential lock stops
accidents, not a Verifier that sets out to undo it. And the tamper check does
not cover ignored files, so edited installed dependencies go unnoticed.

Choose `required` when the Verifier should be held to a stricter standard than
the Worker, on a host where Codex's sandbox can start.

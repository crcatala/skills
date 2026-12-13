# Decision record: cloud-machines scope and future enhancements

Status: living notes, December 2026. Covers the experimental
[`cloud-machines`](../../skills/.experimental/cloud-machines/SKILL.md) skill.

Kept outside the skill directory on purpose so agents do not load design
rationale or unimplemented ideas during normal runs.

## Current boundary: local agent, remote commands

`cloud-machines` keeps the coding agent, source of truth, and every credential
on the user's computer, sending only heavy commands (installs, builds, test
suites, browsers, parallel jobs) to short-lived cloud VMs.

That boundary avoids the hardest infrastructure problems that full hosted agent
platforms (Amp Orbs, Devin Cloud, Cursor Cloud Agents, OpenAI Codex Cloud,
Claude Code on the web, Stripe Minions, Ramp Inspect, Ona) have to solve:
proxy-injected credentials, out-of-VM session orchestration, and multi-IP
subscription risk.

## Deferred ideas to consider later

### 1. Live remote browser and desktop streams (`boat browser` / `boat desktop`)

**What it enables:** Streaming a live browser or full GUI desktop directly from
the cloud VM into a tab on the user's computer—similar to human takeover in
Devin or Cursor Cloud Agents.

**Use cases:**
- Debugging a flaky Playwright or browser test that only fails remotely, where
  static screenshots or traces are not enough to see what is happening live.
- Stepping in manually to click through an interactive flow, login, or UI state
  inside the remote VM before handing control back to a script.

**When to reconsider:** If browser-heavy debugging becomes a frequent workflow
and `boat forward` + local browser inspection + `boat scp` of Playwright traces
proves insufficient.

**Tradeoffs:**
- Requires granting the `desktop` action on the scoped API key (intentionally
  omitted by default).
- In Boat's locked `inbound: boat-only` environments, the desktop stream stays
  off even when `--allow-from me` is set, so it conflicts with the recommended
  locked-environment setup.
- Adds another UI surface to manage and close, whereas `boat forward` lets the
  user inspect a web app in their own local browser with no extra permissions.

### 2. Running coding agents inside cloud machines

**What it enables:** True asynchronous, laptop-closed agent execution (like Amp
Orbs, Devin Cloud, Cursor Cloud Agents, or `boat prompt`), including running
many autonomous agents in parallel on isolated VMs.

**Current blockers:**
- Subscription providers may flag a single account used concurrently from many
  cloud IP addresses (pay-per-use API credits avoid that, but need careful
  budget and key handling).
- As soon as an autonomous agent runs inside the VM, `--no-env` is no longer
  enough: the agent needs model API access and usually git push or issue/PR
  access.

**Patterns to adopt if we ever cross this line:**
1. **Outbound credential proxy and short-lived OIDC (never put raw secrets in
   the guest):** Redacting secret strings in tool output is leaky because
   processes and terminals inside the VM can still read them. Claude Code,
   Codex Cloud, and Ona keep raw tokens outside the guest—giving the VM only a
   placeholder (e.g., `proxy-injected`) and substituting real headers in an
   egress proxy scoped to allowed hosts and repos (blocking GraphQL, tag
   pushes, and branch deletes). Amp complements this with short-lived
   thread-scoped OIDC tokens (`amp orb id-token`). Boat offers an AI
   credentials proxy on higher plans (`$500+`), which would be worth evaluating
   before ever placing keys in a VM.
2. **Externalize session state from the VM:** Ramp Inspect and Amp keep
   transcripts, task locks, and git checkpoints outside the sandbox so the VM
   remains disposable ("cattle"). If a machine is reclaimed, fails, or needs a
   larger size, work recovers from external state + git rather than dying with
   the disk.
3. **Deterministic "blueprint" rails around the agent loop:** Stripe Minions
   wrap autonomous agent steps inside deterministic code nodes for linting,
   testing, bounded CI retries, and pushing—preventing open-ended LLM loops
   from burning cloud compute and tokens.
4. **Warm pools, background prebuilds, and memory-preserving pause:** Stripe
   (pre-warmed EC2 pools), Ramp (30-minute rolling Modal snapshots), Ona (warm
   pools), and Amp (zero-cost RAM pause + 72h auto-refreshed snapshots) make
   sense once a team runs dozens of agent tasks per day on slow-building
   monorepos. For individual ad-hoc runs, clean installs or lockfile-keyed
   snapshots avoid paying idle warm-pool or prebuild overhead. (Boat currently
   retains stopped VM disks for 14 days and keeps warm machine memory for ~10
   minutes, with memory-snapshot resume in gated beta.)

## Render-farm benchmarks

The numbers behind `references/render-farm.md` (machine counts by seconds per
frame, fixed costs per range, the 10-machine default, and Baku) are in
[docs/research/cloud-machines-render-benchmark](../research/cloud-machines-render-benchmark/README.md),
with the kit to rerun them.

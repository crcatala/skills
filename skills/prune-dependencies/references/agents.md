# Choosing and Spawning Worker and Verifier Agents

`--worker` and `--verifier` (or `agents.roles.{worker,verifier}` in
`config.json`) pick the harness, model, and reasoning effort for Phase B.
Phase A runs in the invoking session (or parallel audit subagents for fleet runs).

## Spec format

```text
<harness>[:<model>][@<effort>]       # also accepts <harness>[:<model>[:<effort>]]
```

| Part | Values |
|---|---|
| `harness` | `native` (host subagent tool), `self` (worker only: invoking session), or an external CLI: `codex`, `claude`, `pi`, `antigravity` |
| `model` | Passed through to the harness (omit for harness default) |
| `effort` | Passed through (`low` … `max`, `xhigh`; omit for harness default) |

Examples: `codex:gpt-6.2-sol@high`, `claude:opus@xhigh`,
`pi:anthropic/claude-sonnet-5-5@medium`, `antigravity:gemini-4-neon@high`,
`native`, `self`.

`verifier` can never be `self`: a session never verifies its own work.

## Preflight & Spawning via `cli.ts spawn`

Always check external harnesses before Phase B (and `init-run` runs preflight
automatically outside `audit-only`):

```bash
node {baseDir}/scripts/cli.ts spawn --check [--probe] [--role worker|verifier] [--spec <spec>]
```

- **Native (`native`) vs `self`:**
  - When `worker` is `native`, **always spawn a fresh native subagent per
    candidate** (up to `max_parallel`, titled `Worker <repo> <slug>`) so each
    candidate runs in a clean context window and per-candidate usage is
    attributed. Never silently run `native` workers inline in the orchestrator
    session—reserve inline execution strictly for `--worker self`.
  - Before starting a `native` or `self` worker, emit `--phase working` so live
    `monitor` reflects active work (`workspace verify-prepare` already marks the
    candidate `verifying` for the verifier). Pass `--message "<what it is doing>"`
    on emits; the monitor shows it on the candidate's card.
  - For a native Blind Verifier, write its reply to
    `<runDir>/candidates/<candKey>/verifier.md` (it must include both `VERDICT:`
    and the exact 40-char `HEAD_SHA:` line) and persist it via:

    ```bash
    node {baseDir}/scripts/cli.ts emit --run-dir <runDir> --repo <repo> --slug <slug> \
      --phase verifying --head-sha <40-hex> --verifier-file <verifier.md>
    ```

    Native verification trusts the orchestrator (recorded as `isolation: "none"`),
    whereas external CLI verifiers get `isolation: "guarded"` via `cli.ts spawn`.
    On `APPROVE`, `emit` promotes the candidate phase to `verified`.

- **External CLI (`codex`, `claude`, `pi`, `antigravity`):** write the prompt to
  a file and invoke `cli.ts spawn` (which emits `working`/`verifying` before
  launch, scrubs secrets and strips GitHub write credentials for both workers
  and verifiers, tamper-checks the worker worktree + git metadata + `proof/`
  before/after verification, and persists `verifier.json`):

  ```bash
  # Worker
  node {baseDir}/scripts/cli.ts spawn --role worker \
    --worktree <workerWorktree> --prompt-file <promptPath> \
    --run-dir <runDir> --repo <repo> --slug <slug>

  # Blind Verifier (executes in its own detached verifyWorktree while guarding workerWorktree)
  node {baseDir}/scripts/cli.ts spawn --role verifier \
    --worktree <workerWorktree> --verify-worktree <verifyWorktree> \
    --prompt-file <verifierPromptPath> --head-sha <40-hex> \
    --run-dir <runDir> --repo <repo> --slug <slug>
  ```

If the configured verifier cannot start, report the problem and ask the user
for another spec; never substitute silently and never let the worker verify its
own work. Record the resolved agents in the draft PR footer and run summary.

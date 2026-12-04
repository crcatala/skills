# Choosing Worker and Verifier Agents

`--worker` and `--verifier` pick the harness, model and reasoning effort for
Phase B. The audit (Phase A) always runs in the invoking session, so the
session's own model and effort apply to it.

## Spec format

```text
<harness>[:<model>][@<effort>]
```

| Part | Values |
|---|---|
| `harness` | `native` (the host's own subagent tool), `self` (worker only: the orchestrating session does the work itself), or an agent CLI name such as `claude`, `codex` or `pi` |
| `model` | Passed through as the harness spells it (a model alias, an ID, or `provider/id` for pi). Omit to use the harness default |
| `effort` | Passed through as the harness spells it (`low` … `max`, `xhigh`). Omit to use the harness default |

Examples: `--verifier codex:<model>@high`, `--verifier claude:fable@xhigh`,
`--verifier native`, `--worker self`.

## Defaults

- `--worker`: `native` when running more than one candidate in parallel,
  otherwise `self`.
- `--verifier`: `native`, on a different model from the worker if the host
  can choose one; otherwise the host's default model in a fresh context.

## Resolving a spec

1. If `harness` names the host itself (for example `claude` inside Claude
   Code) or is `native`, use the host's subagent tool and pass the model and
   effort if that tool accepts them.
2. Otherwise, or if the host's tool cannot set what was asked, run the named
   CLI non-interactively (below). Check it is installed (`command -v`) first.
3. If neither works (CLI missing, model unknown, effort not supported), say
   so and ask the user which spec to use instead. Never substitute silently,
   and never let the worker's own session verify its work.

Show the resolved specs at the gate (for example "worker: self; verifier:
codex <model>, effort high") so the user can change them for this run.

## Running an agent CLI

Write the prompt to `<run-dir>/agents/<role>-<slug>-prompt.md` (`role` is
`worker` or `verifier`), pass it as the argument, and save the full output to
`<run-dir>/agents/<role>-<slug>-output.md`. Run a worker from its worktree
and a verifier from its own verify worktree. For a verifier, read the
`VERDICT:` and `HEAD_SHA:` lines from the output; a missing or unparseable
verdict counts as `REJECT`. For a worker, read its report-back block
(`worker-playbook.md`).

The agent must be able to install dependencies and run tests without
prompting, so it needs write access to its worktree and the run dir, and
network access for installs. Use the CLI's narrowest setting that allows
this. Ask the user before using any mode that skips permission checks
entirely.

| CLI | Model and effort | Non-interactive access (checked against claude 2.1, codex 0.173, pi 1.4) |
|---|---|---|
| `claude -p "$(cat <prompt>)"` (prompt first: `--add-dir` and `--allowedTools` take several values and would swallow a prompt after them) | `--model <model> --effort <low\|medium\|high\|xhigh\|max>` | `--add-dir <run-dir>`, plus `--allowedTools` for the install and test commands, or a `--permission-mode` the user approves |
| `codex exec "$(cat <prompt>)"` | `-m <model> -c model_reasoning_effort=<effort>` | `-s workspace-write -C <worktree> -c 'sandbox_workspace_write.writable_roots=["<run-dir>"]' -c sandbox_workspace_write.network_access=true` |
| `pi -p "$(cat <prompt>)"` | `--model <provider/id>` (or `<provider/id>:<thinking>`), `--thinking <off\|minimal\|low\|medium\|high\|xhigh\|max>` | runs tools without prompts; use `--tools` to restrict them if needed |

These forms were smoke-tested with a trivial prompt (codex with the sandbox
flags above, claude with `--effort` and `--add-dir`, pi with `--thinking`).
Flags change between releases; if one is rejected, check `<cli> --help`
rather than guessing.

## Recording

Write the resolved specs (harness, model, effort) to `summary.md` and into the
PR footer: `Verifier: APPROVE (codex <model>, effort high) at <sha>`.

import {
  getBoolFlag,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { getCacheRoot, loadConfig } from "../lib/config.ts";
import { assertCommandOk, defaultCommandRunner } from "../lib/exec.ts";
import {
  cleanupWorktree,
  detectRepoFromCwd,
  inspectWorktreeDiff,
  prepareWorktree,
  pushWorktreeBranch,
  rebaseWorktreeOntoBase,
  repoRootForTarget,
} from "../lib/git.ts";
import { countPriorNonRenovateCommits } from "../lib/github.ts";
import { assertRepoLease } from "../lib/leases.ts";
import { detectNodeFloorInDir, refreshTypesNodeNote } from "../lib/node-floor.ts";
import { readDiscoveryResult, readPrState, readRunMeta, upsertPrState } from "../lib/state.ts";
import { defaultBoatClient } from "../lib/boat.ts";
import { sandboxDown } from "../lib/sandbox.ts";
import type { ExecutionBackend, ExecutionMode } from "../lib/types.ts";
import { mostRestrictiveMode } from "./safe-merge.ts";

/**
 * Notes recomputed from the worktree's own files (its target branch, after any
 * sibling PR merged): a stale `@types/node` note would post the wrong advice.
 */
function refreshedNotes(runDir: string, repo: string, prNumber: number, worktreeDir: string): { notes: string[] } {
  const pr = readDiscoveryResult(runDir)
    ?.repos.find((r) => r.repo === repo)
    ?.prs.find((p) => p.number === prNumber);
  const existing = readPrState(runDir, repo, prNumber)?.notes ?? pr?.notes;
  return { notes: refreshTypesNodeNote(existing, pr?.updates, detectNodeFloorInDir(worktreeDir)) };
}

export async function cliWorkspace(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  const { flags } = parseArgs(rest, {
    booleanFlags: [
      "abort-on-conflict",
      "force-with-lease",
      "dry-run",
      "plan-only",
      "help",
    ],
    multiFlags: ["forbid"],
    valueFlags: [
      "repo",
      "run-id",
      "run-dir",
      "pr",
      "head-ref",
      "remote-url",
      "worktree",
      "base-ref",
      "branch",
      "base-sha",
      "mode",
      "config",
      "cache-root",
    ],
  });

  if (!action || action === "--help" || getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts workspace <prepare|rebase|push|cleanup|diff-scope> [options]",
        "",
        "Subcommands:",
        "  prepare     --repo <o/r> --run-id <id> --pr <n> --head-ref <branch> [--run-dir <dir>] [--remote-url <url>]",
        "  rebase      --worktree <path> --base-ref <branch> [--run-dir <dir> --repo <o/r> --pr <n>] [--no-abort-on-conflict]",
        "  push        --run-dir <dir> --repo <o/r> --pr <n> --worktree <path> --head-ref <branch> [--force-with-lease] [--mode <mode>]",
        "              Refuses to push in plan-only/dry-run modes, to mismatched/base branches, or without a matching clean diff-scope.",
        "  cleanup     --repo <o/r> --worktree <path> [--branch <name>] [--run-dir <dir> --pr <n>]",
        "              Stops processes still running in the worktree (or its .baseline copy) first.",
        "  diff-scope  --worktree <path> --base-sha <sha> [--repo <o/r>] [--run-dir <dir> --pr <n>] [--forbid <glob>]",
        "              --base-sha must be an ancestor of HEAD: after `rebase`, pass the headSha it returned.",
        "              --forbid adds to the configured policy.forbid_paths; it never replaces them.",
        "              With --run-dir, --repo, and --pr, persists diffScope and monotonic edited state into state.json.",
      ].join("\n"),
    );
    return;
  }

  const cacheRoot = getStringFlag(flags, "cache-root") ?? getCacheRoot();

  switch (action) {
    case "prepare": {
      const repo = getStringFlag(flags, "repo");
      const runId = getStringFlag(flags, "run-id");
      const prNumber = getNumberFlag(flags, "pr");
      const headRef = getStringFlag(flags, "head-ref");
      const runDir = getStringFlag(flags, "run-dir");
      if (!repo || !runId || prNumber === undefined || !headRef) {
        throw new UsageError(
          "workspace prepare requires --repo, --run-id, --pr, and --head-ref",
        );
      }
      // A repo another live writing run holds is off limits (see leases.ts).
      const prepareMeta = runDir ? readRunMeta(runDir) : null;
      if (runDir && prepareMeta) assertRepoLease(runDir, repo, prepareMeta.mode);
      const result = await prepareWorktree(repo, {
        cacheRoot,
        runId,
        prNumber,
        headRef,
        remoteUrl: getStringFlag(flags, "remote-url"),
      });
      let diffBaseSha = result.headSha;
      let priorCommits = 0;
      let execution: ExecutionBackend | undefined;
      if (runDir) {
        // Where this PR's project commands run; its own config file may only keep them local.
        execution =
          prepareMeta?.mode === "plan-only"
            ? "local"
            : loadConfig({ runDir, repo, repoRoot: result.worktreeDir }).execution.backend;
        const existing = readPrState(runDir, repo, prNumber);
        // A PR that already carries non-Renovate commits (an earlier run's
        // migration, or a human's) is diffed from Renovate's last commit, so
        // diff-scope, the forbidden-path check and the Verifier cover them.
        if (existing?.hasExternalCommits) {
          const prior = await countPriorNonRenovateCommits(repo, prNumber);
          if (prior.headSha !== result.headSha) {
            throw new Error(
              `PR head on GitHub (${prior.headSha}) differs from the prepared worktree (${result.headSha}); re-run workspace prepare.`,
            );
          }
          priorCommits = prior.priorCommits;
          if (priorCommits > 0) diffBaseSha = await revParse(result.worktreeDir, `HEAD~${priorCommits}`);
        }
        upsertPrState(runDir, repo, prNumber, {
          headRef: existing?.headRef ?? headRef,
          worktreeBaseSha: diffBaseSha,
          worktreeDir: result.worktreeDir,
          execution,
          headSha: result.headSha,
          priorCommits,
          ...refreshedNotes(runDir, repo, prNumber, result.worktreeDir),
        });
      }
      console.log(JSON.stringify({ ...result, diffBaseSha, priorCommits, ...(execution ? { execution } : {}) }, null, 2));
      return;
    }

    case "rebase": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const baseRef = getStringFlag(flags, "base-ref");
      const runDir = getStringFlag(flags, "run-dir");
      const repo = getStringFlag(flags, "repo");
      const prNumber = getNumberFlag(flags, "pr");
      if (!worktreeDir || !baseRef) {
        throw new UsageError("workspace rebase requires --worktree and --base-ref");
      }
      const abortOnConflict = getBoolFlag(flags, "abort-on-conflict") ?? true;
      const tracked = Boolean(runDir && repo && prNumber !== undefined);
      const state = tracked ? readPrState(runDir!, repo!, prNumber!) : null;
      // Renovate's last commit, as recorded before this rebase: the diff base
      // must land on its rebased copy, below every commit the skill (or an
      // earlier run, or a human) made, wherever and whenever they were made.
      const anchorSha = state?.worktreeBaseSha ?? state?.diffScope?.baseSha;
      const anchorId = tracked && anchorSha ? await commitIdentity(worktreeDir, anchorSha) : undefined;
      const result = await rebaseWorktreeOntoBase(worktreeDir, baseRef, {
        abortOnConflict,
      });
      let placed: { diffBaseSha: string; ownCommits: number; anchorMissing?: boolean } | undefined;
      if (result.status === "clean" && tracked) {
        if (anchorSha && anchorId !== undefined) {
          placed = await placeDiffBase(worktreeDir, baseRef, anchorSha, anchorId);
        } else {
          // No recorded base (a worktree `prepare` didn't track): only the
          // PR's earlier non-Renovate commits sit above Renovate's.
          const own = state?.priorCommits ?? 0;
          placed = { diffBaseSha: own > 0 ? await revParse(worktreeDir, `HEAD~${own}`) : result.headSha, ownCommits: own };
        }
        upsertPrState(runDir!, repo!, prNumber!, {
          worktreeBaseSha: placed.diffBaseSha,
          headSha: result.headSha,
          ...refreshedNotes(runDir!, repo!, prNumber!, worktreeDir),
        });
      }
      console.log(JSON.stringify({ ...result, ...(placed ?? {}) }, null, 2));
      return;
    }

    case "push": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const headRef = getStringFlag(flags, "head-ref");
      const repo = getStringFlag(flags, "repo");
      const prNumber = getNumberFlag(flags, "pr");
      const runDir = getStringFlag(flags, "run-dir");
      if (!runDir || !repo || prNumber === undefined || !worktreeDir || !headRef) {
        throw new UsageError(
          "workspace push requires --run-dir, --repo, --pr, --worktree, and --head-ref",
        );
      }

      const meta = readRunMeta(runDir);
      if (!meta) {
        throw new Error(`No run.json found in run directory ${runDir}`);
      }

      // Use run.json's recorded mode by default; an explicit CLI mode flag can
      // only tighten it, never weaken it.
      const modeFlag = getBoolFlag(flags, "plan-only")
        ? "plan-only"
        : getBoolFlag(flags, "dry-run")
          ? "dry-run"
          : (getStringFlag(flags, "mode") as ExecutionMode | undefined);
      const effectiveMode = modeFlag
        ? mostRestrictiveMode(meta.mode, modeFlag)
        : meta.mode;

      if (effectiveMode === "plan-only" || effectiveMode === "dry-run") {
        console.log(
          JSON.stringify(
            {
              pushed: false,
              blocked: true,
              mode: effectiveMode,
              reason: `Execution mode is ${effectiveMode}; remote pushes are disabled.`,
            },
            null,
            2,
          ),
        );
        return;
      }

      const state = readPrState(runDir, repo, prNumber);
      if (!state) {
        throw new Error(
          `Refusing to push: no persisted PR state found in ${runDir} for ${repo}#${prNumber}.`,
        );
      }
      if (!state.headRef) {
        throw new Error(
          `Refusing to push: no recorded headRef in state.json for ${repo}#${prNumber}. Run discover --run-dir or workspace prepare --run-dir first.`,
        );
      }
      if (headRef !== state.headRef) {
        throw new Error(
          `Refusing to push: --head-ref "${headRef}" does not match recorded PR headRef "${state.headRef}".`,
        );
      }
      if (state.baseRef && headRef === state.baseRef) {
        throw new Error(
          `Refusing to push: target branch "${headRef}" matches the PR base branch "${state.baseRef}".`,
        );
      }

      const headRes = await defaultCommandRunner("git", ["rev-parse", "HEAD"], {
        cwd: worktreeDir,
      });
      const currentHeadSha = assertCommandOk(
        "git",
        ["rev-parse", "HEAD"],
        headRes,
      ).trim();

      if (!state.diffScope) {
        throw new Error(
          `Refusing to push: no diffScope recorded for ${repo}#${prNumber}. Run workspace diff-scope --run-dir first.`,
        );
      }
      if (state.diffScope.headSha !== currentHeadSha) {
        throw new Error(
          `Refusing to push: worktree HEAD (${currentHeadSha}) does not match last checked diffScope.headSha (${state.diffScope.headSha}). Re-run workspace diff-scope --run-dir.`,
        );
      }
      if (state.diffScope.forbiddenTouches.length > 0) {
        throw new Error(
          `Refusing to push: forbidden path(s) modified: ${state.diffScope.forbiddenTouches.join(", ")}`,
        );
      }
      // A pushed rebase makes Renovate stop maintaining the branch ("Edited/
      // Blocked"). pr-only leaves the PR open for a human, so it pushes only
      // real edits; autonomous pushes the rebase so CI runs on what merges.
      if (effectiveMode === "pr-only" && !state.diffScope.hasEdits) {
        console.log(
          JSON.stringify(
            {
              pushed: false,
              skipped: true,
              mode: effectiveMode,
              reason:
                "pr-only never pushes a rebase without edits: Renovate keeps maintaining the branch. Wait for CI on the PR's current head.",
              prHeadSha: state.discoveredHeadSha,
            },
            null,
            2,
          ),
        );
        return;
      }

      assertRepoLease(runDir, repo, effectiveMode);
      const pushed = await pushWorktreeBranch(worktreeDir, headRef, {
        forceWithLease: getBoolFlag(flags, "force-with-lease") ?? false,
      });

      upsertPrState(runDir, repo, prNumber, {
        headSha: pushed.headSha,
        pushedSha: pushed.headSha,
        pushedTreeSha: await revParse(worktreeDir, `${pushed.headSha}^{tree}`),
        message: `Pushed ${pushed.headSha.slice(0, 7)} to ${headRef}`,
      });

      console.log(JSON.stringify({ ...pushed, mode: effectiveMode }, null, 2));
      return;
    }

    case "cleanup": {
      const repo = getStringFlag(flags, "repo");
      const worktreeDir = getStringFlag(flags, "worktree");
      if (!repo || !worktreeDir) {
        throw new UsageError("workspace cleanup requires --repo and --worktree");
      }
      const { stoppedProcesses, survivedProcesses } = await cleanupWorktree(repo, worktreeDir, {
        cacheRoot,
        branchName: getStringFlag(flags, "branch"),
      });
      // The PR's remote sandbox goes with its worktree (report --finalize catches any left).
      const cleanupRunDir = getStringFlag(flags, "run-dir");
      const cleanupPr = getNumberFlag(flags, "pr");
      let sandbox: { id: string; deleted: boolean; error?: string } | undefined;
      const sb = cleanupRunDir && cleanupPr !== undefined ? readPrState(cleanupRunDir, repo, cleanupPr)?.sandbox : undefined;
      if (sb && !sb.deletedAt) {
        const next = await sandboxDown(
          { client: defaultBoatClient(), run: defaultCommandRunner, runDir: cleanupRunDir!, repo, prNumber: cleanupPr! },
          sb,
        );
        sandbox = { id: sb.id, deleted: Boolean(next.deletedAt), ...(next.deleteError ? { error: next.deleteError } : {}) };
        if (!next.deletedAt) process.exitCode = 1;
      }
      console.log(
        JSON.stringify(
          {
            cleaned: true,
            worktreeDir,
            ...(stoppedProcesses.length > 0 ? { stoppedProcesses } : {}),
            ...(survivedProcesses.length > 0 ? { survivedProcesses } : {}),
            ...(sandbox ? { sandbox } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    case "diff-scope": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const baseSha = getStringFlag(flags, "base-sha");
      if (!worktreeDir || !baseSha) {
        throw new UsageError(
          "workspace diff-scope requires --worktree and --base-sha",
        );
      }
      const repo = getStringFlag(flags, "repo");
      const runDir = getStringFlag(flags, "run-dir");
      const prNumber = getNumberFlag(flags, "pr");
      const explicitForbid = getListFlag(flags, "forbid");
      const detected = await detectRepoFromCwd(process.cwd());
      const cfg = loadConfig({
        configPath: getStringFlag(flags, "config"),
        runDir,
        repo,
        repoRoot: repo ? repoRootForTarget(detected, repo) : undefined,
      });
      // Extra patterns tighten the configured guard; they can never drop it.
      const forbidPaths = Array.from(
        new Set([...cfg.policy.forbid_paths, ...explicitForbid]),
      );

      if (runDir && repo && prNumber !== undefined) {
        const existing = readPrState(runDir, repo, prNumber);
        const anchoredBase =
          existing?.worktreeBaseSha ?? existing?.diffScope?.baseSha;
        if (anchoredBase && baseSha !== anchoredBase) {
          throw new Error(
            `--base-sha ${baseSha} does not match recorded base SHA ${anchoredBase} for ${repo}#${prNumber}. ` +
              "Refusing to advance diff-scope base (pass --run-dir to workspace rebase if you rebased).",
          );
        }
      }

      const result = await inspectWorktreeDiff(worktreeDir, baseSha, {
        forbidPaths,
      });

      if (runDir && repo && prNumber !== undefined) {
        const existing = readPrState(runDir, repo, prNumber);
        // `edited` is monotonic: once edits are recorded on a PR, re-running
        // diff-scope cannot clear it back to false.
        const monotonicEdited = Boolean(existing?.edited || result.hasEdits);
        upsertPrState(runDir, repo, prNumber, {
          headSha: result.headSha,
          worktreeBaseSha: existing?.worktreeBaseSha ?? baseSha,
          edited: monotonicEdited,
          // Code edits (this run's, or an earlier run's on the PR) are a migration.
          ...(monotonicEdited && existing?.track !== "hold" ? { track: "migrate" as const } : {}),
          diffScope: {
            baseSha,
            headSha: result.headSha,
            changedFiles: result.changedFiles,
            hasEdits: monotonicEdited,
            forbiddenTouches: result.forbiddenTouches,
            checkedAt: new Date().toISOString(),
          },
        });
      }

      console.log(JSON.stringify(result, null, 2));
      return;
    }

    default:
      throw new UsageError(`Unknown workspace subcommand: ${action}`);
  }
}

async function countCommits(worktreeDir: string, range: string): Promise<number> {
  const args = ["rev-list", "--count", range];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  return Number(assertCommandOk("git", args, res).trim());
}

/**
 * A commit's identity as a rebase keeps it: author, author date and subject.
 * Rebasing (also by hand, also through a resolved conflict) rewrites the SHA
 * but not these, so they find Renovate's commit again afterwards. Matching the
 * subject (`%s`) rather than the full body (`%B`) also tolerates hooks that
 * append trailers such as `Co-authored-by:` during a manual `git rebase`.
 */
async function commitIdentity(worktreeDir: string, sha: string): Promise<string> {
  const args = ["log", "-1", "--format=%an%x00%ae%x00%ad%x00%s", "--date=raw", sha];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  if (res.exitCode !== 0) {
    throw new Error(
      `The recorded diff base ${sha} is not in this repository any more. ` +
        "Save the commits made after Renovate's with git format-patch, run workspace cleanup, prepare and rebase, then apply them with git am.",
    );
  }
  return res.stdout.replace(/\s+$/, "");
}

async function changedFiles(worktreeDir: string, from: string, to: string): Promise<string[]> {
  const args = ["diff", "--name-only", "--no-renames", from, to];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  return assertCommandOk("git", args, res).split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * Where the diff base goes after a rebase: on the rebased copy of Renovate's
 * last commit (the recorded base), found by identity. Everything above it is
 * diffed. If it is gone (the target branch already has it), the base drops to
 * the target branch, so more is diffed, never less. Renovate's commits may
 * change only the files they changed before: a fix folded into them while
 * resolving a conflict would otherwise sit below the base, unseen.
 */
async function placeDiffBase(
  worktreeDir: string,
  baseRef: string,
  anchorSha: string,
  anchorId: string,
): Promise<{ diffBaseSha: string; ownCommits: number; anchorMissing?: boolean }> {
  const upstream = `origin/${baseRef}`;
  const ancestor = await defaultCommandRunner("git", ["merge-base", "--is-ancestor", anchorSha, "HEAD"], { cwd: worktreeDir });
  let base = anchorSha;
  if (ancestor.exitCode !== 0) {
    const args = ["log", "--format=%H%x00%an%x00%ae%x00%ad%x00%s%x01", "--date=raw", `${upstream}..HEAD`];
    const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
    const matches = assertCommandOk("git", args, res)
      .split("\x01")
      .map((entry) => entry.replace(/^\s+/, ""))
      .filter(Boolean)
      .map((entry) => ({ sha: entry.slice(0, entry.indexOf("\0")), id: entry.slice(entry.indexOf("\0") + 1).replace(/\s+$/, "") }))
      .filter((c) => c.id === anchorId);
    // Newest first: the last match is the lowest, which diffs the most.
    const found = matches[matches.length - 1]?.sha;
    if (!found) {
      const diffBaseSha = await revParse(worktreeDir, upstream);
      return { diffBaseSha, ownCommits: await countCommits(worktreeDir, `${diffBaseSha}..HEAD`), anchorMissing: true };
    }
    base = found;
    const before = new Set(await changedFiles(worktreeDir, (await mergeBase(worktreeDir, anchorSha, upstream)) ?? `${anchorSha}~1`, anchorSha));
    const extra = (await changedFiles(worktreeDir, upstream, base)).filter((f) => !before.has(f));
    if (extra.length > 0) {
      throw new Error(
        `After the rebase, Renovate's commits change ${extra.map((f) => `\`${f}\``).join(", ")}, which they didn't before. ` +
          "Keep fixes out of Renovate's commits (resolve only the conflict there) and commit them on top, then run workspace rebase again.",
      );
    }
  }
  return { diffBaseSha: base, ownCommits: await countCommits(worktreeDir, `${base}..HEAD`) };
}

async function mergeBase(worktreeDir: string, a: string, b: string): Promise<string | undefined> {
  const res = await defaultCommandRunner("git", ["merge-base", a, b], { cwd: worktreeDir });
  return res.exitCode === 0 ? res.stdout.trim() : undefined;
}

async function revParse(worktreeDir: string, rev: string): Promise<string> {
  const args = ["rev-parse", "--verify", rev];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  return assertCommandOk("git", args, res).trim();
}

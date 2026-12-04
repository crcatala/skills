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
import type { ExecutionMode } from "../lib/types.ts";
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
        "  cleanup     --repo <o/r> --worktree <path> [--branch <name>]",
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
      if (runDir) {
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
          headSha: result.headSha,
          priorCommits,
          ...refreshedNotes(runDir, repo, prNumber, result.worktreeDir),
        });
      }
      console.log(JSON.stringify({ ...result, diffBaseSha, priorCommits }, null, 2));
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
      // Commits above the recorded diff base (earlier non-Renovate commits and
      // this run's own) are replayed on top, so the new base must stay just
      // below them; otherwise diff-scope and the forbidden-path check would
      // treat them as part of the base and never see them.
      const anchor = tracked ? await ownCommitsAboveAnchor(worktreeDir, readPrState(runDir!, repo!, prNumber!)) : null;
      const result = await rebaseWorktreeOntoBase(worktreeDir, baseRef, {
        abortOnConflict,
      });
      // Left open for the Worker to resolve: remember where the commits were,
      // so the next `workspace rebase` (after `git rebase --continue`) can
      // place the base although HEAD no longer contains the old one.
      if (result.status === "conflict" && !abortOnConflict && tracked && anchor) {
        upsertPrState(runDir!, repo!, prNumber!, { pendingRebase: anchor });
      }
      let diffBaseSha: string | undefined;
      if (result.status === "clean" && tracked && anchor) {
        const own = anchor.ownCommits;
        if (own > 0) {
          // Every commit above the anchor must still be there after the rebase.
          const replayed = await countCommits(worktreeDir, `origin/${baseRef}..HEAD`);
          const before = await countCommits(worktreeDir, `origin/${baseRef}..${anchor.preRebaseHead}`);
          if (replayed < before || replayed < own) {
            throw new Error(
              `The rebase dropped ${before - replayed} commit(s), so the diff base for ${repo}#${prNumber} can't be placed safely. ` +
                `Save the commits above ${anchor.anchorSha} with git format-patch, then run workspace cleanup, prepare and rebase, and apply them with git am.`,
            );
          }
        }
        diffBaseSha = own > 0 ? await revParse(worktreeDir, `HEAD~${own}`) : result.headSha;
        upsertPrState(runDir!, repo!, prNumber!, {
          worktreeBaseSha: diffBaseSha,
          headSha: result.headSha,
          pendingRebase: null,
          ...refreshedNotes(runDir!, repo!, prNumber!, worktreeDir),
        });
      }
      console.log(
        JSON.stringify(
          { ...result, ...(diffBaseSha ? { diffBaseSha } : {}), ...(anchor && diffBaseSha ? { ownCommits: anchor.ownCommits } : {}) },
          null,
          2,
        ),
      );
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
      console.log(
        JSON.stringify(
          {
            cleaned: true,
            worktreeDir,
            ...(stoppedProcesses.length > 0 ? { stoppedProcesses } : {}),
            ...(survivedProcesses.length > 0 ? { survivedProcesses } : {}),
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
 * The recorded diff base and how many commits sit above it. With no recorded
 * base (a worktree `prepare` didn't track), the PR's earlier non-Renovate
 * commits are the only ones above it. A recorded base that HEAD no longer
 * contains means the branch was rewritten outside `workspace rebase` (a
 * conflict resolved by hand): placing the base then would be a guess.
 */
async function ownCommitsAboveAnchor(
  worktreeDir: string,
  state: ReturnType<typeof readPrState>,
): Promise<{ anchorSha: string; ownCommits: number; preRebaseHead: string }> {
  // A conflict resolved with `git rebase --continue`: the commits are counted
  // from before that rebase.
  if (state?.pendingRebase) return state.pendingRebase;
  const preRebaseHead = await revParse(worktreeDir, "HEAD");
  const anchorSha = state?.worktreeBaseSha ?? state?.diffScope?.baseSha;
  if (!anchorSha) return { anchorSha: preRebaseHead, ownCommits: state?.priorCommits ?? 0, preRebaseHead };
  const isAncestor = await defaultCommandRunner("git", ["merge-base", "--is-ancestor", anchorSha, "HEAD"], { cwd: worktreeDir });
  if (isAncestor.exitCode !== 0) {
    throw new Error(
      `HEAD no longer contains the recorded diff base ${anchorSha}: the branch was rebased or reset outside workspace rebase, ` +
        "so which commits are the skill's own can't be told. Resolve conflicts with workspace rebase --no-abort-on-conflict " +
        "and git rebase --continue instead. To recover now: save the commits made after Renovate's with git format-patch, " +
        "run workspace cleanup, prepare and rebase, then apply them with git am.",
    );
  }
  return { anchorSha, ownCommits: await countCommits(worktreeDir, `${anchorSha}..HEAD`), preRebaseHead };
}

async function revParse(worktreeDir: string, rev: string): Promise<string> {
  const args = ["rev-parse", "--verify", rev];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  return assertCommandOk("git", args, res).trim();
}

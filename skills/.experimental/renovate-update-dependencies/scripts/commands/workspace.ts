import { getBoolFlag, getListFlag, getNumberFlag, getStringFlag, parseArgs } from "../lib/args.ts";
import { getCacheRoot, loadConfig } from "../lib/config.ts";
import {
  cleanupWorktree,
  detectRepoFromCwd,
  inspectWorktreeDiff,
  prepareWorktree,
  pushWorktreeBranch,
  rebaseWorktreeOntoBase,
  repoRootForTarget,
} from "../lib/git.ts";
import { readPrState, readRunMeta, upsertPrState } from "../lib/state.ts";
import type { ExecutionMode } from "../lib/types.ts";
import { mostRestrictiveMode } from "./safe-merge.ts";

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
        "  prepare     --repo <o/r> --run-id <id> --pr <n> --head-ref <branch> [--remote-url <url>]",
        "  rebase      --worktree <path> --base-ref <branch> [--no-abort-on-conflict]",
        "  push        --worktree <path> --head-ref <branch> [--run-dir <dir> --repo <o/r> --pr <n>] [--force-with-lease] [--mode <mode>]",
        "              Refuses to push in plan-only/dry-run modes or when forbidden paths were touched.",
        "  cleanup     --repo <o/r> --worktree <path> [--branch <name>]",
        "  diff-scope  --worktree <path> --base-sha <sha> [--repo <o/r>] [--run-dir <dir> --pr <n>] [--forbid <glob>]",
        "              --base-sha must be an ancestor of HEAD: after `rebase`, pass the headSha it returned.",
        "              --forbid adds to the configured policy.forbid_paths; it never replaces them.",
        "              With --run-dir, --repo, and --pr, persists diffScope and edited state into state.json.",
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
      if (!repo || !runId || prNumber === undefined || !headRef) {
        throw new Error(
          "workspace prepare requires --repo, --run-id, --pr, and --head-ref",
        );
      }
      const result = await prepareWorktree(repo, {
        cacheRoot,
        runId,
        prNumber,
        headRef,
        remoteUrl: getStringFlag(flags, "remote-url"),
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case "rebase": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const baseRef = getStringFlag(flags, "base-ref");
      if (!worktreeDir || !baseRef) {
        throw new Error("workspace rebase requires --worktree and --base-ref");
      }
      const abortOnConflict = getBoolFlag(flags, "abort-on-conflict") ?? true;
      const result = await rebaseWorktreeOntoBase(worktreeDir, baseRef, {
        abortOnConflict,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    case "push": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const headRef = getStringFlag(flags, "head-ref");
      if (!worktreeDir || !headRef) {
        throw new Error("workspace push requires --worktree and --head-ref");
      }
      const repo = getStringFlag(flags, "repo");
      const prNumber = getNumberFlag(flags, "pr");
      const runDir = getStringFlag(flags, "run-dir");
      const modeFlag = getBoolFlag(flags, "plan-only")
        ? "plan-only"
        : getBoolFlag(flags, "dry-run")
          ? "dry-run"
          : (getStringFlag(flags, "mode") as ExecutionMode | undefined);

      const detected = await detectRepoFromCwd(process.cwd());
      const cfg = loadConfig({
        configPath: getStringFlag(flags, "config"),
        repo,
        repoRoot: repo ? repoRootForTarget(detected, repo) : undefined,
        cliOverrides: modeFlag ? { mode: modeFlag } : undefined,
      });

      let effectiveMode = cfg.orchestration.mode;
      if (runDir) {
        const meta = readRunMeta(runDir);
        if (!meta) {
          throw new Error(`No run.json found in run directory ${runDir}`);
        }
        effectiveMode = mostRestrictiveMode(effectiveMode, meta.mode);
      }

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

      if (runDir && repo && prNumber !== undefined) {
        const state = readPrState(runDir, repo, prNumber);
        if (state?.diffScope?.forbiddenTouches?.length) {
          throw new Error(
            `Refusing to push: forbidden path(s) modified: ${state.diffScope.forbiddenTouches.join(", ")}`,
          );
        }
      }

      const pushed = await pushWorktreeBranch(worktreeDir, headRef, {
        forceWithLease: getBoolFlag(flags, "force-with-lease") ?? false,
      });

      if (runDir && repo && prNumber !== undefined) {
        upsertPrState(runDir, repo, prNumber, {
          headSha: pushed.headSha,
          message: `Pushed ${pushed.headSha.slice(0, 7)} to ${headRef}`,
        });
      }

      console.log(JSON.stringify({ ...pushed, mode: effectiveMode }, null, 2));
      return;
    }

    case "cleanup": {
      const repo = getStringFlag(flags, "repo");
      const worktreeDir = getStringFlag(flags, "worktree");
      if (!repo || !worktreeDir) {
        throw new Error("workspace cleanup requires --repo and --worktree");
      }
      await cleanupWorktree(repo, worktreeDir, {
        cacheRoot,
        branchName: getStringFlag(flags, "branch"),
      });
      console.log(JSON.stringify({ cleaned: true, worktreeDir }, null, 2));
      return;
    }

    case "diff-scope": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const baseSha = getStringFlag(flags, "base-sha");
      if (!worktreeDir || !baseSha) {
        throw new Error("workspace diff-scope requires --worktree and --base-sha");
      }
      const repo = getStringFlag(flags, "repo");
      const runDir = getStringFlag(flags, "run-dir");
      const prNumber = getNumberFlag(flags, "pr");
      const explicitForbid = getListFlag(flags, "forbid");
      const detected = await detectRepoFromCwd(process.cwd());
      const cfg = loadConfig({
        configPath: getStringFlag(flags, "config"),
        repo,
        repoRoot: repo ? repoRootForTarget(detected, repo) : undefined,
      });
      // Extra patterns tighten the configured guard; they can never drop it.
      const forbidPaths = Array.from(
        new Set([...cfg.policy.forbid_paths, ...explicitForbid]),
      );
      const result = await inspectWorktreeDiff(worktreeDir, baseSha, {
        forbidPaths,
      });

      if (runDir && repo && prNumber !== undefined) {
        upsertPrState(runDir, repo, prNumber, {
          headSha: result.headSha,
          edited: result.hasEdits,
          diffScope: {
            baseSha,
            headSha: result.headSha,
            changedFiles: result.changedFiles,
            hasEdits: result.hasEdits,
            forbiddenTouches: result.forbiddenTouches,
            checkedAt: new Date().toISOString(),
          },
        });
      }

      console.log(JSON.stringify(result, null, 2));
      return;
    }

    default:
      throw new Error(`Unknown workspace subcommand: ${action}`);
  }
}

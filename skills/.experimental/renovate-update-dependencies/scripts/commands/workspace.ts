import { getBoolFlag, getListFlag, getNumberFlag, getStringFlag, parseArgs } from "../lib/args.ts";
import { getCacheRoot, loadConfig } from "../lib/config.ts";
import {
  cleanupWorktree,
  detectRepoFromCwd,
  inspectWorktreeDiff,
  prepareWorktree,
  rebaseWorktreeOntoBase,
  repoRootForTarget,
} from "../lib/git.ts";

export async function cliWorkspace(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  const { flags } = parseArgs(rest, {
    booleanFlags: ["abort-on-conflict", "help"],
    multiFlags: ["forbid"],
    valueFlags: [
      "repo",
      "run-id",
      "pr",
      "head-ref",
      "remote-url",
      "worktree",
      "base-ref",
      "branch",
      "base-sha",
      "config",
      "cache-root",
    ],
  });

  if (!action || action === "--help" || getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts workspace <prepare|rebase|cleanup|diff-scope> [options]",
        "",
        "Subcommands:",
        "  prepare     --repo <o/r> --run-id <id> --pr <n> --head-ref <branch> [--remote-url <url>]",
        "  rebase      --worktree <path> --base-ref <branch> [--no-abort-on-conflict]",
        "  cleanup     --repo <o/r> --worktree <path> [--branch <name>]",
        "  diff-scope  --worktree <path> --base-sha <sha> [--repo <o/r>] [--forbid <glob>]",
        "              --base-sha must be an ancestor of HEAD: after `rebase`, pass the headSha it returned.",
        "              --forbid adds to the configured policy.forbid_paths; it never replaces them.",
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
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    default:
      throw new Error(`Unknown workspace subcommand: ${action}`);
  }
}

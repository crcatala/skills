import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertCommandOk, defaultCommandRunner } from "./exec.ts";
import { prKey } from "./state.ts";
import type { CommandRunner } from "./types.ts";

export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  // Matches:
  //   git@github.com:owner/repo.git
  //   ssh://git@github.com/owner/repo.git
  //   https://github.com/owner/repo.git
  //   https://github.com/owner/repo
  const match = trimmed.match(
    /(?:github\.com[:/])([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/,
  );
  if (!match) return null;
  return `${match[1]}/${match[2]}`;
}

export async function detectRepoFromCwd(
  cwd: string,
  runner: CommandRunner = defaultCommandRunner,
): Promise<{ repo: string; repoRoot: string } | null> {
  const rootRes = await runner(
    "git",
    ["rev-parse", "--show-toplevel"],
    { cwd },
  );
  if (rootRes.exitCode !== 0) return null;
  const repoRoot = rootRes.stdout.trim();
  if (!repoRoot) return null;

  const remoteRes = await runner(
    "git",
    ["remote", "get-url", "origin"],
    { cwd: repoRoot },
  );
  if (remoteRes.exitCode !== 0) return null;
  const repo = parseGitHubRepoSlug(remoteRes.stdout);
  if (!repo) return null;

  return { repo, repoRoot };
}

export function mirrorPath(cacheRoot: string, repo: string): string {
  const [owner, name] = repo.split("/");
  if (!owner || !name) {
    throw new Error(`Invalid repository slug (expected owner/repo): "${repo}"`);
  }
  return join(cacheRoot, "repos", owner, `${name}.git`);
}

export function worktreePathForPr(
  cacheRoot: string,
  runId: string,
  repo: string,
  prNumber: number,
): string {
  return join(cacheRoot, "worktrees", runId, prKey(repo, prNumber));
}

export async function ensureMirror(
  repo: string,
  options: {
    cacheRoot: string;
    remoteUrl?: string;
    runner?: CommandRunner;
  },
): Promise<{ mirrorDir: string; created: boolean }> {
  const runner = options.runner ?? defaultCommandRunner;
  const mirrorDir = mirrorPath(options.cacheRoot, repo);
  const url = options.remoteUrl ?? `https://github.com/${repo}.git`;

  if (!existsSync(mirrorDir)) {
    mkdirSync(dirname(mirrorDir), { recursive: true });
    // Bare repo with standard origin fetch refspec so origin/<branch> refs stay predictable.
    const res = await runner("git", ["clone", "--bare", url, mirrorDir]);
    assertCommandOk("git", ["clone", "--bare", url, mirrorDir], res);
    // Ensure origin remote fetches heads cleanly into refs/remotes/origin/*.
    const cfgRes = await runner(
      "git",
      [
        "--git-dir",
        mirrorDir,
        "config",
        "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/origin/*",
      ],
    );
    assertCommandOk("git", ["config", "remote.origin.fetch"], cfgRes);
    const fetchRes = await runner(
      "git",
      ["--git-dir", mirrorDir, "fetch", "--prune", "origin"],
    );
    assertCommandOk("git", ["fetch", "--prune", "origin"], fetchRes);
    return { mirrorDir, created: true };
  }

  const fetchRes = await runner(
    "git",
    ["--git-dir", mirrorDir, "fetch", "--prune", "origin"],
  );
  assertCommandOk("git", ["fetch", "--prune", "origin"], fetchRes);
  return { mirrorDir, created: false };
}

export async function prepareWorktree(
  repo: string,
  options: {
    cacheRoot: string;
    runId: string;
    prNumber: number;
    headRef: string;
    remoteUrl?: string;
    runner?: CommandRunner;
  },
): Promise<{
  mirrorDir: string;
  worktreeDir: string;
  branchName: string;
  headSha: string;
}> {
  const runner = options.runner ?? defaultCommandRunner;
  const { mirrorDir } = await ensureMirror(repo, {
    cacheRoot: options.cacheRoot,
    remoteUrl: options.remoteUrl,
    runner,
  });

  const worktreeDir = worktreePathForPr(
    options.cacheRoot,
    options.runId,
    repo,
    options.prNumber,
  );
  const branchName = `renovate-work/${options.runId}/pr-${options.prNumber}`;

  if (existsSync(worktreeDir)) {
    await runner("git", [
      "--git-dir",
      mirrorDir,
      "worktree",
      "remove",
      "--force",
      worktreeDir,
    ]);
    rmSync(worktreeDir, { recursive: true, force: true });
  }
  await runner("git", ["--git-dir", mirrorDir, "worktree", "prune"]);
  await runner("git", [
    "--git-dir",
    mirrorDir,
    "branch",
    "-D",
    branchName,
  ]);

  mkdirSync(dirname(worktreeDir), { recursive: true });
  const targetRef = `refs/remotes/origin/${options.headRef}`;
  const addRes = await runner("git", [
    "--git-dir",
    mirrorDir,
    "worktree",
    "add",
    "-B",
    branchName,
    worktreeDir,
    targetRef,
  ]);
  assertCommandOk("git", ["worktree", "add"], addRes);

  const shaRes = await runner("git", ["rev-parse", "HEAD"], {
    cwd: worktreeDir,
  });
  const headSha = assertCommandOk("git", ["rev-parse", "HEAD"], shaRes).trim();

  return { mirrorDir, worktreeDir, branchName, headSha };
}

export async function rebaseWorktreeOntoBase(
  worktreeDir: string,
  baseRef: string,
  options: {
    abortOnConflict?: boolean;
    runner?: CommandRunner;
  } = {},
): Promise<{
  status: "clean" | "conflict";
  headSha: string;
  conflictFiles: string[];
}> {
  const runner = options.runner ?? defaultCommandRunner;
  const fetchRes = await runner("git", ["fetch", "origin", baseRef], {
    cwd: worktreeDir,
  });
  assertCommandOk("git", ["fetch", "origin", baseRef], fetchRes);

  const rebaseRes = await runner("git", ["rebase", `origin/${baseRef}`], {
    cwd: worktreeDir,
  });
  if (rebaseRes.exitCode === 0) {
    const shaRes = await runner("git", ["rev-parse", "HEAD"], {
      cwd: worktreeDir,
    });
    return {
      status: "clean",
      headSha: assertCommandOk("git", ["rev-parse", "HEAD"], shaRes).trim(),
      conflictFiles: [],
    };
  }

  const conflictRes = await runner(
    "git",
    ["diff", "--name-only", "--diff-filter=U"],
    { cwd: worktreeDir },
  );
  const conflictFiles = conflictRes.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (options.abortOnConflict !== false) {
    await runner("git", ["rebase", "--abort"], { cwd: worktreeDir });
  }

  const shaRes = await runner("git", ["rev-parse", "HEAD"], {
    cwd: worktreeDir,
  });
  return {
    status: "conflict",
    headSha: shaRes.stdout.trim(),
    conflictFiles,
  };
}

export async function cleanupWorktree(
  repo: string,
  worktreeDir: string,
  options: {
    cacheRoot: string;
    branchName?: string;
    runner?: CommandRunner;
  },
): Promise<void> {
  const runner = options.runner ?? defaultCommandRunner;
  const mirrorDir = mirrorPath(options.cacheRoot, repo);
  if (existsSync(mirrorDir)) {
    await runner("git", [
      "--git-dir",
      mirrorDir,
      "worktree",
      "remove",
      "--force",
      worktreeDir,
    ]);
    await runner("git", ["--git-dir", mirrorDir, "worktree", "prune"]);
    if (options.branchName) {
      await runner("git", [
        "--git-dir",
        mirrorDir,
        "branch",
        "-D",
        options.branchName,
      ]);
    }
  }
  if (existsSync(worktreeDir)) {
    rmSync(worktreeDir, { recursive: true, force: true });
  }
}

export function matchGlob(pattern: string, filePath: string): boolean {
  // Convert glob (`**`, `*`, `?`) to a safe anchored regex.
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`).test(filePath);
}

export async function inspectWorktreeDiff(
  worktreeDir: string,
  originalSha: string,
  options: {
    forbidPaths?: string[];
    runner?: CommandRunner;
  } = {},
): Promise<{
  changedFiles: string[];
  hasEdits: boolean;
  forbiddenTouches: string[];
}> {
  const runner = options.runner ?? defaultCommandRunner;
  const diffRes = await runner(
    "git",
    ["diff", "--name-only", `${originalSha}..HEAD`],
    { cwd: worktreeDir },
  );
  const committed = assertCommandOk("git", ["diff", "--name-only"], diffRes)
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

  const unstagedRes = await runner("git", ["status", "--porcelain", "-uall"], {
    cwd: worktreeDir,
  });
  const uncommitted = assertCommandOk("git", ["status", "--porcelain"], unstagedRes)
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean);

  const changedFiles = Array.from(new Set([...committed, ...uncommitted])).sort();
  const forbidPatterns = options.forbidPaths ?? [];
  const forbiddenTouches = changedFiles.filter((file) =>
    forbidPatterns.some((pat) => matchGlob(pat, file)),
  );

  return {
    changedFiles,
    hasEdits: changedFiles.length > 0,
    forbiddenTouches,
  };
}

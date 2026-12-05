import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { assertCommandOk, defaultCommandRunner } from "./exec.ts";
import { type FoundProcess, stopProcessesUnder } from "./processes.ts";
import { buildGitNetworkConfig } from "./security.ts";
import { prKey, withFileLockAsync } from "./state.ts";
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

/**
 * Returns the repo root whose repo-local config applies to `targetRepo`: the
 * detected cwd repository only when it is the same repository, otherwise none.
 */
export function repoRootForTarget(
  detected: { repo: string; repoRoot: string } | null | undefined,
  targetRepo: string | undefined,
): string | undefined {
  if (!detected) return undefined;
  if (targetRepo && targetRepo.toLowerCase() !== detected.repo.toLowerCase()) {
    return undefined;
  }
  return detected.repoRoot;
}

const SLUG_PART = /^[A-Za-z0-9_.-]+$/;

/** Validates an `owner/repo` slug so it is safe to join into cache paths. */
export function assertRepoSlug(repo: string): [string, string] {
  const parts = repo.split("/");
  const [owner, name] = parts;
  const ok =
    parts.length === 2 &&
    [owner, name].every(
      (part) => SLUG_PART.test(part) && part !== "." && part !== "..",
    );
  if (!ok) {
    throw new Error(`Invalid repository slug (expected owner/repo): "${repo}"`);
  }
  return [owner, name];
}

/** Validates a run id so it is safe to join into cache paths. */
export function assertRunId(runId: string): string {
  if (!SLUG_PART.test(runId) || runId === "." || runId === "..") {
    throw new Error(`Invalid run id: "${runId}"`);
  }
  return runId;
}

export function mirrorPath(cacheRoot: string, repo: string): string {
  const [owner, name] = assertRepoSlug(repo);
  return join(cacheRoot, "repos", owner, `${name}.git`);
}

export function worktreesRoot(cacheRoot: string): string {
  return join(cacheRoot, "worktrees");
}

export function worktreePathForPr(
  cacheRoot: string,
  runId: string,
  repo: string,
  prNumber: number,
): string {
  assertRepoSlug(repo);
  return join(worktreesRoot(cacheRoot), assertRunId(runId), prKey(repo, prNumber));
}

/** True when `target` resolves strictly inside `root`. */
export function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Sessions on one machine share a repo's bare mirror. Clone, fetch and
 * worktree add/remove on it run under this lock, so two runs (or two repos'
 * Workers racing on one mirror) never hit git's ref locks mid-fetch.
 */
const MIRROR_LOCK = { timeoutMs: 15 * 60_000, staleMs: 15 * 60_000, expireLiveHolder: false };

/** Symlink-free path, so every caller names the same lock file. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

export function withMirrorLock<T>(mirrorDir: string, fn: () => Promise<T>): Promise<T> {
  return withFileLockAsync(`${canonicalPath(mirrorDir)}.lock`, fn, MIRROR_LOCK);
}

export async function ensureMirror(
  repo: string,
  options: {
    cacheRoot: string;
    remoteUrl?: string;
    runner?: CommandRunner;
  },
): Promise<{ mirrorDir: string; created: boolean }> {
  return withMirrorLock(mirrorPath(options.cacheRoot, repo), () => ensureMirrorUnlocked(repo, options));
}

async function ensureMirrorUnlocked(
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
  const net = buildGitNetworkConfig(url);

  if (!existsSync(mirrorDir)) {
    mkdirSync(dirname(mirrorDir), { recursive: true });
    // Bare repo with standard origin fetch refspec so origin/<branch> refs stay predictable.
    const cloneArgs = [...net.argsPrefix, "clone", "--bare", url, mirrorDir];
    const res = await runner("git", cloneArgs, { env: net.env });
    assertCommandOk("git", cloneArgs, res);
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
    const fetchArgs = [...net.argsPrefix, "--git-dir", mirrorDir, "fetch", "--prune", "origin"];
    const fetchRes = await runner("git", fetchArgs, { env: net.env });
    assertCommandOk("git", ["fetch", "--prune", "origin"], fetchRes);
    return { mirrorDir, created: true };
  }

  const fetchArgs = [...net.argsPrefix, "--git-dir", mirrorDir, "fetch", "--prune", "origin"];
  const fetchRes = await runner("git", fetchArgs, { env: net.env });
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
  return withMirrorLock(mirrorPath(options.cacheRoot, repo), () => prepareWorktreeUnlocked(repo, options));
}

async function prepareWorktreeUnlocked(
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
  const { mirrorDir } = await ensureMirrorUnlocked(repo, {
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

async function getOriginUrl(
  worktreeDir: string,
  runner: CommandRunner,
): Promise<string | undefined> {
  const res = await runner("git", ["remote", "get-url", "origin"], {
    cwd: worktreeDir,
  });
  return res.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : undefined;
}

/**
 * Fetches branches from the worktree's origin into `origin/<ref>`, with the
 * same credential and prompt settings as the mirror (the worktree's own remote
 * has no credentials). The worktree shares the mirror's refs, so the fetch
 * takes the mirror lock.
 */
export async function fetchOriginRefs(
  worktreeDir: string,
  refs: string[],
  runner: CommandRunner = defaultCommandRunner,
): Promise<void> {
  const originUrl = await getOriginUrl(worktreeDir, runner);
  const net = buildGitNetworkConfig(originUrl);
  const fetchArgs = [...net.argsPrefix, "fetch", "origin", ...refs];
  const commonRes = await runner("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: worktreeDir,
  });
  const commonDir = commonRes.exitCode === 0 ? commonRes.stdout.trim() : "";
  const fetch = () => runner("git", fetchArgs, { cwd: worktreeDir, env: net.env });
  const fetchRes = commonDir ? await withMirrorLock(commonDir, fetch) : await fetch();
  assertCommandOk("git", ["fetch", "origin", ...refs], fetchRes);
}

/**
 * Moves the worktree's branch to `onto` and cherry-picks `commits` (oldest
 * first) on top, with user hooks off so they can't rewrite the commits. On a
 * conflict nothing changes: the cherry-pick is aborted and the branch is put
 * back where it was.
 */
export async function replayCommitsOnto(
  worktreeDir: string,
  onto: string,
  commits: string[],
  runner: CommandRunner = defaultCommandRunner,
): Promise<{ status: "clean"; headSha: string } | { status: "conflict"; conflictFiles: string[]; headSha: string }> {
  const git = (args: string[]) => runner("git", args, { cwd: worktreeDir });
  const before = assertCommandOk("git", ["rev-parse", "HEAD"], await git(["rev-parse", "HEAD"])).trim();
  const branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
  const move = branch ? ["checkout", "-q", "-B", branch, onto] : ["checkout", "-q", "--detach", onto];
  assertCommandOk("git", move, await git(move));
  if (commits.length > 0) {
    const nullHooksPath = process.platform === "win32" ? "NUL" : "/dev/null";
    const pickWith = (emptyFlag: string) =>
      git(["-c", `core.hooksPath=${nullHooksPath}`, "cherry-pick", "--allow-empty", emptyFlag, ...commits]);
    // A commit the new head already has (Renovate kept it, or it was pushed)
    // becomes empty: drop it rather than stop as if it conflicted. Git before
    // 2.45 has no --empty (usage error 129): keep it as an empty commit instead.
    let pick = await pickWith("--empty=drop");
    if (pick.exitCode === 129) pick = await pickWith("--keep-redundant-commits");
    if (pick.exitCode !== 0) {
      const conflicts = await git(["diff", "--name-only", "--diff-filter=U"]);
      await git(["cherry-pick", "--abort"]);
      const back = branch ? ["checkout", "-q", "-B", branch, before] : ["checkout", "-q", "--detach", before];
      assertCommandOk("git", back, await git(back));
      return {
        status: "conflict",
        headSha: before,
        conflictFiles: conflicts.stdout.split("\n").map((l) => l.trim()).filter(Boolean),
      };
    }
  }
  const head = assertCommandOk("git", ["rev-parse", "HEAD"], await git(["rev-parse", "HEAD"])).trim();
  return { status: "clean", headSha: head };
}

export async function rebaseWorktreeOntoBase(
  worktreeDir: string,
  baseRef: string,
  options: {
    abortOnConflict?: boolean;
    runner?: CommandRunner;
  } = {},
): Promise<{
  status: "clean" | "conflict" | "error";
  headSha: string;
  conflictFiles: string[];
  error?: string;
}> {
  const runner = options.runner ?? defaultCommandRunner;
  await fetchOriginRefs(worktreeDir, [baseRef], runner);

  // Disable user git hooks during rebase so hooks like prepare-commit-msg or
  // commit-msg cannot rewrite Renovate's replayed commits (e.g. appending
  // Co-authored-by trailers or invoking formatters).
  const nullHooksPath = process.platform === "win32" ? "NUL" : "/dev/null";
  const rebaseRes = await runner(
    "git",
    ["-c", `core.hooksPath=${nullHooksPath}`, "rebase", `origin/${baseRef}`],
    { cwd: worktreeDir },
  );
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

  // A rebase can fail without conflicts (no committer identity, dirty tree,
  // hooks). Report that as an error rather than sending a worker to resolve
  // conflicts that do not exist.
  const isConflict = conflictFiles.length > 0;
  if (!isConflict || options.abortOnConflict !== false) {
    await runner("git", ["rebase", "--abort"], { cwd: worktreeDir });
  }

  const shaRes = await runner("git", ["rev-parse", "HEAD"], {
    cwd: worktreeDir,
  });
  if (!isConflict) {
    return {
      status: "error",
      headSha: shaRes.stdout.trim(),
      conflictFiles: [],
      error: (rebaseRes.stderr || rebaseRes.stdout || `exit ${rebaseRes.exitCode}`).trim(),
    };
  }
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
    /** Injected in tests; defaults to stopping real processes. */
    stopProcesses?: (roots: string[]) => Promise<{ stopped: FoundProcess[]; survived: FoundProcess[] }>;
  },
): Promise<{ stoppedProcesses: FoundProcess[]; survivedProcesses: FoundProcess[] }> {
  const runner = options.runner ?? defaultCommandRunner;
  const mirrorDir = mirrorPath(options.cacheRoot, repo);
  // Only ever delete ephemeral worktrees under <cacheRoot>/worktrees: a wrong
  // path from a caller must never remove a user's checkout.
  const root = worktreesRoot(options.cacheRoot);
  if (!isStrictlyInside(root, worktreeDir)) {
    throw new Error(
      `Refusing to clean up ${worktreeDir}: not inside the worktree cache ${root}`,
    );
  }
  // A dev server or browser still running in the worktree (or its baseline
  // copy) would outlive the folder as an orphan: stop it first.
  const baselineDir = baselinePathForWorktree(worktreeDir);
  const { stopped, survived } = await (options.stopProcesses ?? stopProcessesUnder)([worktreeDir, baselineDir]);
  if (existsSync(baselineDir)) {
    rmSync(baselineDir, { recursive: true, force: true });
  }
  if (existsSync(mirrorDir)) {
    await withMirrorLock(mirrorDir, () => removeWorktreeUnlocked(mirrorDir, worktreeDir, options.branchName, runner));
  }
  if (existsSync(worktreeDir)) {
    rmSync(worktreeDir, { recursive: true, force: true });
  }
  return { stoppedProcesses: stopped, survivedProcesses: survived };
}

/**
 * Where a Worker puts a copy of the target branch to compare against (a
 * baseline build, screenshots of the old behaviour): next to its worktree, so
 * cleanup and the end-of-run sweep find whatever runs there.
 */
export function baselinePathForWorktree(worktreeDir: string): string {
  return `${resolve(worktreeDir)}.baseline`;
}

async function removeWorktreeUnlocked(
  mirrorDir: string,
  worktreeDir: string,
  branchName: string | undefined,
  runner: CommandRunner,
): Promise<void> {
  await runner("git", ["--git-dir", mirrorDir, "worktree", "remove", "--force", worktreeDir]);
  await runner("git", ["--git-dir", mirrorDir, "worktree", "prune"]);
  if (branchName) {
    await runner("git", ["--git-dir", mirrorDir, "branch", "-D", branchName]);
  }
}

export function matchGlob(pattern: string, filePath: string): boolean {
  // Convert glob (`**`, `*`, `?`) to a safe anchored regex. `**/` matches zero
  // or more directories, so `**/x` also matches a root-level `x`.
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0001")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0001/g, "(?:.*/)?")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`).test(filePath);
}

/** Parses `git diff --name-status -z` output; renames and copies yield both paths. */
export function parseNameStatusZ(output: string): string[] {
  const tokens = output.split("\0").filter((t) => t.length > 0);
  const files: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i];
    i += 1;
    if (status.startsWith("R") || status.startsWith("C")) {
      files.push(tokens[i], tokens[i + 1]);
      i += 2;
    } else {
      files.push(tokens[i]);
      i += 1;
    }
  }
  return files.filter((f): f is string => typeof f === "string" && f.length > 0);
}

/** Parses `git status --porcelain -z` output; renames and copies yield both paths. */
export function parsePorcelainZ(output: string): string[] {
  const tokens = output.split("\0").filter((t) => t.length > 0);
  const files: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const entry = tokens[i];
    i += 1;
    const xy = entry.slice(0, 2);
    files.push(entry.slice(3));
    if (xy.includes("R") || xy.includes("C")) {
      if (tokens[i]) files.push(tokens[i]);
      i += 1;
    }
  }
  return files.filter((f) => f.length > 0);
}

export async function inspectWorktreeDiff(
  worktreeDir: string,
  originalSha: string,
  options: {
    forbidPaths?: string[];
    runner?: CommandRunner;
  } = {},
): Promise<{
  headSha: string;
  changedFiles: string[];
  hasEdits: boolean;
  forbiddenTouches: string[];
}> {
  const runner = options.runner ?? defaultCommandRunner;

  // The base must be an ancestor of HEAD. After `workspace rebase`, the
  // pre-rebase Renovate SHA is not, and diffing against it would report
  // everything that landed on the default branch as agent edits.
  const ancestorRes = await runner(
    "git",
    ["merge-base", "--is-ancestor", originalSha, "HEAD"],
    { cwd: worktreeDir },
  );
  if (ancestorRes.exitCode !== 0) {
    throw new Error(
      `--base-sha ${originalSha} is not an ancestor of HEAD in ${worktreeDir}. ` +
        "After `workspace rebase`, pass the headSha it returned.",
    );
  }

  const diffArgs = ["diff", "--name-status", "-z", "-M", `${originalSha}..HEAD`];
  const diffRes = await runner("git", diffArgs, { cwd: worktreeDir });
  const committed = parseNameStatusZ(assertCommandOk("git", diffArgs, diffRes));

  const statusArgs = ["status", "--porcelain", "-z", "-uall"];
  const statusRes = await runner("git", statusArgs, { cwd: worktreeDir });
  const uncommitted = parsePorcelainZ(assertCommandOk("git", statusArgs, statusRes));

  const changedFiles = Array.from(new Set([...committed, ...uncommitted])).sort();
  const forbidPatterns = options.forbidPaths ?? [];
  const forbiddenTouches = changedFiles.filter((file) =>
    forbidPatterns.some((pat) => matchGlob(pat, file)),
  );

  const headRes = await runner("git", ["rev-parse", "HEAD"], { cwd: worktreeDir });
  const headSha = assertCommandOk("git", ["rev-parse", "HEAD"], headRes).trim();

  return {
    headSha,
    changedFiles,
    hasEdits: changedFiles.length > 0,
    forbiddenTouches,
  };
}

export async function pushWorktreeBranch(
  worktreeDir: string,
  headRef: string,
  options: {
    forceWithLease?: boolean;
    /**
     * The branch head this push may replace (the head the run prepared from or
     * last pushed). With `forceWithLease` it is the explicit lease, so a fetch
     * that moved `origin/<headRef>` since (a failed `workspace refresh`) can't
     * let the push overwrite commits the run never saw.
     */
    expectedRemoteSha?: string;
    runner?: CommandRunner;
  } = {},
): Promise<{ headSha: string; headRef: string; pushed: true; replacedSha?: string }> {
  const runner = options.runner ?? defaultCommandRunner;
  const originUrl = await getOriginUrl(worktreeDir, runner);
  const net = buildGitNetworkConfig(originUrl);

  const headRes = await runner("git", ["rev-parse", "HEAD"], { cwd: worktreeDir });
  const headSha = assertCommandOk("git", ["rev-parse", "HEAD"], headRes).trim();
  // The lease names the head GitHub may keep reporting for a few seconds after
  // the push (ci-wait waits through that). Without an expected head, it is the
  // remote-tracking ref, as for a bare --force-with-lease.
  let lease = options.expectedRemoteSha ?? "";
  if (!lease) {
    const leaseRes = await runner("git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${headRef}`], {
      cwd: worktreeDir,
    });
    lease = leaseRes.exitCode === 0 ? leaseRes.stdout.trim() : "";
  }
  const replacedSha = /^[0-9a-f]{40}$/i.test(lease) && lease !== headSha ? lease : undefined;
  const leaseFlag =
    options.expectedRemoteSha && /^[0-9a-f]{40}$/i.test(options.expectedRemoteSha)
      ? `--force-with-lease=refs/heads/${headRef}:${options.expectedRemoteSha}`
      : "--force-with-lease";

  const pushArgs = [
    ...net.argsPrefix,
    "push",
    ...(options.forceWithLease ? [leaseFlag] : []),
    "origin",
    `HEAD:refs/heads/${headRef}`,
  ];
  const pushRes = await runner("git", pushArgs, {
    cwd: worktreeDir,
    env: net.env,
  });
  assertCommandOk("git", ["push", "origin", `HEAD:refs/heads/${headRef}`], pushRes);

  return { headSha, headRef, pushed: true, ...(replacedSha ? { replacedSha } : {}) };
}

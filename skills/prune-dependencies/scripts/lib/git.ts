import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { assertCommandOk, defaultCommandRunner } from "./exec.ts";
import { type FoundProcess, stopProcessesUnder } from "./processes.ts";
import { buildGitNetworkConfig, detectLifecycleScriptAdditions } from "./security.ts";
import { candidateKey, candidateSlug, repoKey, withFileLockAsync } from "./state.ts";
import type { CommandRunner, DiffScopeRecord } from "./types.ts";

export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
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
  const rootRes = await runner("git", ["rev-parse", "--show-toplevel"], { cwd });
  if (rootRes.exitCode !== 0) return null;
  const repoRoot = rootRes.stdout.trim();
  if (!repoRoot) return null;

  const remoteRes = await runner("git", ["remote", "get-url", "origin"], { cwd: repoRoot });
  if (remoteRes.exitCode !== 0) return null;
  const repo = parseGitHubRepoSlug(remoteRes.stdout);
  if (!repo) return null;
  return { repo, repoRoot };
}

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

export function assertRepoSlug(repo: string): [string, string] {
  const parts = repo.split("/");
  const [owner, name] = parts;
  const ok =
    parts.length === 2 &&
    [owner, name].every((part) => SLUG_PART.test(part) && part !== "." && part !== "..");
  if (!ok) {
    throw new Error(`Invalid repository slug (expected owner/repo): "${repo}"`);
  }
  return [owner, name];
}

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

export function auditWorktreePath(cacheRoot: string, runId: string, repo: string): string {
  assertRepoSlug(repo);
  return join(worktreesRoot(cacheRoot), assertRunId(runId), `audit-${repoKey(repo)}`);
}

export function candidateWorktreePath(
  cacheRoot: string,
  runId: string,
  repo: string,
  slug: string,
): string {
  assertRepoSlug(repo);
  return join(worktreesRoot(cacheRoot), assertRunId(runId), candidateKey(repo, slug));
}

export function verifyWorktreePath(
  cacheRoot: string,
  runId: string,
  repo: string,
  slug: string,
): string {
  assertRepoSlug(repo);
  return join(worktreesRoot(cacheRoot), assertRunId(runId), `verify-${candidateKey(repo, slug)}`);
}

export function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

const MIRROR_LOCK = { timeoutMs: 15 * 60_000, staleMs: 15 * 60_000, expireLiveHolder: false };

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

async function resolveDefaultBranch(
  mirrorDir: string,
  runner: CommandRunner,
  explicit?: string,
): Promise<string> {
  if (explicit) return explicit;
  const verifyRemote = async (branch: string): Promise<boolean> => {
    const res = await runner("git", [
      "--git-dir",
      mirrorDir,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${branch}`,
    ]);
    return res.exitCode === 0;
  };
  const sym = await runner("git", [
    "--git-dir",
    mirrorDir,
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (sym.exitCode === 0 && sym.stdout.trim()) {
    const candidate = sym.stdout.trim().replace(/^origin\//, "");
    if (await verifyRemote(candidate)) return candidate;
  }
  const head = await runner("git", ["--git-dir", mirrorDir, "symbolic-ref", "--short", "HEAD"]);
  if (head.exitCode === 0 && head.stdout.trim()) {
    const candidate = head.stdout.trim();
    if (await verifyRemote(candidate)) return candidate;
  }
  for (const fallback of ["main", "master"]) {
    if (await verifyRemote(fallback)) return fallback;
  }
  throw new Error(`Could not determine default branch for mirror ${mirrorDir}`);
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
    // Initialize bare mirror without copying remote branches into refs/heads/*
    // (which `fetch --prune` would never delete), then fetch full history into
    // refs/remotes/origin/* so `git log -S` works and local refs stay clean.
    assertCommandOk("git", ["init", "--bare", mirrorDir], await runner("git", ["init", "--bare", mirrorDir]));
    assertCommandOk(
      "git",
      ["remote", "add", "origin"],
      await runner("git", ["--git-dir", mirrorDir, "remote", "add", "origin", url]),
    );
    assertCommandOk(
      "git",
      ["config", "remote.origin.fetch"],
      await runner("git", [
        "--git-dir",
        mirrorDir,
        "config",
        "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/origin/*",
      ]),
    );
    const fetchArgs = [...net.argsPrefix, "--git-dir", mirrorDir, "fetch", "--prune", "origin"];
    assertCommandOk("git", fetchArgs, await runner("git", fetchArgs, { env: net.env }));
    // Best-effort refresh of refs/remotes/origin/HEAD for default-branch detection.
    await runner("git", [...net.argsPrefix, "--git-dir", mirrorDir, "remote", "set-head", "origin", "-a"], {
      env: net.env,
    });
    return { mirrorDir, created: true };
  }

  const fetchArgs = [...net.argsPrefix, "--git-dir", mirrorDir, "fetch", "--prune", "origin"];
  assertCommandOk("git", fetchArgs, await runner("git", fetchArgs, { env: net.env }));
  // Keep origin/HEAD fresh when a repository renames its default branch.
  await runner("git", [...net.argsPrefix, "--git-dir", mirrorDir, "remote", "set-head", "origin", "-a"], {
    env: net.env,
  });
  return { mirrorDir, created: false };
}

export async function ensureMirror(
  repo: string,
  options: { cacheRoot: string; remoteUrl?: string; runner?: CommandRunner },
): Promise<{ mirrorDir: string; created: boolean }> {
  return withMirrorLock(mirrorPath(options.cacheRoot, repo), () =>
    ensureMirrorUnlocked(repo, options),
  );
}

/** Prepares a detached full-history audit worktree at `origin/<defaultBranch>`. */
export async function prepareAuditWorktree(
  repo: string,
  options: {
    cacheRoot: string;
    runId: string;
    baseRef?: string;
    remoteUrl?: string;
    runner?: CommandRunner;
  },
): Promise<{
  mirrorDir: string;
  worktreeDir: string;
  defaultBranch: string;
  headSha: string;
}> {
  return withMirrorLock(mirrorPath(options.cacheRoot, repo), async () => {
    const runner = options.runner ?? defaultCommandRunner;
    const { mirrorDir } = await ensureMirrorUnlocked(repo, options);
    const defaultBranch = await resolveDefaultBranch(mirrorDir, runner, options.baseRef);
    const worktreeDir = auditWorktreePath(options.cacheRoot, options.runId, repo);

    if (existsSync(worktreeDir)) {
      await runner("git", ["--git-dir", mirrorDir, "worktree", "remove", "--force", worktreeDir]);
      rmSync(worktreeDir, { recursive: true, force: true });
    }
    mkdirSync(dirname(worktreeDir), { recursive: true });
    const addArgs = [
      "--git-dir",
      mirrorDir,
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      `refs/remotes/origin/${defaultBranch}`,
    ];
    assertCommandOk("git", addArgs, await runner("git", addArgs));
    const headSha = assertCommandOk(
      "git",
      ["rev-parse", "HEAD"],
      await runner("git", ["rev-parse", "HEAD"], { cwd: worktreeDir }),
    ).trim();
    return { mirrorDir, worktreeDir, defaultBranch, headSha };
  });
}

/**
 * Prepares a worker worktree on branch `prune-deps/<slug>` off `origin/<defaultBranch>`.
 * Detects pre-existing remote or local branches instead of silently overwriting them
 * unless `allowExistingBranch` is explicitly passed.
 */
export async function prepareCandidateWorktree(
  repo: string,
  options: {
    cacheRoot: string;
    runId: string;
    slug: string;
    baseRef?: string;
    branchName?: string;
    allowExistingBranch?: boolean;
    remoteUrl?: string;
    runner?: CommandRunner;
  },
): Promise<
  | {
      status: "ready";
      mirrorDir: string;
      worktreeDir: string;
      branchName: string;
      defaultBranch: string;
      baseSha: string;
    }
  | {
      status: "branch-exists";
      branchName: string;
      existsRemote: boolean;
      existsLocal: boolean;
    }
> {
  return withMirrorLock(mirrorPath(options.cacheRoot, repo), async () => {
    const runner = options.runner ?? defaultCommandRunner;
    const { mirrorDir } = await ensureMirrorUnlocked(repo, options);
    const defaultBranch = await resolveDefaultBranch(mirrorDir, runner, options.baseRef);
    const normSlug = candidateSlug(options.slug);
    const branchName = options.branchName ?? `prune-deps/${normSlug}`;
    if (!branchName.startsWith("prune-deps/") || branchName.length <= "prune-deps/".length) {
      throw new Error(`Candidate branch must start with "prune-deps/" (got "${branchName}")`);
    }

    const remoteRef = await runner("git", [
      "--git-dir",
      mirrorDir,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/remotes/origin/${branchName}`,
    ]);
    const localRef = await runner("git", [
      "--git-dir",
      mirrorDir,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branchName}`,
    ]);
    const existsRemote = remoteRef.exitCode === 0;
    const existsLocal = localRef.exitCode === 0;

    if ((existsRemote || existsLocal) && !options.allowExistingBranch) {
      return {
        status: "branch-exists",
        branchName,
        existsRemote,
        existsLocal,
      };
    }

    const worktreeDir = candidateWorktreePath(options.cacheRoot, options.runId, repo, normSlug);
    if (existsSync(worktreeDir)) {
      await runner("git", ["--git-dir", mirrorDir, "worktree", "remove", "--force", worktreeDir]);
      rmSync(worktreeDir, { recursive: true, force: true });
    }
    mkdirSync(dirname(worktreeDir), { recursive: true });

    const startRef = `refs/remotes/origin/${defaultBranch}`;
    const addArgs = [
      "--git-dir",
      mirrorDir,
      "worktree",
      "add",
      "-B",
      branchName,
      worktreeDir,
      startRef,
    ];
    assertCommandOk("git", addArgs, await runner("git", addArgs));
    const baseSha = assertCommandOk(
      "git",
      ["rev-parse", "HEAD"],
      await runner("git", ["rev-parse", "HEAD"], { cwd: worktreeDir }),
    ).trim();
    return {
      status: "ready",
      mirrorDir,
      worktreeDir,
      branchName,
      defaultBranch,
      baseSha,
    };
  });
}

/** Prepares a separate detached worktree at `headSha` for the Blind Verifier. */
export async function prepareVerifyWorktree(
  repo: string,
  options: {
    cacheRoot: string;
    runId: string;
    slug: string;
    headSha: string;
    runner?: CommandRunner;
  },
): Promise<{ mirrorDir: string; worktreeDir: string; headSha: string }> {
  return withMirrorLock(mirrorPath(options.cacheRoot, repo), async () => {
    const runner = options.runner ?? defaultCommandRunner;
    const mirrorDir = mirrorPath(options.cacheRoot, repo);
    if (!existsSync(mirrorDir)) {
      throw new Error(`Mirror not found for ${repo} at ${mirrorDir}`);
    }
    const worktreeDir = verifyWorktreePath(options.cacheRoot, options.runId, repo, options.slug);
    if (existsSync(worktreeDir)) {
      await runner("git", ["--git-dir", mirrorDir, "worktree", "remove", "--force", worktreeDir]);
      rmSync(worktreeDir, { recursive: true, force: true });
    }
    mkdirSync(dirname(worktreeDir), { recursive: true });
    const addArgs = [
      "--git-dir",
      mirrorDir,
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      options.headSha,
    ];
    assertCommandOk("git", addArgs, await runner("git", addArgs));
    const actualSha = assertCommandOk(
      "git",
      ["rev-parse", "HEAD"],
      await runner("git", ["rev-parse", "HEAD"], { cwd: worktreeDir }),
    ).trim();
    return { mirrorDir, worktreeDir, headSha: actualSha };
  });
}

/** Converts a simple glob (`*`, `**`, `?`) to a RegExp for `policy.forbid_paths`. */
export function globToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

export function matchForbiddenPaths(files: string[], patterns: string[]): string[] {
  const regexes = patterns.map(globToRegExp);
  return files.filter((f) => regexes.some((re) => re.test(f)));
}

export async function inspectDiffScope(options: {
  worktreeDir: string;
  baseSha: string;
  forbidPaths: string[];
  ledgerDir: string;
  runner?: CommandRunner;
}): Promise<DiffScopeRecord> {
  const runner = options.runner ?? defaultCommandRunner;
  const cwd = options.worktreeDir;
  const headSha = assertCommandOk(
    "git",
    ["rev-parse", "HEAD"],
    await runner("git", ["rev-parse", "HEAD"], { cwd }),
  ).trim();
  const commitsOut = assertCommandOk(
    "git",
    ["rev-list", "--reverse", `${options.baseSha}..${headSha}`],
    await runner("git", ["rev-list", "--reverse", `${options.baseSha}..${headSha}`], { cwd }),
  );
  const commits = commitsOut
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  // `--no-renames -z` ensures both old and new paths of a rename/copy are
  // reported verbatim (no C-escaping, no hiding a renamed forbidden path).
  const filesOut = assertCommandOk(
    "git",
    ["diff", "--no-renames", "-z", "--name-only", `${options.baseSha}..${headSha}`],
    await runner("git", ["diff", "--no-renames", "-z", "--name-only", `${options.baseSha}..${headSha}`], {
      cwd,
    }),
  );
  const changedFiles = filesOut
    .split("\0")
    .filter((entry) => entry.length > 0);

  const statOut = assertCommandOk(
    "git",
    ["diff", "--shortstat", `${options.baseSha}..${headSha}`],
    await runner("git", ["diff", "--shortstat", `${options.baseSha}..${headSha}`], { cwd }),
  ).trim();

  const patchOut = assertCommandOk(
    "git",
    ["diff", "-U0", `${options.baseSha}..${headSha}`],
    await runner("git", ["diff", "-U0", `${options.baseSha}..${headSha}`], { cwd }),
  );

  const forbiddenTouches = matchForbiddenPaths(changedFiles, options.forbidPaths);
  const lifecycleScriptAdditions = detectLifecycleScriptAdditions(patchOut);
  const normLedgerPrefix = `${options.ledgerDir.replace(/^\/+|\/+$/g, "")}/`;
  const ledgerOnly =
    changedFiles.length > 0 && changedFiles.every((f) => f.startsWith(normLedgerPrefix));

  return {
    baseSha: options.baseSha,
    headSha,
    commits,
    changedFiles,
    forbiddenTouches,
    lifecycleScriptAdditions,
    ledgerOnly,
    statsSummary: statOut || "0 files changed",
    recordedAt: new Date().toISOString(),
  };
}

export async function pushVerifiedBranch(options: {
  worktreeDir: string;
  branchName: string;
  expectedSha: string;
  remoteUrl?: string;
  runner?: CommandRunner;
}): Promise<{ pushedSha: string; branchName: string }> {
  if (!options.branchName.startsWith("prune-deps/") || options.branchName.length <= "prune-deps/".length) {
    throw new Error(
      `Refusing to push: destination branch must start with "prune-deps/" (got "${options.branchName}")`,
    );
  }
  const runner = options.runner ?? defaultCommandRunner;
  const actualHead = assertCommandOk(
    "git",
    ["rev-parse", "HEAD"],
    await runner("git", ["rev-parse", "HEAD"], { cwd: options.worktreeDir }),
  ).trim();
  if (actualHead.toLowerCase() !== options.expectedSha.toLowerCase()) {
    throw new Error(
      `Refusing to push: worktree HEAD (${actualHead}) does not match expected verified SHA (${options.expectedSha})`,
    );
  }
  const remoteRes = await runner("git", ["remote", "get-url", "origin"], {
    cwd: options.worktreeDir,
  });
  const remoteUrl = options.remoteUrl ?? (remoteRes.exitCode === 0 ? remoteRes.stdout.trim() : undefined);
  const net = buildGitNetworkConfig(remoteUrl);
  const pushTarget = options.remoteUrl ?? "origin";
  const pushArgs = [
    ...net.argsPrefix,
    "push",
    ...(options.remoteUrl ? [] : ["-u"]),
    pushTarget,
    `${actualHead}:refs/heads/${options.branchName}`,
  ];
  assertCommandOk("git", pushArgs, await runner("git", pushArgs, { cwd: options.worktreeDir, env: net.env }));
  return { pushedSha: actualHead, branchName: options.branchName };
}

export async function cleanupWorktree(options: {
  repo: string;
  cacheRoot: string;
  worktreeDir: string;
  branchName?: string;
  runner?: CommandRunner;
  stopProcesses?: typeof stopProcessesUnder;
}): Promise<{
  removed: boolean;
  stoppedProcesses: FoundProcess[];
  survivedProcesses: FoundProcess[];
}> {
  const root = worktreesRoot(options.cacheRoot);
  if (!isStrictlyInside(root, options.worktreeDir)) {
    throw new Error(
      `Refusing to clean up worktree outside cache root (${root}): ${options.worktreeDir}`,
    );
  }
  const stop = options.stopProcesses ?? stopProcessesUnder;
  const { stopped, survived } = await stop([options.worktreeDir]);

  const runner = options.runner ?? defaultCommandRunner;
  const mirrorDir = mirrorPath(options.cacheRoot, options.repo);
  let branchToDelete = options.branchName;
  if (!branchToDelete && existsSync(options.worktreeDir)) {
    const sym = await runner("git", ["symbolic-ref", "--short", "HEAD"], {
      cwd: options.worktreeDir,
    });
    const current = sym.exitCode === 0 ? sym.stdout.trim() : "";
    if (current.startsWith("prune-deps/")) branchToDelete = current;
  }
  let removed = false;
  await withMirrorLock(mirrorDir, async () => {
    if (existsSync(mirrorDir) && existsSync(options.worktreeDir)) {
      await runner("git", [
        "--git-dir",
        mirrorDir,
        "worktree",
        "remove",
        "--force",
        options.worktreeDir,
      ]);
      removed = true;
    }
    if (existsSync(options.worktreeDir)) {
      rmSync(options.worktreeDir, { recursive: true, force: true });
      removed = true;
    }
    if (existsSync(mirrorDir)) {
      await runner("git", ["--git-dir", mirrorDir, "worktree", "prune"]);
      if (branchToDelete) {
        await runner("git", ["--git-dir", mirrorDir, "branch", "-D", branchToDelete]);
      }
    }
  });
  return { removed, stoppedProcesses: stopped, survivedProcesses: survived };
}

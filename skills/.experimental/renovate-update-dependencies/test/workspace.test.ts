import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  cleanupWorktree,
  detectRepoFromCwd,
  inspectWorktreeDiff,
  matchGlob,
  parseGitHubRepoSlug,
  prepareWorktree,
  rebaseWorktreeOntoBase,
} from "../scripts/lib/git.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-git-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

describe("git helpers", () => {
  test("parses GitHub repository slugs from SSH and HTTPS remotes", () => {
    assert.equal(parseGitHubRepoSlug("git@github.com:acme/web.git"), "acme/web");
    assert.equal(parseGitHubRepoSlug("https://github.com/acme/web.git"), "acme/web");
    assert.equal(parseGitHubRepoSlug("https://github.com/acme/web"), "acme/web");
    assert.equal(
      parseGitHubRepoSlug("ssh://git@github.com/acme/my-repo.git"),
      "acme/my-repo",
    );
    assert.equal(parseGitHubRepoSlug("https://gitlab.com/acme/web.git"), null);
  });

  test("matches glob patterns accurately", () => {
    assert.equal(matchGlob(".github/workflows/**", ".github/workflows/ci.yml"), true);
    assert.equal(matchGlob(".github/workflows/**", "src/index.ts"), false);
    assert.equal(matchGlob("archived-*", "archived-old"), true);
  });

  test("prepares mirror + worktree, rebases cleanly, inspects diffs, and cleans up", async () => {
    const originDir = join(mkTemp(), "origin.git");
    const seedDir = mkTemp();
    const cacheRoot = mkTemp();

    git(seedDir, "init", "-q", "-b", "main");
    writeFileSync(join(seedDir, "app.txt"), "v1\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "init");

    // Create bare origin and push main
    git(seedDir, "clone", "--bare", "-q", seedDir, originDir);
    git(seedDir, "remote", "add", "origin", originDir);

    // Create a renovate branch off initial commit
    git(seedDir, "checkout", "-q", "-b", "renovate/foo-2.x");
    writeFileSync(join(seedDir, "dep.txt"), "foo@2.0.0\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "chore(deps): update foo to v2");
    git(seedDir, "push", "-q", "origin", "renovate/foo-2.x");

    // Advance main with a non-conflicting commit
    git(seedDir, "checkout", "-q", "main");
    writeFileSync(join(seedDir, "README.md"), "# Hello\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "docs: add readme");
    git(seedDir, "push", "-q", "origin", "main");

    // Prepare isolated worktree via bare mirror cache
    const wt = await prepareWorktree("acme/demo", {
      cacheRoot,
      runId: "run-1",
      prNumber: 12,
      headRef: "renovate/foo-2.x",
      remoteUrl: originDir,
    });
    assert.ok(existsSync(wt.worktreeDir));
    assert.equal(readFileSync(join(wt.worktreeDir, "dep.txt"), "utf8"), "foo@2.0.0\n");

    // Rebase onto main cleanly
    const rebased = await rebaseWorktreeOntoBase(wt.worktreeDir, "main");
    assert.equal(rebased.status, "clean");
    assert.equal(existsSync(join(wt.worktreeDir, "README.md")), true);

    // Make an edit touching both src and forbidden workflow path
    mkdirSync(join(wt.worktreeDir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(wt.worktreeDir, "app.txt"), "v2\n");
    writeFileSync(join(wt.worktreeDir, ".github", "workflows", "ci.yml"), "name: ci\n");

    const diff = await inspectWorktreeDiff(wt.worktreeDir, rebased.headSha, {
      forbidPaths: [".github/workflows/**"],
    });
    assert.equal(diff.hasEdits, true);
    assert.deepEqual(diff.changedFiles, [".github/workflows/ci.yml", "app.txt"]);
    assert.deepEqual(diff.forbiddenTouches, [".github/workflows/ci.yml"]);

    // Cleanup removes worktree directory cleanly
    await cleanupWorktree("acme/demo", wt.worktreeDir, {
      cacheRoot,
      branchName: wt.branchName,
    });
    assert.equal(existsSync(wt.worktreeDir), false);
  });

  test("detects rebase conflict and aborts cleanly by default", async () => {
    const originDir = join(mkTemp(), "origin.git");
    const seedDir = mkTemp();
    const cacheRoot = mkTemp();

    git(seedDir, "init", "-q", "-b", "main");
    writeFileSync(join(seedDir, "shared.txt"), "base\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "init");
    git(seedDir, "clone", "--bare", "-q", seedDir, originDir);
    git(seedDir, "remote", "add", "origin", originDir);

    git(seedDir, "checkout", "-q", "-b", "renovate/conflict");
    writeFileSync(join(seedDir, "shared.txt"), "renovate-change\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "renovate edit");
    git(seedDir, "push", "-q", "origin", "renovate/conflict");

    git(seedDir, "checkout", "-q", "main");
    writeFileSync(join(seedDir, "shared.txt"), "main-change\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "main edit");
    git(seedDir, "push", "-q", "origin", "main");

    const wt = await prepareWorktree("acme/conflict", {
      cacheRoot,
      runId: "run-2",
      prNumber: 99,
      headRef: "renovate/conflict",
      remoteUrl: originDir,
    });

    const rebased = await rebaseWorktreeOntoBase(wt.worktreeDir, "main");
    assert.equal(rebased.status, "conflict");
    assert.deepEqual(rebased.conflictFiles, ["shared.txt"]);
    // Rebase was aborted cleanly, so file matches original renovate content
    assert.equal(
      readFileSync(join(wt.worktreeDir, "shared.txt"), "utf8"),
      "renovate-change\n",
    );
  });

  test("detects current GitHub repo from a nested subdirectory", async () => {
    const repoDir = mkTemp();
    git(repoDir, "init", "-q", "-b", "main");
    git(repoDir, "remote", "add", "origin", "git@github.com:acme/nested.git");
    const nested = join(repoDir, "packages", "sub");
    mkdirSync(nested, { recursive: true });
    const detected = await detectRepoFromCwd(nested);
    assert.equal(detected?.repo, "acme/nested");
    assert.equal(detected?.repoRoot, repoDir);
  });
});

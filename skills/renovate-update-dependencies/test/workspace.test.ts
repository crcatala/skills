import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  cleanupWorktree,
  detectRepoFromCwd,
  ensureMirror,
  inspectWorktreeDiff,
  matchGlob,
  parseGitHubRepoSlug,
  parsePorcelainZ,
  prepareWorktree,
  pushWorktreeBranch,
  rebaseWorktreeOntoBase,
  repoRootForTarget,
  worktreePathForPr,
} from "../scripts/lib/git.ts";
import { cliWorkspace } from "../scripts/commands/workspace.ts";
import { initRun, readPrState, upsertPrState, writeDiscoveryResult } from "../scripts/lib/state.ts";
import type { CommandRunner, DiscoverResult } from "../scripts/lib/types.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-git-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const gitIdentity = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
// The library's git calls inherit process.env, so the rebase under test needs
// the identity too (CI runners have no global git identity).
Object.assign(process.env, gitIdentity);
const gitEnv = { ...process.env, ...gitIdentity };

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
    // `**/` matches zero or more directories.
    assert.equal(matchGlob("**/package.json", "package.json"), true);
    assert.equal(matchGlob("**/package.json", "apps/web/package.json"), true);
    assert.equal(matchGlob("**/package.json", "package.json.bak"), false);
  });

  test("parses renamed paths from porcelain -z output", () => {
    assert.deepEqual(
      parsePorcelainZ("R  ci-moved.yml\0.github/workflows/ci.yml\0 M app.txt\0"),
      ["ci-moved.yml", ".github/workflows/ci.yml", "app.txt"],
    );
  });

  test("rejects unsafe repo slugs and run ids in cache paths", () => {
    assert.throws(() => worktreePathForPr("/cache", "../../home", "acme/app", 1), /Invalid run id/);
    assert.throws(() => worktreePathForPr("/cache", "run-1", "acme/../x", 1), /Invalid repository slug/);
    assert.throws(() => worktreePathForPr("/cache", "run-1", "../app", 1), /Invalid repository slug/);
  });

  test("applies the cwd repo-local config only to the same repository", () => {
    const detected = { repo: "acme/app", repoRoot: "/src/app" };
    assert.equal(repoRootForTarget(detected, "acme/app"), "/src/app");
    assert.equal(repoRootForTarget(detected, "ACME/App"), "/src/app");
    assert.equal(repoRootForTarget(detected, "acme/other"), undefined);
    assert.equal(repoRootForTarget(null, "acme/app"), undefined);
  });

  test("reports a non-conflict rebase failure as an error, not a conflict", async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (_cmd, args) => {
      calls.push(args.join(" "));
      if (args.includes("rebase") && !args.includes("--abort")) {
        return { stdout: "", stderr: "Committer identity unknown", exitCode: 128 };
      }
      if (args[0] === "rev-parse") return { stdout: "abc\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const res = await rebaseWorktreeOntoBase("/wt", "main", { runner });
    assert.equal(res.status, "error");
    assert.deepEqual(res.conflictFiles, []);
    assert.match(res.error ?? "", /Committer identity unknown/);
    assert.ok(calls.some((c) => /^-c core\.hooksPath=.* rebase origin\/main$/.test(c)));
    assert.ok(calls.includes("rebase --abort"));
  });

  test("refuses to clean up paths outside the worktree cache", async () => {
    const cacheRoot = mkTemp();
    const precious = mkTemp();
    writeFileSync(join(precious, "keep.txt"), "important\n");
    await assert.rejects(
      cleanupWorktree("acme/demo", precious, { cacheRoot }),
      /not inside the worktree cache/,
    );
    await assert.rejects(
      cleanupWorktree("acme/demo", join(cacheRoot, "worktrees"), { cacheRoot }),
      /not inside the worktree cache/,
    );
    assert.equal(existsSync(join(precious, "keep.txt")), true);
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

    // The pre-rebase SHA is no longer an ancestor of HEAD; diffing against it
    // would count main's new commits as edits, so it is rejected.
    await assert.rejects(
      inspectWorktreeDiff(wt.worktreeDir, wt.headSha, {}),
      /not an ancestor of HEAD/,
    );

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

  test("diff-scope sees both sides of a rename out of a forbidden path", async () => {
    const originDir = join(mkTemp(), "origin.git");
    const seedDir = mkTemp();
    const cacheRoot = mkTemp();

    git(seedDir, "init", "-q", "-b", "main");
    mkdirSync(join(seedDir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(seedDir, ".github", "workflows", "ci.yml"), "name: ci\non: push\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "init");
    git(seedDir, "clone", "--bare", "-q", seedDir, originDir);
    git(seedDir, "remote", "add", "origin", originDir);
    git(seedDir, "checkout", "-q", "-b", "renovate/rename");
    git(seedDir, "push", "-q", "origin", "renovate/rename");

    const wt = await prepareWorktree("acme/rename", {
      cacheRoot,
      runId: "run-3",
      prNumber: 7,
      headRef: "renovate/rename",
      remoteUrl: originDir,
    });
    git(wt.worktreeDir, "mv", ".github/workflows/ci.yml", "ci-moved.yml");
    git(wt.worktreeDir, "commit", "-q", "-m", "move workflow");

    const diff = await inspectWorktreeDiff(wt.worktreeDir, wt.headSha, {
      forbidPaths: [".github/workflows/**"],
    });
    assert.deepEqual(diff.changedFiles, [".github/workflows/ci.yml", "ci-moved.yml"]);
    assert.deepEqual(diff.forbiddenTouches, [".github/workflows/ci.yml"]);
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

  test("passes GIT_TERMINAL_PROMPT=0 and gh credential helper for GitHub HTTPS mirror clone/fetch and pushes cleanly to local bare origin", async () => {
    const calls: Array<{ args: string[]; env?: Record<string, string | undefined> }> = [];
    const mockRunner: CommandRunner = async (_cmd, args, opts) => {
      calls.push({ args, env: opts?.env });
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    await ensureMirror("acme/private-repo", {
      cacheRoot: mkTemp(),
      runner: mockRunner,
    });
    assert.equal(calls[0].env?.GIT_TERMINAL_PROMPT, "0");
    assert.ok(
      calls[0].args.includes(
        "credential.https://github.com.helper=!gh auth git-credential",
      ),
    );

    // End-to-end local push test
    const originDir = join(mkTemp(), "origin.git");
    const seedDir = mkTemp();
    const cacheRoot = mkTemp();
    git(seedDir, "init", "-q", "-b", "main");
    writeFileSync(join(seedDir, "app.txt"), "v1\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "init");
    git(seedDir, "clone", "--bare", "-q", seedDir, originDir);
    git(seedDir, "remote", "add", "origin", originDir);
    git(seedDir, "checkout", "-q", "-b", "renovate/push-test");
    git(seedDir, "push", "-q", "origin", "renovate/push-test");

    const wt = await prepareWorktree("acme/push-demo", {
      cacheRoot,
      runId: "run-push",
      prNumber: 3,
      headRef: "renovate/push-test",
      remoteUrl: originDir,
    });
    const before = git(originDir, "rev-parse", "refs/heads/renovate/push-test");
    writeFileSync(join(wt.worktreeDir, "app.txt"), "v2\n");
    git(wt.worktreeDir, "add", "-A");
    git(wt.worktreeDir, "commit", "-q", "-m", "fix: migrate");

    const pushed = await pushWorktreeBranch(wt.worktreeDir, "renovate/push-test", {
      forceWithLease: true,
    });
    assert.equal(pushed.pushed, true);
    assert.equal(
      git(originDir, "rev-parse", "refs/heads/renovate/push-test"),
      pushed.headSha,
    );
    // The head it replaced is what GitHub may still show right after (ci-wait waits through it).
    assert.equal(pushed.replacedSha, before);
  });

  test("rebase recomputes the @types/node note from the rebased tree", async () => {
    const originDir = join(mkTemp(), "origin.git");
    const seedDir = mkTemp();
    const cacheRoot = mkTemp();
    const pkg = (engines: string) => `${JSON.stringify({ name: "demo", engines: { node: engines } }, null, 2)}\n`;

    git(seedDir, "init", "-q", "-b", "main");
    writeFileSync(join(seedDir, "package.json"), pkg(">=22"));
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "init");
    git(seedDir, "clone", "--bare", "-q", seedDir, originDir);
    git(seedDir, "remote", "add", "origin", originDir);

    git(seedDir, "checkout", "-q", "-b", "renovate/node-types");
    writeFileSync(join(seedDir, "types.txt"), "@types/node@26\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "chore(deps): update @types/node to v26");
    git(seedDir, "push", "-q", "origin", "renovate/node-types");

    // A sibling PR raised the floor to 26 and merged first.
    git(seedDir, "checkout", "-q", "main");
    writeFileSync(join(seedDir, "package.json"), pkg(">=26"));
    git(seedDir, "commit", "-q", "-am", "chore(deps): require node 26");
    git(seedDir, "push", "-q", "origin", "main");

    const stateRoot = mkTemp();
    const { runDir } = initRun({ stateRoot, mode: "dry-run", repos: ["acme/demo"], configSources: [], keepRuns: 5 });
    const staleNote = "`@types/node` 26 is newer than the oldest supported Node (22, from `engines.node`), so ...";
    writeDiscoveryResult(runDir, {
      repos: [
        {
          repo: "acme/demo",
          prs: [{ number: 12, updates: [{ package: "@types/node", from: "^22.0.0", to: "^26.0.0" }], notes: [staleNote] }],
        },
      ],
    } as unknown as DiscoverResult);
    upsertPrState(runDir, "acme/demo", 12, { phase: "queued", notes: [staleNote, "another note"] });

    const wt = await prepareWorktree("acme/demo", {
      cacheRoot,
      runId: "run-notes",
      prNumber: 12,
      headRef: "renovate/node-types",
      remoteUrl: originDir,
    });
    const log = console.log;
    console.log = () => {};
    try {
      await cliWorkspace([
        "rebase", "--worktree", wt.worktreeDir, "--base-ref", "main",
        "--run-dir", runDir, "--repo", "acme/demo", "--pr", "12",
      ]);
    } finally {
      console.log = log;
    }
    // The floor is now 26, so the stale note is gone and other notes stay.
    assert.deepEqual(readPrState(runDir, "acme/demo", 12)?.notes, ["another note"]);
    await cleanupWorktree("acme/demo", wt.worktreeDir, { cacheRoot });
  });
});

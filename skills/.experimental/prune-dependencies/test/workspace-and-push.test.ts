import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  cleanupWorktree,
  inspectDiffScope,
  prepareAuditWorktree,
  prepareCandidateWorktree,
  prepareVerifyWorktree,
} from "../scripts/lib/git.ts";
import { initRun, upsertCandidateState, writeVerifierRecord } from "../scripts/lib/state.ts";
import { describeTampering, snapshotVerifierInputs } from "../scripts/lib/verifier-guard.ts";

const CLI_PATH = new URL("../scripts/cli.ts", import.meta.url).pathname;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeOriginRepo(tmp: string): string {
  const origin = join(tmp, "origin.git");
  const seed = join(tmp, "seed");
  git(tmp, ["init", "--bare", "--initial-branch=main", origin]);
  git(tmp, ["clone", origin, seed]);
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "demo", dependencies: { kleur: "4.1.5" } }, null, 2));
  writeFileSync(join(seed, "index.js"), "export const hi = () => 'hi';\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-m", "initial"]);
  git(seed, ["push", "-u", "origin", "main"]);
  return origin;
}

describe("prune-dependencies workspace, verifier guard, and push gate", () => {
  test("audit, worker, leftover-branch detection, verify worktree, tamper guard, and push gate", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-ws-"));
    try {
      const origin = makeOriginRepo(tmp);
      const cacheRoot = join(tmp, "cache");
      const stateRoot = join(tmp, "state");

      const { runDir, meta } = initRun({
        stateRoot,
        mode: "draft-pr",
        repos: ["acme/demo"],
        configSources: [],
        keepRuns: 10,
      });

      // 1. Audit worktree
      const audit = await prepareAuditWorktree("acme/demo", {
        cacheRoot,
        runId: meta.runId,
        remoteUrl: origin,
      });
      assert.equal(audit.defaultBranch, "main");
      assert.ok(existsSync(join(audit.worktreeDir, "package.json")));

      // 2. Worker worktree
      const prep = await prepareCandidateWorktree("acme/demo", {
        cacheRoot,
        runId: meta.runId,
        slug: "kleur",
        remoteUrl: origin,
      });
      assert.equal(prep.status, "ready");
      if (prep.status !== "ready") throw new Error("unreachable");

      // Leftover branch detection stops instead of silently clobbering
      const again = await prepareCandidateWorktree("acme/demo", {
        cacheRoot,
        runId: meta.runId,
        slug: "kleur",
        remoteUrl: origin,
      });
      assert.equal(again.status, "branch-exists");
      if (again.status === "branch-exists") {
        assert.equal(again.existsLocal, true);
      }

      // Worker makes a commit
      writeFileSync(join(prep.worktreeDir, "index.js"), "export const hi = () => 'hello';\n");
      mkdirSync(join(prep.worktreeDir, "docs", "dependency-decisions"), { recursive: true });
      writeFileSync(join(prep.worktreeDir, "docs", "dependency-decisions", "npm--kleur.md"), "---\nverdict: replace-native\n---\n");
      git(prep.worktreeDir, ["add", "."]);
      git(prep.worktreeDir, ["commit", "-m", "refactor(deps): replace kleur"]);
      const headSha = git(prep.worktreeDir, ["rev-parse", "HEAD"]);

      // 3. Diff scope
      const scope = await inspectDiffScope({
        worktreeDir: prep.worktreeDir,
        baseSha: prep.baseSha,
        forbidPaths: [".github/workflows/**"],
        ledgerDir: "docs/dependency-decisions",
      });
      assert.equal(scope.headSha, headSha);
      assert.equal(scope.forbiddenTouches.length, 0);
      assert.equal(scope.ledgerOnly, false);
      upsertCandidateState(runDir, "acme/demo", "kleur", {
        branchName: prep.branchName,
        baseSha: prep.baseSha,
        headSha,
        diffScope: scope,
      });

      // 4. Separate detached verify worktree + tamper guard
      const verify = await prepareVerifyWorktree("acme/demo", {
        cacheRoot,
        runId: meta.runId,
        slug: "kleur",
        headSha,
      });
      assert.equal(verify.headSha, headSha);

      const proofDir = join(runDir, "candidates", "acme__demo--kleur", "proof");
      mkdirSync(proofDir, { recursive: true });
      writeFileSync(join(proofDir, "tests.txt"), "20 passed\n");

      const before = await snapshotVerifierInputs(prep.worktreeDir, proofDir);
      // Modifying verify worktree does NOT trigger worker tampering!
      writeFileSync(join(verify.worktreeDir, "scratch.tmp"), "ok\n");
      const afterClean = await snapshotVerifierInputs(prep.worktreeDir, proofDir);
      assert.equal(describeTampering(before, afterClean), null);

      // Tampering with proofDir IS caught!
      writeFileSync(join(proofDir, "tests.txt"), "faked\n");
      const afterTamper = await snapshotVerifierInputs(prep.worktreeDir, proofDir);
      assert.match(describeTampering(before, afterTamper) ?? "", /proof files changed/);

      // 5. Push gate blocks without persisted verifier APPROVE
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [
              CLI_PATH,
              "workspace",
              "push",
              "--worktree",
              prep.worktreeDir,
              "--run-dir",
              runDir,
              "--repo",
              "acme/demo",
              "--slug",
              "kleur",
              "--expected-sha",
              headSha,
              "--remote-url",
              origin,
            ],
            { encoding: "utf8", stdio: "pipe" },
          ),
        /no persisted verifier\.json/,
      );

      // Persist APPROVE at exact HEAD_SHA -> push succeeds!
      writeVerifierRecord(runDir, "acme/demo", "kleur", {
        verdict: "APPROVE",
        headSha,
        findings: [],
        harness: "native",
        round: 1,
        rounds: [
          {
            round: 1,
            verdict: "APPROVE",
            headSha,
            findings: [],
            harness: "native",
            recordedAt: new Date().toISOString(),
          },
        ],
        recordedAt: new Date().toISOString(),
      });

      const pushOut = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "workspace",
          "push",
          "--worktree",
          prep.worktreeDir,
          "--run-dir",
          runDir,
          "--repo",
          "acme/demo",
          "--slug",
          "kleur",
          "--expected-sha",
          headSha,
          "--remote-url",
          origin,
        ],
        { encoding: "utf8" },
      );
      const pushed = JSON.parse(pushOut) as { pushedSha: string; branchName: string };
      assert.equal(pushed.pushedSha, headSha);
      assert.equal(pushed.branchName, "prune-deps/kleur");

      // 6. Cleanup removes worktrees cleanly
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: verify.worktreeDir });
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: prep.worktreeDir });
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: audit.worktreeDir });
      assert.equal(existsSync(prep.worktreeDir), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

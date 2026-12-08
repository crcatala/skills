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
} from "../scripts/lib/git.ts";
import {
  initRun,
  readCandidateState,
  readEvents,
  upsertCandidateState,
  writeVerifierRecord,
} from "../scripts/lib/state.ts";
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

function runCli(args: string[]): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { stdout: `${e.stdout ?? ""}${e.stderr ?? ""}`, status: e.status ?? 1 };
  }
}

function makeOriginRepo(tmp: string, name = "origin.git"): string {
  const origin = join(tmp, name);
  const seed = join(tmp, `seed-${name}`);
  git(tmp, ["init", "--bare", "--initial-branch=main", origin]);
  git(tmp, ["clone", origin, seed]);
  writeFileSync(
    join(seed, "package.json"),
    JSON.stringify({ name: "demo", dependencies: { kleur: "4.1.5" } }, null, 2),
  );
  mkdirSync(join(seed, ".github", "workflows"), { recursive: true });
  writeFileSync(join(seed, ".github", "workflows", "ci.yml"), "name: CI\n");
  writeFileSync(join(seed, "index.js"), "export const hi = () => 'hi';\n");
  git(seed, ["add", "."]);
  git(seed, ["commit", "-m", "initial"]);
  git(seed, ["push", "-u", "origin", "main"]);
  return origin;
}

describe("prune-dependencies workspace, verifier guard, and push gate", () => {
  test("audit, worker, leftover-branch detection, verify worktree, tamper guard, push gate, and clean rerun", async () => {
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

      // 2. Worker worktree via CLI so candidate state records worktreeDir/baseSha/branchName
      const prepCli = runCli([
        "workspace",
        "prepare",
        "--repo",
        "acme/demo",
        "--run-id",
        meta.runId,
        "--run-dir",
        runDir,
        "--slug",
        "kleur",
        "--remote-url",
        origin,
        "--cache-root",
        cacheRoot,
      ]);
      assert.equal(prepCli.status, 0);
      const prep = JSON.parse(prepCli.stdout) as {
        status: "ready";
        worktreeDir: string;
        branchName: string;
        baseSha: string;
      };
      assert.equal(prep.status, "ready");

      // Active local candidate branch is detected instead of silently clobbering
      const again = await prepareCandidateWorktree("acme/demo", {
        cacheRoot,
        runId: meta.runId,
        slug: "kleur",
        remoteUrl: origin,
      });
      assert.equal(again.status, "branch-exists");

      // Worker makes a valid change + ledger commit
      writeFileSync(join(prep.worktreeDir, "index.js"), "export const hi = () => 'hello';\n");
      mkdirSync(join(prep.worktreeDir, "docs", "dependency-decisions"), { recursive: true });
      writeFileSync(
        join(prep.worktreeDir, "docs", "dependency-decisions", "npm--kleur.md"),
        "---\nverdict: replace-native\n---\n",
      );
      git(prep.worktreeDir, ["add", "."]);
      git(prep.worktreeDir, ["commit", "-m", "refactor(deps): replace kleur"]);
      const headSha = git(prep.worktreeDir, ["rev-parse", "HEAD"]);

      // 3. Diff scope via CLI (also verifies uncommitted .prune-dependencies.json cannot spoof ledger_dir)
      writeFileSync(
        join(prep.worktreeDir, ".prune-dependencies.json"),
        JSON.stringify({ ledger_dir: "." }),
      );
      const scopeRes = runCli([
        "workspace",
        "diff-scope",
        "--worktree",
        prep.worktreeDir,
        "--base-sha",
        prep.baseSha,
        "--run-dir",
        runDir,
        "--repo",
        "acme/demo",
        "--slug",
        "kleur",
      ]);
      assert.equal(scopeRes.status, 0);
      const scope = JSON.parse(scopeRes.stdout) as { headSha: string; ledgerOnly: boolean };
      assert.equal(scope.headSha, headSha);
      assert.equal(scope.ledgerOnly, false);
      // Recording the diff scope ends the work pass: the candidate is now `scoped`.
      assert.equal(readCandidateState(runDir, "acme/demo", "kleur")?.phase, "scoped");
      rmSync(join(prep.worktreeDir, ".prune-dependencies.json"));

      // Mismatched --base-sha is rejected by diff-scope
      const badBase = runCli([
        "workspace",
        "diff-scope",
        "--worktree",
        prep.worktreeDir,
        "--base-sha",
        headSha,
        "--run-dir",
        runDir,
        "--repo",
        "acme/demo",
        "--slug",
        "kleur",
      ]);
      assert.notEqual(badBase.status, 0);
      assert.match(badBase.stdout, /does not match prepared baseSha/);

      // 4. Separate detached verify worktree (via CLI, which logs the verify step) + tamper guard
      const verifyCli = runCli([
        "workspace",
        "verify-prepare",
        "--repo",
        "acme/demo",
        "--run-id",
        meta.runId,
        "--run-dir",
        runDir,
        "--slug",
        "kleur",
        "--head-sha",
        headSha,
        "--cache-root",
        cacheRoot,
      ]);
      assert.equal(verifyCli.status, 0, verifyCli.stdout);
      const verify = JSON.parse(verifyCli.stdout) as { worktreeDir: string };
      assert.equal(readCandidateState(runDir, "acme/demo", "kleur")?.phase, "verifying");
      assert.ok(
        readEvents(runDir).some((e) => e.type === "candidate-phase" && e.phase === "verifying" && e.slug === "kleur"),
      );
      const proofDir = join(runDir, "candidates", "acme__demo--kleur", "proof");
      mkdirSync(proofDir, { recursive: true });
      writeFileSync(join(proofDir, "tests.txt"), "20 passed\n");

      const before = await snapshotVerifierInputs(prep.worktreeDir, proofDir);
      writeFileSync(join(verify.worktreeDir, "scratch.tmp"), "ok\n");
      assert.equal(describeTampering(before, await snapshotVerifierInputs(prep.worktreeDir, proofDir)), null);

      writeFileSync(join(proofDir, "tests.txt"), "faked\n");
      assert.match(
        describeTampering(before, await snapshotVerifierInputs(prep.worktreeDir, proofDir)) ?? "",
        /proof files changed/,
      );

      // 5. Push gate negative checks
      const pushArgs = [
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
      ];

      // 5a. No verifier.json -> rejected
      const noVerifier = runCli(pushArgs);
      assert.notEqual(noVerifier.status, 0);
      assert.match(noVerifier.stdout, /no persisted verifier\.json/);

      // 5b. --ledger-only on non-ledger diff -> rejected
      const badLedger = runCli([...pushArgs, "--ledger-only"]);
      assert.notEqual(badLedger.status, 0);
      assert.match(badLedger.stdout, /outside policy\.ledger_dir/);

      // Persist APPROVE at exact HEAD_SHA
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

      // 5c. --branch main -> rejected (cannot push to default branch)
      const pushMain = runCli([...pushArgs, "--branch", "main"]);
      assert.notEqual(pushMain.status, 0);
      assert.match(pushMain.stdout, /must start with "prune-deps\/"/);

      // 5d. --branch prune-deps/other -> rejected (must match prepared branch)
      const pushOther = runCli([...pushArgs, "--branch", "prune-deps/other"]);
      assert.notEqual(pushOther.status, 0);
      assert.match(pushOther.stdout, /does not match prepared branch/);

      // 5e. Wrong --worktree -> rejected
      const pushWrongWt = runCli([
        "workspace",
        "push",
        "--worktree",
        audit.worktreeDir,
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
      ]);
      assert.notEqual(pushWrongWt.status, 0);
      assert.match(pushWrongWt.stdout, /does not match prepared worktree/);

      // 5f. Without --remote-url, local path origin does not match GitHub slug acme/demo -> rejected
      const pushWrongOrigin = runCli([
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
      ]);
      assert.notEqual(pushWrongOrigin.status, 0);
      assert.match(pushWrongOrigin.stdout, /does not match leased repo/);

      // 5g. Valid push succeeds!
      const pushOk = runCli(pushArgs);
      assert.equal(pushOk.status, 0);
      const pushed = JSON.parse(pushOk.stdout) as { pushedSha: string; branchName: string };
      assert.equal(pushed.pushedSha, headSha);
      assert.equal(pushed.branchName, "prune-deps/kleur");

      // 6. Cleanup deletes local prune-deps/* branch automatically even without --branch
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: verify.worktreeDir });
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: prep.worktreeDir });
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: audit.worktreeDir });
      assert.equal(existsSync(prep.worktreeDir), false);

      // Delete remote branch (simulating PR merged/closed) -> monthly rerun of same slug succeeds!
      git(origin, ["branch", "-D", "prune-deps/kleur"]);
      const rerun = await prepareCandidateWorktree("acme/demo", {
        cacheRoot,
        runId: meta.runId,
        slug: "kleur",
        remoteUrl: origin,
      });
      assert.equal(rerun.status, "ready");
      if (rerun.status === "ready") {
        await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: rerun.worktreeDir });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("push gate blocks renamed forbidden files, dry-run mode, mismatched baseSha, and allows genuine --ledger-only", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-gate-"));
    try {
      const origin = makeOriginRepo(tmp);
      const cacheRoot = join(tmp, "cache");
      const stateRoot = join(tmp, "state");

      // A: Rename of .github/workflows/ci.yml -> moved-ci.yml is caught by forbiddenTouches
      const r1 = initRun({
        stateRoot,
        mode: "draft-pr",
        repos: ["acme/demo"],
        configSources: [],
        keepRuns: 10,
      });
      const p1 = await prepareCandidateWorktree("acme/demo", {
        cacheRoot,
        runId: r1.meta.runId,
        slug: "wf-rename",
        remoteUrl: origin,
      });
      assert.equal(p1.status, "ready");
      if (p1.status !== "ready") throw new Error("unreachable");

      git(p1.worktreeDir, ["mv", ".github/workflows/ci.yml", "moved-ci.yml"]);
      git(p1.worktreeDir, ["commit", "-m", "sneaky workflow rename"]);
      const renameHead = git(p1.worktreeDir, ["rev-parse", "HEAD"]);

      const renameScope = await inspectDiffScope({
        worktreeDir: p1.worktreeDir,
        baseSha: p1.baseSha,
        forbidPaths: [".github/workflows/**"],
        ledgerDir: "docs/dependency-decisions",
      });
      assert.ok(renameScope.changedFiles.includes(".github/workflows/ci.yml"));
      assert.ok(renameScope.forbiddenTouches.includes(".github/workflows/ci.yml"));
      assert.equal(renameScope.ledgerOnly, false);

      upsertCandidateState(r1.runDir, "acme/demo", "wf-rename", {
        worktreeDir: p1.worktreeDir,
        branchName: p1.branchName,
        baseSha: p1.baseSha,
        headSha: renameHead,
        diffScope: renameScope,
      });
      const pushForbidden = runCli([
        "workspace",
        "push",
        "--worktree",
        p1.worktreeDir,
        "--run-dir",
        r1.runDir,
        "--repo",
        "acme/demo",
        "--slug",
        "wf-rename",
        "--expected-sha",
        renameHead,
        "--remote-url",
        origin,
      ]);
      assert.notEqual(pushForbidden.status, 0);
      assert.match(pushForbidden.stdout, /forbidden paths touched/);
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: p1.worktreeDir });

      // B: Genuine --ledger-only push succeeds without verifier.json, and dry-run blocks push
      const p2 = await prepareCandidateWorktree("acme/demo", {
        cacheRoot,
        runId: r1.meta.runId,
        slug: "ledger-2026-12-05",
        remoteUrl: origin,
      });
      assert.equal(p2.status, "ready");
      if (p2.status !== "ready") throw new Error("unreachable");

      mkdirSync(join(p2.worktreeDir, "docs", "dependency-decisions"), { recursive: true });
      writeFileSync(
        join(p2.worktreeDir, "docs", "dependency-decisions", "npm--lodash.md"),
        "---\nverdict: keep\n---\n",
      );
      git(p2.worktreeDir, ["add", "."]);
      git(p2.worktreeDir, ["commit", "-m", "docs(deps): record keep decisions"]);
      const ledgerHead = git(p2.worktreeDir, ["rev-parse", "HEAD"]);
      const ledgerScope = await inspectDiffScope({
        worktreeDir: p2.worktreeDir,
        baseSha: p2.baseSha,
        forbidPaths: [".github/workflows/**"],
        ledgerDir: "docs/dependency-decisions",
      });
      assert.equal(ledgerScope.ledgerOnly, true);

      upsertCandidateState(r1.runDir, "acme/demo", "ledger-2026-12-05", {
        worktreeDir: p2.worktreeDir,
        branchName: p2.branchName,
        baseSha: p2.baseSha,
        headSha: ledgerHead,
        diffScope: ledgerScope,
      });

      const pushLedgerOk = runCli([
        "workspace",
        "push",
        "--worktree",
        p2.worktreeDir,
        "--run-dir",
        r1.runDir,
        "--repo",
        "acme/demo",
        "--slug",
        "ledger-2026-12-05",
        "--expected-sha",
        ledgerHead,
        "--ledger-only",
        "--remote-url",
        origin,
      ]);
      assert.equal(pushLedgerOk.status, 0);

      // C: dry-run mode blocks push
      const rDry = initRun({
        stateRoot,
        mode: "dry-run",
        repos: ["acme/demo"],
        configSources: [],
        keepRuns: 10,
      });
      const pushDry = runCli([
        "workspace",
        "push",
        "--worktree",
        p2.worktreeDir,
        "--run-dir",
        rDry.runDir,
        "--repo",
        "acme/demo",
        "--slug",
        "ledger-2026-12-05",
        "--expected-sha",
        ledgerHead,
        "--ledger-only",
        "--remote-url",
        origin,
      ]);
      assert.notEqual(pushDry.status, 0);
      assert.match(pushDry.stdout, /draft-pr mode required/);

      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: p2.worktreeDir });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("cached mirror refreshes default branch after remote default branch rename", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-defbr-"));
    try {
      const origin = makeOriginRepo(tmp);
      const cacheRoot = join(tmp, "cache");

      const first = await prepareAuditWorktree("acme/demo", {
        cacheRoot,
        runId: "run-1",
        remoteUrl: origin,
      });
      assert.equal(first.defaultBranch, "main");
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: first.worktreeDir });

      // Rename default branch on origin from main -> trunk
      git(origin, ["branch", "-m", "main", "trunk"]);
      git(origin, ["symbolic-ref", "HEAD", "refs/heads/trunk"]);

      const second = await prepareAuditWorktree("acme/demo", {
        cacheRoot,
        runId: "run-2",
        remoteUrl: origin,
      });
      assert.equal(second.defaultBranch, "trunk");
      await cleanupWorktree({ repo: "acme/demo", cacheRoot, worktreeDir: second.worktreeDir });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

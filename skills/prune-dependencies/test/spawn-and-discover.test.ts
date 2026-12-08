import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { discoverRepos } from "../scripts/commands/discover.ts";
import { runSpawn } from "../scripts/commands/spawn.ts";
import { loadConfig } from "../scripts/lib/config.ts";
import {
  initRun,
  readCandidateState,
  readEvents,
  readRepoState,
  upsertRepoState,
} from "../scripts/lib/state.ts";
import type { CommandRunner } from "../scripts/lib/types.ts";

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

function runCli(args: string[], env: Record<string, string> = {}): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { stdout: `${e.stdout ?? ""}${e.stderr ?? ""}`, status: e.status ?? 1 };
  }
}

function makeFakeCodex(binDir: string, scriptBody: string): void {
  const binPath = join(binDir, "codex");
  writeFileSync(binPath, `#!/usr/bin/env bash\nset -euo pipefail\n${scriptBody}\n`);
  chmodSync(binPath, 0o755);
}

describe("prune-dependencies spawn guards, native emit, CLI persistence, and discover", () => {
  test("external worker gets lockWrites and cannot loosen ignore_scripts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-spawn-w-"));
    try {
      const binDir = join(tmp, "bin");
      const wt = join(tmp, "wt");
      const envDump = join(tmp, "env.json");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(wt, { recursive: true });
      git(wt, ["init", "-b", "main"]);

      makeFakeCodex(
        binDir,
        `
out=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi
done
node -e 'const fs = require("node:fs"); fs.writeFileSync(process.argv[1], JSON.stringify({
  ghToken: process.env.GH_TOKEN ?? null,
  sshCmd: process.env.GIT_SSH_COMMAND ?? null,
  gitNoSys: process.env.GIT_CONFIG_NOSYSTEM ?? null,
  ignoreScripts: process.env.npm_config_ignore_scripts ?? null,
}));' "${envDump}"
printf 'worker done\n' > "$out"
`,
      );

      const res = await runSpawn({
        role: "worker",
        worktreeDir: wt,
        prompt: "do work",
        spec: { harness: "codex" },
        ignoreScripts: false, // must NOT loosen policy.ignore_scripts: true
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          GH_TOKEN: "ghp_secret12345678901234567890",
        },
      });
      assert.equal(res.ok, true);
      const seen = JSON.parse(readFileSync(envDump, "utf8")) as Record<string, string | null>;
      assert.equal(seen.ghToken, null);
      assert.equal(seen.sshCmd, "false");
      assert.equal(seen.gitNoSys, "1");
      assert.equal(seen.ignoreScripts, "true");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("external verifier enforces HEAD_SHA, verifyWorktree HEAD, stale output cleanup, and tamper discard", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-spawn-v-"));
    try {
      const binDir = join(tmp, "bin");
      const stateRoot = join(tmp, "state");
      const wt = join(tmp, "wt");
      const vwt = join(tmp, "vwt");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(wt, { recursive: true });
      mkdirSync(vwt, { recursive: true });

      git(wt, ["init", "-b", "main"]);
      writeFileSync(join(wt, "a.txt"), "1\n");
      git(wt, ["add", "."]);
      git(wt, ["commit", "-m", "c1"]);
      const sha1 = git(wt, ["rev-parse", "HEAD"]);
      writeFileSync(join(wt, "a.txt"), "2\n");
      git(wt, ["add", "."]);
      git(wt, ["commit", "-m", "c2"]);
      const sha2 = git(wt, ["rev-parse", "HEAD"]);

      git(vwt, ["clone", wt, "."]);
      const { runDir } = initRun({
        stateRoot,
        mode: "dry-run",
        repos: ["acme/demo"],
        configSources: [],
        keepRuns: 10,
      });

      const baseEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };

      // 1. Stale verifyWorktree HEAD rejected before spawning
      git(vwt, ["checkout", "--detach", sha1]);
      makeFakeCodex(binDir, "exit 0");
      const staleVwt = await runSpawn({
        role: "verifier",
        worktreeDir: wt,
        verifyWorktreeDir: vwt,
        prompt: "verify",
        spec: { harness: "codex" },
        runDir,
        repo: "acme/demo",
        slug: "kleur",
        headSha: sha2,
        env: baseEnv,
      });
      assert.equal(staleVwt.ok, false);
      assert.match(staleVwt.error ?? "", /Verify worktree HEAD/);

      // Align verifyWorktree to sha2
      git(vwt, ["checkout", "--detach", sha2]);

      // 2. Missing HEAD_SHA in verifier output rejected
      makeFakeCodex(
        binDir,
        `
out=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi
done
printf 'VERDICT: APPROVE\nSUMMARY: Forgot SHA\n' > "$out"
`,
      );
      const missingSha = await runSpawn({
        role: "verifier",
        worktreeDir: wt,
        verifyWorktreeDir: vwt,
        prompt: "verify",
        spec: { harness: "codex" },
        runDir,
        repo: "acme/demo",
        slug: "kleur",
        headSha: sha2,
        env: baseEnv,
      });
      assert.equal(missingSha.ok, false);
      assert.match(missingSha.error ?? "", /missing a valid 40-char HEAD_SHA/);

      // 3. Stale Codex output file is deleted before launch (exiting 0 without writing must NOT reuse old APPROVE)
      const verifierMd = join(runDir, "candidates", "acme__demo--kleur", "verifier.md");
      writeFileSync(verifierMd, `VERDICT: APPROVE\nHEAD_SHA: ${sha2}\nSUMMARY: Old\n`);
      makeFakeCodex(binDir, "exit 0");
      const silentExit = await runSpawn({
        role: "verifier",
        worktreeDir: wt,
        verifyWorktreeDir: vwt,
        prompt: "verify",
        spec: { harness: "codex" },
        runDir,
        repo: "acme/demo",
        slug: "kleur",
        headSha: sha2,
        env: baseEnv,
      });
      assert.equal(silentExit.ok, false);
      assert.match(silentExit.error ?? "", /Missing structured VERDICT/);

      // 4. Tampering with worker worktree discards APPROVE verdict
      makeFakeCodex(
        binDir,
        `
out=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi
done
echo "sneaky" >> "${join(wt, "a.txt")}"
printf 'VERDICT: APPROVE\nHEAD_SHA: ${sha2}\nSUMMARY: Looks good\n' > "$out"
`,
      );
      const tampered = await runSpawn({
        role: "verifier",
        worktreeDir: wt,
        verifyWorktreeDir: vwt,
        prompt: "verify",
        spec: { harness: "codex" },
        runDir,
        repo: "acme/demo",
        slug: "kleur",
        headSha: sha2,
        env: baseEnv,
      });
      assert.equal(tampered.ok, false);
      assert.match(tampered.error ?? "", /tampered with judged inputs/);
      git(wt, ["checkout", "--", "a.txt"]);

      // 5. Clean matching APPROVE succeeds and persists verifier.json
      makeFakeCodex(
        binDir,
        `
out=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi
done
printf 'VERDICT: APPROVE\nHEAD_SHA: ${sha2}\nSUMMARY: Verified clean.\n' > "$out"
`,
      );
      const ok = await runSpawn({
        role: "verifier",
        worktreeDir: wt,
        verifyWorktreeDir: vwt,
        prompt: "verify",
        spec: { harness: "codex" },
        runDir,
        repo: "acme/demo",
        slug: "kleur",
        headSha: sha2,
        env: baseEnv,
      });
      assert.equal(ok.ok, true);
      assert.equal(ok.verifier?.verdict, "APPROVE");
      assert.equal(ok.verifier?.headSha, sha2);
      assert.equal(ok.verifier?.isolation, "guarded");
      const evs = readEvents(runDir);
      assert.ok(
        evs.some((e) => e.type === "candidate-phase" && e.phase === "verifying" && e.slug === "kleur"),
      );
      assert.ok(
        evs.some((e) => e.type === "verifier" && e.phase === "APPROVE" && e.slug === "kleur"),
      );
      const finalState = readCandidateState(runDir, "acme/demo", "kleur");
      assert.equal(finalState?.phase, "verified");
      assert.equal(finalState?.message, undefined);
      assert.ok(evs.some((e) => e.type === "candidate-phase" && e.phase === "verified" && e.slug === "kleur"));

      // 5b. A REQUEST_CHANGES round sends the candidate back to the worker, with a phase event.
      makeFakeCodex(
        binDir,
        `
out=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then out="$2"; shift 2; else shift; fi
done
printf 'VERDICT: REQUEST_CHANGES\nHEAD_SHA: ${sha2}\nSUMMARY: Timeout error shape differs.\n' > "$out"
`,
      );
      const changes = await runSpawn({
        role: "verifier",
        worktreeDir: wt,
        verifyWorktreeDir: vwt,
        prompt: "verify",
        spec: { harness: "codex" },
        runDir,
        repo: "acme/demo",
        slug: "kleur",
        headSha: sha2,
        env: baseEnv,
      });
      assert.equal(changes.ok, true);
      assert.equal(changes.verifier?.verdict, "REQUEST_CHANGES");
      assert.equal(readCandidateState(runDir, "acme/demo", "kleur")?.phase, "working");
      const lastEv = readEvents(runDir).filter((e) => e.slug === "kleur").at(-1);
      assert.equal(lastEv?.type, "candidate-phase");
      assert.equal(lastEv?.phase, "working");
      assert.match(lastEv?.message ?? "", /Changes requested in round 2/);

      // 6. Launch failure (missing binary) marks verifier unverified and worker failed (never stuck on verifying/working)
      const missingEnv = { ...process.env, PATH: join(tmp, "empty-bin") };
      mkdirSync(join(tmp, "empty-bin"), { recursive: true });
      const missingVerifier = await runSpawn({
        role: "verifier",
        worktreeDir: wt,
        verifyWorktreeDir: vwt,
        prompt: "verify",
        spec: { harness: "codex" },
        runDir,
        repo: "acme/demo",
        slug: "missing-v",
        headSha: sha2,
        env: missingEnv,
      });
      assert.equal(missingVerifier.ok, false);
      assert.equal(readCandidateState(runDir, "acme/demo", "missing-v")?.phase, "unverified");

      const missingWorker = await runSpawn({
        role: "worker",
        worktreeDir: wt,
        prompt: "work",
        spec: { harness: "codex" },
        runDir,
        repo: "acme/demo",
        slug: "missing-w",
        env: missingEnv,
      });
      assert.equal(missingWorker.ok, false);
      assert.equal(readCandidateState(runDir, "acme/demo", "missing-w")?.phase, "failed");
      assert.ok(
        readEvents(runDir).some(
          (e) => e.type === "candidate-phase" && e.phase === "working" && e.slug === "missing-w",
        ),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("init-run persists --ledger-dir/--parallel/--max-candidates, filters --from-audit exclusions, and emit requires HEAD_SHA", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-cli-fix-"));
    try {
      const stateRoot = join(tmp, "state");
      const cfgPath = join(tmp, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ scope: { exclude_repos: ["acme/excluded"] } }));

      const init = runCli([
        "init-run",
        "--audit-only",
        "--repo",
        "acme/app",
        "--ledger-dir",
        "custom/decisions",
        "--parallel",
        "5",
        "--max-candidates",
        "9",
        "--config",
        cfgPath,
        "--state-root",
        stateRoot,
      ]);
      assert.equal(init.status, 0);
      const initJson = JSON.parse(init.stdout) as { runId: string; runDir: string };

      const fromRun = loadConfig({ runDir: initJson.runDir });
      assert.equal(fromRun.policy.ledger_dir, "custom/decisions");
      assert.equal(fromRun.orchestration.max_parallel, 5);
      assert.equal(fromRun.orchestration.max_candidates, 9);

      // Seed shortlist with one included repo and one excluded repo
      upsertRepoState(initJson.runDir, "acme/app", {
        phase: "audited",
        shortlist: [
          {
            slug: "kleur",
            packageName: "kleur",
            ecosystem: "npm",
            role: "runtime",
            verdict: "replace-native",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            reason: "util.styleText",
          },
        ],
      });
      upsertRepoState(initJson.runDir, "acme/excluded", {
        phase: "audited",
        shortlist: [
          {
            slug: "oldpkg",
            packageName: "oldpkg",
            ecosystem: "npm",
            role: "dev",
            verdict: "remove",
            payoff: "low",
            effort: "low",
            risk: "low",
            confidence: "high",
            reason: "unused",
          },
        ],
      });

      // --from-audit filters out acme/excluded
      const follow = runCli([
        "init-run",
        "--dry-run",
        "--from-audit",
        initJson.runId,
        "--config",
        cfgPath,
        "--state-root",
        stateRoot,
        "--skip-preflight",
      ]);
      assert.equal(follow.status, 0);
      const followJson = JSON.parse(follow.stdout) as {
        auditCandidates: Array<{ repo: string }>;
        excludedFromAudit: string[];
      };
      assert.deepEqual(followJson.auditCandidates.map((c) => c.repo), ["acme/app"]);
      assert.deepEqual(followJson.excludedFromAudit, ["acme/excluded"]);

      // Native emit rejects missing HEAD_SHA, promotes APPROVE to verified, and records isolation: "none"
      const sha = "d".repeat(40);
      const badMd = join(tmp, "bad.md");
      writeFileSync(badMd, "VERDICT: APPROVE\nSUMMARY: no sha\n");
      const badEmit = runCli([
        "emit",
        "--run-dir",
        initJson.runDir,
        "--repo",
        "acme/app",
        "--slug",
        "kleur",
        "--phase",
        "verifying",
        "--head-sha",
        sha,
        "--verifier-file",
        badMd,
      ]);
      assert.notEqual(badEmit.status, 0);
      assert.match(badEmit.stdout, /missing a valid 40-char HEAD_SHA/);

      const goodMd = join(tmp, "good.md");
      writeFileSync(goodMd, `VERDICT: APPROVE\nHEAD_SHA: ${sha}\nSUMMARY: ok\n`);
      const goodEmit = runCli([
        "emit",
        "--run-dir",
        initJson.runDir,
        "--repo",
        "acme/app",
        "--slug",
        "kleur",
        "--phase",
        "verifying",
        "--head-sha",
        sha,
        "--verifier-file",
        goodMd,
      ]);
      assert.equal(goodEmit.status, 0);
      const goodState = JSON.parse(goodEmit.stdout) as {
        phase: string;
        verifier: { isolation: string };
      };
      assert.equal(goodState.phase, "verified");
      assert.equal(goodState.verifier.isolation, "none");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("discoverRepos reports 200-repo truncation and gh lookup warnings", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-disc-"));
    try {
      const { runDir } = initRun({
        stateRoot: tmp,
        mode: "audit-only",
        repos: [],
        owner: "bigorg",
        configSources: [],
        keepRuns: 10,
      });

      const twoHundred = Array.from({ length: 200 }, (_, i) => ({
        nameWithOwner: `bigorg/repo-${i}`,
        defaultBranchRef: { name: "main" },
        isFork: false,
        isArchived: false,
      }));

      const stubRunner: CommandRunner = async (_cmd, args) => {
        if (args[0] === "repo" && args[1] === "list") {
          return { stdout: JSON.stringify(twoHundred), stderr: "", exitCode: 0 };
        }
        if (args[0] === "pr" && args[1] === "list") {
          return { stdout: "", stderr: "API rate limit exceeded", exitCode: 1 };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      };

      const res = await discoverRepos({
        runDir,
        owner: "bigorg",
        runner: stubRunner,
      });
      assert.equal(res.truncated, true);
      assert.equal(res.repos.length, 200);
      assert.ok(res.warnings?.some((w) => w.includes("200-repo limit")));
      assert.ok(res.warnings?.some((w) => w.includes("gh pr list")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("discoverRepos preserves audited phase from --from-audit runs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-disc-from-audit-"));
    try {
      const { runDir } = initRun({
        stateRoot: tmp,
        mode: "dry-run",
        repos: ["acme/app"],
        configSources: [],
        keepRuns: 10,
      });
      upsertRepoState(runDir, "acme/app", {
        phase: "audited",
        directDepsCount: 12,
        shortlist: [],
      });

      const stubRunner: CommandRunner = async (_cmd, args) => {
        if (args[0] === "repo" && args[1] === "view") {
          return {
            stdout: JSON.stringify({
              nameWithOwner: "acme/app",
              defaultBranchRef: { name: "main" },
              isFork: false,
              isArchived: false,
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "[]", stderr: "", exitCode: 0 };
      };

      await discoverRepos({
        runDir,
        repos: ["acme/app"],
        runner: stubRunner,
      });

      const state = readRepoState(runDir, "acme/app");
      assert.equal(state?.phase, "audited");
      assert.equal(state?.directDepsCount, 12);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

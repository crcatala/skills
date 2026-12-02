import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const cliPath = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-cli-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function runCli(args: string[], env: Record<string, string> = {}, cwd?: string) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    cwd,
  });
}

function isolatedEnv(tmp: string): Record<string, string> {
  return {
    XDG_CONFIG_HOME: join(tmp, "cfg"),
    XDG_STATE_HOME: join(tmp, "state"),
    XDG_CACHE_HOME: join(tmp, "cache"),
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
}

describe("cli.ts", () => {
  test("prints help cleanly", () => {
    const res = runCli(["--help"]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /renovate-update-dependencies helper CLI/);
    assert.match(res.stdout, /discover/);
    assert.match(res.stdout, /safe-merge/);
  });

  test("validates config, initializes a run, and emits PR state + hold marker", () => {
    const tmp = mkTemp();
    const env = {
      XDG_CONFIG_HOME: join(tmp, "cfg"),
      XDG_STATE_HOME: join(tmp, "state"),
      XDG_CACHE_HOME: join(tmp, "cache"),
    };

    const val = runCli(["config", "validate"], env);
    assert.equal(val.status, 0, val.stderr);
    assert.equal(JSON.parse(val.stdout).valid, true);

    const init = runCli(["init-run", "--mode", "dry-run", "--repos", "acme/app"], env);
    assert.equal(init.status, 0, init.stderr);
    const { runDir, meta } = JSON.parse(init.stdout) as {
      runDir: string;
      meta: { mode: string; scope: { repos: string[] } };
    };
    assert.equal(meta.mode, "dry-run");
    assert.deepEqual(meta.scope.repos, ["acme/app"]);

    const emit = runCli(
      [
        "emit",
        "--run-dir",
        runDir,
        "--repo",
        "acme/app",
        "--pr",
        "19",
        "--phase",
        "held",
        "--head-sha",
        "abcdef1234567890",
        "--hold-reason",
        "Needs product call",
        "--record-hold",
      ],
      env,
    );
    assert.equal(emit.status, 0, emit.stderr);
    const emitted = JSON.parse(emit.stdout) as {
      state: { phase: string; holdReason: string };
      holdMarker: string;
    };
    assert.equal(emitted.state.phase, "held");
    assert.equal(emitted.state.holdReason, "Needs product call");
    assert.equal(
      emitted.holdMarker,
      "<!-- renovate-update-dependencies:hold sha=abcdef1234567890 -->",
    );
  });

  test("rejects unknown flags and missing values with exit 2", () => {
    const env = isolatedEnv(mkTemp());
    const typo = runCli(["init-run", "--dry_run", "--repos", "acme/app"], env);
    assert.equal(typo.status, 2);
    assert.match(typo.stderr, /Unknown option --dry_run/);

    const merge = runCli(
      [
        "safe-merge",
        "--run-dir",
        mkTemp(),
        "--repo",
        "acme/app",
        "--pr",
        "1",
        "--expected-sha",
        "abc",
        "--dryrun",
      ],
      env,
    );
    assert.equal(merge.status, 2);
    assert.match(merge.stderr, /Unknown option --dryrun/);

    // Caller-supplied verifier/baseline bypass flags are rejected on safe-merge CLI.
    const bypassVerifier = runCli(
      [
        "safe-merge",
        "--run-dir",
        mkTemp(),
        "--repo",
        "acme/app",
        "--pr",
        "1",
        "--expected-sha",
        "a".repeat(40),
        "--verifier-approved-sha",
        "a".repeat(40),
      ],
      env,
    );
    assert.equal(bypassVerifier.status, 2);
    assert.match(bypassVerifier.stderr, /Unknown option --verifier-approved-sha/);

    const bypassBaseline = runCli(
      [
        "safe-merge",
        "--run-dir",
        mkTemp(),
        "--repo",
        "acme/app",
        "--pr",
        "1",
        "--expected-sha",
        "a".repeat(40),
        "--baseline-failing",
        "test",
      ],
      env,
    );
    assert.equal(bypassBaseline.status, 2);
    assert.match(bypassBaseline.stderr, /Unknown option --baseline-failing/);

    const badPhase = runCli(
      [
        "emit",
        "--run-dir",
        mkTemp(),
        "--repo",
        "acme/app",
        "--pr",
        "1",
        "--phase",
        "made-up-phase",
      ],
      env,
    );
    assert.equal(badPhase.status, 2);
    assert.match(badPhase.stderr, /Invalid --phase/);

    const missing = runCli(["init-run", "--mode", "--repos", "acme/app"], env);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--mode requires a value/);
  });

  test("safe-merge keeps a dry-run run in dry-run even without --dry-run", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const init = runCli(["init-run", "--mode", "dry-run", "--repos", "acme/app"], env, tmp);
    assert.equal(init.status, 0, init.stderr);
    const { runDir } = JSON.parse(init.stdout) as { runDir: string };

    const res = runCli(
      [
        "safe-merge",
        "--repo",
        "acme/app",
        "--pr",
        "1",
        "--expected-sha",
        "a".repeat(40),
        "--mode",
        "autonomous",
        "--run-dir",
        runDir,
      ],
      env,
      tmp,
    );
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout) as { action: string; mode: string };
    assert.equal(out.action, "dry-run-verified");
    assert.equal(out.mode, "dry-run");
  });

  test("config show applies the cwd repo-local file only to the same repo", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const repoDir = join(tmp, "app");
    mkdirSync(repoDir);
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, env: { ...process.env, ...env } });
    spawnSync("git", ["remote", "add", "origin", "git@github.com:acme/app.git"], {
      cwd: repoDir,
      env: { ...process.env, ...env },
    });
    writeFileSync(
      join(repoDir, ".renovate-update-dependencies.json"),
      JSON.stringify({ policy: { forbid_paths: ["infra/**"] } }),
    );

    const same = runCli(["config", "show"], env, repoDir);
    assert.equal(same.status, 0, same.stderr);
    assert.ok(JSON.parse(same.stdout).policy.forbid_paths.includes("infra/**"));

    const other = runCli(["config", "show", "--repo", "acme/other"], env, repoDir);
    assert.equal(other.status, 0, other.stderr);
    assert.ok(!JSON.parse(other.stdout).policy.forbid_paths.includes("infra/**"));
  });

  test("workspace cleanup refuses a path outside the worktree cache", () => {
    const tmp = mkTemp();
    const precious = join(tmp, "checkout");
    mkdirSync(precious);
    writeFileSync(join(precious, "keep.txt"), "x");
    const res = runCli(
      ["workspace", "cleanup", "--repo", "acme/app", "--worktree", precious],
      isolatedEnv(tmp),
    );
    assert.equal(res.status, 1);
    assert.match(res.stderr, /not inside the worktree cache/);
    assert.equal(existsSync(join(precious, "keep.txt")), true);
  });

  test("discover exits non-zero when a repository could not be scanned", () => {
    const tmp = mkTemp();
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const fakeGh = join(bin, "gh");
    writeFileSync(fakeGh, "#!/bin/sh\necho 'HTTP 401: Bad credentials' >&2\nexit 1\n");
    chmodSync(fakeGh, 0o755);
    const res = runCli(
      ["discover", "--repo", "acme/app"],
      { ...isolatedEnv(tmp), PATH: `${bin}:${process.env.PATH ?? ""}` },
      tmp,
    );
    assert.equal(res.status, 1, res.stderr);
    assert.match(JSON.parse(res.stdout).repos[0].error, /Bad credentials/);
  });

  test("emit validates and persists verifier verdict, spawn --check works, and report generates md + html", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const sha = "f".repeat(40);

    const init = runCli(["init-run", "--mode", "dry-run", "--repos", "acme/app"], env, tmp);
    assert.equal(init.status, 0, init.stderr);
    const { runDir } = JSON.parse(init.stdout) as { runDir: string };

    const verifierMd = join(tmp, "v.md");
    writeFileSync(
      verifierMd,
      `VERDICT: APPROVE\nHEAD_SHA: ${sha}\nSUMMARY: Clean migration.\n`,
    );

    const emitVer = runCli(
      [
        "emit",
        "--run-dir",
        runDir,
        "--repo",
        "acme/app",
        "--pr",
        "4",
        "--phase",
        "verifying",
        "--head-sha",
        sha,
        "--edited",
        "--verifier-verdict",
        "APPROVE",
        "--verifier-file",
        verifierMd,
      ],
      env,
      tmp,
    );
    assert.equal(emitVer.status, 0, emitVer.stderr);
    assert.equal(JSON.parse(emitVer.stdout).verifier.verdict, "APPROVE");

    // safe-merge dry-run succeeds using the persisted verifier record
    const sm = runCli(
      [
        "safe-merge",
        "--run-dir",
        runDir,
        "--repo",
        "acme/app",
        "--pr",
        "4",
        "--expected-sha",
        sha,
      ],
      env,
      tmp,
    );
    assert.equal(sm.status, 0, sm.stderr);
    assert.equal(JSON.parse(sm.stdout).action, "dry-run-verified");

    // spawn --check succeeds on default native config
    const sp = runCli(["spawn", "--check"], env, tmp);
    assert.equal(sp.status, 0, sp.stderr);
    assert.equal(JSON.parse(sp.stdout).ok, true);

    // report generates report.md and report.html
    const rep = runCli(["report", "--run-dir", runDir, "--finalize"], env, tmp);
    assert.equal(rep.status, 0, rep.stderr);
    const repOut = JSON.parse(rep.stdout) as { mdPath: string; htmlPath: string };
    assert.equal(existsSync(repOut.mdPath), true);
    assert.equal(existsSync(repOut.htmlPath), true);
  });
});

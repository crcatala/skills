import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { NO_HOST_ENV } from "./host-env.ts";
import { readPrState, upsertPrState } from "../scripts/lib/state.ts";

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
    env: { ...process.env, ...NO_HOST_ENV, ...env },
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

  test("version prints the build id of this copy", () => {
    const res = runCli(["version", "--json"]);
    assert.equal(res.status, 0, res.stderr);
    const build = JSON.parse(res.stdout) as { id: string; files: number };
    assert.match(build.id, /^[0-9a-f]{12}$/);
    assert.ok(build.files > 10);
  });

  test("init-run --set applies to the run only and leads with what to show the user", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const cfgDir = join(tmp, "cfg", "renovate-update-dependencies");
    mkdirSync(cfgDir, { recursive: true });
    const globalPath = join(cfgDir, "config.json");
    const globalText = `${JSON.stringify({ github: { post_comments: "never" } })}\n`;
    writeFileSync(globalPath, globalText);

    const init = runCli(
      ["init-run", "--mode", "dry-run", "--repos", "acme/app", "--set", "github.post_comments=all", "--set", "github.attach_screenshots=true"],
      env,
    );
    assert.equal(init.status, 0, init.stderr);
    const out = JSON.parse(init.stdout) as {
      runId: string;
      runDir: string;
      showUser: string;
      meta: { configOverrides: unknown; skill?: { id: string } };
    };
    assert.deepEqual(Object.keys(out).slice(0, 3), ["runId", "runDir", "showUser"]);
    assert.match(out.meta.skill?.id ?? "", /^[0-9a-f]{12}$/);
    assert.ok(out.showUser.includes(`Skill build ${out.meta.skill?.id}`));
    assert.match(out.showUser, /monitor --run /);
    assert.match(out.showUser, /monitor --web --run /);
    assert.deepEqual(out.meta.configOverrides, { github: { post_comments: "all", attach_screenshots: true } });
    // The operator's file is untouched; the run has its own copy.
    assert.equal(readFileSync(globalPath, "utf8"), globalText);
    assert.deepEqual(JSON.parse(readFileSync(join(out.runDir, "config.json"), "utf8")), { github: { post_comments: "never" } });

    const preview = runCli(["config", "summary", "--repo", "acme/app", "--set", "github.post_comments=all"], env);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /This run:\s+github\.post_comments=all/);

    const loosen = runCli(["init-run", "--mode", "dry-run", "--repos", "acme/app", "--set", "policy.ignore_scripts=false"], env);
    assert.equal(loosen.status, 1);
    assert.match(loosen.stderr, /only tighten/);
  });

  test("init-run checks --set against every repo's own settings up front", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const cfgDir = join(tmp, "cfg", "renovate-update-dependencies");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        policy: { min_action_age_days: 3 },
        repos: { "acme/tight": { policy: { min_action_age_days: 10 } }, "acme/quiet": { github: { post_comments: "never" } } },
      }),
    );
    const res = runCli(
      ["init-run", "--mode", "dry-run", "--repos", "acme/app,acme/tight", "--set", "policy.min_action_age_days=5"],
      env,
    );
    assert.equal(res.status, 1);
    assert.match(res.stderr, /acme\/tight: .*min_action_age_days/);

    const preview = runCli(["config", "summary", "--repos", "acme/app,acme/quiet", "--set", "github.post_comments=all"], env);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /replaces acme\/quiet's own setting for github\.post_comments/);
  });

  test("write commands refuse a repo another live run holds; finalize releases it", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const first = JSON.parse(runCli(["init-run", "--mode", "autonomous", "--repos", "acme/app", "--skip-preflight"], env).stdout) as { runDir: string };
    const second = JSON.parse(runCli(["init-run", "--mode", "autonomous", "--repos", "acme/app", "--skip-preflight"], env).stdout) as { runDir: string };
    const merge = (runDir: string) =>
      runCli(["safe-merge", "--run-dir", runDir, "--repo", "acme/app", "--pr", "7", "--expected-sha", "a".repeat(40)], env, tmp);

    // The first run's merge attempt claims the repo (and then fails for lack of PR state).
    const ownMerge = merge(first.runDir);
    assert.doesNotMatch(ownMerge.stderr, /being worked on/);
    const blocked = merge(second.runDir);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /acme\/app is being worked on by run/);

    const fin = runCli(["report", "--run-dir", first.runDir, "--finalize"], env);
    assert.equal(fin.status, 0, fin.stderr);
    assert.ok(!existsSync(join(tmp, "state", "renovate-update-dependencies", "leases", "acme__app.json")));
    assert.doesNotMatch(merge(second.runDir).stderr, /being worked on/);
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

    const init = runCli(["init-run", "--mode", "pr-only", "--repos", "acme/app"], env);
    assert.equal(init.status, 0, init.stderr);
    const { runDir, meta } = JSON.parse(init.stdout) as {
      runDir: string;
      meta: { mode: string; scope: { repos: string[] } };
    };
    assert.equal(meta.mode, "pr-only");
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
    assert.equal(existsSync(join(tmp, "state", "renovate-update-dependencies", "holds.json")), true);
  });

  for (const mode of ["plan-only", "dry-run"]) {
    test(`${mode} never persists a hold, so later runs still pick the PR up`, () => {
      const tmp = mkTemp();
      const env = isolatedEnv(tmp);
      const init = runCli(["init-run", "--mode", mode, "--repos", "acme/app"], env);
      assert.equal(init.status, 0, init.stderr);
      const { runDir } = JSON.parse(init.stdout) as { runDir: string };
      const emit = runCli(
        ["emit", "--run-dir", runDir, "--repo", "acme/app", "--pr", "19", "--phase", "held",
          "--head-sha", "abcdef1234567890", "--hold-reason", "Would hold", "--record-hold"],
        env,
      );
      assert.equal(emit.status, 0, emit.stderr);
      const out = JSON.parse(emit.stdout) as { state: { phase: string }; holdMarker?: string; holdNotRecorded?: string };
      assert.equal(out.state.phase, "held");
      assert.equal(out.holdMarker, undefined);
      assert.match(out.holdNotRecorded ?? "", new RegExp(mode));
      assert.equal(existsSync(join(tmp, "state", "renovate-update-dependencies", "holds.json")), false);
    });
  }

  test("a run whose run.json is gone (pruned) never persists a hold", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const init = runCli(["init-run", "--mode", "plan-only", "--repos", "acme/app"], env);
    assert.equal(init.status, 0, init.stderr);
    const { runDir } = JSON.parse(init.stdout) as { runDir: string };
    rmSync(runDir, { recursive: true, force: true });
    const emit = runCli(
      ["emit", "--run-dir", runDir, "--repo", "acme/app", "--pr", "19", "--phase", "held",
        "--head-sha", "abcdef1234567890", "--hold-reason", "Would hold", "--record-hold"],
      env,
    );
    assert.equal(emit.status, 0, emit.stderr);
    const out = JSON.parse(emit.stdout) as { holdMarker?: string; holdNotRecorded?: string };
    assert.equal(out.holdMarker, undefined);
    assert.match(out.holdNotRecorded ?? "", /run metadata missing/);
    assert.equal(existsSync(join(tmp, "state", "renovate-update-dependencies", "holds.json")), false);
  });

  test("emit --proof strips terminal colour codes from text proof files in the PR dir only", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const init = runCli(["init-run", "--mode", "pr-only", "--repos", "acme/app"], env);
    assert.equal(init.status, 0, init.stderr);
    const { runDir } = JSON.parse(init.stdout) as { runDir: string };
    const proofDir = join(runDir, "prs", "acme__app__7", "proof");
    mkdirSync(proofDir, { recursive: true });
    const coloured = "\x1b[31m FAIL \x1b[39m tests/a.test.ts\x1b]8;;https://x\x07link\x1b]8;;\x07\n";
    writeFileSync(join(proofDir, "checks.txt"), coloured);
    writeFileSync(join(proofDir, "shot.png"), coloured);
    const outside = join(tmp, "outside.txt");
    writeFileSync(outside, coloured);
    const emit = runCli(
      ["emit", "--run-dir", runDir, "--repo", "acme/app", "--pr", "7", "--phase", "verifying",
        "--proof", join(proofDir, "checks.txt"), "--proof", "proof/shot.png", "--proof", outside],
      env,
    );
    assert.equal(emit.status, 0, emit.stderr);
    assert.equal(readFileSync(join(proofDir, "checks.txt"), "utf8"), " FAIL  tests/a.test.tslink\n");
    assert.equal(readFileSync(join(proofDir, "shot.png"), "utf8"), coloured);
    assert.equal(readFileSync(outside, "utf8"), coloured);
  });

  test("comment: maps phases to outcomes, previews with --print, and posts nothing with comments off", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const ghLog = join(tmp, "gh.log");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${ghLog}"\nexit 1\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const ghEnv = { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` };
    const init = runCli(["init-run", "--mode", "pr-only", "--repos", "acme/app"], env);
    assert.equal(init.status, 0, init.stderr);
    const { runDir } = JSON.parse(init.stdout) as { runDir: string };
    const sha = "c".repeat(40);
    const emit = (phase: string, extra: string[] = []) =>
      runCli(["emit", "--run-dir", runDir, "--repo", "acme/app", "--pr", "9", "--phase", phase, "--head-sha", sha, ...extra], env);

    assert.equal(emit("verifying").status, 0);
    const early = runCli(["comment", "--run-dir", runDir, "--repo", "acme/app", "--pr", "9", "--print"], ghEnv);
    assert.equal(early.status, 2);
    assert.match(early.stderr, /Nothing to comment on yet/);

    assert.equal(emit("held", ["--hold-reason", "Needs a product call, cc @someone"]).status, 0);
    const preview = runCli(["comment", "--run-dir", runDir, "--repo", "acme/app", "--pr", "9", "--print"], ghEnv);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /### Dependency upgrade review: held for a decision/);
    assert.match(preview.stdout, new RegExp(`^<!-- renovate-update-dependencies:hold sha=${sha} -->$`, "m"));
    assert.match(preview.stdout, /cc `@someone`/);

    writeFileSync(ghLog, "");
    const post = runCli(["comment", "--run-dir", runDir, "--repo", "acme/app", "--pr", "9"], ghEnv);
    assert.equal(post.status, 0, post.stderr);
    const out = JSON.parse(post.stdout) as { posted: boolean; skipped?: string };
    assert.equal(out.posted, false);
    assert.match(out.skipped ?? "", /post_comments is "never"/);
    assert.equal(readFileSync(ghLog, "utf8"), "");
  });

  test("a PR carrying an earlier run's commit is diffed from Renovate's last commit, before and after a rebase", () => {
    const tmp = mkTemp();
    const ident = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    const env = { ...isolatedEnv(tmp), ...ident };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" }).trim();
    const seed = join(tmp, "seed");
    const origin = join(tmp, "origin.git");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "app.txt"), "v1\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "clone", "--bare", "-q", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "checkout", "-q", "-b", "renovate/foo-2.x");
    writeFileSync(join(seed, "package.json"), "{}\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "chore(deps): update foo");
    const renovateSha = git(seed, "rev-parse", "HEAD");
    mkdirSync(join(seed, "src"));
    writeFileSync(join(seed, "src", "a.ts"), "export {};\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "fix: migrate");
    const priorSha = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "-q", "origin", "renovate/foo-2.x");
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "README.md"), "# hi\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "docs");
    git(seed, "push", "-q", "origin", "main");

    // gh reports the PR's commits with their GitHub-verified authors.
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\trenovate[bot]\\n%s\\tsome-human\\n' ${renovateSha} ${priorSha}\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const ghEnv = { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` };

    const init = runCli(["init-run", "--mode", "autonomous", "--repos", "acme/app"], env);
    assert.equal(init.status, 0, init.stderr);
    const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
    upsertPrState(runDir, "acme/app", 5, { hasExternalCommits: true, headRef: "renovate/foo-2.x", baseRef: "main" });

    const prep = runCli(
      ["workspace", "prepare", "--repo", "acme/app", "--run-id", runId, "--run-dir", runDir, "--pr", "5",
        "--head-ref", "renovate/foo-2.x", "--remote-url", origin],
      ghEnv,
    );
    assert.equal(prep.status, 0, prep.stderr);
    const prepared = JSON.parse(prep.stdout) as { worktreeDir: string; diffBaseSha: string; priorCommits: number; execution: string };
    assert.equal(prepared.priorCommits, 1);
    assert.equal(prepared.diffBaseSha, renovateSha);
    // Where the PR's commands run, recorded with the worktree for `sandbox exec`.
    assert.equal(prepared.execution, "local");
    assert.equal(readPrState(runDir, "acme/app", 5)?.worktreeDir, prepared.worktreeDir);
    assert.equal(readPrState(runDir, "acme/app", 5)?.execution, "local");

    const reb = runCli(
      ["workspace", "rebase", "--worktree", prepared.worktreeDir, "--base-ref", "main", "--run-dir", runDir,
        "--repo", "acme/app", "--pr", "5"],
      ghEnv,
    );
    assert.equal(reb.status, 0, reb.stderr);
    const rebased = JSON.parse(reb.stdout) as { headSha: string; diffBaseSha: string };
    assert.notEqual(rebased.diffBaseSha, rebased.headSha);
    assert.equal(git(prepared.worktreeDir, "rev-parse", "HEAD~1"), rebased.diffBaseSha);

    // Passing the head as the base (what run 6 recorded) is refused.
    const wrong = runCli(
      ["workspace", "diff-scope", "--worktree", prepared.worktreeDir, "--base-sha", rebased.headSha,
        "--repo", "acme/app", "--run-dir", runDir, "--pr", "5"],
      ghEnv,
    );
    assert.notEqual(wrong.status, 0);
    const scope = runCli(
      ["workspace", "diff-scope", "--worktree", prepared.worktreeDir, "--base-sha", rebased.diffBaseSha,
        "--repo", "acme/app", "--run-dir", runDir, "--pr", "5"],
      ghEnv,
    );
    assert.equal(scope.status, 0, scope.stderr);
    assert.deepEqual((JSON.parse(scope.stdout) as { changedFiles: string[] }).changedFiles, ["src/a.ts"]);
    const state = readPrState(runDir, "acme/app", 5);
    assert.equal(state?.edited, true);
    assert.equal(state?.track, "migrate");

    // A later `--track fast-path` cannot relabel a PR with recorded edits.
    const emit = runCli(
      ["emit", "--run-dir", runDir, "--repo", "acme/app", "--pr", "5", "--phase", "verifying", "--track", "fast-path"],
      env,
    );
    assert.equal(emit.status, 0, emit.stderr);
    assert.equal(readPrState(runDir, "acme/app", 5)?.track, "migrate");
  });

  test("a second rebase keeps this run's commits above the diff base (D48)", () => {
    const tmp = mkTemp();
    const env = { ...isolatedEnv(tmp), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" }).trim();
    const seed = join(tmp, "seed");
    const origin = join(tmp, "origin.git");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "package-lock.json"), "v1\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "clone", "--bare", "-q", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "checkout", "-q", "-b", "renovate/baz");
    writeFileSync(join(seed, "package.json"), "{}\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "chore(deps): baz");
    git(seed, "push", "-q", "origin", "renovate/baz");

    const init = runCli(["init-run", "--mode", "autonomous", "--repos", "acme/app"], env);
    const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
    upsertPrState(runDir, "acme/app", 7, { headRef: "renovate/baz", baseRef: "main" });
    const ws = (...args: string[]) => runCli(["workspace", ...args, "--run-dir", runDir, "--repo", "acme/app", "--pr", "7"], env);
    const wt = (JSON.parse(ws("prepare", "--run-id", runId, "--head-ref", "renovate/baz", "--remote-url", origin).stdout) as { worktreeDir: string }).worktreeDir;
    const first = JSON.parse(ws("rebase", "--worktree", wt, "--base-ref", "main").stdout) as { diffBaseSha: string };

    // The Worker commits a migration; then main moves under it.
    mkdirSync(join(wt, "src"));
    writeFileSync(join(wt, "src", "a.ts"), "export {};\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "fix: migrate");
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "README.md"), "# hi\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "docs");
    git(seed, "push", "-q", "origin", "main");

    const second = ws("rebase", "--worktree", wt, "--base-ref", "main");
    assert.equal(second.status, 0, second.stderr);
    const rebased = JSON.parse(second.stdout) as { headSha: string; diffBaseSha: string; ownCommits: number };
    assert.equal(rebased.ownCommits, 1);
    assert.equal(rebased.diffBaseSha, git(wt, "rev-parse", "HEAD~1"));
    assert.notEqual(rebased.diffBaseSha, first.diffBaseSha);
    const scope = ws("diff-scope", "--worktree", wt, "--base-sha", rebased.diffBaseSha);
    assert.equal(scope.status, 0, scope.stderr);
    assert.deepEqual((JSON.parse(scope.stdout) as { changedFiles: string[] }).changedFiles, ["src/a.ts"]);

    // A plain-git rebase by hand keeps Renovate's commit identity: found again.
    writeFileSync(join(seed, "CHANGELOG.md"), "x\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "changelog");
    git(seed, "push", "-q", "origin", "main");
    git(wt, "fetch", "-q", "origin", "main");
    git(wt, "rebase", "-q", "origin/main");
    const byHand = JSON.parse(ws("rebase", "--worktree", wt, "--base-ref", "main").stdout) as { diffBaseSha: string; ownCommits: number };
    assert.equal(byHand.ownCommits, 1);
    assert.equal(byHand.diffBaseSha, git(wt, "rev-parse", "HEAD~1"));

    // Renovate re-pushes its branch (its own rebase): same author and subject,
    // new date. The Worker's commit replayed on top keeps the diff base on it.
    const migrate = git(wt, "rev-parse", "HEAD");
    git(wt, "reset", "-q", "--hard", "origin/main");
    writeFileSync(join(wt, "package.json"), "{}\n");
    git(wt, "add", "-A");
    execFileSync("git", ["commit", "-q", "-m", "chore(deps): baz"], {
      cwd: wt,
      env: { ...process.env, ...env, GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z" },
    });
    const repushed = git(wt, "rev-parse", "HEAD");
    git(wt, "cherry-pick", migrate);
    const again = JSON.parse(ws("rebase", "--worktree", wt, "--base-ref", "main").stdout) as {
      diffBaseSha: string;
      ownCommits: number;
      anchorRematched?: boolean;
      anchorMissing?: boolean;
      hint?: string;
    };
    assert.equal(again.anchorMissing, undefined);
    assert.equal(again.anchorRematched, true);
    assert.match(again.hint ?? "", /references\/orchestrator-recovery\.md/);
    assert.equal(again.diffBaseSha, repushed);
    assert.equal(again.ownCommits, 1);

    // Renovate's commit replaced by a new one: nothing matches, so everything
    // above the target branch is diffed.
    git(wt, "reset", "-q", "--hard", "origin/main");
    writeFileSync(join(wt, "package.json"), "{\"x\":1}\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "chore(deps): baz (redone)");
    const lost = JSON.parse(ws("rebase", "--worktree", wt, "--base-ref", "main").stdout) as { diffBaseSha: string; ownCommits: number; anchorMissing: boolean; hint?: string };
    assert.equal(lost.anchorMissing, true);
    assert.match(lost.hint ?? "", /references\/orchestrator-recovery\.md/);
    assert.equal(lost.diffBaseSha, git(wt, "rev-parse", "origin/main"));
    assert.equal(lost.ownCommits, 1);
  });

  test("refresh replays this run's commits onto Renovate's re-pushed head and keeps the diff base on Renovate's commit", () => {
    const tmp = mkTemp();
    const env = { ...isolatedEnv(tmp), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" }).trim();
    const seed = join(tmp, "seed");
    const origin = join(tmp, "origin.git");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "package-lock.json"), "v1\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "clone", "--bare", "-q", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "checkout", "-q", "-b", "renovate/js");
    writeFileSync(join(seed, "package-lock.json"), "v2\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "chore(deps): js");
    git(seed, "push", "-q", "origin", "renovate/js");

    const init = runCli(["init-run", "--mode", "autonomous", "--repos", "acme/app"], env);
    const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
    upsertPrState(runDir, "acme/app", 9, { headRef: "renovate/js", baseRef: "main" });
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const ghEnv = { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` };
    const ws = (...args: string[]) =>
      runCli(["workspace", ...args, "--run-dir", runDir, "--repo", "acme/app", "--pr", "9"], ghEnv);
    const wt = (JSON.parse(ws("prepare", "--run-id", runId, "--head-ref", "renovate/js", "--remote-url", origin).stdout) as { worktreeDir: string }).worktreeDir;
    ws("rebase", "--worktree", wt, "--base-ref", "main");

    // The Worker commits a fix; meanwhile main moves and Renovate re-pushes its rebased commit.
    mkdirSync(join(wt, "src"));
    writeFileSync(join(wt, "src", "a.ts"), "export {};\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "fix: migrate");
    const fixTree = git(wt, "rev-parse", "HEAD^{tree}");
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "README.md"), "# hi\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "docs");
    git(seed, "push", "-q", "origin", "main");

    // A local rebase onto the moved main (not pushed) is not a Renovate push: refresh leaves it alone.
    const rebased = ws("rebase", "--worktree", wt, "--base-ref", "main");
    assert.equal(rebased.status, 0, rebased.stderr);
    const rebasedHead = git(wt, "rev-parse", "HEAD");
    const still = JSON.parse(ws("refresh", "--worktree", wt, "--head-ref", "renovate/js", "--base-ref", "main").stdout) as { status: string };
    assert.equal(still.status, "unchanged");
    assert.equal(git(wt, "rev-parse", "HEAD"), rebasedHead);
    const rebasedTree = git(wt, "rev-parse", "HEAD^{tree}");

    git(seed, "checkout", "-q", "renovate/js");
    git(seed, "rebase", "-q", "main");
    execFileSync("git", ["commit", "-q", "--amend", "--no-edit", "--reset-author"], {
      cwd: seed,
      env: { ...process.env, ...env, GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z" },
    });
    git(seed, "push", "-q", "-f", "origin", "renovate/js");
    const repushed = git(seed, "rev-parse", "HEAD");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\trenovate[bot]\\n' ${repushed}\n`);
    chmodSync(join(bin, "gh"), 0o755);

    // The push is refused (the lease is stale) and says what to run.
    const scope0 = ws("diff-scope", "--worktree", wt, "--base-sha", git(wt, "rev-parse", "HEAD~1"));
    assert.equal(scope0.status, 0, scope0.stderr);
    const push = ws("push", "--worktree", wt, "--head-ref", "renovate/js", "--force-with-lease");
    assert.notEqual(push.status, 0);
    assert.match(push.stderr, /workspace refresh/);

    const res = ws("refresh", "--worktree", wt, "--head-ref", "renovate/js", "--base-ref", "main");
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout) as { status: string; headSha: string; diffBaseSha: string; ownCommits: number; sameTree: boolean };
    assert.equal(out.status, "replayed");
    assert.equal(out.diffBaseSha, repushed);
    assert.equal(out.ownCommits, 1);
    assert.equal(git(wt, "rev-parse", "HEAD~1"), repushed);
    // Renovate's rebase onto main matches the local one: same files as before.
    assert.equal(out.sameTree, true);
    assert.equal(git(wt, "rev-parse", "HEAD^{tree}"), rebasedTree);
    assert.notEqual(rebasedTree, fixTree);
    assert.equal(readPrState(runDir, "acme/app", 9)?.worktreeBaseSha, repushed);
    const scope = ws("diff-scope", "--worktree", wt, "--base-sha", out.diffBaseSha);
    assert.equal(scope.status, 0, scope.stderr);
    assert.deepEqual((JSON.parse(scope.stdout) as { changedFiles: string[] }).changedFiles, ["src/a.ts"]);

    // Nothing new on GitHub: refresh changes nothing.
    const again = JSON.parse(ws("refresh", "--worktree", wt, "--head-ref", "renovate/js", "--base-ref", "main").stdout) as { status: string };
    assert.equal(again.status, "unchanged");

    // A PR with no commits of this run adopts Renovate's new head as is.
    git(wt, "reset", "-q", "--hard", "HEAD~1");
    execFileSync("git", ["commit", "-q", "--amend", "--no-edit", "--reset-author"], {
      cwd: seed,
      env: { ...process.env, ...env, GIT_AUTHOR_DATE: "2031-01-01T00:00:00Z" },
    });
    git(seed, "push", "-q", "-f", "origin", "renovate/js");
    const third = git(seed, "rev-parse", "HEAD");
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\trenovate[bot]\\n' ${third}\n`);
    const adopt = JSON.parse(ws("refresh", "--worktree", wt, "--head-ref", "renovate/js", "--base-ref", "main").stdout) as { status: string; headSha: string; diffBaseSha: string; sameTree: boolean };
    assert.equal(adopt.status, "adopted");
    assert.equal(adopt.headSha, third);
    assert.equal(adopt.diffBaseSha, third);
    assert.equal(adopt.sameTree, true);
  });

  test("refresh refuses a dirty worktree, drops a commit the new head already has, and a failed refresh can't make the push overwrite Renovate", () => {
    const tmp = mkTemp();
    const env = { ...isolatedEnv(tmp), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" }).trim();
    const seed = join(tmp, "seed");
    const origin = join(tmp, "origin.git");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "package-lock.json"), "v1\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "clone", "--bare", "-q", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "checkout", "-q", "-b", "renovate/js");
    writeFileSync(join(seed, "package-lock.json"), "v2\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "chore(deps): js");
    git(seed, "push", "-q", "origin", "renovate/js");

    const init = runCli(["init-run", "--mode", "autonomous", "--repos", "acme/app"], env);
    const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
    upsertPrState(runDir, "acme/app", 9, { headRef: "renovate/js", baseRef: "main" });
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const ghEnv = { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` };
    const ws = (...args: string[]) =>
      runCli(["workspace", ...args, "--run-dir", runDir, "--repo", "acme/app", "--pr", "9"], ghEnv);
    const refresh = () => ws("refresh", "--worktree", wt, "--head-ref", "renovate/js", "--base-ref", "main");
    const renovatePushes = (lock: string, date: string) => {
      git(seed, "checkout", "-q", "renovate/js");
      writeFileSync(join(seed, "package-lock.json"), lock);
      git(seed, "add", "-A");
      execFileSync("git", ["commit", "-q", "--amend", "--no-edit", "--reset-author"], {
        cwd: seed,
        env: { ...process.env, ...env, GIT_AUTHOR_DATE: date },
      });
      git(seed, "push", "-q", "-f", "origin", "renovate/js");
      const sha = git(seed, "rev-parse", "HEAD");
      writeFileSync(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\trenovate[bot]\\n' ${sha}\n`);
      chmodSync(join(bin, "gh"), 0o755);
      return sha;
    };
    const wt = (JSON.parse(ws("prepare", "--run-id", runId, "--head-ref", "renovate/js", "--remote-url", origin).stdout) as { worktreeDir: string }).worktreeDir;

    // The Worker fixes the lockfile.
    writeFileSync(join(wt, "package-lock.json"), "v3\n");
    git(wt, "commit", "-q", "-am", "fix: regenerate lockfile");

    // Uncommitted edits are refused before anything is fetched or moved.
    writeFileSync(join(wt, "package-lock.json"), "wip\n");
    const dirty = refresh();
    assert.notEqual(dirty.status, 0);
    assert.match(dirty.stderr, /uncommitted changes/);
    git(wt, "checkout", "--", "package-lock.json");

    // Renovate's new commit already has the Worker's change: it is dropped, not a conflict.
    const same = renovatePushes("v3\n", "2030-01-01T00:00:00Z");
    const adopted = refresh();
    assert.equal(adopted.status, 0, adopted.stdout + adopted.stderr);
    const out = JSON.parse(adopted.stdout) as { status: string; headSha: string; ownCommits: number };
    assert.equal(out.status, "adopted");
    assert.equal(out.headSha, same);
    assert.equal(out.ownCommits, 0);

    // A real conflict changes nothing, and the push the refused-push message
    // suggests can't overwrite Renovate's newer commit: the lease is the head
    // the run last saw, not the ref refresh's fetch moved.
    writeFileSync(join(wt, "package-lock.json"), "v4\n");
    git(wt, "commit", "-q", "-am", "fix: lockfile again");
    const mine = git(wt, "rev-parse", "HEAD");
    const newer = renovatePushes("v5\n", "2031-01-01T00:00:00Z");
    const conflict = refresh();
    assert.equal(conflict.status, 1);
    const conflictOut = JSON.parse(conflict.stdout) as { status: string; hint?: string };
    assert.equal(conflictOut.status, "conflict");
    assert.match(conflictOut.hint ?? "", /references\/orchestrator-recovery\.md/);
    assert.equal(git(wt, "rev-parse", "HEAD"), mine);
    const scope = ws("diff-scope", "--worktree", wt, "--base-sha", same);
    assert.equal(scope.status, 0, scope.stderr);
    const push = ws("push", "--worktree", wt, "--head-ref", "renovate/js", "--force-with-lease");
    assert.notEqual(push.status, 0);
    assert.match(push.stderr, /moved on GitHub/);
    assert.match(push.stderr, /references\/orchestrator-recovery\.md/);
    assert.equal(git(origin, "rev-parse", "refs/heads/renovate/js"), newer);
  });

  test("prepare reports a PR merged after discovery as skipped instead of failing on the missing branch", () => {
    const tmp = mkTemp();
    const env = { ...isolatedEnv(tmp), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" }).trim();
    const seed = join(tmp, "seed");
    const origin = join(tmp, "origin.git");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "a.txt"), "1\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "clone", "--bare", "-q", seed, origin);

    const payload = {
      data: {
        repository: {
          pullRequest: {
            number: 20, state: "MERGED", isDraft: false, baseRefName: "main", baseRef: null,
            headRefOid: "c".repeat(40), mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN",
            commits: { nodes: [{ commit: { oid: "c".repeat(40), statusCheckRollup: null } }] },
          },
        },
      },
    };
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(payload)}\nEOF\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const ghEnv = { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` };

    const init = runCli(["init-run", "--mode", "autonomous", "--repos", "acme/app"], env);
    const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
    upsertPrState(runDir, "acme/app", 20, { headRef: "renovate/lock-file-maintenance", baseRef: "main", phase: "queued" });
    const res = runCli(
      ["workspace", "prepare", "--repo", "acme/app", "--run-id", runId, "--run-dir", runDir, "--pr", "20",
        "--head-ref", "renovate/lock-file-maintenance", "--remote-url", origin],
      ghEnv,
    );
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { skipped: true, prState: "MERGED", headRef: "renovate/lock-file-maintenance" });
    assert.equal(readPrState(runDir, "acme/app", 20)?.phase, "skipped");

    // A PR this run merged keeps its outcome when prepare runs on it again.
    upsertPrState(runDir, "acme/app", 20, { phase: "merged-clean" });
    const again = runCli(
      ["workspace", "prepare", "--repo", "acme/app", "--run-id", runId, "--run-dir", runDir, "--pr", "20",
        "--head-ref", "renovate/lock-file-maintenance", "--remote-url", origin],
      ghEnv,
    );
    assert.equal(again.status, 0, again.stderr);
    assert.equal(readPrState(runDir, "acme/app", 20)?.phase, "merged-clean");
  });

  test("a conflict resolved by hand keeps every later commit above the diff base (D48)", () => {
    const tmp = mkTemp();
    const env = { ...isolatedEnv(tmp), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x", GIT_EDITOR: "true" };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const tryGit = (cwd: string, ...args: string[]) => {
      try {
        git(cwd, ...args);
      } catch {
        // A conflict stops the rebase; the test resolves it.
      }
    };
    const seed = join(tmp, "seed");
    const origin = join(tmp, "origin.git");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "package-lock.json"), "v1\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "clone", "--bare", "-q", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "checkout", "-q", "-b", "renovate/lock");
    writeFileSync(join(seed, "package-lock.json"), "renovate\n");
    git(seed, "commit", "-q", "-am", "chore(deps): lock");
    git(seed, "push", "-q", "origin", "renovate/lock");

    const init = runCli(["init-run", "--mode", "autonomous", "--repos", "acme/app"], env);
    const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
    upsertPrState(runDir, "acme/app", 8, { headRef: "renovate/lock", baseRef: "main" });
    const ws = (...args: string[]) => runCli(["workspace", ...args, "--run-dir", runDir, "--repo", "acme/app", "--pr", "8"], env);
    const wt = (JSON.parse(ws("prepare", "--run-id", runId, "--head-ref", "renovate/lock", "--remote-url", origin).stdout) as { worktreeDir: string }).worktreeDir;
    writeFileSync(join(wt, "fix.ts"), "export {};\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "fix: migrate");

    // main changes the lockfile too: Renovate's commit conflicts.
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "package-lock.json"), "main\n");
    git(seed, "commit", "-q", "-am", "chore: dedupe");
    git(seed, "push", "-q", "origin", "main");

    const conflict = ws("rebase", "--worktree", wt, "--base-ref", "main", "--no-abort-on-conflict");
    const conflictOut = JSON.parse(conflict.stdout) as { status: string; hint?: string };
    assert.equal(conflictOut.status, "conflict");
    assert.match(conflictOut.hint ?? "", /references\/orchestrator-recovery\.md/);
    writeFileSync(join(wt, "package-lock.json"), "resolved\n");
    git(wt, "add", "package-lock.json");
    git(wt, "rebase", "--continue");
    // A commit made before the base is recorded again still counts as the skill's.
    writeFileSync(join(wt, "later.ts"), "export {};\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "fix: later");

    const done = ws("rebase", "--worktree", wt, "--base-ref", "main");
    assert.equal(done.status, 0, done.stderr);
    const out = JSON.parse(done.stdout) as { diffBaseSha: string; ownCommits: number };
    assert.equal(out.ownCommits, 2);
    assert.equal(out.diffBaseSha, git(wt, "rev-parse", "HEAD~2"));
    const scope = JSON.parse(ws("diff-scope", "--worktree", wt, "--base-sha", out.diffBaseSha).stdout) as { changedFiles: string[] };
    assert.deepEqual(scope.changedFiles.sort(), ["fix.ts", "later.ts"]);

    // A fix folded into Renovate's commit while resolving a conflict is refused.
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "package-lock.json"), "main 2\n");
    git(seed, "commit", "-q", "-am", "chore: dedupe again");
    git(seed, "push", "-q", "origin", "main");
    git(wt, "fetch", "-q", "origin", "main");
    tryGit(wt, "rebase", "origin/main");
    writeFileSync(join(wt, "package-lock.json"), "resolved 2\n");
    mkdirSync(join(wt, ".github", "workflows"), { recursive: true });
    writeFileSync(join(wt, ".github", "workflows", "ci.yml"), "on: push\n");
    git(wt, "add", "-A");
    git(wt, "rebase", "--continue");
    const sneaky = ws("rebase", "--worktree", wt, "--base-ref", "main");
    assert.notEqual(sneaky.status, 0);
    assert.match(sneaky.stderr, /Renovate's commits change `\.github\/workflows\/ci\.yml`, which they didn't before/);
  });

  test("rebase ignores trailer-adding git hooks and keeps the anchor even after a hooked manual rebase (D53)", () => {
    const tmp = mkTemp();
    const hooksDir = join(tmp, "hooks");
    mkdirSync(hooksDir);
    const hook = join(hooksDir, "prepare-commit-msg");
    writeFileSync(hook, "#!/bin/sh\nprintf '\\nCo-authored-by: Hook User <hook@example.com>\\n' >> \"$1\"\n");
    chmodSync(hook, 0o755);
    const gitconfig = join(tmp, "gitconfig");
    writeFileSync(gitconfig, `[core]\n\thooksPath = ${hooksDir}\n`);

    const env = {
      ...isolatedEnv(tmp),
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_AUTHOR_NAME: "renovate[bot]",
      GIT_AUTHOR_EMAIL: "renovate[bot]@users.noreply.github.com",
      GIT_COMMITTER_NAME: "T",
      GIT_COMMITTER_EMAIL: "t@e.x",
    };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const seed = join(tmp, "seed");
    const origin = join(tmp, "origin.git");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "package.json"), "{\"v\":1}\n");
    git(seed, "add", "-A");
    git(seed, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "init");
    git(seed, "clone", "--bare", "-q", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "checkout", "-q", "-b", "renovate/minimatch");
    writeFileSync(join(seed, "package.json"), "{\"v\":2}\n");
    git(seed, "add", "-A");
    git(seed, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "chore(deps): update minimatch to v11 [security]");
    git(seed, "push", "-q", "origin", "renovate/minimatch");

    // Advance main so the rebase must replay Renovate's commit.
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "README.md"), "# moved\n");
    git(seed, "add", "-A");
    git(seed, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "docs: update readme");
    git(seed, "push", "-q", "origin", "main");

    const init = runCli(["init-run", "--mode", "dry-run", "--repos", "acme/app"], env);
    const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
    upsertPrState(runDir, "acme/app", 185, { headRef: "renovate/minimatch", baseRef: "main" });
    const ws = (...args: string[]) => runCli(["workspace", ...args, "--run-dir", runDir, "--repo", "acme/app", "--pr", "185"], env);
    const wt = (JSON.parse(ws("prepare", "--run-id", runId, "--head-ref", "renovate/minimatch", "--remote-url", origin).stdout) as { worktreeDir: string }).worktreeDir;

    // 1. workspace rebase suppresses user hooks: Renovate's message stays untouched and anchor matches.
    const reb = ws("rebase", "--worktree", wt, "--base-ref", "main");
    assert.equal(reb.status, 0, reb.stderr);
    const rebased = JSON.parse(reb.stdout) as { headSha: string; diffBaseSha: string; ownCommits: number; anchorMissing?: boolean };
    assert.equal(rebased.anchorMissing, undefined);
    assert.equal(rebased.ownCommits, 0);
    assert.equal(rebased.diffBaseSha, rebased.headSha);
    assert.doesNotMatch(git(wt, "log", "-1", "--format=%B"), /Co-authored-by: Hook User/);
    const scope = JSON.parse(ws("diff-scope", "--worktree", wt, "--base-sha", rebased.diffBaseSha).stdout) as { hasEdits: boolean; changedFiles: string[] };
    assert.equal(scope.hasEdits, false);
    assert.deepEqual(scope.changedFiles, []);

    // 2. Even if a manual git rebase runs WITH the hook enabled (appending a trailer to Renovate's commit),
    // subject-based anchoring still finds Renovate's commit below the Worker's edit.
    writeFileSync(join(wt, "fix.ts"), "export {};\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "fix: adapt");
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "NOTES.md"), "moved again\n");
    git(seed, "add", "-A");
    git(seed, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "docs: notes");
    git(seed, "push", "-q", "origin", "main");
    git(wt, "fetch", "-q", "origin", "main");
    git(wt, "rebase", "-q", "origin/main");
    assert.match(git(wt, "log", "-1", "--format=%B", "HEAD~1"), /Co-authored-by: Hook User/);

    const afterManual = ws("rebase", "--worktree", wt, "--base-ref", "main");
    assert.equal(afterManual.status, 0, afterManual.stderr);
    const parsedManual = JSON.parse(afterManual.stdout) as { diffBaseSha: string; ownCommits: number; anchorMissing?: boolean };
    assert.equal(parsedManual.anchorMissing, undefined);
    assert.equal(parsedManual.ownCommits, 1);
    assert.equal(parsedManual.diffBaseSha, git(wt, "rev-parse", "HEAD~1"));
    const scope2 = JSON.parse(ws("diff-scope", "--worktree", wt, "--base-sha", parsedManual.diffBaseSha).stdout) as { changedFiles: string[] };
    assert.deepEqual(scope2.changedFiles, ["fix.ts"]);
  });

  test("pr-only never pushes a rebase without edits", () => {
    const tmp = mkTemp();
    const env = { ...isolatedEnv(tmp), GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x" };
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" }).trim();
    const seed = join(tmp, "seed");
    const origin = join(tmp, "origin.git");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "app.txt"), "v1\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "init");
    git(seed, "clone", "--bare", "-q", seed, origin);
    git(seed, "remote", "add", "origin", origin);
    git(seed, "checkout", "-q", "-b", "renovate/bar");
    writeFileSync(join(seed, "package.json"), "{}\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "chore(deps): bar");
    const renovateSha = git(seed, "rev-parse", "HEAD");
    git(seed, "push", "-q", "origin", "renovate/bar");
    git(seed, "checkout", "-q", "main");
    writeFileSync(join(seed, "README.md"), "# hi\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "docs");
    git(seed, "push", "-q", "origin", "main");

    const init = runCli(["init-run", "--mode", "pr-only", "--repos", "acme/app"], env);
    const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
    upsertPrState(runDir, "acme/app", 6, { headRef: "renovate/bar", baseRef: "main", discoveredHeadSha: renovateSha });
    const prep = JSON.parse(
      runCli(["workspace", "prepare", "--repo", "acme/app", "--run-id", runId, "--run-dir", runDir, "--pr", "6",
        "--head-ref", "renovate/bar", "--remote-url", origin], env).stdout,
    ) as { worktreeDir: string };
    const reb = JSON.parse(
      runCli(["workspace", "rebase", "--worktree", prep.worktreeDir, "--base-ref", "main", "--run-dir", runDir,
        "--repo", "acme/app", "--pr", "6"], env).stdout,
    ) as { diffBaseSha: string };
    assert.equal(
      runCli(["workspace", "diff-scope", "--worktree", prep.worktreeDir, "--base-sha", reb.diffBaseSha,
        "--repo", "acme/app", "--run-dir", runDir, "--pr", "6"], env).status,
      0,
    );
    const push = runCli(
      ["workspace", "push", "--run-dir", runDir, "--repo", "acme/app", "--pr", "6", "--worktree", prep.worktreeDir,
        "--head-ref", "renovate/bar", "--force-with-lease"],
      env,
    );
    assert.equal(push.status, 0, push.stderr);
    const out = JSON.parse(push.stdout) as { pushed: boolean; skipped?: boolean; prHeadSha?: string };
    assert.equal(out.pushed, false);
    assert.equal(out.skipped, true);
    assert.equal(out.prHeadSha, renovateSha);
    assert.equal(git(origin, "rev-parse", "renovate/bar"), renovateSha);
  });

  test("config summary previews a run: mode source, scope, PR counts, agents, per-repo comments", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const outside = join(tmp, "not-a-repo");
    mkdirSync(outside);

    // No config, no repo: built-in defaults and no scope.
    const bare = runCli(["config", "summary"], env, outside);
    assert.equal(bare.status, 0, bare.stderr);
    assert.match(bare.stdout, /Mode: +dry-run \(built-in default\)/);
    assert.match(bare.stdout, /Scope: +none: not inside a GitHub repo/);
    assert.match(bare.stdout, /Verifier: +native \(this agent\); runs as a subagent/);
    assert.match(bare.stdout, /Config: .*\(not found; built-in defaults\)/);

    const cfgDir = join(tmp, "cfg", "renovate-update-dependencies");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        orchestration: { mode: "pr-only" },
        agents: { roles: { verifier: { harness: "claude", model: "claude-opus-5-5" } } },
        repos: { "acme/game": { github: { post_comments: "all", attach_screenshots: true } } },
      }),
    );
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho 4\n");
    chmodSync(join(bin, "gh"), 0o755);
    const ghEnv = { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` };

    const fromConfig = runCli(["config", "summary", "--repos", "acme/game,acme/api"], ghEnv, outside);
    assert.equal(fromConfig.status, 0, fromConfig.stderr);
    assert.match(fromConfig.stdout, /Mode: +pr-only \(from your config\)/);
    assert.match(fromConfig.stdout, /acme\/game: 4 open Renovate PRs; acme\/api: 4 open Renovate PRs/);
    assert.match(fromConfig.stdout, /Verifier: +claude \/ claude-opus-5-5; guarded/);
    assert.match(
      fromConfig.stdout,
      /Comments: +acme\/game: all, screenshots attached; acme\/api: never\n/,
    );

    // Repeated --repos accumulate, like init-run; settings that agree collapse to one line.
    writeFileSync(
      join(cfgDir, "config.json"),
      JSON.stringify({
        github: { post_comments: "all" },
        scope: { include_repos: ["game*"] },
        repos: { "acme/api": { merge_strategy: "rebase" } },
      }),
    );
    const repeated = runCli(["config", "summary", "--repos", "acme/game", "--repos", "acme/api"], ghEnv, outside);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.match(repeated.stdout, /Scope: +acme\/game, acme\/api/);
    // dry-run (the default here) never posts, whatever post_comments says.
    assert.match(repeated.stdout, /Comments: +none: dry-run never posts \(post_comments: all, no screenshots\)/);
    // Per-repo overrides show per repo.
    assert.match(
      repeated.stdout,
      /Merge: +acme\/game: squash; agent never edits \.github\/workflows\/\*\*; acme\/api: rebase;/,
    );
    const owner = runCli(["config", "summary", "--owner", "acme"], ghEnv, outside);
    assert.match(owner.stdout, /every repo of acme with open Renovate PRs \(only game\*\)/);

    // A required sandbox the verifier can't have blocks a real run, but not plan-only.
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ policy: { verifier_sandbox: "required" } }));
    const blocked = runCli(["config", "summary", "--repo", "acme/api", "--json"], ghEnv, outside);
    assert.match((JSON.parse(blocked.stdout) as { verifierIsolation: string }).verifierIsolation, /preflight will fail/);
    const planned = runCli(["config", "summary", "--repo", "acme/api", "--plan-only", "--json"], ghEnv, outside);
    assert.match((JSON.parse(planned.stdout) as { verifierIsolation: string }).verifierIsolation, /plan-only runs no Verifier/);

    const json = runCli(["config", "summary", "--owner", "acme", "--mode", "autonomous", "--json"], ghEnv, outside);
    assert.equal(json.status, 0, json.stderr);
    const parsed = JSON.parse(json.stdout) as { mode: string; modeSource: string; scope: { kind: string; owner?: string } };
    assert.equal(parsed.mode, "autonomous");
    assert.equal(parsed.modeSource, "from this invocation");
    assert.equal(parsed.scope.kind, "owner");
    assert.equal(parsed.scope.owner, "acme");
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

  test("safe-merge keeps a dry-run run in dry-run even without --dry-run, and honors autonomous run.json mode when --mode is omitted", () => {
    const tmp = mkTemp();
    const env = isolatedEnv(tmp);
    const sha = "a".repeat(40);
    const init = runCli(["init-run", "--mode", "dry-run", "--repos", "acme/app"], env, tmp);
    assert.equal(init.status, 0, init.stderr);
    const { runDir } = JSON.parse(init.stdout) as { runDir: string };

    // Seed PR state in runDir (safe-merge rejects missing state).
    const seeded = runCli(
      [
        "emit",
        "--run-dir",
        runDir,
        "--repo",
        "acme/app",
        "--pr",
        "1",
        "--phase",
        "queued",
        "--head-sha",
        sha,
      ],
      env,
      tmp,
    );
    assert.equal(seeded.status, 0, seeded.stderr);

    const res = runCli(
      [
        "safe-merge",
        "--repo",
        "acme/app",
        "--pr",
        "1",
        "--expected-sha",
        sha,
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

    // An autonomous run with NO --mode flag on safe-merge must NOT downgrade to dry-run.
    const autoInit = runCli(
      ["init-run", "--mode", "autonomous", "--repos", "acme/app"],
      env,
      tmp,
    );
    assert.equal(autoInit.status, 0, autoInit.stderr);
    const { runDir: autoDir } = JSON.parse(autoInit.stdout) as { runDir: string };
    runCli(
      [
        "emit",
        "--run-dir",
        autoDir,
        "--repo",
        "acme/app",
        "--pr",
        "2",
        "--phase",
        "queued",
        "--head-sha",
        sha,
      ],
      env,
      tmp,
    );
    const bin = join(tmp, "bin-auto");
    mkdirSync(bin, { recursive: true });
    const fakeGh = join(bin, "gh");
    writeFileSync(
      fakeGh,
      "#!/bin/sh\necho 'fake-gh-invoked-for-live-mode' >&2\nexit 1\n",
    );
    chmodSync(fakeGh, 0o755);
    const autoRes = runCli(
      [
        "safe-merge",
        "--run-dir",
        autoDir,
        "--repo",
        "acme/app",
        "--pr",
        "2",
        "--expected-sha",
        sha,
      ],
      { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      tmp,
    );
    // Live GitHub query was attempted (not short-circuited into dry-run).
    assert.equal(autoRes.status, 1);
    assert.match(autoRes.stderr, /fake-gh-invoked-for-live-mode/);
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

  test("emit validates strict 40-char HEAD_SHA, workspace diff-scope/push enforce guards, spawn --check and report work", () => {
    const tmp = mkTemp();
    const env = {
      ...isolatedEnv(tmp),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    // Set up a bare local origin + renovate branch to exercise prepare -> diff-scope -> push -> safe-merge -> report.
    const originDir = join(tmp, "origin.git");
    const seedDir = join(tmp, "seed");
    mkdirSync(seedDir, { recursive: true });
    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8" });
    git(seedDir, "init", "-q", "-b", "main");
    writeFileSync(join(seedDir, "app.ts"), "export const x = 1;\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "init");
    git(seedDir, "clone", "--bare", "-q", seedDir, originDir);
    git(seedDir, "remote", "add", "origin", originDir);
    git(seedDir, "checkout", "-q", "-b", "renovate/foo-2.x");
    writeFileSync(join(seedDir, "dep.txt"), "2.0.0\n");
    git(seedDir, "add", "-A");
    git(seedDir, "commit", "-q", "-m", "bump");
    git(seedDir, "push", "-q", "origin", "renovate/foo-2.x");

    const init = runCli(["init-run", "--mode", "pr-only", "--repos", "acme/app"], env, tmp);
    assert.equal(init.status, 0, init.stderr);
    const { runDir, meta } = JSON.parse(init.stdout) as {
      runDir: string;
      meta: { runId: string };
    };

    const prep = runCli(
      [
        "workspace",
        "prepare",
        "--repo",
        "acme/app",
        "--run-id",
        meta.runId,
        "--run-dir",
        runDir,
        "--pr",
        "4",
        "--head-ref",
        "renovate/foo-2.x",
        "--remote-url",
        originDir,
      ],
      env,
      tmp,
    );
    assert.equal(prep.status, 0, prep.stderr);
    const wt = JSON.parse(prep.stdout) as { worktreeDir: string; headSha: string };

    // Edit source + forbidden workflow file, commit, run diff-scope.
    mkdirSync(join(wt.worktreeDir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(wt.worktreeDir, "app.ts"), "export const x = 2;\n");
    writeFileSync(join(wt.worktreeDir, ".github", "workflows", "ci.yml"), "name: ci\n");
    git(wt.worktreeDir, "add", "-A");
    git(wt.worktreeDir, "commit", "-q", "-m", "migrate with forbidden touch");
    const dirtySha = git(wt.worktreeDir, "rev-parse", "HEAD").stdout.trim();

    const ds1 = runCli(
      [
        "workspace",
        "diff-scope",
        "--worktree",
        wt.worktreeDir,
        "--base-sha",
        wt.headSha,
        "--repo",
        "acme/app",
        "--run-dir",
        runDir,
        "--pr",
        "4",
      ],
      env,
      tmp,
    );
    assert.equal(ds1.status, 0, ds1.stderr);
    assert.deepEqual(JSON.parse(ds1.stdout).forbiddenTouches, [".github/workflows/ci.yml"]);

    // Attempting to erase forbiddenTouches/edited by passing --base-sha HEAD must fail!
    const dsBypass = runCli(
      [
        "workspace",
        "diff-scope",
        "--worktree",
        wt.worktreeDir,
        "--base-sha",
        dirtySha,
        "--repo",
        "acme/app",
        "--run-dir",
        runDir,
        "--pr",
        "4",
      ],
      env,
      tmp,
    );
    assert.equal(dsBypass.status, 1);
    assert.match(dsBypass.stderr, /Refusing to advance diff-scope base/);

    // workspace push rejects missing --run-dir/--repo/--pr (exit 2)
    const pushNoRun = runCli(
      ["workspace", "push", "--worktree", wt.worktreeDir, "--head-ref", "main"],
      env,
      tmp,
    );
    assert.equal(pushNoRun.status, 2);

    // workspace push rejects pushing to main (mismatching recorded headRef)
    const pushMain = runCli(
      [
        "workspace",
        "push",
        "--run-dir",
        runDir,
        "--repo",
        "acme/app",
        "--pr",
        "4",
        "--worktree",
        wt.worktreeDir,
        "--head-ref",
        "main",
      ],
      env,
      tmp,
    );
    assert.equal(pushMain.status, 1);
    assert.match(pushMain.stderr, /does not match recorded PR headRef/);

    // workspace push rejects forbiddenTouches
    const pushForbidden = runCli(
      [
        "workspace",
        "push",
        "--run-dir",
        runDir,
        "--repo",
        "acme/app",
        "--pr",
        "4",
        "--worktree",
        wt.worktreeDir,
        "--head-ref",
        "renovate/foo-2.x",
      ],
      env,
      tmp,
    );
    assert.equal(pushForbidden.status, 1);
    assert.match(pushForbidden.stderr, /forbidden path\(s\) modified/);

    // Legitimately remove the forbidden file, commit, and verify push fails until diff-scope is re-run
    git(wt.worktreeDir, "rm", "-q", ".github/workflows/ci.yml");
    git(wt.worktreeDir, "commit", "-q", "-m", "revert forbidden file");
    const cleanSha = git(wt.worktreeDir, "rev-parse", "HEAD").stdout.trim();

    const pushStale = runCli(
      [
        "workspace",
        "push",
        "--run-dir",
        runDir,
        "--repo",
        "acme/app",
        "--pr",
        "4",
        "--worktree",
        wt.worktreeDir,
        "--head-ref",
        "renovate/foo-2.x",
      ],
      env,
      tmp,
    );
    assert.equal(pushStale.status, 1);
    assert.match(pushStale.stderr, /does not match last checked diffScope\.headSha/);

    // Re-run diff-scope against the true worktreeBaseSha -> clean, then push succeeds using pr-only from run.json (no --mode flag!)
    const ds2 = runCli(
      [
        "workspace",
        "diff-scope",
        "--worktree",
        wt.worktreeDir,
        "--base-sha",
        wt.headSha,
        "--repo",
        "acme/app",
        "--run-dir",
        runDir,
        "--pr",
        "4",
      ],
      env,
      tmp,
    );
    assert.equal(ds2.status, 0, ds2.stderr);
    assert.deepEqual(JSON.parse(ds2.stdout).forbiddenTouches, []);

    const pushOk = runCli(
      [
        "workspace",
        "push",
        "--run-dir",
        runDir,
        "--repo",
        "acme/app",
        "--pr",
        "4",
        "--worktree",
        wt.worktreeDir,
        "--head-ref",
        "renovate/foo-2.x",
      ],
      env,
      tmp,
    );
    assert.equal(pushOk.status, 0, pushOk.stderr);
    assert.equal(JSON.parse(pushOk.stdout).pushed, true);
    assert.equal(JSON.parse(pushOk.stdout).mode, "pr-only");

    // emit rejects verifier.md without HEAD_SHA:
    const badVerifierMd = join(tmp, "bad-v.md");
    writeFileSync(badVerifierMd, "VERDICT: APPROVE\nSUMMARY: Missing sha\n");
    const emitNoSha = runCli(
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
        cleanSha,
        "--verifier-verdict",
        "APPROVE",
        "--verifier-file",
        badVerifierMd,
      ],
      env,
      tmp,
    );
    assert.equal(emitNoSha.status, 1);
    assert.match(emitNoSha.stderr, /missing required full 40-character HEAD_SHA/);

    // emit succeeds with exact 40-char HEAD_SHA
    const verifierMd = join(tmp, "v.md");
    writeFileSync(
      verifierMd,
      `VERDICT: APPROVE\nHEAD_SHA: ${cleanSha}\nSUMMARY: Clean migration.\n`,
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
        cleanSha,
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

    // safe-merge --dry-run verifies persisted verifier + diffScope and records dry-run-verified phase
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
        cleanSha,
        "--dry-run",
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

    // report generates report.md and report.html containing Dry-Run Verified
    const rep = runCli(["report", "--run-dir", runDir, "--finalize"], env, tmp);
    assert.equal(rep.status, 0, rep.stderr);
    const repOut = JSON.parse(rep.stdout) as {
      mdPath: string;
      htmlPath: string;
      counts: { dryRunVerified: number };
    };
    assert.equal(existsSync(repOut.mdPath), true);
    assert.equal(existsSync(repOut.htmlPath), true);
    assert.equal(repOut.counts.dryRunVerified, 1);
  });
});

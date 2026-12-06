import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { NO_HOST_ENV } from "./host-env.ts";
import { createDefaultConfig, loadConfig } from "../scripts/lib/config.ts";
import { configUsesRemoteExecution } from "../scripts/lib/executors/index.ts";
import { hostTag, parseSandboxName, reapCandidates, sandboxName, sandboxUsage, stateRootOf } from "../scripts/lib/sandbox.ts";
import { initRun, readEvents, readPrState, sandboxCommandLabel, upsertPrState } from "../scripts/lib/state.ts";
import { buildPrViewExtras } from "../scripts/lib/run-view.ts";
import { remoteCwd } from "../scripts/commands/sandbox.ts";
import type { HarnessSpec } from "../scripts/lib/harnesses.ts";
import type { SandboxRecord } from "../scripts/lib/types.ts";
import { resolveVerifierIsolation } from "../scripts/lib/verifier-guard.ts";

const cliPath = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));
const fakeBoat = fileURLToPath(new URL("./fake-boat.mjs", import.meta.url));
chmodSync(fakeBoat, 0o755);

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "rud-sandbox-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

interface Fixture {
  tmp: string;
  env: Record<string, string>;
  boatDir: string;
  worktree: string;
  runDir: string;
  runId: string;
}

function runCli(args: string[], env: Record<string, string>, cwd?: string) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...NO_HOST_ENV, ...env },
    cwd: cwd ?? tmpdir(),
  });
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).replace(/\n$/, "");
}

function setup(options: { config?: Record<string, unknown>; mode?: string; boatEnv?: Record<string, string> } = {}): Fixture {
  const tmp = mkTemp();
  const boatDir = join(tmp, "boat");
  const env: Record<string, string> = {
    XDG_CONFIG_HOME: join(tmp, "cfg"),
    XDG_STATE_HOME: join(tmp, "state"),
    XDG_CACHE_HOME: join(tmp, "cache"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    RUD_BOAT_BIN: fakeBoat,
    FAKE_BOAT_DIR: boatDir,
    RUD_BOAT_PROBE_MB: "1",
    ...(options.boatEnv ?? {}),
  };
  const cfgDir = join(tmp, "cfg", "renovate-update-dependencies");
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    join(cfgDir, "config.json"),
    JSON.stringify(options.config ?? { execution: { backend: "boat" } }),
  );

  const worktree = join(tmp, "wt");
  mkdirSync(join(worktree, "assets"), { recursive: true });
  git(tmp, "init", "-q", "-b", "main", worktree);
  writeFileSync(join(worktree, "a.txt"), "one\n");
  writeFileSync(join(worktree, "package.json"), '{"name":"x"}\n');
  writeFileSync(join(worktree, ".gitignore"), "*.log\nnode_modules/\n");
  writeFileSync(join(worktree, "assets", "big.bin"), Buffer.alloc(2048, 7));
  writeFileSync(join(worktree, "run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(worktree, "run.sh"), 0o755);
  git(worktree, "add", "-A");
  git(worktree, "commit", "-q", "-m", "init");

  const init = runCli(["init-run", "--mode", options.mode ?? "dry-run", "--repos", "acme/app", "--skip-preflight"], env);
  assert.equal(init.status, 0, init.stderr + init.stdout);
  const out = JSON.parse(init.stdout) as { runDir: string; runId: string };
  return { tmp, env, boatDir, worktree, runDir: out.runDir, runId: out.runId };
}

const target = (f: Fixture, pr = 1) => ["--run-dir", f.runDir, "--repo", "acme/app", "--pr", String(pr)];

function up(f: Fixture, pr = 1) {
  const res = runCli(["sandbox", "up", ...target(f, pr), "--worktree", f.worktree], f.env);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  return JSON.parse(res.stdout) as { sandbox: string; created: boolean; sync: { changed: boolean; full: boolean; tree: string } };
}

function remoteRepo(f: Fixture, id: string): string {
  return join(f.boatDir, id, "home", "repo");
}

function boatState(f: Fixture): { sandboxes: Record<string, Record<string, unknown>> } {
  return JSON.parse(readFileSync(join(f.boatDir, "state.json"), "utf8"));
}

function record(f: Fixture, pr = 1): SandboxRecord {
  const sb = readPrState(f.runDir, "acme/app", pr)?.sandbox;
  assert.ok(sb, "sandbox recorded in state.json");
  return sb;
}

/**
 * Replaces the fixture's worktree with one made the way `workspace prepare`
 * makes it: a bare mirror (origin/* refs) and a worktree on the PR branch.
 * History: c1-c2-c3 on main, the PR branches at c3 (r1, r2), main moves on (c4).
 */
function setupMirror(f: Fixture): { origin: string; mirror: string; c: Record<string, string> } {
  const origin = join(f.tmp, "origin");
  git(f.tmp, "init", "-q", "-b", "main", origin);
  const c: Record<string, string> = {};
  const commit = (name: string, file: string, body: string) => {
    writeFileSync(join(origin, file), body);
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", name);
    c[name] = git(origin, "rev-parse", "HEAD");
  };
  writeFileSync(join(origin, ".gitignore"), "node_modules/\n");
  commit("c1", "a.txt", "one\n");
  commit("c2", "secret-history.txt", "only in old history\n");
  commit("c3", "package.json", '{"name":"x"}\n');
  git(origin, "checkout", "-q", "-b", "renovate/dep");
  commit("r1", "package.json", '{"name":"x","dependencies":{"dep":"2"}}\n');
  commit("r2", "lock.txt", "dep@2\n");
  git(origin, "checkout", "-q", "main");
  commit("c4", "b.txt", "main moved\n");

  const mirror = join(f.tmp, "mirror.git");
  git(f.tmp, "clone", "-q", "--bare", origin, mirror);
  git(f.tmp, "--git-dir", mirror, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(f.tmp, "--git-dir", mirror, "fetch", "-q", "--prune", "origin");
  rmSync(f.worktree, { recursive: true, force: true });
  git(f.tmp, "--git-dir", mirror, "worktree", "add", "-q", "-B", "renovate-work/x/pr-1", f.worktree, "refs/remotes/origin/renovate/dep");
  upsertPrState(f.runDir, "acme/app", 1, { baseRef: "main" });
  return { origin, mirror, c };
}

describe("sandbox naming and reaping", () => {
  test("names carry the run id and host tag and parse back", () => {
    const name = sandboxName("20261205-061252-abc123", "Acme/My.App", 42, "0f0f0f");
    assert.equal(name, "rud-20261205-061252-abc123-0f0f0f-acme-my-app-42");
    assert.deepEqual(parseSandboxName(name), { runId: "20261205-061252-abc123", tag: "0f0f0f" });
    assert.equal(parseSandboxName("rud-spike-acme-1"), null);
    assert.equal(parseSandboxName("rud-base-builder-20261205T061252Z"), null);
    assert.equal(parseSandboxName("web-stack"), null);
  });

  test("reap picks finished, missing, idle and old runs of this host only", () => {
    const stateRoot = mkTemp();
    const now = new Date();
    const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
    const live = initRun({ stateRoot, mode: "dry-run", repos: ["a/b"], configSources: [], keepRuns: 20, now, runId: "20261205-110000-aaaaaa" });
    const done = initRun({ stateRoot, mode: "dry-run", repos: ["a/b"], configSources: [], keepRuns: 20, now, runId: "20261205-100000-bbbbbb" });
    const meta = JSON.parse(readFileSync(join(done.runDir, "run.json"), "utf8"));
    writeFileSync(join(done.runDir, "run.json"), JSON.stringify({ ...meta, finishedAt: now.toISOString() }));
    const tag = "123abc";
    const sb = (name: string, createdAt = ago(30)) => ({ id: `bx_${name.length}${name.slice(-3)}`, name, state: "ready", createdAt });
    const list = [
      sb(sandboxName(live.meta.runId, "a/b", 1, tag)),
      sb(sandboxName(done.meta.runId, "a/b", 2, tag)),
      sb(sandboxName("20261201-000000-cccccc", "a/b", 3, tag)),
      sb(sandboxName(live.meta.runId, "a/b", 4, tag), ago(25 * 60)),
      sb(sandboxName(done.meta.runId, "a/b", 5, "ffffff")),
      sb("web-stack"),
    ];
    const picked = reapCandidates(list, { stateRoot, now, idleMs: 2 * 3600_000, tag });
    assert.deepEqual(
      picked.map((p) => [p.name.endsWith("-1") ? 1 : Number(p.name.slice(-1)), p.reason]),
      [
        [2, "run finished"],
        [3, "run not found on this host"],
        [4, "older than 24h"],
      ],
    );
    const forRun = reapCandidates(list, { stateRoot, now, idleMs: 0, tag, runId: live.meta.runId });
    assert.deepEqual(forRun.map((p) => p.name.slice(-1)), ["1", "4"]);
  });
});

describe("execution config", () => {
  test("defaults to local and validates boat settings", () => {
    const d = createDefaultConfig();
    assert.equal(d.execution.backend, "local");
    assert.equal(d.execution.boat.snapshot, "renovate-base");
    assert.equal(d.execution.boat.inbound, "this-host");
    const tmp = mkTemp();
    const write = (cfg: unknown) => {
      const p = join(tmp, `c${Math.random()}.json`);
      writeFileSync(p, JSON.stringify(cfg));
      return p;
    };
    assert.throws(() => loadConfig({ configPath: write({ execution: { backend: "cloud" } }) }), /local or boat/);
    assert.throws(() => loadConfig({ configPath: write({ execution: { boat: { ttl_minutes: 5 } } }) }), /between 10 and 720/);
    assert.throws(() => loadConfig({ configPath: write({ execution: { boat: { inbound: "open" } } }) }), /this-host or environment/);
    assert.throws(() => loadConfig({ configPath: write({ execution: { boat: { snapshot: "a b" } } }) }), /letters, digits/);
    assert.throws(
      () => loadConfig({ configPath: write({ repos: { "a/b": { execution: { sync_exclude: ["../x"] } } } }) }),
      /invalid path/,
    );
  });

  test("a repo's own file can keep commands local but never send them to boat", () => {
    const tmp = mkTemp();
    const repoRoot = join(tmp, "r");
    mkdirSync(repoRoot);
    const opPath = join(tmp, "op.json");
    writeFileSync(join(repoRoot, ".renovate-update-dependencies.json"), JSON.stringify({ execution: { backend: "boat", sync_exclude: ["assets"] } }));
    writeFileSync(opPath, JSON.stringify({}));
    const local = loadConfig({ configPath: opPath, repo: "a/b", repoRoot });
    assert.equal(local.execution.backend, "local");
    assert.deepEqual(local.sync_exclude, ["assets"]);

    writeFileSync(opPath, JSON.stringify({ execution: { backend: "boat" } }));
    writeFileSync(join(repoRoot, ".renovate-update-dependencies.json"), JSON.stringify({ execution: { backend: "local" } }));
    assert.equal(loadConfig({ configPath: opPath, repo: "a/b", repoRoot }).execution.backend, "local");

    writeFileSync(opPath, JSON.stringify({ repos: { "a/b": { execution: { backend: "boat" } } } }));
    rmSync(join(repoRoot, ".renovate-update-dependencies.json"));
    assert.equal(loadConfig({ configPath: opPath, repo: "a/b", repoRoot }).execution.backend, "boat");
  });
});

describe("sandbox accounting and scope", () => {
  test("a replaced sandbox stops counting time when it is replaced", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    const base: SandboxRecord = {
      provider: "boat",
      id: "bx_a",
      name: "rud-x",
      snapshot: "renovate-base",
      type: "default",
      createdAt: "2026-12-05T11:00:00Z",
      expiresAt: "2026-12-05T13:00:00Z",
      worktreeDir: "/w",
    };
    assert.equal(sandboxUsage(base, now).live, true);
    assert.equal(Math.round(sandboxUsage(base, now).minutes), 60);
    const replaced = sandboxUsage({ ...base, replacedAt: "2026-12-05T11:10:00Z", replacedReason: "gone" }, now);
    assert.equal(replaced.live, false);
    assert.equal(Math.round(replaced.minutes), 10);
  });

  test("exec --cwd takes a repo subfolder or a folder under the sandbox home", () => {
    assert.equal(remoteCwd(undefined), "repo");
    assert.equal(remoteCwd("packages/web"), "repo/packages/web");
    assert.equal(remoteCwd("./packages/web"), "repo/packages/web");
    // A baseline checkout lives at ~/baseline (worker playbook), outside the repo.
    assert.equal(remoteCwd("~/baseline"), "baseline");
    assert.equal(remoteCwd("~/baseline/"), "baseline");
    assert.throws(() => remoteCwd("~"), /name a folder/);
    assert.throws(() => remoteCwd("~/../etc"), /\.\./);
    assert.throws(() => remoteCwd("/etc"), /absolute/);
  });

  test("a run needs remote execution only for its own repos", () => {
    const cfg = createDefaultConfig();
    cfg.repos = { "acme/boaty": { execution: { backend: "boat" } } } as typeof cfg.repos;
    assert.equal(configUsesRemoteExecution(cfg, ["acme/app"]), false);
    assert.equal(configUsesRemoteExecution(cfg, ["acme/app", "acme/boaty"]), true);
    assert.equal(configUsesRemoteExecution(cfg), true);
    cfg.execution.backend = "boat";
    cfg.repos = { "acme/app": { execution: { backend: "local" } } } as typeof cfg.repos;
    assert.equal(configUsesRemoteExecution(cfg, ["acme/app"]), false);
  });
});

describe("verifier isolation with remote execution", () => {
  test("a remote-execution PR's verifier runs guarded (it needs the network), or refuses under required", async () => {
    const spec = { harness: "codex", model: "m" } as unknown as HarnessSpec;
    assert.deepEqual(await resolveVerifierIsolation(spec, "if-available", {}, { remoteExecution: true }), { isolation: "guarded" });
    const required = await resolveVerifierIsolation(spec, "required", {}, { remoteExecution: true });
    assert.ok("error" in required);
    assert.match(required.error, /remote sandbox, which a network-less OS sandbox cannot reach/);
  });
});

describe("cli.ts sandbox (fake boat)", () => {
  test("up syncs tracked, changed and untracked files, never ignored ones, into a --no-env sandbox", () => {
    const f = setup();
    writeFileSync(join(f.worktree, "a.txt"), "one\nedited\n");
    writeFileSync(join(f.worktree, "new.txt"), "untracked\n");
    writeFileSync(join(f.worktree, "debug.log"), "ignored\n");

    const res = up(f);
    assert.equal(res.created, true);
    assert.equal(res.sync.full, true);
    const repo = remoteRepo(f, res.sandbox);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "one\nedited\n");
    assert.equal(readFileSync(join(repo, "new.txt"), "utf8"), "untracked\n");
    assert.equal(existsSync(join(repo, "debug.log")), false);
    assert.equal(existsSync(join(repo, "assets", "big.bin")), true);
    assert.equal(git(repo, "rev-parse", "HEAD^{tree}"), res.sync.tree);
    // The sandbox's commit is the host's sync commit: same SHA on both sides.
    assert.equal(git(repo, "rev-parse", "HEAD"), record(f).syncedCommit);
    // The worktree's own index and HEAD are untouched.
    assert.match(git(f.worktree, "status", "--porcelain"), /^ M a\.txt\n\?\? new\.txt$/);

    const created = boatState(f).sandboxes[res.sandbox];
    assert.equal(created.noEnv, true);
    assert.equal(created.noSnapshots, true);
    assert.equal(created.from, "renovate-base");
    assert.equal(created.type, "default");
    // Inbound closed to all but this host (boat scp needs SSH from here).
    assert.equal(created.allowFrom, "me");
    assert.ok(String(created.name).startsWith(`rud-${f.runId}-${hostTag(stateRootOf(f.runDir))}-acme-app-1`));

    const rec = record(f);
    assert.equal(rec.id, res.sandbox);
    assert.equal(rec.worktreeDir, f.worktree);
    assert.equal(rec.syncedTree, res.sync.tree);

    // A second up reuses the live sandbox.
    const again = up(f);
    assert.equal(again.created, false);
    assert.equal(again.sandbox, res.sandbox);
    assert.equal(again.sync.changed, false);
  });

  test("exec syncs edits first, streams output and exits with the remote code", () => {
    const f = setup();
    const { sandbox } = up(f);
    writeFileSync(join(f.worktree, "a.txt"), "two\n");

    const cat = runCli(["sandbox", "exec", ...target(f), "--", "cat a.txt && echo to-stderr >&2"], f.env);
    assert.equal(cat.status, 0, cat.stderr);
    assert.equal(cat.stdout, "two\n");
    assert.match(cat.stderr, /to-stderr/);
    assert.match(cat.stderr, new RegExp(`\\[sandbox ${sandbox}\\] exit 0`));

    const failing = runCli(["sandbox", "exec", ...target(f), "--", "exit 7"], f.env);
    assert.equal(failing.status, 7);

    // Several arguments are quoted, not re-split by the remote shell.
    const argv = runCli(["sandbox", "exec", ...target(f), "--", "printf", "%s|", "a b", "c"], f.env);
    assert.equal(argv.stdout, "a b|c|");

    // --cwd is relative to the repo root.
    const cwd = runCli(["sandbox", "exec", ...target(f), "--cwd", "assets", "--", "ls"], f.env);
    assert.equal(cwd.stdout.trim(), "big.bin");
    const escape = runCli(["sandbox", "exec", ...target(f), "--cwd", "../..", "--", "ls"], f.env);
    assert.equal(escape.status, 2);

    // Unchanged worktree: nothing to send. A change: a thin incremental bundle.
    const noop = runCli(["sandbox", "sync", ...target(f)], f.env);
    assert.equal(JSON.parse(noop.stdout).sync.changed, false);
    writeFileSync(join(f.worktree, "a.txt"), "three\n");
    const inc = JSON.parse(runCli(["sandbox", "sync", ...target(f)], f.env).stdout).sync;
    assert.equal(inc.changed, true);
    assert.equal(inc.full, false);
    assert.equal(readFileSync(join(remoteRepo(f, sandbox), "a.txt"), "utf8"), "three\n");

    // Deleting a file locally deletes it remotely.
    rmSync(join(f.worktree, "run.sh"));
    runCli(["sandbox", "sync", ...target(f)], f.env);
    assert.equal(existsSync(join(remoteRepo(f, sandbox), "run.sh")), false);
  });

  test("sandbox-side changes are reported, and sync-back applies them to the worktree files", () => {
    const f = setup();
    const { sandbox } = up(f);
    const touch = runCli(
      ["sandbox", "exec", ...target(f), "--", "echo '{}' > package-lock.json && echo more >> a.txt && mkdir -p node_modules && touch node_modules/x"],
      f.env,
    );
    assert.equal(touch.status, 0, touch.stderr);
    assert.match(touch.stderr, /changed 2 file\(s\) in the sandbox only: a\.txt, package-lock\.json/);
    assert.equal(readFileSync(join(f.worktree, "a.txt"), "utf8"), "one\n");

    const back = runCli(["sandbox", "sync-back", ...target(f)], f.env);
    assert.equal(back.status, 0, back.stderr + back.stdout);
    const out = JSON.parse(back.stdout) as { applied: boolean; changes: Array<{ path: string }> };
    assert.equal(out.applied, true);
    assert.deepEqual(out.changes.map((c) => c.path).sort(), ["a.txt", "package-lock.json"]);
    assert.equal(readFileSync(join(f.worktree, "a.txt"), "utf8"), "one\nmore\n");
    assert.equal(readFileSync(join(f.worktree, "package-lock.json"), "utf8"), "{}\n");
    assert.equal(existsSync(join(f.worktree, "node_modules")), false);
    // Applied to files only; the Worker commits as usual.
    assert.match(git(f.worktree, "status", "--porcelain"), /^ M a\.txt\n\?\? package-lock\.json$/);
    // Both sides now hold the same tree: the next sync sends nothing.
    assert.equal(JSON.parse(runCli(["sandbox", "sync", ...target(f)], f.env).stdout).sync.changed, false);
    assert.equal(git(remoteRepo(f, sandbox), "rev-parse", "HEAD"), record(f).syncedCommit);

    // exec --sync-back does both in one go.
    const inline = runCli(["sandbox", "exec", ...target(f), "--sync-back", "--", "echo gen > gen.txt"], f.env);
    assert.equal(inline.status, 0, inline.stderr);
    assert.match(inline.stderr, /applied 1 changed file\(s\) to the worktree: gen\.txt/);
    assert.equal(readFileSync(join(f.worktree, "gen.txt"), "utf8"), "gen\n");
  });

  test("a sync discards sandbox-only changes that were not brought back", () => {
    const f = setup();
    const { sandbox } = up(f);
    runCli(["sandbox", "exec", ...target(f), "--", "echo stray > stray.txt && echo x >> a.txt"], f.env);
    writeFileSync(join(f.worktree, "b.txt"), "b\n");
    runCli(["sandbox", "sync", ...target(f)], f.env);
    const repo = remoteRepo(f, sandbox);
    assert.equal(existsSync(join(repo, "stray.txt")), false);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "one\n");
    assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "b\n");
  });

  test("the sandbox gets the real branch, origin/<base> and history back to the merge base", () => {
    const f = setup();
    const { origin, mirror, c } = setupMirror(f);
    const res = up(f);
    assert.equal(res.sync.full, true);
    const repo = remoteRepo(f, res.sandbox);
    // A clean worktree ships its real HEAD commit on the same branch name.
    assert.equal(git(repo, "rev-parse", "HEAD"), c.r2);
    assert.equal(git(repo, "symbolic-ref", "--short", "HEAD"), "renovate-work/x/pr-1");
    assert.equal(git(repo, "rev-parse", "origin/main"), c.c4);
    assert.equal(git(repo, "merge-base", "origin/main", "HEAD"), c.c3);
    assert.equal(git(repo, "log", "--format=%s", "origin/main..HEAD"), "r2\nr1");
    assert.equal(git(repo, "diff", "--name-only", "origin/main...HEAD"), "lock.txt\npackage.json");
    assert.equal(git(repo, "remote", "get-url", "origin"), "https://github.com/acme/app.git");
    // History stops at the merge base.
    assert.equal(git(repo, "rev-parse", "--is-shallow-repository"), "true");
    assert.equal(readFileSync(join(repo, ".git", "shallow"), "utf8").trim(), c.c3);
    assert.equal(spawnSync("git", ["cat-file", "-e", c.c2], { cwd: repo }).status, 1);
    // No temporary refs are left in the mirror.
    assert.equal(git(f.tmp, "--git-dir", mirror, "for-each-ref", "refs/rud-sync"), "");

    // Uncommitted edits: a sync commit on top of the real HEAD.
    writeFileSync(join(f.worktree, "a.txt"), "edited\n");
    let sync = JSON.parse(runCli(["sandbox", "sync", ...target(f)], f.env).stdout).sync;
    assert.equal(sync.full, false);
    assert.equal(git(repo, "rev-parse", "HEAD^"), c.r2);
    assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "edited\n");

    // The Worker commits: the sandbox gets that real commit, thin.
    git(f.worktree, "commit", "-q", "-am", "w1");
    const w1 = git(f.worktree, "rev-parse", "HEAD");
    sync = JSON.parse(runCli(["sandbox", "sync", ...target(f)], f.env).stdout).sync;
    assert.equal(sync.full, false);
    assert.equal(git(repo, "rev-parse", "HEAD"), w1);
    assert.equal(git(repo, "status", "--porcelain"), "");

    // The base moves and the worktree is rebased onto it: still thin, still right.
    writeFileSync(join(origin, "c.txt"), "c5\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "c5");
    git(f.tmp, "--git-dir", mirror, "fetch", "-q", "origin");
    git(f.worktree, "rebase", "-q", "origin/main");
    sync = JSON.parse(runCli(["sandbox", "sync", ...target(f)], f.env).stdout).sync;
    assert.equal(sync.full, false);
    assert.equal(git(repo, "rev-parse", "HEAD"), git(f.worktree, "rev-parse", "HEAD"));
    assert.equal(git(repo, "merge-base", "origin/main", "HEAD"), git(origin, "rev-parse", "main"));
    assert.equal(readFileSync(join(repo, "c.txt"), "utf8"), "c5\n");

    // The sandbox lost its repo (or the thin bundle does not fit): the next sync seeds again.
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    writeFileSync(join(f.worktree, "a.txt"), "again\n");
    sync = JSON.parse(runCli(["sandbox", "sync", ...target(f)], f.env).stdout).sync;
    assert.equal(sync.full, true);
    assert.equal(git(repo, "rev-parse", "HEAD^"), git(f.worktree, "rev-parse", "HEAD"));
    assert.equal(git(repo, "rev-parse", "HEAD^{tree}"), sync.tree);
  });

  test("sync_exclude leaves paths out of the upload and still round-trips", () => {
    const f = setup({ config: { execution: { backend: "boat" }, repos: { "acme/app": { execution: { sync_exclude: ["assets"] } } } } });
    const { sandbox } = up(f);
    const repo = remoteRepo(f, sandbox);
    assert.equal(existsSync(join(repo, "assets")), false);
    assert.equal(existsSync(join(repo, "a.txt")), true);
    const res = runCli(["sandbox", "exec", ...target(f), "--sync-back", "--", "true"], f.env);
    assert.match(res.stderr, /no files changed/);
    assert.equal(existsSync(join(f.worktree, "assets", "big.bin")), true);
  });

  test("pull copies proof into prs/<id>/proof and refuses paths outside the sandbox home", () => {
    const f = setup();
    up(f);
    runCli(["sandbox", "exec", ...target(f), "--", "echo png > shot.png"], f.env);
    const pulled = runCli(["sandbox", "pull", ...target(f), "--from", "shot.png", "--name", "home.png"], f.env);
    assert.equal(pulled.status, 0, pulled.stderr);
    const file = JSON.parse(pulled.stdout).file as string;
    assert.ok(file.endsWith(join("proof", "home.png")));
    assert.equal(readFileSync(file, "utf8"), "png\n");
    assert.equal(runCli(["sandbox", "pull", ...target(f), "--from", "/etc/passwd"], f.env).status, 2);
    assert.equal(runCli(["sandbox", "pull", ...target(f), "--from", "../x"], f.env).status, 2);

    // Several files: one archive, one transfer, each under its own name.
    runCli(["sandbox", "exec", ...target(f), "--", "mkdir -p ~/shots && echo a > ~/shots/a.png && echo b > ~/shots/b.png && ln -sf /etc/hostname ~/link.png"], f.env);
    const before = readFileSync(join(f.boatDir, "calls.log"), "utf8").split("\n").filter((l) => l.startsWith('["scp"')).length;
    const many = runCli(["sandbox", "pull", ...target(f), "--from", "~/shots/a.png", "--from", "~/shots/b.png", "--from", "a.txt"], f.env);
    assert.equal(many.status, 0, many.stderr);
    const files = JSON.parse(many.stdout).files as string[];
    assert.deepEqual(files.map((p) => p.split("/").pop()), ["a.png", "b.png", "a.txt"]);
    assert.equal(readFileSync(files[1], "utf8"), "b\n");
    const after = readFileSync(join(f.boatDir, "calls.log"), "utf8").split("\n").filter((l) => l.startsWith('["scp"')).length;
    assert.equal(after - before, 1);
    // Nothing left behind in the sandbox.
    assert.deepEqual(readdirSync(join(f.boatDir, record(f).id, "home", ".rud")).filter((n) => n.startsWith("pull")), []);
    // Refused: --name with several files, a duplicate name, a symlink.
    assert.equal(runCli(["sandbox", "pull", ...target(f), "--from", "~/shots/a.png", "--from", "~/shots/b.png", "--name", "x.png"], f.env).status, 2);
    const dup = runCli(["sandbox", "pull", ...target(f), "--from", "~/shots/a.png", "--from", "a.png"], f.env);
    assert.equal(dup.status, 1);
    assert.match(dup.stderr, /same name/);
    const link = runCli(["sandbox", "pull", ...target(f), "--from", "~/link.png", "--from", "~/shots/a.png"], f.env);
    assert.equal(link.status, 1);
    assert.match(link.stderr, /not a regular file/);
  });

  test("exec runs under pipefail, so a failing command before a pipe fails the exec", () => {
    const f = setup();
    up(f);
    const piped = runCli(["sandbox", "exec", ...target(f), "--", "false | tail -1"], f.env);
    assert.equal(piped.status, 1);
    assert.match(piped.stderr, /exit 1 in/);
  });

  test("detach starts a background process that status and kill reach", () => {
    const f = setup();
    up(f);
    const started = runCli(["sandbox", "exec", ...target(f), "--detach", "--", "sleep 30"], f.env);
    assert.equal(started.status, 0, started.stderr);
    const pid = JSON.parse(started.stdout).processId as number;
    const status = JSON.parse(runCli(["sandbox", "status", ...target(f), "--process", String(pid)], f.env).stdout);
    assert.equal(status.running, true);
    const killed = runCli(["sandbox", "kill", ...target(f), "--process", String(pid)], f.env);
    assert.equal(killed.status, 0, killed.stderr);
  });

  test("down deletes and records it; report --finalize deletes what is left", () => {
    const f = setup();
    const one = up(f, 1);
    const two = up(f, 2);
    const down = runCli(["sandbox", "down", ...target(f, 1)], f.env);
    assert.equal(down.status, 0, down.stderr);
    assert.equal(JSON.parse(down.stdout).deleted, true);
    assert.ok(record(f, 1).deletedAt);
    assert.equal(boatState(f).sandboxes[one.sandbox], undefined);
    assert.ok(boatState(f).sandboxes[two.sandbox]);

    // A sandbox deleted on purpose is not brought back by exec; `sandbox up` would.
    const exec = runCli(["sandbox", "exec", ...target(f, 1), "--", "true"], f.env);
    assert.equal(exec.status, 1);
    assert.match(exec.stderr, /was deleted .* run `sandbox up`/);
    assert.equal(Object.keys(boatState(f).sandboxes).length, 1);

    const fin = runCli(["report", "--run-dir", f.runDir, "--finalize"], f.env);
    assert.equal(fin.status, 0, fin.stderr);
    const out = JSON.parse(fin.stdout) as { sandboxes: { deleted: string[]; failed: unknown[] } };
    assert.deepEqual(out.sandboxes, { deleted: [two.sandbox], failed: [] });
    assert.deepEqual(boatState(f).sandboxes, {});
    assert.ok(record(f, 2).deletedAt);
  });

  test("exec creates the sandbox on first use from the prepared worktree, with the local install guards", () => {
    const f = setup();
    upsertPrState(f.runDir, "acme/app", 1, { worktreeDir: f.worktree, execution: "boat" });
    // This host's other variables (a harness's FORCE_COLOR) stay here.
    const env = { ...f.env, FORCE_COLOR: "1" };
    const first = runCli(
      ["sandbox", "exec", ...target(f), "--", "echo $npm_config_yes $npm_config_ignore_scripts $YARN_ENABLE_SCRIPTS $GIT_TERMINAL_PROMPT ${FORCE_COLOR:-unset}; cat a.txt"],
      env,
    );
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout, "false true false 0 unset\none\n");
    assert.match(first.stderr, /\[sandbox bx_fake001\] created for acme\/app#1/);
    assert.equal(record(f).worktreeDir, f.worktree);

    // Past its auto-stop deadline the sandbox is gone (boat erases it): the next exec starts a new one.
    const rec = record(f);
    upsertPrState(f.runDir, "acme/app", 1, { sandbox: { ...rec, expiresAt: new Date(Date.now() - 1000).toISOString() } });
    const state = boatState(f);
    delete state.sandboxes[rec.id];
    writeFileSync(join(f.boatDir, "state.json"), JSON.stringify(state));
    const again = runCli(["sandbox", "exec", ...target(f), "--no-sync", "--", "cat a.txt"], env);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(again.stdout, "one\n");
    assert.notEqual(record(f).id, rec.id);
    // The erased one is kept, so the report still counts its time.
    const history = readPrState(f.runDir, "acme/app", 1)?.sandboxHistory ?? [];
    assert.deepEqual(history.map((h) => [h.id, h.replacedReason]), [[rec.id, "gone (auto-stop deadline passed)"]]);

    // With policy.ignore_scripts off, only the npx guard goes along.
    const scripts = setup({ config: { execution: { backend: "boat" }, policy: { ignore_scripts: false } } });
    upsertPrState(scripts.runDir, "acme/app", 1, { worktreeDir: scripts.worktree });
    const loose = runCli(["sandbox", "exec", ...target(scripts), "--", "echo ${npm_config_yes}-${npm_config_ignore_scripts:-unset}"], scripts.env);
    assert.equal(loose.stdout, "false-unset\n", loose.stderr);
  });

  test("the step log and the dashboard see what ran in the sandbox", () => {
    const f = setup();
    upsertPrState(f.runDir, "acme/app", 1, { worktreeDir: f.worktree, execution: "boat" });
    assert.equal(runCli(["sandbox", "exec", ...target(f), "--", "cat a.txt"], f.env).status, 0);
    assert.equal(runCli(["sandbox", "exec", ...target(f), "--", "exit 3"], f.env).status, 3);
    const bg = JSON.parse(runCli(["sandbox", "exec", ...target(f), "--detach", "--", "sleep 30"], f.env).stdout);

    const rec = record(f);
    assert.deepEqual(rec.running, []);
    assert.equal(rec.lastCommand?.command, "exit 3");
    assert.equal(rec.lastCommand?.exitCode, 3);
    assert.deepEqual(rec.background?.map((b) => [b.command, b.processId]), [["sleep 30", bg.processId]]);

    const notes = readEvents(f.runDir).flatMap((e) => e.details ?? []);
    assert.ok(notes.includes("Project commands run in a boat.dev sandbox"), notes.join("\n"));
    assert.ok(notes.includes(`Sandbox started: ${rec.id} (boat.dev, default)`), notes.join("\n"));
    assert.ok(notes.some((n) => /^In sandbox: cat a\.txt → exit 0 \(\d+\.\ds\)$/.test(n)), notes.join("\n"));
    assert.ok(notes.some((n) => /^In sandbox: exit 3 → exit 3 /.test(n)), notes.join("\n"));
    assert.ok(notes.includes(`In sandbox, in the background: sleep 30 (process ${bg.processId})`), notes.join("\n"));

    const view = buildPrViewExtras(null, readPrState(f.runDir, "acme/app", 1)!, null).sandbox!;
    assert.equal(view.status, "running");
    assert.deepEqual(view.background, [{ command: "sleep 30", processId: bg.processId }]);
    assert.deepEqual({ ...view.last, durationMs: 0 }, { command: "exit 3", exitCode: 3, durationMs: 0 });

    runCli(["sandbox", "kill", ...target(f), "--process", String(bg.processId)], f.env);
    assert.deepEqual(record(f).background, []);
    runCli(["sandbox", "down", ...target(f)], f.env);
    assert.ok(readEvents(f.runDir).some((e) => (e.details ?? []).some((n) => n.startsWith(`Sandbox deleted: ${rec.id} after`))));
    assert.equal(buildPrViewExtras(null, readPrState(f.runDir, "acme/app", 1)!, null).sandbox?.status, "deleted");
  });

  test("commands are one short line in notes", () => {
    assert.equal(sandboxCommandLabel("npm ci &&\n  npm test\t--run"), "npm ci && npm test --run");
    assert.equal(sandboxCommandLabel("x".repeat(100)).length, 80);
    assert.ok(sandboxCommandLabel("x".repeat(100)).endsWith("…"));
  });

  test("workspace cleanup deletes the PR's sandbox with its worktree", () => {
    const f = setup();
    const wt = join(f.env.XDG_CACHE_HOME, "renovate-update-dependencies", "worktrees", f.runId, "acme__app__3");
    mkdirSync(wt, { recursive: true });
    git(wt, "init", "-q", "-b", "main");
    writeFileSync(join(wt, "a.txt"), "x\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "x");
    const res = runCli(["sandbox", "up", ...target(f, 3), "--worktree", wt], f.env);
    assert.equal(res.status, 0, res.stderr);
    const id = JSON.parse(res.stdout).sandbox as string;

    const clean = runCli(["workspace", "cleanup", "--repo", "acme/app", "--worktree", wt, ...target(f, 3).slice(0, 2), "--pr", "3"], f.env);
    assert.equal(clean.status, 0, clean.stderr);
    assert.deepEqual(JSON.parse(clean.stdout).sandbox, { id, deleted: true });
    assert.equal(boatState(f).sandboxes[id], undefined);
    assert.ok(record(f, 3).deletedAt);

    const report = runCli(["report", "--run-dir", f.runDir], f.env);
    assert.equal(report.status, 0, report.stderr);
    const md = readFileSync(join(f.runDir, "report.md"), "utf8");
    assert.match(md, /\*\*Remote execution:\*\* 1 boat\.dev sandbox, <1 min, est\. \$0\.0\d+ \(machine time at list price\)/);
    assert.match(md, new RegExp(`\\| \`${id}\`( on \\S+)? \\| default \\| <1 min, est\\. \\$[0-9.]+ \\| deleted \\|`));
  });

  test("inbound: environment leaves the network policy to the boat environment", () => {
    const f = setup({ config: { execution: { backend: "boat", boat: { environment: "renovate", inbound: "environment" } } } });
    const { sandbox } = up(f);
    const created = boatState(f).sandboxes[sandbox];
    assert.equal(created.environment, "renovate");
    assert.equal(created.allowFrom, undefined);
  });

  test("a sync with nothing to send still discards files changed only in the sandbox", () => {
    const f = setup();
    const { sandbox } = up(f);
    assert.equal(runCli(["sandbox", "exec", ...target(f), "--", "echo X >> a.txt && echo stray > stray.txt"], f.env).status, 0);
    // The host is unchanged; the next command must still see the worktree's files.
    const cat = runCli(["sandbox", "exec", ...target(f), "--", "cat a.txt; ls stray.txt 2>/dev/null || echo no-stray"], f.env);
    assert.equal(cat.stdout, "one\nno-stray\n", cat.stderr);
    assert.match(cat.stderr, /discarded files changed only in the sandbox/);
    // Nothing to discard: no note, no change.
    const again = JSON.parse(runCli(["sandbox", "sync", ...target(f)], f.env).stdout).sync;
    assert.equal(again.changed, false);
    assert.equal(git(remoteRepo(f, sandbox), "status", "--porcelain"), "");
  });

  test("sync-back keeps the changes retryable when the download fails, and exec fails when nothing applies", () => {
    const f = setup();
    const { sandbox } = up(f);
    runCli(["sandbox", "exec", ...target(f), "--", "echo gen > gen.txt"], f.env);
    const failed = runCli(["sandbox", "sync-back", ...target(f)], { ...f.env, FAKE_BOAT_FAIL_DOWNLOAD: "1" });
    assert.notEqual(failed.status, 0);
    assert.equal(existsSync(join(f.worktree, "gen.txt")), false);
    // The sandbox did not move on: a retry brings the change back.
    const retry = runCli(["sandbox", "sync-back", ...target(f)], f.env);
    assert.equal(retry.status, 0, retry.stderr + retry.stdout);
    assert.deepEqual(JSON.parse(retry.stdout).changes.map((c: { path: string }) => c.path), ["gen.txt"]);
    assert.equal(readFileSync(join(f.worktree, "gen.txt"), "utf8"), "gen\n");

    // The command passes but its change cannot be applied (the worktree moved on): exec fails.
    writeFileSync(join(f.worktree, "a.txt"), "host edit\n");
    const conflict = runCli(["sandbox", "exec", ...target(f), "--no-sync", "--sync-back", "--", "echo sandbox edit > a.txt"], f.env);
    assert.equal(conflict.status, 1, conflict.stderr);
    assert.match(conflict.stderr, /NOT applied 1 changed file\(s\)/);
    assert.equal(readFileSync(join(f.worktree, "a.txt"), "utf8"), "host edit\n");
    assert.ok(sandbox);
  });

  test("sync-back refuses symlinks from the sandbox", () => {
    const f = setup();
    up(f);
    const res = runCli(["sandbox", "exec", ...target(f), "--sync-back", "--", "ln -s /etc/hostname evil-link"], f.env);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /refused: the sandbox's changes add or change a symlink or submodule/);
    assert.equal(existsSync(join(f.worktree, "evil-link")), false);
  });

  test("with sync_exclude the sandbox gets the filtered tree alone, never history holding the excluded files", () => {
    const f = setup({ config: { execution: { backend: "boat" }, repos: { "acme/app": { execution: { sync_exclude: ["lock.txt"] } } } } });
    setupMirror(f);
    const excludedBlob = git(f.worktree, "rev-parse", "HEAD:lock.txt");
    const res = up(f);
    const repo = remoteRepo(f, res.sandbox);
    assert.equal(existsSync(join(repo, "lock.txt")), false);
    assert.notEqual(spawnSync("git", ["cat-file", "-e", excludedBlob], { cwd: repo }).status, 0);
    assert.equal(git(repo, "rev-list", "--count", "--all"), "1");
    assert.equal(spawnSync("git", ["rev-parse", "--verify", "-q", "origin/main"], { cwd: repo }).status, 1);
    assert.equal(readFileSync(join(repo, "package.json"), "utf8"), '{"name":"x","dependencies":{"dep":"2"}}\n');
  });

  test("a boat start that fails after creating a sandbox deletes it", () => {
    const f = setup({ boatEnv: { FAKE_BOAT_FAIL_AFTER_CREATE: "1", RUD_BOAT_POLL_MS: "5" } });
    const res = runCli(["sandbox", "up", ...target(f), "--worktree", f.worktree], f.env);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /sandbox failed to start/);
    assert.deepEqual(boatState(f).sandboxes, {});
  });

  test("single-file pull validates --name instead of trimming it", () => {
    const f = setup();
    up(f);
    runCli(["sandbox", "exec", ...target(f), "--", "echo png > shot.png"], f.env);
    assert.equal(runCli(["sandbox", "pull", ...target(f), "--from", "shot.png", "--name", "../x.png"], f.env).status, 2);
    assert.equal(runCli(["sandbox", "pull", ...target(f), "--from", "shot.png", "--name", "sub/x.png"], f.env).status, 2);
  });

  test("a sandbox on a host that corrupts data is deleted and replaced, and stays in the report", () => {
    const f = setup({ boatEnv: { FAKE_BOAT_CORRUPT: "1", RUD_BOAT_POLL_MS: "5" } });
    const res = up(f);
    assert.equal(res.sandbox, "bx_fake002");
    const state = readPrState(f.runDir, "acme/app", 1)!;
    assert.equal(state.sandbox?.id, "bx_fake002");
    assert.ok(state.sandbox?.host, "host recorded from the probe");
    const [bad] = state.sandboxHistory ?? [];
    assert.equal(bad.id, "bx_fake001");
    assert.match(bad.replacedReason ?? "", /failed its integrity check on host .*: the same 1 MB file hashed differently twice/);
    assert.ok(bad.deletedAt);
    assert.equal(boatState(f).sandboxes.bx_fake001, undefined);
    // The good sandbox is synced and usable.
    assert.equal(readFileSync(join(remoteRepo(f, "bx_fake002"), "a.txt"), "utf8"), "one\n");
    assert.ok(readEvents(f.runDir).some((e) => (e.details ?? []).some((n) => n.startsWith("Sandbox replaced: bx_fake001: sandbox bx_fake001 failed its integrity check"))));

    runCli(["sandbox", "down", ...target(f)], f.env);
    assert.equal(runCli(["report", "--run-dir", f.runDir], f.env).status, 0);
    const md = readFileSync(join(f.runDir, "report.md"), "utf8");
    assert.match(md, /\*\*Remote execution:\*\* 2 boat\.dev sandboxes/);
    assert.match(md, /\| `bx_fake001` on \S+ \| default \| [^|]+ \| replaced: sandbox bx_fake001 failed its integrity check/);
    assert.match(md, /\| `bx_fake002` on \S+ \| default \| [^|]+ \| deleted \|/);
    const view = buildPrViewExtras(null, readPrState(f.runDir, "acme/app", 1)!, null).sandbox!;
    assert.equal(view.replaced[0].id, "bx_fake001");
  });

  test("two corrupt sandboxes in a row stop with an error and leave none running", () => {
    const f = setup({ boatEnv: { FAKE_BOAT_CORRUPT: "1,2", RUD_BOAT_POLL_MS: "5" } });
    const res = runCli(["sandbox", "up", ...target(f), "--worktree", f.worktree], f.env);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /failed its integrity check.*a second sandbox failed too/);
    assert.deepEqual(boatState(f).sandboxes, {});
    const state = readPrState(f.runDir, "acme/app", 1)!;
    assert.equal(state.sandbox, undefined);
    assert.deepEqual(state.sandboxHistory?.map((h) => [h.id, Boolean(h.deletedAt)]), [["bx_fake001", true], ["bx_fake002", true]]);
  });

  test("a sandbox that will not delete is reported, not hidden", () => {
    const f = setup();
    const { sandbox } = up(f);
    const env = { ...f.env, FAKE_BOAT_UNDELETABLE: "1", RUD_BOAT_POLL_MS: "5" };
    const down = runCli(["sandbox", "down", ...target(f)], env);
    assert.equal(down.status, 1);
    assert.match(JSON.parse(down.stdout).error, /still ready after delete/);
    assert.equal(record(f).deletedAt, undefined);
    const fin = runCli(["report", "--run-dir", f.runDir, "--finalize"], env);
    assert.equal(fin.status, 0, fin.stderr);
    assert.equal(JSON.parse(fin.stdout).sandboxes.failed[0].id, sandbox);
  });

  test("refuses plan-only runs and repos whose backend is local", () => {
    const planOnly = setup({ mode: "plan-only" });
    const res = runCli(["sandbox", "up", ...target(planOnly), "--worktree", planOnly.worktree], planOnly.env);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /plan-only/);

    const local = setup({ config: {} });
    const res2 = runCli(["sandbox", "up", ...target(local), "--worktree", local.worktree], local.env);
    assert.equal(res2.status, 1);
    assert.match(res2.stderr, /execution\.backend is "local"/);
    assert.equal(existsSync(join(local.boatDir, "state.json")), false, "no boat call for a local repo");

    // The PR's own config file can pull a repo back to local.
    const own = setup();
    writeFileSync(join(own.worktree, ".renovate-update-dependencies.json"), JSON.stringify({ execution: { backend: "local" } }));
    const res3 = runCli(["sandbox", "up", ...target(own), "--worktree", own.worktree], own.env);
    assert.equal(res3.status, 1);
    assert.match(res3.stderr, /execution\.backend is "local"/);
  });

  test("init-run refuses when boat is not ready, and reaps this host's stale sandboxes", () => {
    const tmp = mkTemp();
    const cfgDir = join(tmp, "cfg", "renovate-update-dependencies");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ execution: { backend: "boat" } }));
    const boatDir = join(tmp, "boat");
    const env = {
      XDG_CONFIG_HOME: join(tmp, "cfg"),
      XDG_STATE_HOME: join(tmp, "state"),
      XDG_CACHE_HOME: join(tmp, "cache"),
      GIT_CONFIG_GLOBAL: "/dev/null",
      RUD_BOAT_BIN: fakeBoat,
      FAKE_BOAT_DIR: boatDir,
    };
    const args = ["init-run", "--mode", "dry-run", "--repos", "acme/app", "--skip-preflight"];

    const signedOut = runCli(args, { ...env, FAKE_BOAT_SIGNED_OUT: "1" });
    assert.equal(signedOut.status, 1);
    assert.match(JSON.parse(signedOut.stdout).error, /not signed in/);
    const noSnap = runCli(args, { ...env, FAKE_BOAT_NO_SNAPSHOT: "1" });
    assert.equal(noSnap.status, 1);
    assert.match(JSON.parse(noSnap.stdout).error, /saved snapshot "renovate-base" not found where this API key can see it/);

    // The environment must exist, be visible to this key and inject nothing of the owner's.
    const withEnv = (environment: string, envs?: unknown[]) => {
      writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ execution: { backend: "boat", boat: { environment } } }));
      return runCli(args, { ...env, ...(envs ? { FAKE_BOAT_ENVS: JSON.stringify(envs) } : {}) });
    };
    const missing = withEnv("nope");
    assert.equal(missing.status, 1);
    assert.match(JSON.parse(missing.stdout).error, /environment "nope" does not exist or this API key cannot use it \(it can use: base, renovate\)/);
    const unsafe = withEnv("base");
    assert.equal(unsafe.status, 1);
    assert.match(JSON.parse(unsafe.stdout).error, /not marked safe for third parties/);
    const scopedKey = withEnv("", [{ name: "renovate", isDefault: false, safeForThirdParties: true }]);
    assert.equal(scopedKey.status, 1);
    assert.match(JSON.parse(scopedKey.stdout).error, /cannot use the account's default environment; set it to one of: renovate/);
    const good = withEnv("renovate");
    assert.equal(good.status, 0, good.stdout);
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ execution: { backend: "boat" } }));

    mkdirSync(boatDir, { recursive: true });
    // Names carry a tag of this host, user and state root.
    const root = join(tmp, "state", "renovate-update-dependencies");
    const stale = sandboxName("20200101-000000-abcdef", "acme/app", 9, hostTag(root));
    const otherHost = sandboxName("20200101-000000-abcdef", "acme/app", 9, hostTag(root) === "000000" ? "111111" : "000000");
    // A run under another state root on this machine (tests, a scratch setup) is not this root's to reap.
    const otherRoot = sandboxName("20200101-000000-abcdef", "acme/app", 9, hostTag(join(tmp, "elsewhere")));
    assert.notEqual(hostTag(join(tmp, "elsewhere")), hostTag(root));
    const recent = new Date().toISOString();
    writeFileSync(
      join(boatDir, "state.json"),
      JSON.stringify({
        seq: 0,
        sandboxes: {
          bx_stale: { id: "bx_stale", name: stale, state: "ready", createdAt: recent },
          bx_other: { id: "bx_other", name: otherHost, state: "ready", createdAt: recent },
          bx_root: { id: "bx_root", name: otherRoot, state: "ready", createdAt: recent },
          bx_user: { id: "bx_user", name: "my-own-box", state: "ready", createdAt: recent },
        },
      }),
    );
    const ok = runCli(args, env);
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    const out = JSON.parse(ok.stdout) as { sandboxes: { reaped: Array<{ id: string; deleted: boolean; reason: string }> } };
    assert.deepEqual(out.sandboxes.reaped.map((r) => [r.id, r.deleted, r.reason]), [["bx_stale", true, "run not found on this host"]]);
    assert.deepEqual(Object.keys(boatState({ boatDir } as Fixture).sandboxes).sort(), ["bx_other", "bx_root", "bx_user"]);

    // plan-only never touches boat.
    const plan = runCli(["init-run", "--plan-only", "--repos", "acme/app", "--skip-preflight"], { ...env, FAKE_BOAT_SIGNED_OUT: "1" });
    assert.equal(plan.status, 0, plan.stderr + plan.stdout);
  });
});

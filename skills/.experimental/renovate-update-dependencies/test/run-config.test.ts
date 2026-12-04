import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { listProofFiles } from "../scripts/commands/report.ts";
import { flattenOverrides } from "../scripts/commands/summary.ts";
import {
  applyConfigOverrides,
  createDefaultConfig,
  loadConfig,
  overriddenRepoKeys,
  parseConfigOverrides,
  REPO_CONFIG_FILENAME,
  settableConfigKeys,
} from "../scripts/lib/config.ts";
import {
  assertRepoLease,
  claimRepoLease,
  LEASE_IDLE_MS,
  releaseRunLeases,
  stateRootForRunDir,
} from "../scripts/lib/leases.ts";
import { finishRun, initRun, withFileLock } from "../scripts/lib/state.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-runcfg-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("--set overrides", () => {
  test("parses typed values into a nested object", () => {
    assert.deepEqual(
      parseConfigOverrides([
        "github.post_comments=all",
        "github.attach_screenshots=true",
        "orchestration.max_parallel_repos=2",
        'policy.forbid_paths=["infra/**","deploy/*.yml"]',
        "agents.roles.verifier.model=claude-opus-5-5",
      ]),
      {
        github: { post_comments: "all", attach_screenshots: true },
        orchestration: { max_parallel_repos: 2 },
        policy: { forbid_paths: ["infra/**", "deploy/*.yml"] },
        agents: { roles: { verifier: { model: "claude-opus-5-5" } } },
      },
    );
  });

  test("rejects unknown keys, per-repo keys, the mode, and bad values", () => {
    assert.throws(() => parseConfigOverrides(["github.post_comment=all"]), /unknown config key/);
    assert.throws(() => parseConfigOverrides(["repos.acme/app.github.post_comments=all"]), /per-repo/);
    assert.throws(() => parseConfigOverrides(["orchestration.mode=autonomous"]), /--mode/);
    assert.throws(() => parseConfigOverrides(["github.post_comments=sometimes"]), /post_comments/);
    assert.throws(() => parseConfigOverrides(["github.attach_screenshots"]), /key=value/);
    assert.ok(!settableConfigKeys().includes("orchestration.mode"));
    assert.ok(settableConfigKeys().includes("orchestration.worker_dispatch"));
  });

  test("can tighten safety settings but never loosen them", () => {
    const base = createDefaultConfig();
    const tightened = applyConfigOverrides(
      base,
      parseConfigOverrides(['policy.forbid_paths=["infra/**"]', "policy.min_action_age_days=14"]),
    );
    // Lists are added to, so the default workflow guard stays.
    assert.deepEqual(tightened.policy.forbid_paths, [".github/workflows/**", "infra/**"]);
    assert.equal(tightened.policy.min_action_age_days, 14);
    assert.throws(
      () => applyConfigOverrides(base, parseConfigOverrides(["policy.ignore_scripts=false"])),
      /only tighten.*policy\.ignore_scripts/,
    );
    assert.throws(
      () => applyConfigOverrides(base, parseConfigOverrides(["policy.min_action_age_days=1"])),
      /min_action_age_days/,
    );
  });

  test("merge-policy and scope guards can only tighten too", () => {
    const base = createDefaultConfig();
    base.policy.auto_merge_source_migrations = false;
    base.policy.bias = "conservative";
    base.scope.include_repos = ["acme/a", "acme/b"];
    base.scope.exclude_repos = ["acme/secret"];
    for (const set of [
      "policy.auto_merge_source_migrations=true",
      "policy.bias=upgrade",
      "scope.include_repos=[]",
      'scope.include_repos=["acme/a","acme/c"]',
    ]) {
      assert.throws(() => applyConfigOverrides(base, parseConfigOverrides([set])), /only tighten/, set);
    }
    const next = applyConfigOverrides(
      base,
      parseConfigOverrides(['scope.exclude_repos=["acme/other"]', 'scope.include_repos=["acme/a"]', "policy.merge_strategy=rebase"]),
    );
    assert.deepEqual(next.scope.exclude_repos, ["acme/secret", "acme/other"]);
    assert.deepEqual(next.scope.include_repos, ["acme/a"]);
    assert.equal(next.policy.merge_strategy, "rebase");
  });

  test("monitor settings are not run settings", () => {
    assert.throws(() => parseConfigOverrides(["monitor.keep_runs=1"]), /unknown config key/);
  });

  test("names a repo's own settings that a --set replaces", () => {
    assert.deepEqual(
      overriddenRepoKeys(
        { github: { post_comments: "never", hold_label: "x" }, merge_strategy: "merge" },
        { github: { post_comments: "all", attach_screenshots: true }, policy: { merge_strategy: "squash" } },
      ),
      ["policy.merge_strategy", "github.post_comments"],
    );
    assert.deepEqual(overriddenRepoKeys(undefined, { github: { post_comments: "all" } }), []);
  });

  test("a role override keeps the role's other settings", () => {
    const base = createDefaultConfig();
    base.agents.roles.verifier = { harness: "claude", model: "claude-opus-5-5" };
    const next = applyConfigOverrides(base, parseConfigOverrides(["agents.roles.verifier.effort=high"]));
    assert.deepEqual(next.agents.roles.verifier, { harness: "claude", model: "claude-opus-5-5", effort: "high" });
  });

  test("worker_dispatch is validated", () => {
    assert.equal(createDefaultConfig().orchestration.worker_dispatch, "subagents");
    assert.throws(() => parseConfigOverrides(["orchestration.worker_dispatch=threads"]), /worker_dispatch/);
  });

  test("flattens back to key=value for the summary", () => {
    assert.deepEqual(flattenOverrides({ github: { post_comments: "all", attach_screenshots: true } }), [
      "github.post_comments=all",
      "github.attach_screenshots=true",
    ]);
  });
});

describe("run config snapshot", () => {
  const setup = () => {
    const tmp = mkTemp();
    const globalPath = join(tmp, "config.json");
    writeFileSync(
      globalPath,
      JSON.stringify({ repos: { "acme/app": { github: { post_comments: "holds-only" } } } }),
    );
    const env = { RENOVATE_UPDATE_DEPENDENCIES_CONFIG: globalPath };
    const configOverrides = parseConfigOverrides(["github.post_comments=all", "github.attach_screenshots=true"]);
    const { runDir } = initRun({
      stateRoot: join(tmp, "state"),
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [globalPath],
      keepRuns: 5,
      configSnapshot: JSON.parse(readFileSync(globalPath, "utf8")),
      configOverrides,
    });
    return { tmp, globalPath, env, runDir };
  };

  test("init-run writes the snapshot and records the overrides", () => {
    const { runDir } = setup();
    assert.ok(existsSync(join(runDir, "config.json")));
    const meta = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    assert.deepEqual(meta.configOverrides, { github: { post_comments: "all", attach_screenshots: true } });
  });

  test("run overrides beat the operator's per-repo entry", () => {
    const { env, runDir } = setup();
    const cfg = loadConfig({ env, runDir, repo: "acme/app" });
    assert.equal(cfg.github.post_comments, "all");
    assert.equal(cfg.github.attach_screenshots, true);
    assert.ok(cfg.config_sources.includes("run overrides (--set)"));
    // Without the run, the global file is unchanged.
    assert.equal(loadConfig({ env, repo: "acme/app" }).github.post_comments, "holds-only");
  });

  test("later edits to the global file never reach a run in progress", () => {
    const { env, runDir, globalPath } = setup();
    writeFileSync(globalPath, JSON.stringify({ policy: { merge_strategy: "rebase" } }));
    assert.equal(loadConfig({ env, runDir, repo: "acme/app" }).policy.merge_strategy, "squash");
    assert.equal(loadConfig({ env, repo: "acme/app" }).policy.merge_strategy, "rebase");
  });

  test("the repo's own file can still narrow a run override", () => {
    const { env, runDir, tmp } = setup();
    const repoRoot = join(tmp, "checkout");
    mkdirSync(repoRoot);
    writeFileSync(
      join(repoRoot, REPO_CONFIG_FILENAME),
      JSON.stringify({ github: { post_comments: "holds-only", attach_screenshots: false } }),
    );
    const cfg = loadConfig({ env, runDir, repo: "acme/app", repoRoot });
    assert.equal(cfg.github.post_comments, "holds-only");
    assert.equal(cfg.github.attach_screenshots, false);
  });
});

describe("repo leases", () => {
  const newRun = (stateRoot: string, mode: "autonomous" | "dry-run" = "autonomous") =>
    initRun({ stateRoot, mode, repos: ["acme/app"], configSources: [], keepRuns: 50 });

  test("a second live writing run is refused until the first finalizes", () => {
    const stateRoot = join(mkTemp(), "state");
    const a = newRun(stateRoot);
    const b = newRun(stateRoot);
    assert.equal(stateRootForRunDir(a.runDir), stateRoot);
    assert.equal(stateRootForRunDir(join(a.runDir, "prs", "..")), stateRoot);
    assert.ok(claimRepoLease({ stateRoot, repo: "acme/app", runId: a.meta.runId, mode: "autonomous" }).ok);
    // Renewing your own lease is fine.
    assert.ok(claimRepoLease({ stateRoot, repo: "acme/app", runId: a.meta.runId, mode: "autonomous" }).ok);
    const refused = claimRepoLease({ stateRoot, repo: "acme/app", runId: b.meta.runId, mode: "autonomous" });
    assert.equal(refused.ok, false);
    assert.throws(() => assertRepoLease(b.runDir, "acme/app", "autonomous"), /being worked on by run/);
    // Another repo is free.
    assert.ok(claimRepoLease({ stateRoot, repo: "acme/other", runId: b.meta.runId, mode: "autonomous" }).ok);

    finishRun(a.runDir);
    assert.deepEqual(releaseRunLeases(stateRoot, a.meta.runId), ["acme/app"]);
    assert.ok(claimRepoLease({ stateRoot, repo: "acme/app", runId: b.meta.runId, mode: "autonomous" }).ok);
  });

  test("a lease lapses when its run is finished or idle", () => {
    const stateRoot = join(mkTemp(), "state");
    const a = newRun(stateRoot);
    const b = newRun(stateRoot);
    claimRepoLease({ stateRoot, repo: "acme/app", runId: a.meta.runId, mode: "autonomous" });
    const later = new Date(Date.now() + LEASE_IDLE_MS + 60_000);
    assert.ok(claimRepoLease({ stateRoot, repo: "acme/app", runId: b.meta.runId, mode: "autonomous", now: later }).ok);

    const c = newRun(stateRoot);
    finishRun(b.runDir); // b never released its lease, but it is over.
    assert.ok(claimRepoLease({ stateRoot, repo: "acme/app", runId: c.meta.runId, mode: "autonomous" }).ok);
  });

  test("read-only runs never claim or get blocked", () => {
    const stateRoot = join(mkTemp(), "state");
    const writer = newRun(stateRoot);
    const reader = newRun(stateRoot, "dry-run");
    claimRepoLease({ stateRoot, repo: "acme/app", runId: writer.meta.runId, mode: "autonomous" });
    assert.doesNotThrow(() => assertRepoLease(reader.runDir, "acme/app", "dry-run"));
    assert.ok(!existsSync(join(stateRoot, "leases", "acme__app.json.lock")));
  });
});

describe("file locks", () => {
  const plantLock = (path: string, createdAt: number) =>
    writeFileSync(path, `${JSON.stringify({ pid: process.pid, createdAt, nonce: "other" })}\n`);

  test("a long-running live holder keeps its lock past staleMs when asked", () => {
    const lock = join(mkTemp(), "m.lock");
    plantLock(lock, Date.now() - 60_000);
    assert.throws(
      () => withFileLock(lock, () => 1, { staleMs: 1_000, timeoutMs: 100, expireLiveHolder: false }),
      /Timed out/,
    );
    // The default still recovers a lock a hung process held too long.
    assert.equal(withFileLock(lock, () => 2, { staleMs: 1_000, timeoutMs: 100 }), 2);
  });

  test("release never deletes a lock someone else now holds", () => {
    const lock = join(mkTemp(), "m.lock");
    withFileLock(lock, () => plantLock(lock, Date.now()));
    assert.ok(existsSync(lock));
  });
});

describe("report proof listing", () => {
  test("lists emitted proof first, then unemitted files in proof/", () => {
    const prDir = mkTemp();
    mkdirSync(join(prDir, "proof", "nested"), { recursive: true });
    for (const name of ["summary.txt", "b.png", "a.txt"]) writeFileSync(join(prDir, "proof", name), "x");
    assert.deepEqual(listProofFiles(prDir, ["proof/summary.txt"]), [
      "proof/summary.txt",
      join(prDir, "proof", "a.txt"),
      join(prDir, "proof", "b.png"),
    ]);
    assert.deepEqual(listProofFiles(join(prDir, "missing"), []), []);
  });
});

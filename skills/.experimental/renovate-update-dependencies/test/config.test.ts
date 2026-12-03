import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  getCacheRoot,
  getConfigPath,
  getStateRoot,
  loadConfig,
  REPO_CONFIG_FILENAME,
  shouldPostCommentForOutcome,
} from "../scripts/lib/config.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-cfg-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("config paths", () => {
  test("honors XDG and explicit env overrides", () => {
    const env = {
      XDG_CONFIG_HOME: "/tmp/xdg-cfg",
      XDG_STATE_HOME: "/tmp/xdg-state",
      XDG_CACHE_HOME: "/tmp/xdg-cache",
    };
    assert.equal(
      getConfigPath(env),
      "/tmp/xdg-cfg/renovate-update-dependencies/config.json",
    );
    assert.equal(
      getStateRoot(env),
      "/tmp/xdg-state/renovate-update-dependencies",
    );
    assert.equal(
      getCacheRoot(env),
      "/tmp/xdg-cache/renovate-update-dependencies",
    );

    assert.equal(
      getConfigPath({
        ...env,
        RENOVATE_UPDATE_DEPENDENCIES_CONFIG: "/custom/config.json",
      }),
      "/custom/config.json",
    );
  });
});

describe("loadConfig", () => {
  test("returns secure zero-config defaults when no file exists", () => {
    const dir = mkTemp();
    const cfg = loadConfig({ env: { XDG_CONFIG_HOME: dir } });
    assert.equal(cfg.orchestration.mode, "dry-run");
    assert.equal(cfg.policy.require_blind_verifier_on_edits, true);
    assert.equal(cfg.policy.respect_stability_days, true);
    assert.equal(cfg.policy.verify_pinned_action_age, true);
    assert.equal(cfg.policy.require_verified_action_timestamp, false);
    assert.equal(cfg.policy.min_action_age_days, 7);
    assert.equal(cfg.policy.ignore_scripts, true);
    assert.equal(cfg.policy.verifier_sandbox, "if-available");
    assert.equal(cfg.github.post_comments, "never");
    assert.equal(cfg.github.attach_screenshots, false);
    assert.equal(cfg.monitor.auto_launch, "none");
    assert.deepEqual(cfg.config_sources, ["built-in defaults"]);
  });

  test("applies global config, repo override, and CLI overrides in order", () => {
    const dir = mkTemp();
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        scope: { default_owner: "acme", exclude_repos: ["archived-*"] },
        github: { post_comments: "holds-only" },
        monitor: { auto_launch: "web", keep_runs: 10 },
        repos: {
          "acme/web": {
            merge_strategy: "merge",
            github: { post_comments: "all" },
            runtime_constraints: { production_node: "22.x" },
            verify: { commands: ["pnpm test"] },
          },
        },
      }),
    );

    const cfg = loadConfig({
      configPath: cfgPath,
      repo: "acme/web",
      cliOverrides: { mode: "dry-run" },
    });
    assert.equal(cfg.scope.default_owner, "acme");
    assert.equal(cfg.orchestration.mode, "dry-run");
    assert.equal(cfg.policy.merge_strategy, "merge");
    assert.equal(cfg.github.post_comments, "all");
    assert.equal(cfg.monitor.auto_launch, "web");
    assert.equal(cfg.runtime_constraints.production_node, "22.x");
    assert.deepEqual(cfg.verify.commands, ["pnpm test"]);
  });

  test("attach_proof is rejected with a pointer to attach_screenshots", () => {
    const dir = mkTemp();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ github: { attach_proof: true } }));
    assert.throws(() => loadConfig({ configPath: cfgPath }), /github\.attach_proof was renamed to attach_screenshots/);
    writeFileSync(cfgPath, JSON.stringify({ repos: { "acme/web": { github: { attach_proof: false } } } }));
    assert.throws(() => loadConfig({ configPath: cfgPath }), /attach_proof was renamed/);
  });

  test("screenshots can be enabled per repo globally, but a repo's own config can only turn them off", () => {
    const dir = mkTemp();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ repos: { "acme/game": { github: { attach_screenshots: true } } } }));
    assert.equal(loadConfig({ configPath: cfgPath, repo: "acme/game" }).github.attach_screenshots, true);
    assert.equal(loadConfig({ configPath: cfgPath, repo: "acme/other" }).github.attach_screenshots, false);

    const repoRoot = mkTemp();
    writeFileSync(join(repoRoot, REPO_CONFIG_FILENAME), JSON.stringify({ github: { attach_screenshots: true } }));
    assert.equal(
      loadConfig({ env: { XDG_CONFIG_HOME: mkTemp() }, repo: "acme/app", repoRoot }).github.attach_screenshots,
      false,
    );
    writeFileSync(join(repoRoot, REPO_CONFIG_FILENAME), JSON.stringify({ github: { attach_screenshots: false } }));
    assert.equal(
      loadConfig({ configPath: cfgPath, repo: "acme/game", repoRoot }).github.attach_screenshots,
      false,
    );
  });

  test("a repo's own config can post fewer comments than the operator allows, never more", () => {
    const repoRoot = mkTemp();
    writeFileSync(join(repoRoot, REPO_CONFIG_FILENAME), JSON.stringify({ github: { post_comments: "all" } }));
    assert.equal(
      loadConfig({ env: { XDG_CONFIG_HOME: mkTemp() }, repo: "acme/app", repoRoot }).github.post_comments,
      "never",
    );
    const dir = mkTemp();
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ github: { post_comments: "all" } }));
    writeFileSync(join(repoRoot, REPO_CONFIG_FILENAME), JSON.stringify({ github: { post_comments: "holds-only" } }));
    assert.equal(loadConfig({ configPath: cfgPath, repo: "acme/app", repoRoot }).github.post_comments, "holds-only");
  });

  test("repo-local config can tighten security guards but never weaken them", () => {
    const dir = mkTemp();
    const repoRoot = mkTemp();
    writeFileSync(
      join(repoRoot, REPO_CONFIG_FILENAME),
      JSON.stringify({
        policy: {
          respect_stability_days: false,
          verify_pinned_action_age: false,
          require_verified_action_timestamp: true,
          ignore_scripts: false,
          require_blind_verifier_on_edits: false,
          min_action_age_days: 1,
          forbid_paths: ["infra/**"],
          high_scrutiny_patterns: ["billing*"],
        },
        verify: { url: "http://localhost:3000" },
      }),
    );

    const cfg = loadConfig({
      env: { XDG_CONFIG_HOME: dir },
      repo: "acme/app",
      repoRoot,
    });
    assert.equal(cfg.policy.respect_stability_days, true);
    assert.equal(cfg.policy.verify_pinned_action_age, true);
    // Repo-local can tighten require_verified_action_timestamp from false -> true
    assert.equal(cfg.policy.require_verified_action_timestamp, true);
    assert.equal(cfg.policy.ignore_scripts, true);
    assert.equal(cfg.policy.require_blind_verifier_on_edits, true);
    assert.equal(cfg.policy.min_action_age_days, 7);
    assert.ok(cfg.policy.forbid_paths.includes(".github/workflows/**"));
    assert.ok(cfg.policy.forbid_paths.includes("infra/**"));
    assert.ok(cfg.policy.high_scrutiny_patterns.includes("billing*"));
    assert.equal(cfg.verify.url, "http://localhost:3000");
  });

  test("rejects invalid config values clearly", () => {
    const dir = mkTemp();
    const badPath = join(dir, "bad.json");
    writeFileSync(
      badPath,
      JSON.stringify({ orchestration: { mode: "yolo" } }),
    );
    assert.throws(() => loadConfig({ configPath: badPath }), /Invalid orchestration\.mode/);
    writeFileSync(badPath, JSON.stringify({ policy: { verifier_sandbox: "off" } }));
    assert.throws(() => loadConfig({ configPath: badPath }), /Invalid policy\.verifier_sandbox: off/);
    writeFileSync(badPath, JSON.stringify({ policy: { verifier_sandbox: "required" } }));
    assert.equal(loadConfig({ configPath: badPath }).policy.verifier_sandbox, "required");
  });
});

describe("shouldPostCommentForOutcome", () => {
  test("enforces comment policy tiers", () => {
    assert.equal(shouldPostCommentForOutcome("never", "held"), false);
    assert.equal(shouldPostCommentForOutcome("holds-only", "held"), true);
    assert.equal(shouldPostCommentForOutcome("holds-only", "migrated-merged"), false);
    assert.equal(shouldPostCommentForOutcome("migrated-and-holds", "migrated-merged"), true);
    assert.equal(shouldPostCommentForOutcome("migrated-and-holds", "ready-for-human-merge"), true);
    assert.equal(shouldPostCommentForOutcome("migrated-and-holds", "merged-clean"), false);
    assert.equal(shouldPostCommentForOutcome("all", "merged-clean"), true);
  });
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildRunSummary, formatRunSummary } from "../scripts/commands/summary.ts";
import { loadConfig, parseConfigOverrides, settableConfigKeys } from "../scripts/lib/config.ts";
import { initRun } from "../scripts/lib/state.ts";

describe("prune-dependencies config & summary", () => {
  test("loads defaults and enforces tighten-only repo-local config", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-cfg-"));
    try {
      const repoRoot = join(tmp, "repo");
      const cfgPath = join(tmp, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          scope: { default_owner: "acme", exclude_repos: ["acme/legacy"] },
          orchestration: { mode: "audit-only", max_candidates: 20 },
          agents: { roles: { verifier: "codex:gpt-6.2-sol@high" } },
        }),
      );
      const repoDir = mkdtempSync(join(tmp, "repo-"));
      writeFileSync(
        join(repoDir, ".prune-dependencies.json"),
        JSON.stringify({
          forbid_paths: ["infra/**"],
          ignore_scripts: false, // must NOT loosen global true
          max_candidates: 8,
        }),
      );

      const resolved = loadConfig({ configPath: cfgPath, repo: "acme/app", repoRoot: repoDir });
      assert.equal(resolved.scope.default_owner, "acme");
      assert.equal(resolved.orchestration.mode, "audit-only");
      assert.equal(resolved.orchestration.max_candidates, 8);
      assert.equal(resolved.policy.ignore_scripts, true);
      assert.ok(resolved.policy.forbid_paths.includes(".github/workflows/**"));
      assert.ok(resolved.policy.forbid_paths.includes("infra/**"));
      assert.deepEqual(resolved.agents.roles.verifier, {
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
      });
      void repoRoot;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("--set rejects unknown keys, loosening ignore_scripts, and verifier=self", () => {
    assert.ok(settableConfigKeys().includes("agents.roles.verifier"));
    assert.throws(() => parseConfigOverrides(["nope.key=1"]), /Unknown --set key/);
    assert.throws(
      () =>
        loadConfig({
          overrides: parseConfigOverrides(["policy.ignore_scripts=false"]),
        }),
      /cannot loosen safety/,
    );
    assert.throws(
      () =>
        loadConfig({
          overrides: parseConfigOverrides(["agents.roles.verifier=self"]),
        }),
      /cannot be "self"/,
    );
  });

  test("run snapshot isolates a running job from later global config edits", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-snap-"));
    try {
      const cfgPath = join(tmp, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ orchestration: { max_parallel: 2 } }));
      const { runDir } = initRun({
        stateRoot: tmp,
        mode: "dry-run",
        repos: ["acme/app"],
        configSources: [cfgPath],
        keepRuns: 10,
        configSnapshot: { orchestration: { max_parallel: 2 } },
        configOverrides: { "orchestration.max_candidates": "5" },
      });

      // Mutate global config afterwards; --run-dir still reads the snapshot.
      writeFileSync(cfgPath, JSON.stringify({ orchestration: { max_parallel: 9 } }));
      const fromRun = loadConfig({ runDir, configPath: cfgPath });
      assert.equal(fromRun.orchestration.max_parallel, 2);
      assert.equal(fromRun.orchestration.max_candidates, 5);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("buildRunSummary formats fleet and single-repo previews", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-sum-"));
    try {
      const cfgPath = join(tmp, "config.json");
      writeFileSync(
        cfgPath,
        JSON.stringify({
          scope: { default_owner: "acme", exclude_repos: ["acme/archive"] },
          agents: { roles: { worker: "self", verifier: "codex:gpt-6.2-sol@high" } },
        }),
      );
      const summary = buildRunSummary({
        scope: { repos: [], all: true },
        mode: "audit-only",
        configPath: cfgPath,
      });
      assert.equal(summary.scopeKind, "all");
      assert.equal(summary.owner, "acme");
      const text = formatRunSummary(summary);
      assert.match(text, /audit-only/);
      assert.match(text, /all repos of acme/);
      assert.match(text, /codex\/gpt-6\.2-sol · high/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

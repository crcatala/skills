import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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

function runCli(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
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
});

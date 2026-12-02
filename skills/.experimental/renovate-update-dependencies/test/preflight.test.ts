import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { preflightRunAgents, runSpawn } from "../scripts/commands/spawn.ts";
import { renderReportMarkdown } from "../scripts/commands/report.ts";
import {
  codexFailureDetail,
  detectIgnoredSettings,
  formatAgentLabel,
  probeHarness,
} from "../scripts/lib/harnesses.ts";
import { initRun, readPrState, readVerifierRecord } from "../scripts/lib/state.ts";

const cliPath = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-preflight-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function writeExecutable(filePath: string, content: string): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
}

/**
 * Fake codex: `--version` prints a version; `exec` appends its argv to
 * `<tmp>/codex-args.log`, then succeeds or fails per FAKE_CODEX_MODE.
 */
function fakeCodex(binDir: string, tmp: string): string {
  const argsLog = join(tmp, "codex-args.log");
  writeExecutable(
    join(binDir, "codex"),
    `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "codex-cli 9.9.9"; exit 0; fi
echo "$*" >> "${argsLog}"
cat > /dev/null
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
echo '{"type":"thread.started","thread_id":"thr-probe"}'
case "\${FAKE_CODEX_MODE:-ok}" in
  bad-model)
    echo '{"type":"error","message":"The '"'"'nope'"'"' model is not supported when using Codex with a ChatGPT account."}'
    echo '{"type":"turn.failed","error":{"message":"The '"'"'nope'"'"' model is not supported when using Codex with a ChatGPT account."}}'
    exit 1 ;;
  bad-effort)
    echo '{"type":"turn.failed","error":{"message":"{\\"type\\":\\"error\\",\\"error\\":{\\"message\\":\\"Invalid value: '"'"'bogus'"'"'. Supported values are: low, high.\\"}}"}}'
    exit 1 ;;
  verdict)
    printf 'VERDICT: APPROVE\\nHEAD_SHA: %s\\nSUMMARY: ok\\n' "$FAKE_SHA" > "$out" ;;
  *)
    printf 'OK' > "$out" ;;
esac
`,
  );
  return argsLog;
}

function fakeClaude(binDir: string): void {
  writeExecutable(
    join(binDir, "claude"),
    `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "2.0.0 (Claude Code)"; exit 0; fi
cat > /dev/null
case "\${FAKE_CLAUDE_MODE:-ok}" in
  bad-effort)
    printf '\\033[33mWarning: Unknown --effort value '"'"'bogus'"'"' — ignoring it and using the default effort. Valid values: low, medium, high.\\033[39m\\n' >&2
    echo '{"is_error":false,"result":"OK","modelUsage":{"claude-haiku-5-5":{}}}' ;;
  bad-model)
    echo '{"is_error":true,"result":"There'"'"'s an issue with the selected model (nope). It may not exist or you may not have access to it."}'
    exit 1 ;;
  *)
    echo '{"is_error":false,"result":"OK","modelUsage":{"claude-haiku-5-5":{}}}' ;;
esac
`,
  );
}

function fakePi(binDir: string): void {
  writeExecutable(
    join(binDir, "pi"),
    `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then echo "1.4.0"; exit 0; fi
cat > /dev/null
case "\${FAKE_PI_MODE:-ok}" in
  bad-thinking) echo 'Warning: Invalid thinking level "bogus". Valid values: off, low, high' >&2; echo OK ;;
  bad-model) echo 'Error: Model "nope" not found. Use --list-models to see available models.' >&2; exit 1 ;;
  *) echo OK ;;
esac
`,
  );
}

function setup() {
  const tmp = mkTemp();
  const binDir = join(tmp, "bin");
  mkdirSync(binDir, { recursive: true });
  const argsLog = fakeCodex(binDir, tmp);
  fakeClaude(binDir);
  fakePi(binDir);
  const env: NodeJS.ProcessEnv = {
    PATH: `${binDir}:/usr/bin:/bin`,
    HOME: join(tmp, "home"),
    XDG_CONFIG_HOME: join(tmp, "cfg"),
    XDG_STATE_HOME: join(tmp, "state"),
    XDG_CACHE_HOME: join(tmp, "cache"),
  };
  return { tmp, binDir, argsLog, env };
}

describe("output parsing helpers", () => {
  test("codexFailureDetail unwraps turn.failed and nested API errors", () => {
    assert.equal(
      codexFailureDetail(
        '{"type":"thread.started"}\n{"type":"turn.failed","error":{"message":"model not supported"}}\n',
      ),
      "model not supported",
    );
    assert.equal(
      codexFailureDetail(
        JSON.stringify({
          type: "turn.failed",
          error: { message: JSON.stringify({ error: { message: "Invalid effort" } }) },
        }),
      ),
      "Invalid effort",
    );
    assert.equal(codexFailureDetail("plain text\n"), undefined);
  });

  test("detectIgnoredSettings flags silently ignored effort levels", () => {
    assert.equal(
      detectIgnoredSettings("claude", "\x1b[33mWarning: Unknown --effort value 'x' — ignoring it\x1b[39m").length,
      1,
    );
    assert.equal(detectIgnoredSettings("pi", 'Warning: Invalid thinking level "x".').length, 1);
    assert.deepEqual(detectIgnoredSettings("codex", "Unknown --effort value"), []);
    assert.deepEqual(detectIgnoredSettings("claude", "all good"), []);
  });

  test("formatAgentLabel marks unpinned external models as cli default", () => {
    assert.equal(formatAgentLabel({ harness: "native" }), "native");
    assert.equal(formatAgentLabel({ harness: "codex" }), "codex/cli default");
    assert.equal(formatAgentLabel({ harness: "codex", effort: "high" }), "codex/cli default · high");
    assert.equal(
      formatAgentLabel({ harness: "claude", model: "opus", effort: "max" }),
      "claude/opus · max",
    );
    assert.equal(formatAgentLabel({}), "native");
  });
});

describe("probeHarness (live preflight)", () => {
  test("passes a working codex in a read-only sandbox and records the CLI version", async () => {
    const { argsLog, env } = setup();
    const r = await probeHarness({ harness: "codex", model: "m1", effort: "high" }, { env });
    assert.equal(r.ready, true, r.problem);
    assert.equal(r.cliVersion, "codex-cli 9.9.9");
    assert.equal(r.probe?.ok, true);
    assert.equal(r.probe?.reply, "OK");
    assert.equal(r.probe?.logFile, undefined);
    const args = readFileSync(argsLog, "utf8");
    assert.match(args, /--sandbox read-only/);
    assert.doesNotMatch(args, /dangerously/);
    assert.match(args, /-m m1/);
    assert.match(args, /model_reasoning_effort="high"/);
  });

  test("reports the CLI's own message for a bad codex model or effort and keeps the log", async () => {
    const { env } = setup();
    const badModel = await probeHarness(
      { harness: "codex", model: "nope" },
      { env: { ...env, FAKE_CODEX_MODE: "bad-model" } },
    );
    assert.equal(badModel.ready, false);
    assert.match(badModel.problem ?? "", /probe failed: codex exited 1: The 'nope' model is not supported/);
    assert.ok(badModel.probe?.logFile && existsSync(badModel.probe.logFile));

    const badEffort = await probeHarness(
      { harness: "codex", effort: "bogus" },
      { env: { ...env, FAKE_CODEX_MODE: "bad-effort" } },
    );
    assert.equal(badEffort.ready, false);
    assert.match(badEffort.problem ?? "", /Invalid value: 'bogus'/);
  });

  test("fails when claude or pi silently ignore the configured effort", async () => {
    const { env } = setup();
    const claude = await probeHarness(
      { harness: "claude", effort: "bogus" },
      { env: { ...env, FAKE_CLAUDE_MODE: "bad-effort" } },
    );
    assert.equal(claude.ready, false);
    assert.match(claude.problem ?? "", /claude ignored a configured setting: Unknown --effort value 'bogus'/);

    const pi = await probeHarness(
      { harness: "pi", effort: "bogus" },
      { env: { ...env, FAKE_PI_MODE: "bad-thinking" } },
    );
    assert.equal(pi.ready, false);
    assert.match(pi.problem ?? "", /pi ignored a configured setting: Invalid thinking level "bogus"/);
  });

  test("surfaces claude and pi model errors and captures the model claude served", async () => {
    const { env } = setup();
    const claudeOk = await probeHarness({ harness: "claude" }, { env });
    assert.equal(claudeOk.ready, true, claudeOk.problem);
    assert.deepEqual(claudeOk.probe?.resolvedModels, ["claude-haiku-5-5"]);

    const claudeBad = await probeHarness(
      { harness: "claude", model: "nope" },
      { env: { ...env, FAKE_CLAUDE_MODE: "bad-model" } },
    );
    assert.equal(claudeBad.ready, false);
    assert.match(claudeBad.problem ?? "", /claude exited 1: There's an issue with the selected model/);

    const piBad = await probeHarness(
      { harness: "pi", model: "nope" },
      { env: { ...env, FAKE_PI_MODE: "bad-model" } },
    );
    assert.equal(piBad.ready, false);
    assert.match(piBad.problem ?? "", /pi exited 1: Error: Model "nope" not found/);
  });

  test("does not probe native roles or missing CLIs", async () => {
    const { env } = setup();
    const native = await probeHarness({ harness: "native" }, { env });
    assert.equal(native.ready, true);
    assert.equal(native.probe, undefined);
    const missing = await probeHarness({ harness: "codex" }, { env: { ...env, PATH: "/usr/bin:/bin" } });
    assert.equal(missing.ready, false);
    assert.match(missing.problem ?? "", /codex CLI not found/);
  });
});

describe("preflightRunAgents", () => {
  test("probes each distinct external spec once and builds run.json agent records", async () => {
    const { argsLog, env } = setup();
    const res = await preflightRunAgents({
      agents: {
        default_harness: "native",
        roles: {
          worker: { harness: "codex", model: "m1", effort: "high" },
          verifier: { harness: "claude" },
          triage: { harness: "codex", model: "m1", effort: "high" },
        },
      },
      probe: true,
      enforce: true,
      env,
    });
    assert.equal(res.ok, true);
    // worker and triage share a spec, so codex is probed once.
    assert.equal(readFileSync(argsLog, "utf8").trim().split("\n").length, 1);
    assert.deepEqual(res.agents.worker, {
      harness: "codex",
      model: "m1",
      effort: "high",
      cliPath: join(env.PATH!.split(":")[0], "codex"),
      cliVersion: "codex-cli 9.9.9",
      preflight: "passed",
    });
    assert.equal(res.agents.verifier?.preflight, "passed");
    assert.deepEqual(res.agents.verifier?.resolvedModels, ["claude-haiku-5-5"]);
  });

  test("fails on any broken role when enforced, records without failing when not", async () => {
    const { env } = setup();
    const agents = {
      default_harness: "native",
      roles: {
        worker: { harness: "native" },
        verifier: { harness: "codex", model: "nope" },
        triage: { harness: "native" },
      },
    };
    const failing = await preflightRunAgents({
      agents,
      probe: true,
      enforce: true,
      env: { ...env, FAKE_CODEX_MODE: "bad-model" },
    });
    assert.equal(failing.ok, false);
    assert.match(failing.results.verifier?.problem ?? "", /not supported/);
    assert.equal(failing.agents.worker?.preflight, "native");

    const planOnly = await preflightRunAgents({
      agents,
      probe: false,
      enforce: false,
      env: { ...env, PATH: "/usr/bin:/bin" },
    });
    assert.equal(planOnly.ok, true);
    assert.equal(planOnly.agents.verifier?.preflight, "skipped");
    assert.equal(planOnly.agents.verifier?.model, "nope");
  });
});

describe("init-run agent preflight (CLI)", () => {
  function runCli(args: string[], env: NodeJS.ProcessEnv) {
    return spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env, GIT_CONFIG_GLOBAL: "/dev/null" },
      cwd: tmpdir(),
    });
  }

  function writeConfig(env: NodeJS.ProcessEnv, roles: Record<string, unknown>) {
    const dir = join(env.XDG_CONFIG_HOME!, "renovate-update-dependencies");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), JSON.stringify({ agents: { roles } }));
  }

  const runsIn = (env: NodeJS.ProcessEnv) => {
    const dir = join(env.XDG_STATE_HOME!, "renovate-update-dependencies", "runs");
    return existsSync(dir) ? readdirSync(dir) : [];
  };

  test("refuses to create a run when a configured model fails its probe", () => {
    const { env } = setup();
    writeConfig(env, { verifier: { harness: "codex", model: "nope", effort: "high" } });
    const res = runCli(
      ["init-run", "--mode", "dry-run", "--repos", "acme/app"],
      { ...env, FAKE_CODEX_MODE: "bad-model" },
    );
    assert.equal(res.status, 1, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, false);
    assert.match(out.preflight.verifier.problem, /not supported/);
    assert.deepEqual(runsIn(env), []);
  });

  test("records resolved agents in run.json after a passing probe", () => {
    const { env } = setup();
    writeConfig(env, { verifier: { harness: "codex", model: "m1", effort: "high" } });
    const res = runCli(["init-run", "--mode", "dry-run", "--repos", "acme/app"], env);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const out = JSON.parse(res.stdout);
    const runJson = JSON.parse(readFileSync(join(out.runDir, "run.json"), "utf8"));
    assert.equal(runJson.agents.verifier.preflight, "passed");
    assert.equal(runJson.agents.verifier.model, "m1");
    assert.equal(runJson.agents.verifier.effort, "high");
    assert.equal(runJson.agents.verifier.cliVersion, "codex-cli 9.9.9");
    assert.equal(runJson.agents.worker.preflight, "native");
  });

  test("plan-only and --skip-preflight do not send probe requests", () => {
    const { env, argsLog } = setup();
    writeConfig(env, { verifier: { harness: "codex", effort: "high" } });
    const planOnly = runCli(["init-run", "--plan-only", "--repos", "acme/app"], env);
    assert.equal(planOnly.status, 0, planOnly.stderr || planOnly.stdout);
    assert.equal(JSON.parse(planOnly.stdout).meta.agents.verifier.preflight, "skipped");

    const skipped = runCli(
      ["init-run", "--mode", "dry-run", "--skip-preflight", "--repos", "acme/app"],
      env,
    );
    assert.equal(skipped.status, 0, skipped.stderr || skipped.stdout);
    assert.equal(existsSync(argsLog), false);

    // --skip-preflight still refuses a CLI that is not installed.
    const missing = runCli(
      ["init-run", "--mode", "dry-run", "--skip-preflight", "--repos", "acme/app"],
      { ...env, PATH: "/usr/bin:/bin" },
    );
    assert.equal(missing.status, 1);
    assert.match(JSON.parse(missing.stdout).preflight.verifier.problem, /not found/);
  });
});

describe("spawn provenance", () => {
  test("runs the codex verifier read-only, the worker unsandboxed, and records effort everywhere", async () => {
    const { tmp, argsLog, env } = setup();
    const worktree = join(tmp, "wt");
    mkdirSync(worktree, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "T",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "T",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: worktree, env: gitEnv });
    writeFileSync(join(worktree, "a.ts"), "export {};\n");
    execFileSync("git", ["add", "-A"], { cwd: worktree, env: gitEnv });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: worktree, env: gitEnv });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: worktree, encoding: "utf8" }).trim();

    const { runDir } = initRun({
      stateRoot: join(tmp, "runs"),
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      agents: { verifier: { harness: "codex", model: "m1", effort: "high", preflight: "passed" } },
    });

    const worker = await runSpawn({
      role: "worker",
      worktreeDir: worktree,
      prompt: "migrate",
      spec: { harness: "codex", model: "m1", effort: "medium" },
      runDir,
      repo: "acme/app",
      prNumber: 7,
      env,
    });
    assert.equal(worker.ok, true, worker.error);
    let state = readPrState(runDir, "acme/app", 7);
    assert.equal(state?.effort, "medium");
    assert.match(state?.message ?? "", /codex\/m1 · medium/);

    const verifier = await runSpawn({
      role: "verifier",
      worktreeDir: worktree,
      prompt: "review",
      spec: { harness: "codex", model: "m1", effort: "high" },
      runDir,
      repo: "acme/app",
      prNumber: 7,
      headSha: sha,
      env: { ...env, FAKE_CODEX_MODE: "verdict", FAKE_SHA: sha },
    });
    assert.equal(verifier.ok, true, verifier.error);
    state = readPrState(runDir, "acme/app", 7);
    assert.equal(state?.verifierEffort, "high");
    assert.equal(readVerifierRecord(runDir, "acme/app", 7)?.effort, "high");

    const [workerArgs, verifierArgs] = readFileSync(argsLog, "utf8").trim().split("\n");
    assert.match(workerArgs, /--dangerously-bypass-approvals-and-sandbox/);
    assert.match(verifierArgs, /--sandbox read-only/);
    assert.doesNotMatch(verifierArgs, /dangerously/);
  });

  test("report.md shows the run's agent settings", () => {
    const md = renderReportMarkdown(
      {
        runId: "r1",
        startedAt: "2026-12-02T00:00:00Z",
        mode: "dry-run",
        scope: { repos: [] },
        stateDir: "/tmp/x",
        configSources: [],
        agents: {
          worker: { harness: "native", preflight: "native" },
          verifier: {
            harness: "codex",
            effort: "high",
            cliVersion: "codex-cli 9.9.9",
            preflight: "passed",
          },
        },
      },
      null,
      [],
      "0 merged",
    );
    assert.match(
      md,
      /\*\*Agents:\*\* worker native · verifier codex\/cli default · high \(codex-cli 9\.9\.9\)/,
    );
  });
});

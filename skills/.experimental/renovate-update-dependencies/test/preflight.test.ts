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
import { runSpawn } from "../scripts/commands/spawn.ts";
import { renderReportMarkdown } from "../scripts/commands/report.ts";
import {
  codexFailureDetail,
  detectIgnoredSettings,
  formatAgentLabel,
  probeHarness,
} from "../scripts/lib/harnesses.ts";
import {
  checkAgentSpec,
  offlineCheckHarness,
  preflightRunAgents,
  probeCachePath,
} from "../scripts/lib/preflight.ts";
import { initRun, readPrState, readVerifierRecord } from "../scripts/lib/state.ts";
import { NO_HOST_ENV } from "./host-env.ts";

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
if [ "$1" = "--version" ]; then echo "codex-cli \${FAKE_CODEX_VERSION:-9.9.9}"; exit 0; fi
if [ "$1" = "login" ]; then
  case "\${FAKE_CODEX_LOGIN:-in}" in
    out) echo "Not logged in" >&2; exit 1 ;;
    hang) sleep 5 ;;
  esac
  echo "Logged in using \${FAKE_CODEX_AUTH:-ChatGPT}"; exit 0
fi
if [ "$1" = "sandbox" ]; then
  if [ "\${FAKE_CODEX_SANDBOX:-ok}" = "blocked" ]; then
    echo "bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces." >&2
    exit 1
  fi
  exit 0
fi
if [ "$1" = "debug" ] && [ "$2" = "models" ]; then
  cat <<'JSON'
{"models":[
 {"slug":"m1","visibility":"list","supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"},{"effort":"high"}]},
 {"slug":"m-hidden","visibility":"hide","supported_reasoning_levels":[{"effort":"low"},{"effort":"max"}]}
]}
JSON
  exit 0
fi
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
if [ "$1" = "auth" ]; then
  if [ "\${FAKE_CLAUDE_LOGIN:-in}" = "out" ]; then echo '{"loggedIn":false}'; exit 1; fi
  echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0
fi
echo "call" >> "$(dirname "$0")/../claude-calls.log"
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
if [ "$1" = "--list-models" ]; then
  echo "provider   model               context  max-out  thinking  images"
  case "$2" in
    *sonnet*) echo "anthropic  claude-sonnet-5-5   1M       128K     yes       yes" ;;
    *) echo "No models matching \"$2\"" ;;
  esac
  exit 0
fi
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

describe("free (no-inference) checks", () => {
  const execCalls = (argsLog: string) =>
    existsSync(argsLog) ? readFileSync(argsLog, "utf8").trim().split("\n").filter(Boolean).length : 0;

  test("codex: list mismatches are suspects, signed-out is a problem, timeouts are notes — without exec", async () => {
    const { argsLog, env, binDir } = setup();
    const cli = join(binDir, "codex");
    const ok = await offlineCheckHarness({ harness: "codex", model: "m1", effort: "high" }, cli, env);
    assert.deepEqual([ok.problems, ok.suspects], [[], []]);

    const unknown = await offlineCheckHarness({ harness: "codex", model: "nope" }, cli, env);
    assert.deepEqual(unknown.problems, []);
    assert.match(unknown.suspects[0], /model "nope" is not in codex's model catalog \(listed: m1\)/);

    const effort = await offlineCheckHarness({ harness: "codex", model: "m1", effort: "max" }, cli, env);
    assert.match(effort.suspects[0], /effort "max" is not listed for m1 \(listed: low, medium, high\)/);

    // Unpinned model: effort is checked against every catalog model.
    assert.deepEqual((await offlineCheckHarness({ harness: "codex", effort: "max" }, cli, env)).suspects, []);
    assert.match(
      (await offlineCheckHarness({ harness: "codex", effort: "bogus" }, cli, env)).suspects[0],
      /not listed for any codex model/,
    );

    const signedOut = await offlineCheckHarness({ harness: "codex" }, cli, { ...env, FAKE_CODEX_LOGIN: "out" });
    assert.match(signedOut.problems[0], /codex is not signed in \(Not logged in\)/);

    const slow = await offlineCheckHarness({ harness: "codex" }, cli, { ...env, FAKE_CODEX_LOGIN: "hang" }, 300);
    assert.deepEqual(slow.problems, []);
    assert.match(slow.notes[0], /`codex login status` timed out/);

    // The sign-in fingerprint changes with the login mode and API keys.
    const fp = (e: NodeJS.ProcessEnv) => offlineCheckHarness({ harness: "codex" }, cli, e).then((r) => r.authFingerprint);
    const base = await fp(env);
    assert.notEqual(await fp({ ...env, FAKE_CODEX_AUTH: "API key" }), base);
    assert.notEqual(await fp({ ...env, OPENAI_API_KEY: "sk-test" }), base);
    assert.equal(await fp(env), base);
    assert.equal(execCalls(argsLog), 0);
  });

  test("claude: effort list is a suspect, sign-in is checked; model left to the live probe", async () => {
    const { env, binDir } = setup();
    const cli = join(binDir, "claude");
    const ok = await offlineCheckHarness({ harness: "claude", model: "opus", effort: "high" }, cli, env);
    assert.deepEqual([ok.problems, ok.suspects], [[], []]);
    assert.match(ok.notes[0], /no model list/);
    assert.match(
      (await offlineCheckHarness({ harness: "claude", effort: "bogus" }, cli, env)).suspects[0],
      /not a known Claude Code effort level/,
    );
    assert.match(
      (await offlineCheckHarness({ harness: "claude" }, cli, { ...env, FAKE_CLAUDE_LOGIN: "out" })).problems[0],
      /claude is not signed in/,
    );
    // An API key counts as signed in, and switching to it changes the fingerprint.
    const keyed = await offlineCheckHarness({ harness: "claude" }, cli, { ...env, FAKE_CLAUDE_LOGIN: "out", ANTHROPIC_API_KEY: "k" });
    assert.deepEqual(keyed.problems, []);
    assert.notEqual(keyed.authFingerprint, (await offlineCheckHarness({ harness: "claude" }, cli, env)).authFingerprint);
    assert.equal(existsSync(join(binDir, "..", "claude-calls.log")), false);
  });

  test("pi: fuzzy model patterns, provider prefixes and :thinking suffixes; misses are suspects", async () => {
    const { env, binDir } = setup();
    const cli = join(binDir, "pi");
    const check = (spec: { model?: string; effort?: string }) =>
      offlineCheckHarness({ harness: "pi", ...spec }, cli, env);
    assert.deepEqual((await check({ model: "anthropic/claude-sonnet-5-5:high", effort: "medium" })).suspects, []);
    assert.deepEqual((await check({ model: "sonnet" })).suspects, []);
    assert.deepEqual((await check({ model: "sonnet:high" })).suspects, []);
    assert.match((await check({ model: "openai/sonnet" })).suspects[0], /lists no openai model matching "openai\/sonnet"/);
    const missing = await check({ model: "nope" });
    assert.deepEqual(missing.problems, []);
    assert.match(missing.suspects[0], /lists no model matching "nope".*removes most secret environment variables/);
    assert.match((await check({ effort: "bogus" })).suspects[0], /thinking level "bogus" is not a known pi level/);
  });
});

describe("checkAgentSpec live probe cache", () => {
  const execCalls = (argsLog: string) =>
    existsSync(argsLog) ? readFileSync(argsLog, "utf8").trim().split("\n").filter(Boolean).length : 0;

  test("reuses a passing probe until settings, CLI version, or the 7-day window change", async () => {
    const { argsLog, env } = setup();
    const spec = { harness: "codex" as const, model: "m1", effort: "high" };
    const t0 = new Date("2026-12-01T00:00:00Z");

    const first = await checkAgentSpec(spec, { live: "cached", env, now: t0 });
    assert.equal(first.preflight, "live", first.problem);
    assert.equal(execCalls(argsLog), 1);
    assert.ok(existsSync(probeCachePath(env)));

    const second = await checkAgentSpec(spec, { live: "cached", env, now: new Date("2026-12-03T00:00:00Z") });
    assert.equal(second.preflight, "cached");
    assert.equal(second.probedAt, t0.toISOString());
    assert.equal(execCalls(argsLog), 1);

    // Different effort -> new probe.
    await checkAgentSpec({ ...spec, effort: "low" }, { live: "cached", env, now: t0 });
    assert.equal(execCalls(argsLog), 2);

    // CLI update -> new probe.
    const upgraded = await checkAgentSpec(spec, { live: "cached", env: { ...env, FAKE_CODEX_VERSION: "10.0.0" }, now: t0 });
    assert.equal(upgraded.preflight, "live");
    assert.equal(execCalls(argsLog), 3);

    // Expired -> new probe.
    const expired = await checkAgentSpec(spec, { live: "cached", env, now: new Date("2026-12-09T00:00:00Z") });
    assert.equal(expired.preflight, "live");
    assert.equal(execCalls(argsLog), 4);

    // "always" ignores the cache; "never" never probes.
    assert.equal((await checkAgentSpec(spec, { live: "always", env, now: t0 })).preflight, "live");
    assert.equal(execCalls(argsLog), 5);
    assert.equal((await checkAgentSpec(spec, { live: "never", env, now: t0 })).preflight, "offline");
    assert.equal(execCalls(argsLog), 5);
  });

  test("signed-out skips the probe; suspects force an uncached probe that decides", async () => {
    const { argsLog, env } = setup();
    const signedOut = await checkAgentSpec({ harness: "codex", model: "m1" }, { live: "cached", env: { ...env, FAKE_CODEX_LOGIN: "out" } });
    assert.equal(signedOut.preflight, "failed");
    assert.match(signedOut.problem ?? "", /not signed in/);
    assert.equal(execCalls(argsLog), 0);

    // Not in the catalog (e.g. a custom provider) but accepted live: passes with a note,
    // and keeps probing on later runs because the suspect remains.
    const custom = { harness: "codex" as const, model: "custom-x" };
    const first = await checkAgentSpec(custom, { live: "cached", env });
    assert.equal(first.preflight, "live", first.problem);
    assert.match(first.notes?.[0] ?? "", /Free check flagged this, but the live probe passed: model "custom-x"/);
    assert.equal((await checkAgentSpec(custom, { live: "cached", env })).preflight, "live");
    assert.equal(execCalls(argsLog), 2);

    // A real typo: the probe fails and the problem includes the free-check finding.
    const typo = await checkAgentSpec({ harness: "codex", model: "nope" }, { live: "cached", env: { ...env, FAKE_CODEX_MODE: "bad-model" } });
    assert.equal(typo.preflight, "failed");
    assert.match(typo.problem ?? "", /not supported.*not in codex's model catalog/);

    // --skip-preflight: suspects become unconfirmed notes, no probe.
    const skipped = await checkAgentSpec({ harness: "codex", model: "nope" }, { live: "never", env });
    assert.equal(skipped.preflight, "offline");
    assert.equal(skipped.ready, true);
    assert.match(skipped.notes?.[0] ?? "", /Unconfirmed \(live probe skipped\): model "nope"/);
    assert.equal(execCalls(argsLog), 3);
  });

  test("a failed probe evicts the cached pass; a different sign-in re-probes", async () => {
    const { argsLog, env } = setup();
    const spec = { harness: "codex" as const, model: "m1" };
    assert.equal((await checkAgentSpec(spec, { live: "cached", env })).preflight, "live");
    assert.equal((await checkAgentSpec(spec, { live: "cached", env })).preflight, "cached");

    const fresh = await checkAgentSpec(spec, { live: "always", env: { ...env, FAKE_CODEX_MODE: "bad-model" } });
    assert.equal(fresh.preflight, "failed");
    // The earlier pass is gone, so the next ordinary run probes again.
    assert.equal((await checkAgentSpec(spec, { live: "cached", env })).preflight, "live");
    assert.equal(execCalls(argsLog), 3);

    const otherAccount = await checkAgentSpec(spec, { live: "cached", env: { ...env, FAKE_CODEX_AUTH: "API key" } });
    assert.equal(otherAccount.preflight, "live");
    assert.equal(execCalls(argsLog), 4);
  });
});

describe("preflightRunAgents", () => {
  test("checks each distinct spec once and builds run.json agent records", async () => {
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
      live: "cached",
      enforce: true,
      env,
      now: new Date("2026-12-01T00:00:00Z"),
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
      preflight: "live",
      probedAt: "2026-12-01T00:00:00.000Z",
    });
    assert.equal(res.agents.verifier?.preflight, "live");
    assert.deepEqual(res.agents.verifier?.resolvedModels, ["claude-haiku-5-5"]);

    // Second run: Claude's served model survives through the cache.
    const again = await preflightRunAgents({
      agents: { default_harness: "native", roles: { worker: { harness: "native" }, verifier: { harness: "claude" }, triage: { harness: "native" } } },
      live: "cached",
      enforce: true,
      env,
      now: new Date("2026-12-02T00:00:00Z"),
    });
    assert.equal(again.agents.verifier?.preflight, "cached");
    assert.deepEqual(again.agents.verifier?.resolvedModels, ["claude-haiku-5-5"]);
  });

  test("a codex verifier runs in its OS sandbox when it starts, else guarded; required refuses", async () => {
    const { env } = setup();
    const agents = {
      default_harness: "native",
      roles: { worker: { harness: "native" }, verifier: { harness: "codex", model: "m1" }, triage: { harness: "native" } },
    };
    const ok = await preflightRunAgents({ agents, live: "cached", enforce: true, env });
    assert.equal(ok.ok, true, ok.results.verifier?.problem);
    assert.equal(ok.agents.verifier?.preflight, "live");
    assert.equal(ok.agents.verifier?.isolation, "os-sandbox");

    const blocked = { ...env, FAKE_CODEX_SANDBOX: "blocked" };
    const guarded = await preflightRunAgents({ agents, live: "cached", enforce: true, env: blocked });
    assert.equal(guarded.ok, true, guarded.results.verifier?.problem);
    assert.equal(guarded.agents.verifier?.isolation, "guarded");
    assert.match(guarded.results.verifier?.notes?.[0] ?? "", /OS sandbox cannot start here \(bwrap: No permissions/);

    // Checked on every run: a cached probe pass doesn't hide a sandbox that broke since.
    const required = await preflightRunAgents({
      agents, live: "cached", enforce: true, env: blocked, verifierSandbox: "required",
    });
    assert.equal(required.ok, false);
    assert.equal(required.agents.verifier?.preflight, "failed");
    assert.match(required.agents.verifier?.problem ?? "", /^setup needed: policy\.verifier_sandbox is "required".*bwrap: No permissions/);

    // A codex worker never runs in the sandbox, so the check does not apply to it.
    const worker = await preflightRunAgents({
      agents: { ...agents, roles: { ...agents.roles, worker: { harness: "codex", model: "m1" }, verifier: { harness: "native" } } },
      live: "cached", enforce: true, env: blocked, verifierSandbox: "required",
    });
    assert.equal(worker.agents.worker?.preflight, "cached", worker.results.worker?.problem);
    assert.equal(worker.agents.worker?.isolation, undefined);

    // A native verifier cannot be sandboxed by the script, so "required" fails it.
    assert.equal(worker.ok, false);
    assert.equal(worker.agents.verifier?.preflight, "failed");
    assert.match(worker.agents.verifier?.problem ?? "", /^setup needed: .*native Blind Verifier/);
    const nativeOk = await preflightRunAgents({
      agents: { ...agents, roles: { ...agents.roles, verifier: { harness: "native" } } },
      live: "cached", enforce: true, env: blocked,
    });
    assert.equal(nativeOk.agents.verifier?.preflight, "native");
  });

  test("a claude verifier is guarded, and refused under required", async () => {
    const { env } = setup();
    const agents = {
      default_harness: "native",
      roles: { worker: { harness: "native" }, verifier: { harness: "claude" }, triage: { harness: "native" } },
    };
    const guarded = await preflightRunAgents({ agents, live: "cached", enforce: true, env });
    assert.equal(guarded.ok, true, guarded.results.verifier?.problem);
    assert.equal(guarded.agents.verifier?.isolation, "guarded");
    const required = await preflightRunAgents({ agents, live: "cached", enforce: true, env, verifierSandbox: "required" });
    assert.equal(required.ok, false);
    assert.match(required.agents.verifier?.problem ?? "", /claude has no OS sandbox/);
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
      live: "cached",
      enforce: true,
      env: { ...env, FAKE_CODEX_MODE: "bad-model" },
    });
    assert.equal(failing.ok, false);
    assert.match(failing.results.verifier?.problem ?? "", /not supported/);
    assert.equal(failing.agents.worker?.preflight, "native");

    const planOnly = await preflightRunAgents({
      agents,
      live: "never",
      enforce: false,
      env: { ...env, FAKE_CODEX_LOGIN: "out" },
    });
    assert.equal(planOnly.ok, true);
    assert.equal(planOnly.agents.verifier?.preflight, "failed");
    assert.match(planOnly.agents.verifier?.problem ?? "", /not signed in/);
  });

  test("records an unknown harness name as a failed role instead of throwing", async () => {
    const { env } = setup();
    const agents = {
      default_harness: "native",
      roles: { worker: { harness: "native" }, verifier: { harness: "codx", model: "m1" }, triage: { harness: "native" } },
    };
    const enforced = await preflightRunAgents({ agents, live: "cached", enforce: true, env });
    assert.equal(enforced.ok, false);
    assert.equal(enforced.agents.verifier?.harness, "codx");
    assert.equal(enforced.agents.verifier?.model, "m1");
    assert.match(enforced.agents.verifier?.problem ?? "", /Unsupported harness "codx"/);
    const planOnly = await preflightRunAgents({ agents, live: "never", enforce: false, env });
    assert.equal(planOnly.ok, true);
    assert.equal(planOnly.agents.verifier?.preflight, "failed");
  });
});


describe("init-run agent preflight (CLI)", () => {
  function runCli(args: string[], env: NodeJS.ProcessEnv) {
    return spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...NO_HOST_ENV, ...env, GIT_CONFIG_GLOBAL: "/dev/null" },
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
  const execCalls = (argsLog: string) =>
    existsSync(argsLog) ? readFileSync(argsLog, "utf8").trim().split("\n").filter(Boolean).length : 0;
  const init = (env: NodeJS.ProcessEnv, ...extra: string[]) =>
    runCli(["init-run", "--mode", "dry-run", "--repos", "acme/app", ...extra], env);

  test("refuses to create a run when a check fails", () => {
    const { env, argsLog } = setup();
    writeConfig(env, { verifier: { harness: "codex", model: "nope", effort: "high" } });
    const res = init({ ...env, FAKE_CODEX_MODE: "bad-model" });
    assert.equal(res.status, 1, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.ok, false);
    assert.match(out.preflight.verifier.problem, /not supported.*not in codex's model catalog/);
    assert.deepEqual(runsIn(env), []);
    assert.equal(execCalls(argsLog), 1);

    // Signed out: blocked by the free check, no request sent.
    const signedOut = init({ ...env, FAKE_CODEX_LOGIN: "out" });
    assert.equal(signedOut.status, 1);
    assert.match(JSON.parse(signedOut.stdout).preflight.verifier.problem, /not signed in/);
    assert.equal(execCalls(argsLog), 1);
  });

  test("probes once, then reuses the cached pass; --fresh-preflight and --skip-preflight override", () => {
    const { env, argsLog } = setup();
    writeConfig(env, { verifier: { harness: "codex", model: "m1", effort: "high" } });

    const first = init(env);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const runJson = JSON.parse(readFileSync(join(JSON.parse(first.stdout).runDir, "run.json"), "utf8"));
    assert.equal(runJson.agents.verifier.preflight, "live");
    assert.equal(runJson.agents.verifier.model, "m1");
    assert.equal(runJson.agents.verifier.effort, "high");
    assert.equal(runJson.agents.verifier.cliVersion, "codex-cli 9.9.9");
    assert.equal(runJson.agents.worker.preflight, "native");
    assert.equal(execCalls(argsLog), 1);

    const second = init(env);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.equal(JSON.parse(second.stdout).meta.agents.verifier.preflight, "cached");
    assert.equal(execCalls(argsLog), 1);

    const fresh = init(env, "--fresh-preflight");
    assert.equal(JSON.parse(fresh.stdout).meta.agents.verifier.preflight, "live");
    assert.equal(execCalls(argsLog), 2);

    const skipped = init(env, "--skip-preflight");
    assert.equal(JSON.parse(skipped.stdout).meta.agents.verifier.preflight, "offline");
    assert.equal(execCalls(argsLog), 2);

    const both = init(env, "--skip-preflight", "--fresh-preflight");
    assert.equal(both.status, 2);
  });

  test("plan-only records settings and problems without probing or failing", () => {
    const { env, argsLog } = setup();
    writeConfig(env, { verifier: { harness: "codex", effort: "high" } });
    const res = runCli(["init-run", "--plan-only", "--repos", "acme/app"], { ...env, FAKE_CODEX_LOGIN: "out" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const verifier = JSON.parse(res.stdout).meta.agents.verifier;
    assert.equal(verifier.preflight, "failed");
    assert.match(verifier.problem, /not signed in/);
    assert.equal(execCalls(argsLog), 0);

    // An unknown harness name does not break plan-only.
    writeConfig(env, { verifier: { harness: "codx" } });
    const typo = runCli(["init-run", "--plan-only", "--repos", "acme/app"], env);
    assert.equal(typo.status, 0, typo.stderr || typo.stdout);
    assert.match(JSON.parse(typo.stdout).meta.agents.verifier.problem, /Unsupported harness "codx"/);
    writeConfig(env, { verifier: { harness: "codex", effort: "high" } });

    // --skip-preflight still enforces the free checks outside plan-only.
    const missing = init({ ...env, PATH: "/usr/bin:/bin" }, "--skip-preflight");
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
      agents: { verifier: { harness: "codex", model: "m1", effort: "high", preflight: "live" } },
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

    // A re-spawn on CLI defaults clears the previous model and effort.
    const retry = await runSpawn({
      role: "worker",
      worktreeDir: worktree,
      prompt: "migrate again",
      spec: { harness: "codex" },
      runDir,
      repo: "acme/app",
      prNumber: 7,
      env,
    });
    assert.equal(retry.ok, true, retry.error);
    state = readPrState(runDir, "acme/app", 7);
    assert.equal(state?.model, undefined);
    assert.equal(state?.effort, undefined);
    assert.match(state?.message ?? "", /codex\/cli default/);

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

    const [workerArgs, , verifierArgs] = readFileSync(argsLog, "utf8").trim().split("\n");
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
            preflight: "live",
            isolation: "guarded",
          },
        },
      },
      null,
      [],
      "0 merged",
    );
    assert.match(
      md,
      /\*\*Agents:\*\* worker native · verifier codex\/cli default · high \(codex-cli 9\.9\.9; probed; guarded, no OS sandbox\)/,
    );
  });
});

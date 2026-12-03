import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { runSpawn, runSpawnCheck } from "../scripts/commands/spawn.ts";
import {
  checkHarnessReadiness,
  invokeHarness,
  parseHarnessSpec,
} from "../scripts/lib/harnesses.ts";
import {
  initRun,
  prDirPath,
  readPrState,
  readVerifierRecord,
  verifierMdPath,
} from "../scripts/lib/state.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-harness-"));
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

const SHA = "1234567890abcdef1234567890abcdef12345678";

describe("parseHarnessSpec", () => {
  test("parses harness[:model[:effort]] specs and rejects invalid ones", () => {
    assert.deepEqual(parseHarnessSpec("native"), { harness: "native" });
    assert.deepEqual(parseHarnessSpec("codex:gpt-6.2-sol:high"), {
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
    });
    assert.deepEqual(parseHarnessSpec("pi:anthropic/claude-sonnet-5-5:medium"), {
      harness: "pi",
      model: "anthropic/claude-sonnet-5-5",
      effort: "medium",
    });
    assert.throws(() => parseHarnessSpec("unknown:m"), /Unsupported harness/);
    assert.throws(() => parseHarnessSpec("codex:a:b:c"), /Invalid harness spec/);
  });
});

describe("checkHarnessReadiness (--check)", () => {
  test("handles native, missing CLIs, PATH CLIs, and Antigravity discovery/auth/timeout", async () => {
    const tmp = mkTemp();
    const binDir = join(tmp, "bin");
    mkdirSync(binDir, { recursive: true });

    // Fake agy CLI mirroring tests/test-independent-pr-review.sh
    const fakeAgy = join(binDir, "agy");
    writeExecutable(
      fakeAgy,
      `#!/usr/bin/env bash
case "$1" in
  --help) echo "  --print   Run a single prompt non-interactively"; exit 2 ;;
  models)
    echo "Fetching available models..."
    case "\${FAKE_AGY_MODE:-ready}" in
      signed-out) echo "Error: Please sign in to view available models."; exit 1 ;;
      broken) echo "Error: network unreachable"; exit 3 ;;
      hang) sleep 10 ;;
      *) echo "gemini-4-neon-medium" ;;
    esac
    exit 0 ;;
esac
`,
    );

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: join(tmp, "home"),
      XDG_DATA_HOME: join(tmp, "data"),
    };

    const nativeCheck = await checkHarnessReadiness({ harness: "native" }, { env: baseEnv });
    assert.equal(nativeCheck.ready, true);

    const missingCodex = await checkHarnessReadiness({ harness: "codex" }, { env: baseEnv });
    assert.equal(missingCodex.ready, false);
    assert.match(missingCodex.problem ?? "", /codex CLI not found/);

    const missingAgy = await checkHarnessReadiness({ harness: "antigravity" }, { env: baseEnv });
    assert.equal(missingAgy.ready, false);
    assert.match(missingAgy.problem ?? "", /Antigravity CLI not found/);

    const agyOnPath = await checkHarnessReadiness(
      { harness: "antigravity", model: "gemini-4-neon" },
      { env: { ...baseEnv, PATH: `${binDir}:${baseEnv.PATH}` } },
    );
    assert.equal(agyOnPath.ready, true);
    assert.equal(agyOnPath.cliPath, fakeAgy);

    // Signed out without T3 sign-in
    const signedOut = await checkHarnessReadiness(
      { harness: "antigravity" },
      { env: { ...baseEnv, ANTIGRAVITY_CLI: fakeAgy, FAKE_AGY_MODE: "signed-out" } },
    );
    assert.equal(signedOut.ready, false);
    assert.match(signedOut.problem ?? "", /Antigravity CLI is not signed in/);
    assert.doesNotMatch(signedOut.problem ?? "", /T3 Code does not count/);

    // T3 managed copy + T3 sign-in detection
    const platOs =
      process.platform === "linux"
        ? "linux"
        : process.platform === "darwin"
          ? "darwin"
          : null;
    const platArch =
      process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : null;
    if (platOs && platArch) {
      const t3 = join(tmp, "t3");
      const verDir = join(t3, "tools", "antigravity-acp", `${platOs}-${platArch}`, "versions", "rel1");
      mkdirSync(verDir, { recursive: true });
      writeFileSync(
        join(t3, "tools", "antigravity-acp", `${platOs}-${platArch}`, "active.json"),
        JSON.stringify({ releaseId: "rel1" }),
      );
      const t3Exe = join(verDir, "antigravity");
      writeExecutable(t3Exe, readFileSync(fakeAgy, "utf8"));
      const tokDir = join(t3, "userdata", "providers", "antigravity", "k", "antigravity-acp");
      mkdirSync(tokDir, { recursive: true });
      writeFileSync(join(tokDir, "antigravity-oauth-token"), '{"token":{}}');

      const t3Check = await checkHarnessReadiness(
        { harness: "antigravity" },
        { env: { ...baseEnv, T3CODE_HOME: t3, FAKE_AGY_MODE: "signed-out" } },
      );
      assert.equal(t3Check.ready, false);
      assert.equal(t3Check.cliPath, t3Exe);
      assert.match(t3Check.problem ?? "", /T3 Code does not count/);
    }

    // Broken & timed-out probes
    const broken = await checkHarnessReadiness(
      { harness: "antigravity" },
      { env: { ...baseEnv, ANTIGRAVITY_CLI: fakeAgy, FAKE_AGY_MODE: "broken" } },
    );
    assert.equal(broken.ready, false);
    assert.match(broken.problem ?? "", /exited 3/);

    const hung = await checkHarnessReadiness(
      { harness: "antigravity" },
      {
        env: { ...baseEnv, ANTIGRAVITY_CLI: fakeAgy, FAKE_AGY_MODE: "hang" },
        checkTimeoutMs: 250,
      },
    );
    assert.equal(hung.ready, false);
    assert.match(hung.problem ?? "", /timed out/);
  });

  test("runSpawnCheck validates all configured roles or an explicit spec", async () => {
    const tmp = mkTemp();
    const res = await runSpawnCheck({
      env: { XDG_CONFIG_HOME: tmp, PATH: "/usr/bin:/bin" },
    });
    assert.equal(res.ok, true);
    assert.equal(res.results.worker.ready, true);
    assert.equal(res.results.verifier.ready, true);
  });
});

function initTempGitWorktree(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: gitEnv });
  writeFileSync(join(dir, "index.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, env: gitEnv });
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    env: gitEnv,
    encoding: "utf8",
  }).trim();
}

describe("invokeHarness and runSpawn with fake CLIs", () => {
  test("invokes codex, claude, pi, and antigravity headlessly, streams logs, scrubs secrets, and persists verifier verdicts", async () => {
    const tmp = mkTemp();
    const binDir = join(tmp, "bin");
    const worktree = join(tmp, "wt");
    const stateRoot = join(tmp, "state");
    mkdirSync(binDir, { recursive: true });
    const actualSha = initTempGitWorktree(worktree);

    const envLog = join(tmp, "env-leak.log");
    const stdinLog = join(tmp, "stdin-len.log");

    // 1. Fake codex CLI (reads prompt from stdin via `-`, checks secret scrubbing, writes -o file)
    writeExecutable(
      join(binDir, "codex"),
      `#!/usr/bin/env bash
if [ "$1" = "sandbox" ]; then exit 0; fi
echo "GH=\${GH_TOKEN:-clean} NPM=\${NPM_TOKEN:-clean} IGNORE=\${npm_config_ignore_scripts:-unset} SSH=\${GIT_SSH_COMMAND:-unset} GHCFG=\${GH_CONFIG_DIR:-unset}" >> "${envLog}"
stdin_bytes="$(wc -c | tr -d ' ')"
echo "codex:\${stdin_bytes}" >> "${stdinLog}"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
echo '{"type":"thread.started","thread_id":"thr-codex-1"}'
echo '{"type":"item.completed","item":{"type":"command_execution"}}'
echo '{"type":"item.completed","item":{"type":"agent_message"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":50}}'
echo "streaming codex progress" >&2
printf 'VERDICT: APPROVE\nHEAD_SHA: ${actualSha}\nSUMMARY: Codex verified all call sites.\n' > "$out"
`,
    );

    // 2. Fake claude CLI (verifies CLAUDECODE scrubbed, keeps CLAUDE_CODE_OAUTH_TOKEN, reads stdin)
    writeExecutable(
      join(binDir, "claude"),
      `#!/usr/bin/env bash
if [ -n "\${CLAUDECODE:-}" ]; then echo "nested session leaked" >&2; exit 9; fi
if [ "\${CLAUDE_CODE_OAUTH_TOKEN:-}" != "sk-ant-oat-allowed" ]; then echo "oauth token stripped" >&2; exit 8; fi
if [ "\${GIT_SSH_COMMAND:-}" != "false" ] || [ ! -d "\${GH_CONFIG_DIR:-/nonexistent}" ]; then echo "write credentials not locked" >&2; exit 7; fi
if [ -n "\${FAKE_TAMPER:-}" ]; then echo tampered > "$FAKE_TAMPER"; fi
if [ -n "\${FAKE_CRASH:-}" ]; then echo "crashed" >&2; exit 3; fi
stdin_bytes="$(wc -c | tr -d ' ')"
echo "claude:\${stdin_bytes}" >> "${stdinLog}"
echo "claude working" >&2
cat <<'JSON'
{"is_error":false,"num_turns":3,"total_cost_usd":0.25,"usage":{"input_tokens":10,"output_tokens":20,"cache_read_input_tokens":300,"cache_creation_input_tokens":40},"result":"VERDICT: CHANGES_REQUESTED\\nHEAD_SHA: ${actualSha}\\nSUMMARY: Missing call site.\\n- [blocking] src/index.ts:12 — Unmigrated option\\n"}
JSON
`,
    );

    // 3. Fake pi CLI (reads prompt from stdin)
    writeExecutable(
      join(binDir, "pi"),
      `#!/usr/bin/env bash
stdin_bytes="$(wc -c | tr -d ' ')"
echo "pi:\${stdin_bytes}" >> "${stdinLog}"
sid=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--session-id" ]; then sid="$2"; shift 2; continue; fi
  shift
done
dir="$HOME/.pi/agent/sessions/--wt--"
mkdir -p "$dir"
cat > "$dir/2026-12-02T00-00-00-000Z_\${sid}.jsonl" <<'JSONL'
{"type":"session","version":3,"id":"s"}
{"type":"message","timestamp":"2026-12-02T00:00:01.000Z","message":{"role":"assistant","provider":"anthropic","model":"claude-sonnet-5-5","content":[{"type":"toolCall","id":"t1"}],"usage":{"input":100,"output":10,"cacheRead":0,"cacheWrite":0,"cost":{"total":0.01}}}}
JSONL
printf 'Worker finished migration via pi.\n'
`,
    );

    // 4. Fake antigravity CLI
    writeExecutable(
      join(binDir, "agy"),
      `#!/usr/bin/env bash
if [ "$1" = "--help" ]; then echo "--print"; exit 0; fi
if [ "$1" = "models" ]; then echo "gemini-4-neon"; exit 0; fi
cat <<'JSON'
{"conversation_id":"conv-agy-1","status":"SUCCESS","response":"VERDICT: APPROVE\\nHEAD_SHA: ${actualSha}\\nSUMMARY: Antigravity approved.\\n"}
JSON
`,
    );

    const testEnv: NodeJS.ProcessEnv = {
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: join(tmp, "home"),
      XDG_CONFIG_HOME: join(tmp, "cfg"),
      GH_TOKEN: "ghp_must_be_scrubbed",
      NPM_TOKEN: "npm_must_be_scrubbed",
      CLAUDECODE: "1",
      ANTHROPIC_API_KEY: "sk-ant-allowed",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-allowed",
    };

    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });

    // Worker on pi -> streams to worker.log, supports >128 KiB prompts over stdin
    const bigPrompt = `Migrate package:\n${"x".repeat(160 * 1024)}`;
    const piRes = await runSpawn({
      role: "worker",
      worktreeDir: worktree,
      prompt: bigPrompt,
      spec: parseHarnessSpec("pi:anthropic/claude-sonnet-5-5:medium"),
      runDir,
      repo: "acme/app",
      prNumber: 1,
      env: testEnv,
    });
    assert.equal(piRes.ok, true, piRes.error);
    assert.match(piRes.logFile, /worker\.log$/);
    assert.match(readFileSync(piRes.logFile, "utf8"), /Worker finished migration via pi/);

    // Verifier on claude -> CHANGES_REQUESTED clears verifierApprovedSha; large stdin prompt works
    const claudeRes = await runSpawn({
      role: "verifier",
      worktreeDir: worktree,
      prompt: bigPrompt,
      spec: parseHarnessSpec("claude:claude-fable-5-2:medium"),
      runDir,
      repo: "acme/app",
      prNumber: 1,
      headSha: actualSha,
      env: testEnv,
    });
    assert.equal(claudeRes.ok, true, claudeRes.error);
    assert.equal(claudeRes.verifier?.verdict, "CHANGES_REQUESTED");
    assert.equal(claudeRes.verifier?.findings[0].file, "src/index.ts");
    assert.equal(readPrState(runDir, "acme/app", 1)?.verifierApprovedSha, null);

    // Verifier on codex -> APPROVE persists verifier.json + verifier.md + state.json
    const codexRes = await runSpawn({
      role: "verifier",
      worktreeDir: worktree,
      prompt: bigPrompt,
      spec: parseHarnessSpec("codex:gpt-6.2-sol:high"),
      runDir,
      repo: "acme/app",
      prNumber: 1,
      headSha: actualSha,
      env: testEnv,
    });
    assert.equal(codexRes.ok, true, codexRes.error);
    assert.equal(codexRes.sessionId, "thr-codex-1");
    assert.equal(codexRes.verifier?.verdict, "APPROVE");
    assert.equal(codexRes.isolation, "os-sandbox");
    assert.equal(codexRes.verifier?.isolation, "os-sandbox");
    assert.equal(claudeRes.isolation, "guarded");
    assert.match(readFileSync(envLog, "utf8"), /SSH=false GHCFG=\/\S+nocreds/);
    assert.equal(readVerifierRecord(runDir, "acme/app", 1)?.headSha, actualSha);
    assert.equal(existsSync(verifierMdPath(runDir, "acme/app", 1)), true);
    assert.equal(readPrState(runDir, "acme/app", 1)?.verifierApprovedSha, actualSha);
    assert.match(readFileSync(envLog, "utf8"), /GH=clean NPM=clean IGNORE=true/);
    const stdinText = readFileSync(stdinLog, "utf8");
    assert.match(stdinText, /pi:163857/);
    assert.match(stdinText, /claude:163857/);
    assert.match(stdinText, /codex:163857/);

    // Session stats: pi from its session file, claude from its result JSON
    // (no transcript), codex from exec events (no rollout); summed per role.
    const usage = readPrState(runDir, "acme/app", 1)?.usage;
    assert.equal(piRes.usage && "stats" in piRes.usage ? piRes.usage.stats.source : undefined, "pi");
    assert.equal(usage?.worker?.measured, 1);
    assert.equal(usage?.worker?.stats?.toolCalls, 1);
    assert.deepEqual(usage?.worker?.stats?.models, ["anthropic/claude-sonnet-5-5"]);
    assert.equal(usage?.verifier?.spawns, 2);
    assert.equal(usage?.verifier?.measured, 2);
    assert.equal(usage?.verifier?.stats?.source, "mixed");
    // claude 10+20+300+40 = 370; codex (1000-800)+50+800 = 1050
    assert.equal(usage?.verifier?.stats?.tokens.total, 1420);
    assert.equal(usage?.verifier?.stats?.toolCalls, 1);
    assert.equal(usage?.verifier?.stats?.costUsd, 0.25);

    // Verifier on antigravity -> APPROVE
    const agyRes = await runSpawn({
      role: "verifier",
      worktreeDir: worktree,
      prompt: "Audit diff on agy",
      spec: parseHarnessSpec("antigravity:gemini-4-neon:high"),
      runDir,
      repo: "acme/app",
      prNumber: 2,
      headSha: actualSha,
      env: testEnv,
    });
    assert.equal(agyRes.ok, true, agyRes.error);
    assert.equal(agyRes.sessionId, "conv-agy-1");
    assert.equal(agyRes.verifier?.verdict, "APPROVE");
    // No transcript on disk: the run still succeeds, with the gap recorded.
    assert.deepEqual(readPrState(runDir, "acme/app", 2)?.usage?.verifier, {
      spawns: 1,
      harnesses: ["antigravity"],
      measured: 0,
      gaps: ["Antigravity transcript not found"],
    });

    // Oversized arg on antigravity returns ok: false cleanly instead of throwing E2BIG
    const agyBig = await runSpawn({
      role: "worker",
      worktreeDir: worktree,
      prompt: "z".repeat(200 * 1024),
      spec: parseHarnessSpec("antigravity:gemini-4-neon:high"),
      runDir,
      repo: "acme/app",
      prNumber: 3,
      env: testEnv,
    });
    assert.equal(agyBig.ok, false);
    assert.match(agyBig.error ?? "", /Failed to spawn antigravity|E2BIG|ENAMETOOLONG/i);

    // Worktree HEAD mismatch rejects verifier approval
    const wrongSha = "f".repeat(40);
    const wrongHeadRes = await runSpawn({
      role: "verifier",
      worktreeDir: worktree,
      prompt: "Audit diff",
      spec: parseHarnessSpec("codex:gpt-6.2-sol:high"),
      runDir,
      repo: "acme/app",
      prNumber: 4,
      headSha: wrongSha,
      env: testEnv,
    });
    assert.equal(wrongHeadRes.ok, false);
    assert.match(wrongHeadRes.error ?? "", /HEAD_SHA mismatch/);

    // A verifier that changes what it reviews has its verdict discarded:
    // a new file in the worktree, or an edited proof file.
    const claudeSpec = parseHarnessSpec("claude:claude-opus-5-5");
    const tamperedTree = await runSpawn({
      role: "verifier", worktreeDir: worktree, prompt: "Audit", spec: claudeSpec,
      runDir, repo: "acme/app", prNumber: 5, headSha: actualSha,
      env: { ...testEnv, FAKE_TAMPER: join(worktree, "sneaky.txt") },
    });
    assert.equal(tamperedTree.ok, false);
    assert.match(tamperedTree.error ?? "", /changed what it was reviewing \(files in the worktree changed\); verdict discarded/);
    assert.equal(readVerifierRecord(runDir, "acme/app", 5), null);
    rmSync(join(worktree, "sneaky.txt"));

    const proofDir = join(prDirPath(runDir, "acme/app", 6), "proof");
    mkdirSync(proofDir, { recursive: true });
    writeFileSync(join(proofDir, "ci.txt"), "all green\n");
    const tamperedProof = await runSpawn({
      role: "verifier", worktreeDir: worktree, prompt: "Audit", spec: claudeSpec,
      runDir, repo: "acme/app", prNumber: 6, headSha: actualSha,
      env: { ...testEnv, FAKE_TAMPER: join(proofDir, "ci.txt") },
    });
    assert.equal(tamperedProof.ok, false);
    assert.match(tamperedProof.error ?? "", /proof files changed \(ci\.txt\)/);
    writeFileSync(join(proofDir, "ci.txt"), "all green\n");

    // A verifier that tampers and then crashes is still caught, so the retry
    // does not take the changed tree as its baseline.
    const tamperedCrash = await runSpawn({
      role: "verifier", worktreeDir: worktree, prompt: "Audit", spec: claudeSpec,
      runDir, repo: "acme/app", prNumber: 6, headSha: actualSha,
      env: { ...testEnv, FAKE_TAMPER: join(worktree, "sneaky.txt"), FAKE_CRASH: "1" },
    });
    assert.equal(tamperedCrash.ok, false);
    assert.match(tamperedCrash.error ?? "", /changed what it was reviewing \(files in the worktree changed\) and then failed/);
    rmSync(join(worktree, "sneaky.txt"));

    // policy.verifier_sandbox: "required" refuses a harness without an OS sandbox.
    mkdirSync(join(tmp, "cfg", "renovate-update-dependencies"), { recursive: true });
    writeFileSync(
      join(tmp, "cfg", "renovate-update-dependencies", "config.json"),
      JSON.stringify({ policy: { verifier_sandbox: "required" } }),
    );
    const required = await runSpawn({
      role: "verifier", worktreeDir: worktree, prompt: "Audit", spec: claudeSpec,
      runDir, repo: "acme/app", prNumber: 7, headSha: actualSha, env: testEnv,
    });
    assert.equal(required.ok, false);
    assert.match(required.error ?? "", /^setup needed: policy\.verifier_sandbox is "required".*claude has no OS sandbox/);
  });

  test("rejects verifier output missing HEAD_SHA or when worktree HEAD does not match", async () => {
    const tmp = mkTemp();
    const binDir = join(tmp, "bin");
    const worktree = join(tmp, "wt");
    const stateRoot = join(tmp, "state");
    mkdirSync(binDir, { recursive: true });
    const actualSha = initTempGitWorktree(worktree);

    writeExecutable(
      join(binDir, "pi"),
      `#!/usr/bin/env bash
if [ "\${FAKE_MODE:-missing-sha}" = "missing-sha" ]; then
  printf 'VERDICT: APPROVE\nSUMMARY: Forgot HEAD_SHA\n'
else
  printf 'VERDICT: APPROVE\nHEAD_SHA: ${"b".repeat(40)}\n'
fi
`,
    );

    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    const baseEnv = { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmp, XDG_CONFIG_HOME: tmp };

    const noSha = await runSpawn({
      role: "verifier",
      worktreeDir: worktree,
      prompt: "review",
      spec: { harness: "pi" },
      runDir,
      repo: "acme/app",
      prNumber: 1,
      headSha: actualSha,
      env: { ...baseEnv, FAKE_MODE: "missing-sha" },
    });
    assert.equal(noSha.ok, false);
    assert.match(noSha.error ?? "", /full 40-character HEAD_SHA/);

    // Verifier claims HEAD_SHA=bbbb... matching --head-sha, but worktree HEAD is actualSha!
    const wtMismatch = await runSpawn({
      role: "verifier",
      worktreeDir: worktree,
      prompt: "review",
      spec: { harness: "pi" },
      runDir,
      repo: "acme/app",
      prNumber: 1,
      headSha: "b".repeat(40),
      env: { ...baseEnv, FAKE_MODE: "wrong-wt" },
    });
    assert.equal(wtMismatch.ok, false);
    assert.match(wtMismatch.error ?? "", /Worktree HEAD mismatch/);
  });

  test("enforces wall-clock timeout on a hanging harness process", async () => {
    const tmp = mkTemp();
    const binDir = join(tmp, "bin");
    mkdirSync(binDir, { recursive: true });
    writeExecutable(
      join(binDir, "pi"),
      `#!/usr/bin/env bash
echo "starting slow task"
sleep 30
`,
    );

    const res = await invokeHarness({
      spec: { harness: "pi" },
      prompt: "slow",
      cwd: tmp,
      logFile: join(tmp, "worker.log"),
      timeoutMs: 250,
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmp },
    });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, 124);
    assert.match(res.error ?? "", /timed out/);
    assert.match(readFileSync(join(tmp, "worker.log"), "utf8"), /\[timeout\]/);
    // A timed-out run spent tokens: keep what session stats need to find them.
    assert.equal(res.launched, true);
    assert.match(res.sessionId ?? "", /^renovate-deps-[0-9a-f-]{36}$/);
    assert.match(res.stdout ?? "", /starting slow task/);

    writeExecutable(
      join(binDir, "codex"),
      `#!/usr/bin/env bash
echo '{"type":"thread.started","thread_id":"thr-slow"}'
sleep 30
`,
    );
    const codex = await invokeHarness({
      spec: { harness: "codex" },
      prompt: "slow",
      cwd: tmp,
      logFile: join(tmp, "codex.log"),
      timeoutMs: 250,
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmp },
    });
    assert.equal(codex.timedOut, true);
    assert.equal(codex.sessionId, "thr-slow");
  });

  test("runs that never start a harness process are not counted in usage", async () => {
    const tmp = mkTemp();
    const emptyBin = join(tmp, "bin");
    mkdirSync(emptyBin, { recursive: true });
    const { runDir } = initRun({ stateRoot: join(tmp, "state"), mode: "dry-run", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    const env = { PATH: emptyBin, HOME: tmp, XDG_CONFIG_HOME: join(tmp, "cfg") };
    for (const spec of ["codex", "native"]) {
      const res = await runSpawn({
        role: "worker",
        worktreeDir: tmp,
        prompt: "noop",
        spec: parseHarnessSpec(spec),
        runDir,
        repo: "acme/app",
        prNumber: 7,
        env,
      });
      assert.equal(res.ok, false);
      assert.equal(res.usage, undefined, spec);
    }
    assert.equal(readPrState(runDir, "acme/app", 7)?.usage, undefined);
  });
});

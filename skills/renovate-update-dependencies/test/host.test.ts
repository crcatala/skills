import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildRunDetail } from "../scripts/lib/monitor/data.ts";
import { renderTuiFrame } from "../scripts/lib/monitor/tui.ts";
import { formatRunAgents } from "../scripts/lib/run-view.ts";
import { detectHostAgent, findCodexRollout } from "../scripts/lib/host.ts";
import { preflightRunAgents } from "../scripts/lib/preflight.ts";
import { NO_HOST_ENV } from "./host-env.ts";

const cliPath = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));
const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-host-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

const CLAUDE_SESSION = "11111111-2222-3333-4444-555555555555";

function claudeHome(): string {
  const home = mkTemp();
  const dir = join(home, ".claude", "projects", "-work-repo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${CLAUDE_SESSION}.jsonl`),
    jsonl([
      { type: "user", message: { role: "user", content: "hi" } },
      { type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [] } },
      { type: "assistant", message: { id: "m2", model: "claude-opus-5-5", content: [] } },
      // Synthetic messages (errors, interrupts) don't name a real model.
      { type: "assistant", message: { id: "m3", model: "<synthetic>", content: [] } },
    ]) + '{"type":"assistant","message":{"model":"torn',
  );
  return home;
}

const CLAUDE_ENV = {
  CLAUDECODE: "1",
  AI_AGENT: "claude-code_2-1-335_agent",
  CLAUDE_EFFORT: "high",
  CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION,
};

describe("detectHostAgent", () => {
  test("Claude Code: version and effort from env, model from the latest real assistant message", () => {
    const home = claudeHome();
    const info = detectHostAgent({ env: CLAUDE_ENV, home });
    assert.equal(info.name, "claude-code");
    assert.equal(info.version, "2.1.335");
    assert.equal(info.effort, "high");
    assert.equal(info.effortSource, "env");
    assert.equal(info.model, "claude-opus-5-5");
    assert.equal(info.modelSource, "session");
    assert.equal(info.sessionId, CLAUDE_SESSION);
    assert.match(info.sessionFile ?? "", /-work-repo/);
  });

  test("Claude Code: the transcript's per-request effort beats CLAUDE_EFFORT (skill frontmatter, /effort)", () => {
    const home = mkTemp();
    const dir = join(home, ".claude", "projects", "-work-repo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${CLAUDE_SESSION}.jsonl`),
      jsonl([
        { type: "assistant", effort: "high", perTurnEffort: "high", message: { id: "a", model: "claude-opus-5-5" } },
        { type: "user", message: { role: "user", content: "/renovate-update-dependencies" } },
        { type: "assistant", effort: "low", perTurnEffort: "low", message: { id: "b", model: "claude-opus-5-5" } },
      ]),
    );
    const info = detectHostAgent({ env: CLAUDE_ENV, home, declared: { effort: "max" } });
    assert.equal(info.effort, "low");
    assert.equal(info.effortSource, "session");
    assert.equal(info.model, "claude-opus-5-5");
  });

  test("Claude Code: falls back to the transcript's effort field when perTurnEffort is absent", () => {
    const home = mkTemp();
    const dir = join(home, ".claude", "projects", "-work-repo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${CLAUDE_SESSION}.jsonl`),
      jsonl([
        { type: "assistant", effort: "medium", message: { id: "a", model: "claude-opus-5-5" } },
        { type: "system", subtype: "turn_duration" },
      ]),
    );
    const info = detectHostAgent({ env: CLAUDE_ENV, home });
    assert.equal(info.effort, "medium");
    assert.equal(info.effortSource, "session");
  });

  test("Claude Code: honors CLAUDE_CONFIG_DIR; a missing transcript leaves the model to --host-model", () => {
    const home = claudeHome();
    const viaConfigDir = detectHostAgent({
      env: { ...CLAUDE_ENV, CLAUDE_CONFIG_DIR: join(home, ".claude") },
      home: mkTemp(),
    });
    assert.equal(viaConfigDir.model, "claude-opus-5-5");

    const missing = detectHostAgent({
      env: { ...CLAUDE_ENV, CLAUDE_CODE_SESSION_ID: "no-such-session" },
      home,
      declared: { model: "claude-opus-5-5", effort: "max" },
    });
    assert.equal(missing.model, "claude-opus-5-5");
    assert.equal(missing.modelSource, "declared");
    // Detected effort wins over a declared one.
    assert.equal(missing.effort, "high");
    assert.equal(missing.effortSource, "env");
    assert.equal(missing.sessionFile, undefined);
  });

  test("Codex: version, model and effort from the rollout named by CODEX_THREAD_ID", () => {
    const home = mkTemp();
    const thread = "01a238e7-df56-7a00-9acd-ef6193c8f84d";
    const day = join(home, ".codex", "sessions", "2026", "12", "02");
    mkdirSync(day, { recursive: true });
    mkdirSync(join(home, ".codex", "sessions", "2026", "12", "01"), { recursive: true });
    writeFileSync(
      join(day, `rollout-2026-12-02T14-37-29-${thread}.jsonl`),
      jsonl([
        { type: "session_meta", payload: { id: thread, cli_version: "0.173.0", base_instructions: { text: "x".repeat(5000) } } },
        { type: "turn_context", payload: { model: "gpt-6.2", effort: "low" } },
        { type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high" } },
      ]),
    );
    const info = detectHostAgent({ env: { CODEX_THREAD_ID: thread }, home });
    assert.equal(info.name, "codex");
    assert.equal(info.version, "0.173.0");
    assert.equal(info.model, "gpt-6.2-sol");
    assert.equal(info.effort, "high");
    assert.equal(info.modelSource, "session");

    const notFound = detectHostAgent({ env: { CODEX_THREAD_ID: "other-thread" }, home });
    assert.deepEqual(notFound, { name: "codex", sessionId: "other-thread" });
  });

  test("Codex: past the day limit, the rollout search still checks archived_sessions", () => {
    const home = mkTemp();
    const thread = "01a238e7-0000-7a00-9acd-ef6193c8f84d";
    for (const d of ["01", "02", "03"]) {
      mkdirSync(join(home, ".codex", "sessions", "2026", "12", d), { recursive: true });
    }
    const archived = join(home, ".codex", "archived_sessions");
    mkdirSync(archived, { recursive: true });
    const file = join(archived, `rollout-2026-10-01T09-00-00-${thread}.jsonl`);
    writeFileSync(file, jsonl([{ type: "turn_context", payload: { model: "gpt-6.2" } }]));
    assert.equal(findCodexRollout(thread, {}, home, 2), file);
  });

  test("pi: env settings first, else the session file", () => {
    const fromEnv = detectHostAgent({
      env: { PI_CODING_AGENT: "true", AI_AGENT: "pi", PI_PROVIDER: "anthropic", PI_MODEL: "claude-sonnet-5-5", PI_REASONING_LEVEL: "medium" },
      home: mkTemp(),
    });
    assert.equal(fromEnv.name, "pi");
    assert.equal(fromEnv.model, "anthropic/claude-sonnet-5-5");
    assert.equal(fromEnv.effort, "medium");
    assert.equal(fromEnv.modelSource, "env");

    const dir = mkTemp();
    const file = join(dir, "session.jsonl");
    writeFileSync(
      file,
      jsonl([
        { type: "session", version: 3, id: "s1" },
        { type: "model_change", provider: "openrouter", modelId: "z-ai/glm-5.3" },
        { type: "thinking_level_change", thinkingLevel: "high" },
        { type: "message", message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5" } },
      ]),
    );
    const fromFile = detectHostAgent({ env: { AI_AGENT: "pi", PI_SESSION_FILE: file }, home: dir });
    assert.equal(fromFile.model, "anthropic/claude-opus-5-5");
    assert.equal(fromFile.effort, "high");
    assert.equal(fromFile.modelSource, "session");
  });

  test("other hosts are named from AI_AGENT; no host is 'unknown' with declared values", () => {
    assert.deepEqual(detectHostAgent({ env: { AI_AGENT: "antigravity_1-4-0_agent" }, home: mkTemp() }), {
      name: "antigravity",
      version: "1.4.0",
    });
    const none = detectHostAgent({ env: {}, home: mkTemp(), declared: { model: "m", effort: "e" } });
    assert.deepEqual(none, { name: "unknown", model: "m", modelSource: "declared", effort: "e", effortSource: "declared" });
  });
});

describe("native roles in run.json", () => {
  test("preflightRunAgents records the host on native roles; config pins win", async () => {
    const host = detectHostAgent({ env: CLAUDE_ENV, home: claudeHome() });
    const { agents } = await preflightRunAgents({
      agents: {
        default_harness: "native",
        roles: { triage: { harness: "native", model: "claude-haiku-5-5" } },
      },
      live: "never",
      enforce: true,
      host,
    });
    assert.equal(agents.worker?.model, "claude-opus-5-5");
    assert.equal(agents.worker?.effort, "high");
    assert.equal(agents.worker?.host?.name, "claude-code");
    assert.equal(agents.worker?.host?.modelSource, "session");
    assert.equal(agents.triage?.model, "claude-haiku-5-5");
    assert.equal(agents.triage?.host?.modelSource, "config");
    assert.equal(agents.triage?.host?.effortSource, "env");

    const line = formatRunAgents({
      runId: "r",
      startedAt: "2026-12-02T00:00:00Z",
      mode: "dry-run",
      scope: { repos: [] },
      stateDir: "/x",
      configSources: [],
      agents,
    });
    assert.match(line ?? "", /^worker claude-code \(native\)\/claude-opus-5-5 · high \(v2\.1\.335\)/);
  });

  test("init-run detects the host and emit --harness native inherits its model", () => {
    const home = claudeHome();
    const tmp = mkTemp();
    const env = {
      ...process.env,
      ...NO_HOST_ENV,
      ...CLAUDE_ENV,
      HOME: home,
      XDG_CONFIG_HOME: join(tmp, "cfg"),
      XDG_STATE_HOME: join(tmp, "state"),
      XDG_CACHE_HOME: join(tmp, "cache"),
      GIT_CONFIG_GLOBAL: "/dev/null",
    };
    const run = (args: string[]) =>
      spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8", env, cwd: tmp });

    const init = run(["init-run", "--plan-only", "--repos", "acme/app", "--host-effort", "low", "--no-auto-launch"]);
    assert.equal(init.status, 0, init.stderr || init.stdout);
    const runDir = JSON.parse(init.stdout).runDir as string;
    const meta = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    assert.equal(meta.agents.worker.host.name, "claude-code");
    assert.equal(meta.agents.worker.model, "claude-opus-5-5");
    // Detected effort beats the declared one.
    assert.equal(meta.agents.worker.effort, "high");

    const emit = run(["emit", "--run-dir", runDir, "--repo", "acme/app", "--pr", "7", "--phase", "researching", "--harness", "native"]);
    assert.equal(emit.status, 0, emit.stderr || emit.stdout);
    const state = JSON.parse(readFileSync(join(runDir, "prs", "acme__app__7", "state.json"), "utf8"));
    assert.equal(state.model, "claude-opus-5-5");
    assert.equal(state.effort, "high");

    const prState = (pr: number) =>
      JSON.parse(readFileSync(join(runDir, "prs", `acme__app__${pr}`, "state.json"), "utf8"));
    const emitOk = (args: string[]) => {
      const res = run(["emit", "--run-dir", runDir, "--repo", "acme/app", ...args]);
      assert.equal(res.status, 0, res.stderr || res.stdout);
    };

    // An explicit model survives later native heartbeats that name none.
    emitOk(["--pr", "8", "--phase", "researching", "--harness", "native", "--model", "claude-sonnet-5-5"]);
    emitOk(["--pr", "8", "--phase", "verifying", "--harness", "native"]);
    assert.equal(prState(8).model, "claude-sonnet-5-5");
    assert.equal(prState(8).effort, "high");

    // SKILL.md's native worker dispatch emits without --harness; it still inherits.
    emitOk(["--pr", "9", "--phase", "researching"]);
    assert.equal(prState(9).model, "claude-opus-5-5");
    assert.equal(prState(9).effort, "high");

    // A PR skipped before any worker ran is not labeled with a model.
    emitOk(["--pr", "12", "--phase", "skipped", "--skip-reason", "cooldown"]);
    assert.equal(prState(12).model, undefined);

    // An external harness on the PR never inherits the host's settings.
    emitOk(["--pr", "10", "--phase", "researching", "--harness", "codex"]);
    emitOk(["--pr", "10", "--phase", "verifying"]);
    assert.equal(prState(10).model, undefined);

    // The TUI header names the host agent, which the narrow per-PR column cannot.
    const detail = buildRunDetail(runDir, meta.runId);
    assert.match(renderTuiFrame(detail, { columns: 160 }), /Agents: worker claude-code \(native\)\/claude-opus-5-5 · high \(v2\.1\.335/);

    // A corrupt run.json no longer breaks heartbeats.
    writeFileSync(join(runDir, "run.json"), "{ torn");
    emitOk(["--pr", "11", "--phase", "researching"]);
    assert.equal(prState(11).phase, "researching");
  });
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { generateReport, readEmbeddedReportData } from "../scripts/commands/report.ts";
import { creditNativeWorkers, prKeyForWorkerDescription } from "../scripts/lib/run-view.ts";
import {
  addSpawnUsage,
  codexEventStats,
  collectHostStats,
  collectSpawnStats,
  mergeStats,
  readAntigravityTranscriptStats,
  readClaudeSessionStats,
  readCodexRolloutStats,
  readClaudeSubagentStats,
  readPiSessionStats,
  type StatsOutcome,
} from "../scripts/lib/session-stats.ts";
import { initRun, readRunMeta, upsertPrState } from "../scripts/lib/state.ts";
import type { AgentSessionStats } from "../scripts/lib/types.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-stats-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const stats = (o: StatsOutcome): AgentSessionStats => {
  assert.ok("stats" in o, "unavailable" in o ? o.unavailable : "no stats");
  return o.stats;
};

const SESSION = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

/** A Claude spawn with no transcript: the `-p` result JSON fallback. */
const claudeFallback = (): StatsOutcome =>
  collectSpawnStats("claude", undefined, JSON.stringify({ num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } }), {
    env: {},
    home: mkTemp(),
  });

/** A Claude Code session with one split response, a synthetic line, and a subagent. */
function writeClaudeSession(home: string): string {
  const dir = join(home, ".claude", "projects", "-repo");
  mkdirSync(join(dir, SESSION, "subagents"), { recursive: true });
  const usage = (input: number, output: number) => ({
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 100,
  });
  const file = join(dir, `${SESSION}.jsonl`);
  writeFileSync(
    file,
    jsonl([
      { type: "user", timestamp: "2026-12-02T10:00:00Z", message: { role: "user", content: "go" } },
      // One response split over two lines: counted once, with the larger usage.
      { type: "assistant", timestamp: "2026-12-02T10:00:01Z", message: { id: "msg_1", model: "claude-opus-5-5", content: [{ type: "thinking" }], usage: usage(5, 1) } },
      { type: "assistant", timestamp: "2026-12-02T10:00:02Z", message: { id: "msg_1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu_1" }], usage: usage(5, 40) } },
      { type: "assistant", timestamp: "2026-12-02T10:00:03Z", message: { id: "msg_x", model: "<synthetic>", content: [], usage: usage(9, 9) } },
      { type: "assistant", timestamp: "2026-12-02T12:00:00Z", message: { id: "msg_late", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu_late" }], usage: usage(1, 1) } },
    ]),
  );
  writeFileSync(
    join(dir, SESSION, "subagents", "agent-a1.jsonl"),
    jsonl([
      // A copy of a main-transcript response is not counted again.
      { type: "assistant", timestamp: "2026-12-02T10:00:02Z", message: { id: "msg_1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu_1" }], usage: usage(5, 40) } },
      { type: "assistant", timestamp: "2026-12-02T10:00:05Z", message: { id: "msg_sub", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "tu_2" }, { type: "tool_use", id: "tu_3" }], usage: usage(7, 70) } },
    ]),
  );
  return file;
}

describe("session readers", () => {
  test("Claude: dedupes split responses, skips synthetic, counts subagents, honors the window", () => {
    const file = writeClaudeSession(mkTemp());
    const all = stats(readClaudeSessionStats(file));
    assert.equal(all.assistantMessages, 3);
    assert.equal(all.toolCalls, 4);
    assert.equal(all.subagents, 1);
    assert.deepEqual(all.models.sort(), ["claude-opus-5-5", "claude-sonnet-5-5"]);
    // msg_1 (5+40+1000+100) + msg_late (1+1+1100) + msg_sub (7+70+1100)
    assert.equal(all.tokens.total, 1145 + 1102 + 1177);

    const windowed = stats(
      readClaudeSessionStats(file, { since: Date.parse("2026-12-02T09:59:00Z"), until: Date.parse("2026-12-02T11:00:00Z") }),
    );
    assert.equal(windowed.assistantMessages, 2);
    assert.equal(windowed.toolCalls, 3);
    assert.equal(windowed.durationMs, 5000);
  });

  test("Codex: token_usage_record per response, cached input split out, tool calls from response items", () => {
    const dir = mkTemp();
    const file = join(dir, "rollout.jsonl");
    const u = { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 30, reasoning_output_tokens: 10 };
    writeFileSync(
      file,
      jsonl([
        { timestamp: "2026-12-02T10:00:00Z", type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high" } },
        { timestamp: "2026-12-02T10:00:01Z", type: "response_item", payload: { type: "custom_tool_call" } },
        { timestamp: "2026-12-02T10:00:01Z", type: "response_item", payload: { type: "custom_tool_call_output" } },
        { timestamp: "2026-12-02T10:00:02Z", type: "token_usage_record", payload: { response_id: "r1", usage: u } },
        // Present in current files too; ignored when records exist.
        { timestamp: "2026-12-02T10:00:02Z", type: "event_msg", payload: { type: "token_count", info: { last_token_usage: u, total_token_usage: u } } },
        { timestamp: "2026-12-02T10:00:03Z", type: "response_item", payload: { type: "message", role: "assistant" } },
        { timestamp: "2026-12-02T10:00:03Z", type: "token_usage_record", payload: { response_id: "r2", usage: u } },
      ]),
    );
    const s = stats(readCodexRolloutStats(file));
    assert.equal(s.assistantMessages, 2);
    assert.equal(s.toolCalls, 1);
    assert.deepEqual(s.tokens, { input: 800, output: 60, cacheRead: 1200, cacheWrite: 0, reasoning: 20, total: 2060 });
    assert.deepEqual(s.models, ["gpt-6.2-sol"]);
  });

  test("Codex: older rollouts fall back to token_count, skipping repeated totals", () => {
    const file = join(mkTemp(), "old.jsonl");
    const tc = (last: number, total: number) => ({
      type: "event_msg",
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: last, output_tokens: 1 }, total_token_usage: { input_tokens: total } } },
    });
    writeFileSync(file, jsonl([tc(100, 100), tc(100, 100), tc(50, 150)]));
    assert.equal(stats(readCodexRolloutStats(file)).tokens.input, 150);
  });

  test("Codex exec events are a fallback with a partial note", () => {
    const s = stats(
      codexEventStats(
        jsonl([
          { type: "thread.started", thread_id: "t" },
          { type: "item.completed", item: { type: "command_execution" } },
          { type: "item.completed", item: { type: "file_change" } },
          { type: "item.completed", item: { type: "agent_message" } },
          { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } },
        ]) + "not json\n",
      )!,
    );
    assert.equal(s.toolCalls, 2);
    assert.equal(s.tokens.total, 12);
    assert.match(s.partial ?? "", /exec events/);
    assert.equal(codexEventStats("garbage"), undefined);
  });

  test("pi and Antigravity readers", () => {
    const dir = mkTemp();
    const pi = join(dir, "pi.jsonl");
    writeFileSync(
      pi,
      jsonl([
        { type: "message", timestamp: "2026-12-02T10:00:00Z", message: { role: "user", content: [] } },
        { type: "message", timestamp: "2026-12-02T10:00:01Z", message: { role: "assistant", provider: "openrouter", model: "z-ai/glm-5.3", content: [{ type: "toolCall" }, { type: "text" }], usage: { input: 50, output: 5, cacheRead: 10, cacheWrite: 0, cost: { total: 0.002 } } } },
      ]),
    );
    const p = stats(readPiSessionStats(pi));
    assert.deepEqual([p.assistantMessages, p.toolCalls, p.tokens.total, p.costUsd], [1, 1, 65, 0.002]);
    assert.deepEqual(p.models, ["openrouter/z-ai/glm-5.3"]);

    const agy = join(dir, "transcript_full.jsonl");
    writeFileSync(
      agy,
      jsonl([
        { step_index: 0, type: "USER_INPUT", created_at: "2026-12-02T10:00:00Z" },
        { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-02T10:00:01Z", model: "gemini-4-neon-high", input_tokens: "120", output_tokens: 30, cache_read_tokens: 400, tool_calls: [{ name: "view_file" }, { name: "run_command" }] },
        { step_index: 2, type: "GENERIC", created_at: "2026-12-02T10:00:02Z" },
      ]),
    );
    const a = stats(readAntigravityTranscriptStats(agy));
    assert.deepEqual([a.assistantMessages, a.toolCalls, a.tokens.total], [1, 2, 550]);
  });

  test("missing or unreadable sessions are reported, never thrown", () => {
    const home = mkTemp();
    assert.deepEqual(collectSpawnStats("pi", "nope", undefined, { env: {}, home }), { unavailable: "pi session file not found" });
    assert.deepEqual(collectSpawnStats("codex", undefined, "", { env: {}, home }), { unavailable: "Codex rollout not found" });
    assert.deepEqual(collectSpawnStats("native", "x", "", { env: {}, home }), { unavailable: "no session reader for harness 'native'" });
    assert.match(
      "unavailable" in readPiSessionStats(join(home, "missing.jsonl")) ? "unavailable" : "",
      /unavailable/,
    );
    assert.deepEqual(collectHostStats({ name: "claude-code" }, {}), { unavailable: "claude-code session file not found" });
  });

  test("a Claude spawn reads its transcript and takes cost from the result JSON", () => {
    const home = mkTemp();
    writeClaudeSession(home);
    const out = stats(
      collectSpawnStats("claude", SESSION, JSON.stringify({ usage: { input_tokens: 1 }, total_cost_usd: 1.5 }), {
        env: {},
        home,
      }),
    );
    assert.equal(out.source, "claude");
    assert.equal(out.toolCalls, 4);
    assert.equal(out.costUsd, 1.5);
  });

  test("a transcript with no model responses falls back to stdout", () => {
    const home = mkTemp();
    const dir = join(home, ".claude", "projects", "-repo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${SESSION}.jsonl`), jsonl([{ type: "user", message: { role: "user", content: "go" } }]));
    const result = JSON.stringify({ num_turns: 2, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.1 });
    const out = stats(collectSpawnStats("claude", SESSION, result, { env: {}, home }));
    assert.equal(out.source, "claude-result");
    assert.equal(out.tokens.total, 15);
    assert.match(out.partial ?? "", /tool calls unknown/);
  });

  test("merging keeps partial notes, so fallback totals stay marked incomplete", () => {
    const fallback = stats(claudeFallback());
    const full: AgentSessionStats = { ...fallback, source: "claude", toolCalls: 4, partial: undefined };
    assert.match(mergeStats(fallback, fallback).partial ?? "", /^tool calls unknown \(no usable transcript\)$/);
    assert.match(mergeStats(full, fallback).partial ?? "", /tool calls unknown/);
    assert.equal(mergeStats(full, full).partial, undefined);
    const twice = addSpawnUsage(addSpawnUsage(undefined, claudeFallback(), "claude"), claudeFallback(), "claude");
    assert.match(twice.stats?.partial ?? "", /tool calls unknown/);
  });

  test("addSpawnUsage sums measured runs and records gaps", () => {
    const a = addSpawnUsage(undefined, { unavailable: "rollout not found" });
    const b = addSpawnUsage(a, {
      stats: { source: "codex", sessions: 1, assistantMessages: 2, toolCalls: 3, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 0, total: 10 }, models: ["m"] },
    });
    assert.deepEqual([b.spawns, b.measured, b.stats?.tokens.total, b.gaps], [2, 1, 10, ["rollout not found"]]);
  });
});

describe("report: agent usage", () => {
  test("finalize stores host and spawn usage in run.json and renders section 6", () => {
    const home = mkTemp();
    const transcript = writeClaudeSession(home);
    const { runDir } = initRun({
      stateRoot: mkTemp(),
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      now: new Date("2026-12-02T09:59:00Z"),
      agents: {
        worker: { harness: "native", model: "claude-opus-5-5", preflight: "native", host: { name: "claude-code", sessionFile: transcript } },
        verifier: { harness: "codex", preflight: "live" },
      },
    });
    upsertPrState(runDir, "acme/app", 5, {
      phase: "dry-run-verified",
      title: "chore(deps): bump x",
      usage: {
        verifier: addSpawnUsage(
          addSpawnUsage(undefined, { unavailable: "Codex rollout not found" }, "codex"),
          { stats: { source: "codex", sessions: 1, assistantMessages: 4, toolCalls: 9, tokens: { input: 100, output: 20, cacheRead: 2000, cacheWrite: 0, reasoning: 5, total: 2120 }, models: ["gpt-6.2-sol"] } },
          "codex",
        ),
      },
    });

    const res = generateReport({ runDir, finalize: true, now: new Date("2026-12-02T11:00:00Z") });
    const meta = readRunMeta(runDir);
    // The run window (09:59–11:00) excludes the 12:00 response.
    assert.equal(meta?.usage?.host?.stats?.assistantMessages, 2);
    assert.equal(meta?.usage?.host?.stats?.subagents, 1);
    assert.equal(meta?.usage?.spawns?.verifier?.spawns, 2);
    assert.equal(meta?.usage?.spawns?.verifier?.measured, 1);

    const md = readFileSync(res.mdPath, "utf8");
    assert.match(md, /> \*\*Usage:\*\* claude-code: 2\.3k tokens · 3 tool calls · 2 responses · verifier via codex: 2\.1k tokens/);
    assert.match(md, /## 6\. Agent Usage/);
    assert.match(md, /\| claude-code \(native: worker\) \| 1 \+ 1 subagent \| 2 \| 3 \|/);
    assert.match(md, /\| verifier via codex \| 1\/2 \|.*1 run\(s\) without stats: Codex rollout not found/);
    assert.match(md, /acme\/app#5 \| — \| 2\.1k tokens · 9 tool calls · 4 responses \(1\/2 runs\)/);
    const view = readEmbeddedReportData(readFileSync(res.htmlPath, "utf8"))!.detail.view;
    assert.match(view.usageSummary ?? "", /^claude-code: 2\.3k tokens/);
    assert.deepEqual(view.usageRows.map((r) => [r.agent, r.sessions]), [["claude-code (native: worker)", "1 + 1 subagent"], ["verifier via codex", "1/2"]]);
  });

  test("credits native Worker subagents to their PRs by launch description", () => {
    const transcript = writeClaudeSession(mkTemp());
    const subDir = join(transcript.replace(/\.jsonl$/, ""), "subagents");
    writeFileSync(join(subDir, "agent-a1.meta.json"), JSON.stringify({ description: "Worker: app #5 bump x" }));
    const subs = readClaudeSubagentStats(transcript);
    // msg_1 is a copy of an orchestrator response: it stays with the orchestrator.
    assert.deepEqual(subs.map((s) => [s.description, s.stats.toolCalls, s.stats.tokens.total]), [["Worker: app #5 bump x", 2, 1177]]);

    const { runDir } = initRun({
      stateRoot: mkTemp(),
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      now: new Date("2026-12-02T09:59:00Z"),
      agents: { worker: { harness: "native", preflight: "native", host: { name: "claude-code", sessionFile: transcript } } },
    });
    upsertPrState(runDir, "acme/app", 5, { phase: "dry-run-verified", title: "chore(deps): bump x" });
    const res = generateReport({ runDir, finalize: true, now: new Date("2026-12-02T11:00:00Z") });
    assert.equal(readRunMeta(runDir)?.usage?.nativeWorkers?.["acme/app#5"]?.measured, 1);
    const md = readFileSync(res.mdPath, "utf8");
    assert.match(md, /\| acme\/app#5 \| 1\.2k tokens · 2 tool calls · 1 response \(1\/1 runs\) \| — \|/);
  });

  test("marks PRs the host worked without a Worker subagent, only when every subagent is credited", () => {
    const transcript = writeClaudeSession(mkTemp());
    const subDir = join(transcript.replace(/\.jsonl$/, ""), "subagents");
    writeFileSync(join(subDir, "agent-a1.meta.json"), JSON.stringify({ description: "Worker: acme/app#5 bump x" }));
    const setup = () => {
      const { runDir } = initRun({
        stateRoot: mkTemp(),
        mode: "dry-run",
        repos: ["acme/app"],
        configSources: [],
        keepRuns: 5,
        now: new Date("2026-12-02T09:59:00Z"),
        agents: { worker: { harness: "native", preflight: "native", host: { name: "claude-code", sessionFile: transcript } } },
      });
      upsertPrState(runDir, "acme/app", 5, { phase: "dry-run-verified", title: "chore(deps): bump x" });
      upsertPrState(runDir, "acme/app", 6, { phase: "dry-run-verified", title: "chore(deps): bump y" });
      upsertPrState(runDir, "acme/app", 7, { phase: "skipped", title: "chore(deps): bump z" });
      // Still queued (an interrupted run): not worked, so not "inline".
      upsertPrState(runDir, "acme/app", 8, { phase: "queued", title: "chore(deps): bump w" });
      return runDir;
    };
    const runDir = setup();
    const res = generateReport({ runDir, finalize: true, now: new Date("2026-12-02T11:00:00Z") });
    const md = readFileSync(res.mdPath, "utf8");
    assert.match(md, /\| acme\/app#6 \| inline \(host session, no Worker subagent\) \| — \|/);
    assert.doesNotMatch(md.slice(md.indexOf("| PR | Worker |")), /acme\/app#[78]/);
    const embedded = readEmbeddedReportData(readFileSync(res.htmlPath, "utf8"))!.detail.prs;
    assert.equal(embedded.find((p) => p.state.prNumber === 6)?.view.usage.worker, "inline (host session, no Worker subagent)");
    assert.equal(readRunMeta(runDir)?.usage?.uncreditedSubagents, undefined);

    // A subagent no PR claimed could be #6's Worker under another name: claim nothing.
    writeFileSync(join(subDir, "agent-a1.meta.json"), JSON.stringify({ description: "Worker for the y bump" }));
    const runDir2 = setup();
    const md2 = readFileSync(generateReport({ runDir: runDir2, finalize: true, now: new Date("2026-12-02T11:00:00Z") }).mdPath, "utf8");
    assert.equal(readRunMeta(runDir2)?.usage?.uncreditedSubagents, 1);
    assert.doesNotMatch(md2, /inline \(host session/);

    // A Verifier or helper subagent is not a possible Worker: the marker stays.
    writeFileSync(join(subDir, "agent-a1.meta.json"), JSON.stringify({ description: "Verifier: acme/app#5 round 1" }));
    const runDir3 = setup();
    const md3 = readFileSync(generateReport({ runDir: runDir3, finalize: true, now: new Date("2026-12-02T11:00:00Z") }).mdPath, "utf8");
    assert.equal(readRunMeta(runDir3)?.usage?.uncreditedSubagents, undefined);
    assert.match(md3, /\| acme\/app#6 \| inline \(host session, no Worker subagent\) \|/);
  });

  test("matches Worker descriptions to run PRs, full slug first, short name only when unique", () => {
    const st = (repo: string, prNumber: number) => ({ repo, prNumber, phase: "queued" as const, proofFiles: [], updatedAt: "x" });
    const states = [st("acme/app", 5), st("acme/cli", 5), st("other/app", 7), st("acme/web", 9), st("other/web", 9)];
    assert.equal(prKeyForWorkerDescription("Worker: acme/app#5 vitest v5", states), "acme/app#5");
    assert.equal(prKeyForWorkerDescription("Worker: ACME/App #5", states), "acme/app#5");
    assert.equal(prKeyForWorkerDescription("Worker: acme/web#9 lockfile", states), "acme/web#9");
    // Two run PRs are `web #9`: the short form is ambiguous, so nothing is credited.
    assert.equal(prKeyForWorkerDescription("Worker: web #9 lockfile", states), undefined);
    assert.equal(prKeyForWorkerDescription("Worker: app #7", states), "other/app#7");
    // Ambiguous or unknown: not credited.
    assert.equal(prKeyForWorkerDescription("Worker: acme/app#6", states), undefined);
    assert.equal(prKeyForWorkerDescription("Research: acme/app#5", states), undefined);
    assert.equal(prKeyForWorkerDescription("Verifier: acme/app#5 round 1", states), undefined);
    const s = { source: "claude" as const, sessions: 1, assistantMessages: 1, toolCalls: 2, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 2 }, models: [] };
    const credited = creditNativeWorkers(
      [
        { description: "Worker: acme/app#5 first", stats: s },
        { description: "Worker: acme/app#5 retry", stats: s },
        { description: "Explore repo", stats: s },
      ],
      states,
    );
    assert.deepEqual(Object.keys(credited), ["acme/app#5"]);
    assert.equal(credited["acme/app#5"].spawns, 2);
    assert.equal(credited["acme/app#5"].stats?.toolCalls, 4);
  });

  test("reports after finalize reuse the stored usage, even once transcripts are gone", () => {
    const home = mkTemp();
    const transcript = writeClaudeSession(home);
    const { runDir } = initRun({
      stateRoot: mkTemp(),
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      now: new Date("2026-12-02T09:59:00Z"),
      agents: { worker: { harness: "native", preflight: "native", host: { name: "claude-code", sessionFile: transcript } } },
    });
    generateReport({ runDir, finalize: true, now: new Date("2026-12-02T11:00:00Z") });
    const stored = readRunMeta(runDir)?.usage;
    assert.equal(stored?.host?.stats?.assistantMessages, 2);

    unlinkSync(transcript);
    const md = readFileSync(generateReport({ runDir, now: new Date("2026-12-03T11:00:00Z") }).mdPath, "utf8");
    assert.match(md, /> \*\*Usage:\*\* claude-code: 2\.3k tokens/);
    assert.doesNotMatch(md, /no longer exists/);
    assert.deepEqual(readRunMeta(runDir)?.usage, stored);
  });

  test("without a native role the totals say the orchestrator is not measured", () => {
    const { runDir } = initRun({
      stateRoot: mkTemp(),
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      agents: { worker: { harness: "codex", preflight: "live" } },
    });
    upsertPrState(runDir, "acme/app", 5, {
      phase: "dry-run-verified",
      title: "chore(deps): bump x",
      usage: {
        worker: addSpawnUsage(undefined, {
          stats: { source: "codex", sessions: 1, assistantMessages: 1, toolCalls: 1, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 2 }, models: [] },
        }, "codex"),
      },
    });
    const res = generateReport({ runDir });
    const md = readFileSync(res.mdPath, "utf8");
    assert.match(md, /> \*\*Usage:\*\* worker via codex: 2 tokens .* · orchestrating agent's own session not counted \(no native role\)$/m);
    assert.match(md, /^Note: the orchestrating agent's own session not counted \(no native role\)\.$/m);
    assert.equal(readEmbeddedReportData(readFileSync(res.htmlPath, "utf8"))!.detail.view.usageNote, "The orchestrating agent's own session not counted (no native role).");
  });

  test("no usage recorded renders a short note", () => {
    const { runDir } = initRun({ stateRoot: mkTemp(), mode: "plan-only", repos: [], configSources: [], keepRuns: 5 });
    const md = readFileSync(generateReport({ runDir }).mdPath, "utf8");
    assert.match(md, /## 6\. Agent Usage\n\nNo session stats recorded\./);
    assert.doesNotMatch(md, /\*\*Usage:\*\*/);
  });
});

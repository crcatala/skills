import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { finalizeRunState } from "../scripts/lib/finalize.ts";
import {
  candidateKeyForWorkerDescription,
  computeRunUsage,
  formatRunUsageSummary,
  usageRows,
} from "../scripts/lib/run-view.ts";
import {
  addSpawnUsage,
  claudeResultStats,
  codexEventStats,
  collectHostStats,
  collectSpawnStats,
  readAntigravityTranscriptStats,
  readClaudeSessionStats,
  readCodexRolloutStats,
  readPiSessionStats,
} from "../scripts/lib/session-stats.ts";
import { candidateKey, initRun, readRunMeta, upsertCandidateState } from "../scripts/lib/state.ts";

describe("prune-dependencies session-stats and usage attribution", () => {
  test("reads Claude Code transcripts, deduplicates message.id, counts subagents, and respects time window", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-stats-claude-"));
    try {
      const sessionId = "claude-sess-1";
      const projDir = join(dir, ".claude", "projects", "proj");
      const subDir = join(projDir, sessionId, "subagents");
      mkdirSync(subDir, { recursive: true });
      const transcript = join(projDir, `${sessionId}.jsonl`);
      writeFileSync(
        transcript,
        [
          // Outside window (too early)
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-01T00:00:00Z",
            message: {
              id: "msg-old",
              model: "claude-opus-5-5",
              usage: { input_tokens: 9999, output_tokens: 100 },
            },
          }),
          // Duplicate message.id: smaller partial copy followed by final copy
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-05T10:01:00Z",
            message: {
              id: "msg-1",
              model: "claude-opus-5-5",
              content: [{ type: "tool_use", id: "tool-1" }],
              usage: { input_tokens: 100, output_tokens: 20 },
            },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-05T10:01:05Z",
            message: {
              id: "msg-1",
              model: "claude-opus-5-5",
              content: [{ type: "tool_use", id: "tool-1" }, { type: "tool_use", id: "tool-2" }],
              usage: {
                input_tokens: 100,
                output_tokens: 50,
                cache_read_input_tokens: 400,
                cache_creation_input_tokens: 25,
              },
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      writeFileSync(
        join(subDir, "agent-1.meta.json"),
        JSON.stringify({ description: "Worker acme/web-app node-fetch" }),
        "utf8",
      );
      writeFileSync(
        join(subDir, "agent-1.jsonl"),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-05T10:02:00Z",
          message: {
            id: "sub-msg-1",
            model: "claude-opus-5-5",
            content: [{ type: "tool_use", id: "sub-tool-1" }],
            usage: { input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 300 },
          },
        }) + "\n",
        "utf8",
      );

      const res = readClaudeSessionStats(transcript, {
        since: Date.parse("2026-12-05T10:00:00Z"),
        until: Date.parse("2026-12-05T10:10:00Z"),
      });
      assert.ok("stats" in res);
      assert.equal(res.stats.assistantMessages, 2);
      assert.equal(res.stats.toolCalls, 3);
      assert.equal(res.stats.subagents, 1);
      assert.equal(res.stats.tokens.input, 300);
      assert.equal(res.stats.tokens.output, 130);
      assert.equal(res.stats.tokens.cacheRead, 700);
      assert.equal(res.stats.tokens.cacheWrite, 25);
      assert.equal(res.stats.tokens.total, 1155);
      assert.deepEqual(res.stats.models, ["claude-opus-5-5"]);

      // Fallback when transcript is missing: claudeResultStats parses stdout JSON
      const fallback = collectSpawnStats(
        "claude",
        "missing-id",
        JSON.stringify({
          num_turns: 4,
          total_cost_usd: 0.27,
          duration_ms: 12000,
          usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 1000 },
          modelUsage: { "claude-fable-5-2": {} },
        }),
        { home: dir, env: { HOME: dir } },
      );
      assert.ok("stats" in fallback);
      assert.equal(fallback.stats.source, "claude-result");
      assert.equal(fallback.stats.costUsd, 0.27);
      assert.equal(fallback.stats.tokens.total, 1620);
      assert.ok(fallback.stats.partial?.includes("tool calls unknown"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reads Codex rollouts (splitting cached tokens), pi sessions, and Antigravity transcripts", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-stats-multi-"));
    try {
      // Codex rollout
      const rollout = join(dir, "rollout-codex.jsonl");
      writeFileSync(
        rollout,
        [
          JSON.stringify({
            type: "turn_context",
            timestamp: "2026-12-05T11:00:00Z",
            payload: { model: "gpt-6.2-sol" },
          }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-12-05T11:00:10Z",
            payload: { type: "function_call" },
          }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-12-05T11:00:20Z",
            payload: { type: "message", role: "assistant" },
          }),
          JSON.stringify({
            type: "token_usage_record",
            timestamp: "2026-12-05T11:00:20Z",
            payload: {
              response_id: "r1",
              usage: {
                input_tokens: 1000,
                cached_input_tokens: 700,
                output_tokens: 200,
                reasoning_output_tokens: 90,
              },
            },
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      const codexRes = readCodexRolloutStats(rollout);
      assert.ok("stats" in codexRes);
      assert.equal(codexRes.stats.tokens.input, 300);
      assert.equal(codexRes.stats.tokens.cacheRead, 700);
      assert.equal(codexRes.stats.tokens.output, 200);
      assert.equal(codexRes.stats.tokens.reasoning, 90);
      assert.equal(codexRes.stats.toolCalls, 1);
      assert.deepEqual(codexRes.stats.models, ["gpt-6.2-sol"]);

      // Codex stdout fallback
      const codexFallback = codexEventStats(
        [
          JSON.stringify({ type: "item.completed", item: { type: "command_execution" } }),
          JSON.stringify({ type: "item.completed", item: { type: "agent_message" } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50 } }),
        ].join("\n"),
      );
      assert.ok(codexFallback && "stats" in codexFallback);
      assert.equal(codexFallback.stats.source, "codex-events");
      assert.equal(codexFallback.stats.tokens.input, 300);
      assert.equal(codexFallback.stats.toolCalls, 1);

      // pi session
      const piFile = join(dir, "pi-session.jsonl");
      writeFileSync(
        piFile,
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-05T11:05:00Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "claude-opus-5-5",
            content: [{ type: "toolCall" }],
            usage: { input: 150, output: 40, cacheRead: 20, cacheWrite: 10, reasoning: 0, cost: { total: 0.05 } },
          },
        }) + "\n",
        "utf8",
      );
      const piRes = readPiSessionStats(piFile);
      assert.ok("stats" in piRes);
      assert.equal(piRes.stats.tokens.total, 220);
      assert.equal(piRes.stats.costUsd, 0.05);
      assert.deepEqual(piRes.stats.models, ["anthropic/claude-opus-5-5"]);

      // Antigravity transcript
      const agyFile = join(dir, "transcript_full.jsonl");
      writeFileSync(
        agyFile,
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-05T11:10:00Z",
          model: "gemini-4-neon",
          tool_calls: [{ name: "read_file" }, { name: "run_command" }],
          input_tokens: "320",
          output_tokens: "80",
          cache_read_tokens: "100",
        }) + "\n",
        "utf8",
      );
      const agyRes = readAntigravityTranscriptStats(agyFile);
      assert.ok("stats" in agyRes);
      assert.equal(agyRes.stats.toolCalls, 2);
      assert.equal(agyRes.stats.tokens.total, 500);

      // Unavailable / missing files degrade cleanly without throwing
      const missingHost = collectHostStats({ name: "claude-code", sessionFile: join(dir, "nope.jsonl") }, {});
      assert.ok("unavailable" in missingHost);
      const unknownHarness = collectSpawnStats("unknown-cli", "id", undefined, { home: dir });
      assert.ok("unavailable" in unknownHarness);
      assert.equal(claudeResultStats("not json"), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("credits native workers to candidates and persists run usage on finalizeRunState", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-stats-finalize-"));
    try {
      const stateRoot = join(dir, "state");
      const sessionId = "host-sess-1";
      const projDir = join(dir, ".claude", "projects", "demo");
      const subDir = join(projDir, sessionId, "subagents");
      mkdirSync(subDir, { recursive: true });
      const hostTranscript = join(projDir, `${sessionId}.jsonl`);
      writeFileSync(
        hostTranscript,
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-05T12:01:00Z",
          message: {
            id: "host-1",
            model: "claude-opus-5-5",
            usage: { input_tokens: 500, output_tokens: 100 },
          },
        }) + "\n",
        "utf8",
      );
      writeFileSync(
        join(subDir, "agent-a.meta.json"),
        JSON.stringify({ description: "Worker acme/web-app node-fetch" }),
        "utf8",
      );
      writeFileSync(
        join(subDir, "agent-a.jsonl"),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-05T12:02:00Z",
          message: {
            id: "sub-1",
            model: "claude-opus-5-5",
            content: [{ type: "tool_use", id: "t1" }],
            usage: { input_tokens: 300, output_tokens: 90 },
          },
        }) + "\n",
        "utf8",
      );

      const start = new Date("2026-12-05T12:00:00Z");
      const end = new Date("2026-12-05T12:10:00Z");
      const { runDir, meta } = initRun({
        stateRoot,
        mode: "dry-run",
        repos: ["acme/web-app"],
        configSources: [],
        keepRuns: 10,
        now: start,
        agents: {
          worker: {
            harness: "native",
            preflight: "native",
            host: { name: "claude-code", sessionId, sessionFile: hostTranscript },
          },
          verifier: { harness: "codex", model: "gpt-6.2-sol", preflight: "probed" },
        },
      });

      const cand = upsertCandidateState(runDir, "acme/web-app", "node-fetch", {
        packageName: "node-fetch",
        phase: "dry-run-verified",
        usage: {
          verifier: addSpawnUsage(
            undefined,
            {
              stats: {
                source: "codex",
                sessions: 1,
                assistantMessages: 4,
                toolCalls: 8,
                tokens: { input: 400, output: 100, cacheRead: 200, cacheWrite: 0, reasoning: 50, total: 700 },
                models: ["gpt-6.2-sol"],
              },
            },
            "codex",
          ),
        },
      });

      assert.equal(
        candidateKeyForWorkerDescription("Worker acme/web-app node-fetch", [cand]),
        candidateKey("acme/web-app", "node-fetch"),
      );

      // Shortened hyphenated slug prefix and unique Phase B candidate fallbacks (and ambiguity safety)
      const longSlugCand = upsertCandidateState(runDir, "acme/monarch-cli", "dev-extra-to-dependency-group", {
        packageName: "dev extra (pytest, ruff)",
        phase: "draft-pr-opened",
      });
      const shortlistedInSameRepo = upsertCandidateState(runDir, "acme/monarch-cli", "pytest-cov", {
        packageName: "pytest-cov",
        phase: "shortlisted",
      });
      assert.equal(
        candidateKeyForWorkerDescription("Worker monarch-cli dev-extra regroup", [
          cand,
          longSlugCand,
          shortlistedInSameRepo,
        ]),
        candidateKey("acme/monarch-cli", "dev-extra-to-dependency-group"),
      );
      assert.equal(
        candidateKeyForWorkerDescription("Worker monarch-cli regroup", [
          cand,
          longSlugCand,
          shortlistedInSameRepo,
        ]),
        candidateKey("acme/monarch-cli", "dev-extra-to-dependency-group"),
      );
      const secondPhaseBCand = upsertCandidateState(runDir, "acme/monarch-cli", "other-pkg", {
        packageName: "other-pkg",
        phase: "working",
      });
      assert.equal(
        candidateKeyForWorkerDescription("Worker monarch-cli ambiguous", [
          longSlugCand,
          secondPhaseBCand,
        ]),
        undefined,
      );

      const directUsage = computeRunUsage(meta, [cand], end);
      assert.ok(directUsage.host?.stats);
      assert.ok(directUsage.nativeWorkers?.[candidateKey("acme/web-app", "node-fetch")]?.stats);
      assert.equal(directUsage.spawns?.verifier?.stats?.tokens.total, 700);

      const { meta: finalized } = finalizeRunState(runDir, { now: end });
      const persisted = readRunMeta(runDir);
      assert.ok(finalized.finishedAt);
      assert.ok(persisted?.usage?.host?.stats);
      assert.equal(persisted?.usage?.spawns?.verifier?.stats?.tokens.total, 700);
      assert.equal(usageRows(persisted).length, 2);
      assert.ok(formatRunUsageSummary(persisted)?.includes("claude-code"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findClaudeTranscript, findCodexRollout, parseJsonLines } from "./host.ts";
import type { AgentSessionStats, AgentUsageRecord, TokenTotals } from "./types.ts";

/**
 * Basic usage numbers for an agent session (model responses, tool calls,
 * tokens, models), read from the transcript each harness writes:
 *
 * | Harness     | Transcript                                                              |
 * |-------------|-------------------------------------------------------------------------|
 * | Claude Code | `<config>/projects/<slug>/<id>.jsonl` + `<id>/subagents/agent-*.jsonl`  |
 * | Codex       | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread>.jsonl`              |
 * | pi          | `~/.pi/agent/sessions/--<cwd>--/<time>_<id>.jsonl`                      |
 * | Antigravity | `<data>/brain/<id>/.system_generated/logs/transcript_full.jsonl`        |
 *
 * Formats change between releases, so every reader skips what it doesn't
 * recognize and every lookup degrades to `{ unavailable: reason }` instead of
 * throwing. Counting rules follow the overshare session parsers:
 * - Claude splits one response over several lines that repeat `message.id`;
 *   a response counts once (the copy with the most tokens), and a subagent
 *   file's copy of a main-transcript response is not counted twice.
 * - Codex `input_tokens` include cached tokens; they are split out here.
 *   Newer rollouts have one `token_usage_record` per response; older ones only
 *   `token_count` events, used when no record exists.
 * - Antigravity `input_tokens` exclude cache reads already.
 */

export type StatsOutcome = { stats: AgentSessionStats } | { unavailable: string };

export interface TimeWindow {
  /** Inclusive bounds in ms; lines outside (or without a timestamp, when a window is set) are ignored. */
  since?: number;
  until?: number;
}

type Entry = Record<string, unknown>;

const MAX_FILE_BYTES = 256 * 1024 * 1024;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const obj = (v: unknown): Entry | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Entry) : undefined;
/** A non-negative count, accepting numeric strings (Antigravity writes some). */
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function emptyTokens(): TokenTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 };
}

function withTotal(t: Omit<TokenTotals, "total">): TokenTotals {
  return { ...t, total: t.input + t.output + t.cacheRead + t.cacheWrite };
}

function addTokens(a: TokenTotals, b: TokenTotals): TokenTotals {
  return withTotal({
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
  });
}

/**
 * Sums two stats; models are unioned and optional numbers kept only when
 * present. `partial` notes from either side are kept, so a total that includes
 * a fallback reading still says some numbers are missing.
 */
export function mergeStats(a: AgentSessionStats, b: AgentSessionStats): AgentSessionStats {
  const cost =
    a.costUsd !== undefined || b.costUsd !== undefined ? (a.costUsd ?? 0) + (b.costUsd ?? 0) : undefined;
  const subagents =
    a.subagents !== undefined || b.subagents !== undefined ? (a.subagents ?? 0) + (b.subagents ?? 0) : undefined;
  const duration =
    a.durationMs !== undefined || b.durationMs !== undefined ? (a.durationMs ?? 0) + (b.durationMs ?? 0) : undefined;
  const partial = [...new Set([a.partial, b.partial].flatMap((p) => (p ? p.split("; ") : [])))].join("; ");
  return {
    source: a.source === b.source ? a.source : "mixed",
    sessions: a.sessions + b.sessions,
    assistantMessages: a.assistantMessages + b.assistantMessages,
    toolCalls: a.toolCalls + b.toolCalls,
    tokens: addTokens(a.tokens, b.tokens),
    models: [...new Set([...a.models, ...b.models])],
    ...(subagents !== undefined ? { subagents } : {}),
    ...(cost !== undefined ? { costUsd: Math.round(cost * 1e6) / 1e6 } : {}),
    ...(duration !== undefined ? { durationMs: duration } : {}),
    ...(partial ? { partial } : {}),
  };
}

function readLines(file: string): Entry[] | string {
  try {
    const size = statSync(file).size;
    if (size > MAX_FILE_BYTES) return `transcript too large to read (${Math.round(size / 1048576)} MB)`;
    return parseJsonLines(readFileSync(file, "utf8"));
  } catch (err) {
    return `cannot read transcript: ${(err as Error).message}`;
  }
}

function inWindow(ts: unknown, window: TimeWindow | undefined): boolean {
  if (!window || (window.since === undefined && window.until === undefined)) return true;
  const at = typeof ts === "string" ? Date.parse(ts) : typeof ts === "number" ? ts : NaN;
  if (!Number.isFinite(at)) return false;
  if (window.since !== undefined && at < window.since) return false;
  if (window.until !== undefined && at > window.until) return false;
  return true;
}

class Span {
  first?: number;
  last?: number;
  see(ts: unknown): void {
    const at = typeof ts === "string" ? Date.parse(ts) : NaN;
    if (!Number.isFinite(at)) return;
    this.first = this.first === undefined ? at : Math.min(this.first, at);
    this.last = this.last === undefined ? at : Math.max(this.last, at);
  }
  get ms(): number | undefined {
    return this.first !== undefined && this.last !== undefined ? this.last - this.first : undefined;
  }
}

function finish(
  source: AgentSessionStats["source"],
  parts: {
    responses: number;
    toolCalls: number;
    tokens: TokenTotals;
    models: Iterable<string>;
    span?: Span;
    subagents?: number;
    costUsd?: number;
  },
): AgentSessionStats {
  const durationMs = parts.span?.ms;
  return {
    source,
    sessions: 1,
    assistantMessages: parts.responses,
    toolCalls: parts.toolCalls,
    tokens: parts.tokens,
    models: [...new Set(parts.models)],
    ...(parts.subagents !== undefined ? { subagents: parts.subagents } : {}),
    ...(parts.costUsd !== undefined ? { costUsd: Math.round(parts.costUsd * 1e6) / 1e6 } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

// ── Claude Code ──────────────────────────────────────────────────────────────

function claudeUsage(u: Entry): TokenTotals {
  const details = obj(u.output_tokens_details);
  return withTotal({
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    reasoning: num(details?.thinking_tokens),
  });
}

/** Subagent transcripts of a Claude Code session: `<id>/subagents/agent-*.jsonl` beside `<id>.jsonl`. */
export function claudeSubagentFiles(transcript: string): string[] {
  const dir = join(transcript.replace(/\.jsonl$/, ""), "subagents");
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith(".jsonl"))
      .sort()
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}

/**
 * Accumulates Claude Code transcript entries; a response counts once (its
 * largest usage copy). Responses whose id is in `exclude` are skipped.
 */
function claudeScanner(window?: TimeWindow, exclude?: ReadonlySet<string>) {
  const responses = new Map<string, { tokens: TokenTotals; model?: string }>();
  const tools = new Set<string>();
  const span = new Span();
  return {
    scan(entries: Entry[]): boolean {
      let any = false;
      for (const e of entries) {
        if (!inWindow(e.timestamp, window)) continue;
        span.see(e.timestamp);
        const msg = obj(e.message);
        const id = str(msg?.id) ?? str(e.uuid);
        if (e.type !== "assistant" || !msg || !id || msg.model === "<synthetic>") continue;
        if (exclude?.has(id)) continue;
        any = true;
        for (const block of Array.isArray(msg.content) ? msg.content : []) {
          const b = obj(block);
          if (b?.type === "tool_use") tools.add(str(b.id) ?? `${id}:${tools.size}`);
        }
        const tokens = obj(msg.usage) ? claudeUsage(obj(msg.usage)!) : emptyTokens();
        const prev = responses.get(id);
        if (!prev || tokens.total > prev.tokens.total) {
          responses.set(id, { tokens, model: str(msg.model) ?? prev?.model });
        }
      }
      return any;
    },
    stats(subagents?: number): AgentSessionStats {
      let tokens = emptyTokens();
      const models: string[] = [];
      for (const r of responses.values()) {
        tokens = addTokens(tokens, r.tokens);
        if (r.model) models.push(r.model);
      }
      return finish("claude", {
        responses: responses.size,
        toolCalls: tools.size,
        tokens,
        models,
        span,
        ...(subagents !== undefined ? { subagents } : {}),
      });
    },
  };
}

export function readClaudeSessionStats(transcript: string, window?: TimeWindow): StatsOutcome {
  const main = readLines(transcript);
  if (typeof main === "string") return { unavailable: main };
  const scanner = claudeScanner(window);
  let subagents = 0;
  scanner.scan(main);
  for (const file of claudeSubagentFiles(transcript)) {
    const entries = readLines(file);
    if (typeof entries !== "string" && scanner.scan(entries)) subagents += 1;
  }
  return { stats: scanner.stats(subagents) };
}

/**
 * Each subagent of a Claude Code session with the description it was launched
 * with (`agent-*.meta.json` beside its transcript), for crediting native
 * Workers to PRs. Subagents with no activity in the window are left out, and
 * a response also in the main transcript stays with the orchestrator.
 */
export function readClaudeSubagentStats(
  transcript: string,
  window?: TimeWindow,
): Array<{ description: string; stats: AgentSessionStats }> {
  const out: Array<{ description: string; stats: AgentSessionStats }> = [];
  const main = readLines(transcript);
  const mainIds = new Set<string>();
  if (typeof main !== "string") {
    for (const e of main) {
      const id = e.type === "assistant" ? (str(obj(e.message)?.id) ?? str(e.uuid)) : undefined;
      if (id) mainIds.add(id);
    }
  }
  for (const file of claudeSubagentFiles(transcript)) {
    let description = "";
    try {
      const meta = obj(JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")));
      description = str(meta?.description) ?? "";
    } catch {
      // No meta file: kept with an empty description, so it counts as a
      // subagent no PR claimed rather than vanishing.
    }
    const entries = readLines(file);
    if (typeof entries === "string") continue;
    const scanner = claudeScanner(window, mainIds);
    if (scanner.scan(entries)) out.push({ description, stats: scanner.stats() });
  }
  return out;
}

/**
 * Fallback when the transcript is missing, unreadable or empty: `claude -p --output-format json`
 * reports totals (`usage`, `num_turns`, `total_cost_usd`) but no tool calls.
 */
export function claudeResultStats(stdout: string): StatsOutcome | undefined {
  let parsed: Entry | undefined;
  try {
    parsed = obj(JSON.parse(stdout.trim()));
  } catch {
    return undefined;
  }
  const usage = obj(parsed?.usage);
  if (!parsed || !usage) return undefined;
  const cost = typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : undefined;
  return {
    stats: {
      ...finish("claude-result", {
        responses: num(parsed.num_turns),
        toolCalls: 0,
        tokens: claudeUsage(usage),
        models: Object.keys(obj(parsed.modelUsage) ?? {}),
        costUsd: cost,
      }),
      ...(typeof parsed.duration_ms === "number" ? { durationMs: parsed.duration_ms } : {}),
      partial: "tool calls unknown (no usable transcript)",
    },
  };
}

// ── Codex ────────────────────────────────────────────────────────────────────

function codexUsage(u: Entry): TokenTotals {
  const cached = num(u.cached_input_tokens);
  return withTotal({
    input: Math.max(0, num(u.input_tokens) - cached),
    output: num(u.output_tokens),
    cacheRead: cached,
    cacheWrite: num(u.cache_write_input_tokens),
    reasoning: num(u.reasoning_output_tokens),
  });
}

export function readCodexRolloutStats(rollout: string, window?: TimeWindow): StatsOutcome {
  const entries = readLines(rollout);
  if (typeof entries === "string") return { unavailable: entries };
  const hasRecords = entries.some((e) => e.type === "token_usage_record");
  const records = new Map<string, TokenTotals>();
  const fallback: TokenTotals[] = [];
  const models: string[] = [];
  const span = new Span();
  let lastTotal: string | undefined;
  let messages = 0;
  let toolCalls = 0;

  for (const e of entries) {
    if (!inWindow(e.timestamp, window)) continue;
    span.see(e.timestamp);
    const p = obj(e.payload);
    if (!p) continue;
    if (e.type === "turn_context" && str(p.model)) models.push(str(p.model)!);
    else if (e.type === "token_usage_record" && obj(p.usage)) {
      records.set(str(p.response_id) ?? `r${records.size}`, codexUsage(obj(p.usage)!));
    } else if (e.type === "event_msg" && p.type === "token_count" && !hasRecords) {
      const info = obj(p.info);
      const last = obj(info?.last_token_usage);
      const total = JSON.stringify(info?.total_token_usage ?? null);
      // The same totals repeated mean no new response.
      if (last && total !== lastTotal) fallback.push(codexUsage(last));
      lastTotal = total;
    } else if (e.type === "response_item") {
      const type = str(p.type) ?? "";
      if (type === "message" && p.role === "assistant") messages += 1;
      else if (/_call$/.test(type)) toolCalls += 1;
    }
  }
  const usages = hasRecords ? [...records.values()] : fallback;
  return {
    stats: finish("codex", {
      responses: Math.max(messages, usages.length),
      toolCalls,
      tokens: usages.reduce(addTokens, emptyTokens()),
      models,
      span,
    }),
  };
}

/**
 * Fallback when the rollout is missing, unreadable or empty: `codex exec --json` prints
 * `turn.completed` usage and `item.completed` items on stdout.
 */
export function codexEventStats(stdout: string): StatsOutcome | undefined {
  let tokens = emptyTokens();
  let messages = 0;
  let toolCalls = 0;
  let turns = 0;
  for (const e of parseJsonLines(stdout)) {
    if (e.type === "turn.completed" && obj(e.usage)) {
      turns += 1;
      tokens = addTokens(tokens, codexUsage(obj(e.usage)!));
    } else if (e.type === "item.completed") {
      const type = str(obj(e.item)?.type) ?? "";
      if (type === "agent_message") messages += 1;
      else if (/^(command_execution|file_change|mcp_tool_call|web_search)$/.test(type)) toolCalls += 1;
    }
  }
  if (turns === 0) return undefined;
  return {
    stats: {
      ...finish("codex-events", { responses: messages, toolCalls, tokens, models: [] }),
      partial: "from exec events (no usable rollout); responses count final messages only",
    },
  };
}

// ── pi ───────────────────────────────────────────────────────────────────────

export function piSessionsRoot(env: NodeJS.ProcessEnv, home: string): string {
  return (
    str(env.PI_CODING_AGENT_SESSION_DIR) ??
    join(str(env.PI_CODING_AGENT_DIR) ?? join(home, ".pi", "agent"), "sessions")
  );
}

/** `<sessions>/--<cwd>--/<time>_<id>.jsonl` for an exact session id. */
export function findPiSession(sessionId: string, env: NodeJS.ProcessEnv, home: string): string | undefined {
  const root = piSessionsRoot(env, home);
  const suffix = `_${sessionId}.jsonl`;
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return undefined;
  }
  for (const d of dirs) {
    let names: string[];
    try {
      names = readdirSync(join(root, d));
    } catch {
      continue;
    }
    const hit = names.find((n) => n.endsWith(suffix));
    if (hit) return join(root, d, hit);
  }
  return undefined;
}

export function readPiSessionStats(file: string, window?: TimeWindow): StatsOutcome {
  const entries = readLines(file);
  if (typeof entries === "string") return { unavailable: entries };
  let tokens = emptyTokens();
  let responses = 0;
  let toolCalls = 0;
  let cost: number | undefined;
  const models: string[] = [];
  const span = new Span();
  for (const e of entries) {
    if (!inWindow(e.timestamp, window)) continue;
    span.see(e.timestamp);
    const msg = obj(e.message);
    if (e.type !== "message" || msg?.role !== "assistant") continue;
    responses += 1;
    const model = str(msg.model);
    if (model) models.push(str(msg.provider) ? `${str(msg.provider)}/${model}` : model);
    for (const block of Array.isArray(msg.content) ? msg.content : []) {
      if (obj(block)?.type === "toolCall") toolCalls += 1;
    }
    const u = obj(msg.usage);
    if (!u) continue;
    tokens = addTokens(
      tokens,
      withTotal({
        input: num(u.input),
        output: num(u.output),
        cacheRead: num(u.cacheRead),
        cacheWrite: num(u.cacheWrite),
        reasoning: num(u.reasoning),
      }),
    );
    const c = obj(u.cost)?.total;
    if (typeof c === "number" && Number.isFinite(c)) cost = (cost ?? 0) + c;
  }
  return { stats: finish("pi", { responses, toolCalls, tokens, models, span, costUsd: cost }) };
}

// ── Antigravity ──────────────────────────────────────────────────────────────

/** Data folders each Antigravity product uses (see overshare docs/harnesses/antigravity.md). */
const ANTIGRAVITY_FOLDERS = [
  ".gemini/antigravity-cli",
  ".gemini/antigravity",
  ".gemini/antigravity-ide",
  ".gemini/antigravity-acp",
  ".config/antigravity",
];

export function findAntigravityTranscript(
  conversationId: string,
  env: NodeJS.ProcessEnv,
  home: string,
): string | undefined {
  if (!/^[A-Za-z0-9-]+$/.test(conversationId)) return undefined;
  const roots = [str(env.ANTIGRAVITY_DATA_DIR), ...ANTIGRAVITY_FOLDERS.map((f) => join(home, f))];
  for (const root of roots) {
    if (!root) continue;
    const file = join(root, "brain", conversationId, ".system_generated", "logs", "transcript_full.jsonl");
    if (existsSync(file)) return file;
  }
  return undefined;
}

export function readAntigravityTranscriptStats(file: string, window?: TimeWindow): StatsOutcome {
  const entries = readLines(file);
  if (typeof entries === "string") return { unavailable: entries };
  let tokens = emptyTokens();
  let responses = 0;
  let toolCalls = 0;
  const models: string[] = [];
  const span = new Span();
  for (const e of entries) {
    if (!inWindow(e.created_at, window)) continue;
    span.see(e.created_at);
    if (e.type !== "PLANNER_RESPONSE") continue;
    responses += 1;
    if (str(e.model)) models.push(str(e.model)!);
    if (Array.isArray(e.tool_calls)) toolCalls += e.tool_calls.length;
    tokens = addTokens(
      tokens,
      withTotal({
        input: num(e.input_tokens),
        output: num(e.output_tokens),
        cacheRead: num(e.cache_read_tokens),
        cacheWrite: num(e.cache_write_tokens),
        reasoning: 0,
      }),
    );
  }
  return { stats: finish("antigravity", { responses, toolCalls, tokens, models, span }) };
}

// ── Entry points ─────────────────────────────────────────────────────────────

export interface StatsLookupOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * False when a transcript could not be read or held no model responses (cut
 * off, or a format the reader doesn't recognize): a stdout fallback, when
 * there is one, is then the better reading.
 */
function measuredSomething(out: StatsOutcome): boolean {
  return "stats" in out && (out.stats.assistantMessages > 0 || out.stats.tokens.total > 0);
}

/**
 * Stats for one external harness run (`cli.ts spawn`), by the session id the
 * spawn recorded. `stdout` enables the Claude result / Codex event fallbacks.
 */
export function collectSpawnStats(
  harness: string,
  sessionId: string | undefined,
  stdout: string | undefined,
  options: StatsLookupOptions = {},
): StatsOutcome {
  const env = options.env ?? process.env;
  const home = options.home ?? (str(env.HOME) || homedir());
  try {
    if (harness === "claude") {
      const file = sessionId ? findClaudeTranscript(sessionId, env, home) : undefined;
      const result = stdout ? claudeResultStats(stdout) : undefined;
      if (file) {
        const out = readClaudeSessionStats(file);
        if (!measuredSomething(out) && result) return result;
        // The transcript has no cost; the result JSON does.
        if ("stats" in out && result && "stats" in result && result.stats.costUsd !== undefined) {
          out.stats.costUsd = result.stats.costUsd;
        }
        return out;
      }
      return result ?? { unavailable: "Claude transcript not found" };
    }
    if (harness === "codex") {
      const file = sessionId ? findCodexRollout(sessionId, env, home) : undefined;
      const events = stdout ? codexEventStats(stdout) : undefined;
      if (file) {
        const out = readCodexRolloutStats(file);
        return !measuredSomething(out) && events ? events : out;
      }
      return events ?? { unavailable: "Codex rollout not found" };
    }
    if (harness === "pi") {
      const file = sessionId ? findPiSession(sessionId, env, home) : undefined;
      return file ? readPiSessionStats(file) : { unavailable: "pi session file not found" };
    }
    if (harness === "antigravity") {
      const file = sessionId ? findAntigravityTranscript(sessionId, env, home) : undefined;
      return file
        ? readAntigravityTranscriptStats(file)
        : { unavailable: "Antigravity transcript not found" };
    }
    return { unavailable: `no session reader for harness '${harness}'` };
  } catch (err) {
    return { unavailable: `stats reader failed: ${(err as Error).message}` };
  }
}

/**
 * Stats for the host agent's own session (native roles) over the run's time
 * window. Includes the host's subagents (Claude Code), so native workers and
 * Verifiers are counted here, at run level.
 */
export function collectHostStats(
  host: { name: string; sessionFile?: string } | undefined,
  window: TimeWindow,
): StatsOutcome {
  if (!host) return { unavailable: "no native role" };
  if (!host.sessionFile) return { unavailable: `${host.name} session file not found` };
  if (!existsSync(host.sessionFile)) return { unavailable: "host session file no longer exists" };
  try {
    if (host.name === "claude-code") return readClaudeSessionStats(host.sessionFile, window);
    if (host.name === "codex") return readCodexRolloutStats(host.sessionFile, window);
    if (host.name === "pi") return readPiSessionStats(host.sessionFile, window);
    return { unavailable: `no session reader for host '${host.name}'` };
  } catch (err) {
    return { unavailable: `stats reader failed: ${(err as Error).message}` };
  }
}

/** Folds one spawn's outcome into a role's running usage record. */
export function addSpawnUsage(
  prev: AgentUsageRecord | undefined,
  outcome: StatsOutcome,
  harness?: string,
): AgentUsageRecord {
  const base: AgentUsageRecord = prev ?? { spawns: 0, measured: 0 };
  const next: AgentUsageRecord = { ...base, spawns: base.spawns + 1 };
  if (harness) next.harnesses = [...new Set([...(base.harnesses ?? []), harness])];
  if ("stats" in outcome) {
    next.measured = base.measured + 1;
    next.stats = base.stats ? mergeStats(base.stats, outcome.stats) : outcome.stats;
  } else {
    next.gaps = [...new Set([...(base.gaps ?? []), outcome.unavailable])].slice(0, 5);
  }
  return next;
}

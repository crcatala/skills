import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getBoolFlag, getStringFlag, parseArgs, UsageError } from "../lib/args.ts";
import { formatAgentLabel } from "../lib/harnesses.ts";
import { formatUnrecognizedBodies } from "./discover.ts";
import { addSpawnUsage, collectHostStats, mergeStats, readClaudeSubagentStats } from "../lib/session-stats.ts";
import { releaseRunLeases, stateRootForRunDir } from "../lib/leases.ts";
import { formatSkillBuild } from "../lib/skill-build.ts";
import { workflowsNeedingHuman } from "../lib/workflow-coverage.ts";
import {
  finishRun,
  listPrStates,
  prDirPath,
  readDiscoveryResult,
  readRunMeta,
  readVerifierRecord,
  setRunLeftovers,
  setRunUsage,
} from "../lib/state.ts";
import { getCacheRoot, loadConfig } from "../lib/config.ts";
import { defaultBoatClient, type BoatClient } from "../lib/boat.ts";
import { configUsesBoat, formatSandboxSummary, formatSandboxUsage, reapRunSandboxes, sandboxUsage } from "../lib/sandbox.ts";
import { worktreesRoot } from "../lib/git.ts";
import { stopProcessesUnder } from "../lib/processes.ts";
import type {
  AgentSessionStats,
  AgentUsageRecord,
  DiscoveredPr,
  DiscoverResult,
  PrStateRecord,
  SandboxRecord,
  RunMeta,
  RunEvent,
  RunUsageRecord,
  SpawnRole,
  VerifierRecord,
} from "../lib/types.ts";

const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB per embedded thumbnail

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

export interface ReportPrEntry {
  state: PrStateRecord;
  prDir: string;
  verifier: VerifierRecord | null;
  assessmentText?: string;
  assessmentRelPath?: string;
  verifierRelPath?: string;
  workerLogRelPath?: string;
  verifierLogRelPath?: string;
  proofItems: Array<{
    label: string;
    relPath: string;
    absPath: string;
    mime?: string;
    dataUri?: string;
    /** Emitted as proof but not on disk any more (a later pass replaced it). */
    missing?: boolean;
  }>;
}

export interface ReportSummaryCounts {
  mergedTotal: number;
  mergedClean: number;
  migratedMerged: number;
  dryRunVerified: number;
  readyForHumanMerge: number;
  held: number;
  skipped: number;
  failed: number;
  planned: number;
  inProgress: number;
  durationLabel: string;
}

export interface BuildReportResult {
  runDir: string;
  mdPath: string;
  htmlPath: string;
  scoreboard: string;
  counts: ReportSummaryCounts;
}

function safeHttpUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // Reject malformed or javascript: URLs.
  }
  return null;
}

/**
 * Allows only safe relative file paths (no URI scheme like `javascript:` or `data:`
 * and no protocol-relative `//`) or valid `http(s)://` URLs for proof `<a href>`.
 */
function safeProofHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    return safeHttpUrl(trimmed);
  }
  if (trimmed.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function escapeMdCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function formatDuration(startedAt: string, endedAt: string): string {
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return "0s";
  }
  const totalSeconds = Math.round((endMs - startMs) / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return secs > 0 && mins < 10 ? `${mins}m ${secs}s` : `${mins}m`;
}

export interface ParsedAssessment {
  risk?: string;
  recommendation?: string;
  options: string[];
}

export function extractAssessmentHighlights(markdown: string): ParsedAssessment {
  const options: string[] = [];
  let risk: string | undefined;
  let recommendation: string | undefined;

  const lines = markdown.split("\n");
  let currentSection = "";
  const sectionBuffers: Record<string, string[]> = {};

  for (const raw of lines) {
    const heading = raw.match(/^#{1,4}\s+(.+)$/);
    if (heading) {
      currentSection = heading[1].trim().toLowerCase();
      sectionBuffers[currentSection] = sectionBuffers[currentSection] ?? [];
      continue;
    }
    if (currentSection) {
      sectionBuffers[currentSection].push(raw);
    }

    const optMatch = raw.match(
      /^\s*(?:[-*]|\d+\.)\s+\*\*Option\s+[A-Z0-9][^:]*:\*\*\s*(.+)$/i,
    );
    if (optMatch) {
      options.push(raw.trim().replace(/^[-*]\s+/, ""));
    }
  }

  for (const [sec, buf] of Object.entries(sectionBuffers)) {
    const content = buf
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .join(" ");
    if (!content) continue;
    if (!risk && (sec.includes("risk") || sec.includes("why held") || sec.includes("boundary"))) {
      risk = content.slice(0, 320);
    }
    if (!recommendation && sec.includes("recommend")) {
      recommendation = content.slice(0, 360);
    }
    if (options.length === 0 && sec.includes("option")) {
      for (const l of buf) {
        const trimmed = l.trim();
        if (/^(?:[-*]|\d+\.)\s+/.test(trimmed)) {
          options.push(trimmed.replace(/^(?:[-*]|\d+\.)\s+/, ""));
        }
      }
    }
  }

  return { risk, recommendation, options: options.slice(0, 4) };
}

function verifierBadge(entry: ReportPrEntry): string {
  if (entry.verifier) {
    return `${entry.verifier.verdict} (${formatAgentLabel(entry.verifier)})`;
  }
  if (entry.state.verifierVerdict) {
    const label = formatAgentLabel({
      harness: entry.state.verifierHarness,
      model: entry.state.verifierModel,
      effort: entry.state.verifierEffort,
    });
    return `${entry.state.verifierVerdict} (${label})`;
  }
  return entry.state.edited ? "PENDING" : "N/A (no edits)";
}

const MAX_VERIFIER_CONCERNS = 2;
const MAX_CONCERN_CHARS = 240;

/**
 * The Verifier's blocking and warning findings, one line each, so a human
 * merging a `pr-only` PR sees them without opening verifier.md. Notes are
 * left out; the last entry says how many more there are.
 */
export function verifierConcerns(entry: Pick<ReportPrEntry, "verifier">): string[] {
  const concerns = (entry.verifier?.findings ?? []).filter(
    (f) => f.severity === "blocking" || f.severity === "warning",
  );
  concerns.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1));
  const lines = concerns.slice(0, MAX_VERIFIER_CONCERNS).map((f) => {
    const range = f.line ? `:${f.line}${f.endLine ? `-${f.endLine}` : ""}` : "";
    const where = f.file ? `${f.file}${range} — ` : "";
    let text = f.message.split("\n")[0].trim();
    if (text.length > MAX_CONCERN_CHARS) text = `${text.slice(0, MAX_CONCERN_CHARS - 1).trimEnd()}…`;
    return `${f.severity}: ${where}${text}`;
  });
  const more = concerns.length - lines.length;
  if (more > 0) lines.push(`+${more} more in verifier.md`);
  return lines;
}

function verifierCellMd(entry: ReportPrEntry): string {
  return escapeMdCell([verifierBadge(entry), ...verifierConcerns(entry).map((c) => `⚠ ${c}`)].join(" · "));
}

/**
 * One-line summary of the agent settings recorded in run.json, e.g.
 * `worker claude-code (native)/claude-opus-5-5 · high (v2.1.335) · verifier codex/gpt-6.2-sol · high (codex-cli 0.173.0; probe cached 2026-12-01; OS sandbox)`.
 */
export function formatRunAgents(meta: RunMeta | null): string | null {
  const agents = meta?.agents;
  if (!agents) return null;
  const parts: string[] = [];
  for (const role of ["worker", "verifier", "triage"] as const) {
    const a = agents[role];
    if (!a) continue;
    const preflight =
      a.preflight === "cached" && a.probedAt
        ? `probe cached ${a.probedAt.slice(0, 10)}`
        : a.preflight === "live"
          ? "probed"
          : a.preflight === "offline"
            ? "free checks only"
            : a.preflight === "failed"
              ? "preflight failed"
              : "";
    const hostVersion = a.host?.version ? `v${a.host.version}` : undefined;
    const selfReported =
      a.host?.modelSource === "declared" || a.host?.effortSource === "declared"
        ? "self-reported"
        : undefined;
    const isolation =
      a.isolation === "os-sandbox" ? "OS sandbox" : a.isolation === "guarded" ? "guarded, no OS sandbox" : undefined;
    const detailParts = [a.cliVersion ?? hostVersion, preflight, selfReported, isolation].filter(Boolean);
    const version = detailParts.length > 0 ? ` (${detailParts.join("; ")})` : "";
    const served =
      a.resolvedModels && a.resolvedModels.length > 0 && !a.model
        ? ` [served by ${a.resolvedModels.join(", ")}]`
        : "";
    parts.push(`${role} ${formatAgentLabel(a)}${version}${served}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

// ── Agent usage ──────────────────────────────────────────────────────────────

const USAGE_ROLES: SpawnRole[] = ["worker", "verifier", "triage"];

/**
 * Session stats for the run: the host agent's own session over the run window
 * (native roles and their subagents), plus external spawns summed per role.
 */
export function computeRunUsage(
  meta: RunMeta,
  states: PrStateRecord[],
  now: Date,
): RunUsageRecord {
  const usage: RunUsageRecord = { computedAt: now.toISOString() };
  const host = USAGE_ROLES.map((r) => meta.agents?.[r]).find((a) => a?.harness === "native")?.host;
  if (host) {
    const since = Date.parse(meta.startedAt);
    const until = Date.parse(meta.finishedAt ?? now.toISOString());
    const outcome = collectHostStats(host, {
      ...(Number.isFinite(since) ? { since } : {}),
      ...(Number.isFinite(until) ? { until } : {}),
    });
    usage.host = { name: host.name, ...("stats" in outcome ? { stats: outcome.stats } : { unavailable: outcome.unavailable }) };
    if (host.name === "claude-code" && host.sessionFile) {
      const subagents = readClaudeSubagentStats(host.sessionFile, {
        ...(Number.isFinite(since) ? { since } : {}),
        ...(Number.isFinite(until) ? { until } : {}),
      });
      const workers = creditNativeWorkers(subagents, states);
      if (Object.keys(workers).length > 0) usage.nativeWorkers = workers;
      // Only subagents that could be a Worker count: unnamed ones, or `Worker…`
      // descriptions no PR matched. A Verifier or helper subagent doesn't.
      const uncredited = subagents.filter(
        (sub) => (sub.description === "" || /^worker\b/i.test(sub.description)) && !prKeyForWorkerDescription(sub.description, states),
      ).length;
      if (uncredited > 0) usage.uncreditedSubagents = uncredited;
    }
  }
  const spawns: Partial<Record<SpawnRole, AgentUsageRecord>> = {};
  for (const s of states) {
    for (const role of USAGE_ROLES) {
      const u = s.usage?.[role];
      if (!u) continue;
      const prev = spawns[role] ?? { spawns: 0, measured: 0 };
      spawns[role] = {
        spawns: prev.spawns + u.spawns,
        measured: prev.measured + u.measured,
        ...(prev.stats || u.stats
          ? { stats: prev.stats && u.stats ? mergeStats(prev.stats, u.stats) : (prev.stats ?? u.stats) }
          : {}),
        ...(prev.gaps || u.gaps ? { gaps: [...new Set([...(prev.gaps ?? []), ...(u.gaps ?? [])])].slice(0, 5) } : {}),
        ...(prev.harnesses || u.harnesses
          ? { harnesses: [...new Set([...(prev.harnesses ?? []), ...(u.harnesses ?? [])])] }
          : {}),
      };
    }
  }
  if (Object.keys(spawns).length > 0) usage.spawns = spawns;
  return usage;
}

/**
 * Matches a Worker subagent's description to a PR in this run: `owner/repo#123`
 * first, else `repo #123` when exactly one run PR has that repo name and number.
 * Only descriptions starting with "Worker" count.
 */
export function prKeyForWorkerDescription(description: string, states: PrStateRecord[]): string | undefined {
  if (!/^\s*worker\b/i.test(description)) return undefined;
  const full = description.match(/([\w.-]+\/[\w.-]+)\s*#(\d+)/);
  if (full) {
    const hit = states.find(
      (s) => s.prNumber === Number(full[2]) && s.repo.toLowerCase() === full[1].toLowerCase(),
    );
    return hit ? `${hit.repo}#${hit.prNumber}` : undefined;
  }
  const short = description.match(/([\w.-]+)\s*#(\d+)/);
  if (!short) return undefined;
  const hits = states.filter(
    (s) => s.prNumber === Number(short[2]) && s.repo.split("/")[1]?.toLowerCase() === short[1].toLowerCase(),
  );
  return hits.length === 1 ? `${hits[0].repo}#${hits[0].prNumber}` : undefined;
}

export function creditNativeWorkers(
  subagents: Array<{ description: string; stats: AgentSessionStats }>,
  states: PrStateRecord[],
): Record<string, AgentUsageRecord> {
  const out: Record<string, AgentUsageRecord> = {};
  for (const sub of subagents) {
    const key = prKeyForWorkerDescription(sub.description, states);
    if (key) out[key] = addSpawnUsage(out[key], { stats: sub.stats });
  }
  return out;
}

/** A PR's Worker usage: external spawns when recorded, else its native subagents. */
function workerUsage(meta: RunMeta | null, state: PrStateRecord): AgentUsageRecord | undefined {
  return state.usage?.worker ?? meta?.usage?.nativeWorkers?.[`${state.repo}#${state.prNumber}`];
}

/** Phases a PR only reaches once its Worker step is done (queued, in-flight and skipped PRs are not). */
const WORKED_PHASES = new Set<PrStateRecord["phase"]>([
  "dry-run-verified",
  "merged-clean",
  "migrated-merged",
  "ready-for-human-merge",
  "held",
  "failed",
]);

/**
 * A PR the host worked itself instead of in a Worker subagent. Only claimed
 * where subagents are readable (a Claude Code host with stats) and no
 * Worker-like subagent went unclaimed; then a finished PR with no Worker
 * usage ran inline, by config or by the orchestrator's choice, and the
 * report says so instead of leaving the PR out.
 */
function workedInline(meta: RunMeta | null, state: PrStateRecord): boolean {
  return (
    meta?.agents?.worker?.harness === "native" &&
    meta.mode !== "plan-only" &&
    meta.usage?.host?.name === "claude-code" &&
    Boolean(meta.usage.host.stats) &&
    // An unclaimed `Worker…` (or unnamed) subagent may be this PR's Worker.
    !meta.usage.uncreditedSubagents &&
    WORKED_PHASES.has(state.phase) &&
    !workerUsage(meta, state)
  );
}

const INLINE_WORKER = "inline (host session, no Worker subagent)";

function hasPrUsage(meta: RunMeta | null, state: PrStateRecord): boolean {
  return Boolean(workerUsage(meta, state) || state.usage?.verifier || workedInline(meta, state));
}

export function formatTokenCount(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `1.2M tokens · 340 tool calls · 85 responses`. */
export function formatStatsLine(stats: AgentSessionStats): string {
  return `${formatTokenCount(stats.tokens.total)} tokens · ${plural(stats.toolCalls, "tool call")} · ${plural(stats.assistantMessages, "response")}`;
}

interface UsageRow {
  agent: string;
  sessions: string;
  stats?: AgentSessionStats;
  note: string;
}

function usageRows(meta: RunMeta | null): UsageRow[] {
  const usage = meta?.usage;
  if (!usage) return [];
  const rows: UsageRow[] = [];
  if (usage.host) {
    const roles = USAGE_ROLES.filter((r) => meta?.agents?.[r]?.harness === "native");
    const sub = usage.host.stats?.subagents;
    rows.push({
      agent: `${usage.host.name} (native: ${roles.join(", ")})`,
      sessions: usage.host.stats ? `1${sub ? ` + ${sub} subagent${sub === 1 ? "" : "s"}` : ""}` : "—",
      stats: usage.host.stats,
      note: usage.host.unavailable ?? "host session during the run window",
    });
  }
  for (const role of USAGE_ROLES) {
    const u = usage.spawns?.[role];
    if (!u) continue;
    const harness = u.harnesses?.join("+") ?? meta?.agents?.[role]?.harness ?? "external";
    const notes = [
      u.measured < u.spawns ? `${u.spawns - u.measured} run(s) without stats: ${(u.gaps ?? []).join("; ")}` : "",
      u.stats?.partial ?? "",
    ].filter(Boolean);
    rows.push({
      agent: `${role} via ${harness}`,
      sessions: `${u.measured}/${u.spawns}`,
      stats: u.stats,
      note: notes.join(" · ") || "—",
    });
  }
  return rows;
}

function costNote(stats?: AgentSessionStats): string {
  return stats?.costUsd !== undefined ? ` · reported cost $${stats.costUsd.toFixed(2)}` : "";
}

/**
 * The orchestrating agent's own session is read only when a role runs
 * natively in it; otherwise the totals cover spawned agents alone.
 */
const ORCHESTRATOR_NOT_MEASURED = "orchestrating agent's own session not counted (no native role)";

/** One-line summary for the report header, or null when nothing was measured. */
export function formatRunUsageSummary(meta: RunMeta | null): string | null {
  const rows = usageRows(meta).filter((r) => r.stats);
  if (rows.length === 0) return null;
  const line = rows
    .map((r) => `${r.agent.replace(/ \(native.*\)$/, "")}: ${formatStatsLine(r.stats!)}`)
    .join(" · ");
  return meta?.usage?.host ? line : `${line} · ${ORCHESTRATOR_NOT_MEASURED}`;
}

/**
 * Surfaces Renovate body-format drift: PRs whose body had no update table, so
 * their priority came from title/branch hints only.
 */
function unrecognizedBodyWarning(discovery: DiscoverResult | null): string | null {
  const prs = (discovery?.repos ?? [])
    .flatMap((r) => r.prs)
    .filter((p) => p.bodyFormat === "unrecognized");
  if (prs.length === 0) return null;
  return `Renovate PR body format not recognized on ${formatUnrecognizedBodies(prs)}. Priorities for these fell back to title/branch hints; the update-table parser in scripts/lib/github.ts likely needs a new fixture.`;
}

/** Every sandbox a PR used: the ones it replaced (`sandboxHistory`), then the current one. */
function prSandboxes(state: PrStateRecord): SandboxRecord[] {
  return [...(state.sandboxHistory ?? []), ...(state.sandbox ? [state.sandbox] : [])];
}

function sandboxRecords(states: PrStateRecord[]) {
  return states.flatMap(prSandboxes);
}

/** Per-PR boat.dev machine time (`execution.backend: boat`). */
function renderSandboxUsageMarkdown(entries: ReportPrEntry[]): string[] {
  const withSandbox = entries.filter((e) => prSandboxes(e.state).length > 0);
  if (withSandbox.length === 0) return [];
  const lines = ["| PR | Sandbox | Type | Machine time | State |", "| --- | --- | --- | --- | --- |"];
  for (const e of withSandbox) {
    for (const sb of prSandboxes(e.state)) {
      const u = sandboxUsage(sb);
      let state = sb.deleteError ? `delete failed: ${sb.deleteError}` : sb.deletedAt ? "deleted" : u.live ? "running" : "expired";
      if (sb.replacedReason) state = `replaced: ${sb.replacedReason} (${state})`;
      const host = sb.host ? ` on ${escapeMdCell(sb.host)}` : "";
      lines.push(
        `| ${formatPrLinkMd(e.state)} | \`${escapeMdCell(sb.id)}\`${host} | ${sb.type} | ${formatSandboxUsage(u.minutes, u.costUsd)} | ${escapeMdCell(state)} |`,
      );
    }
  }
  lines.push("");
  return lines;
}

function renderUsageMarkdown(meta: RunMeta | null, entries: ReportPrEntry[]): string[] {
  const rows = usageRows(meta);
  const lines: string[] = ["## 6. Agent Usage", ""];
  if (rows.length === 0) {
    lines.push("No session stats recorded.", "", ...renderSandboxUsageMarkdown(entries));
    return lines;
  }
  lines.push("| Agent | Sessions | Responses | Tool calls | Input | Output | Cache read | Cache write | Models | Notes |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    const s = r.stats;
    lines.push(
      `| ${escapeMdCell(r.agent)} | ${r.sessions} | ${s ? s.assistantMessages : "—"} | ${s ? s.toolCalls : "—"} | ${s ? formatTokenCount(s.tokens.input) : "—"} | ${s ? formatTokenCount(s.tokens.output) : "—"} | ${s ? formatTokenCount(s.tokens.cacheRead) : "—"} | ${s ? formatTokenCount(s.tokens.cacheWrite) : "—"} | ${escapeMdCell(s?.models.join(", ") || "—")} | ${escapeMdCell(r.note + costNote(s))} |`,
    );
  }
  lines.push("");
  if (!meta?.usage?.host) lines.push(`Note: the ${ORCHESTRATOR_NOT_MEASURED}.`, "");
  const perPr = entries.filter((e) => hasPrUsage(meta, e.state));
  if (perPr.length > 0) {
    lines.push("| PR | Worker | Verifier |", "| --- | --- | --- |");
    for (const e of perPr) {
      const cell = (u?: AgentUsageRecord) =>
        !u ? "—" : u.stats ? `${formatStatsLine(u.stats)} (${u.measured}/${u.spawns} runs)` : `no stats (${u.gaps?.[0] ?? "unknown"})`;
      const worker = workedInline(meta, e.state) ? INLINE_WORKER : cell(workerUsage(meta, e.state));
      lines.push(`| ${formatPrLinkMd(e.state)} | ${escapeMdCell(worker)} | ${escapeMdCell(cell(e.state.usage?.verifier))} |`);
    }
    lines.push("");
  }
  lines.push(...renderSandboxUsageMarkdown(entries));
  return lines;
}

/**
 * Emitted proof first (in emit order), then any other file in `prs/<id>/proof/`
 * the run left unemitted, so the local report never hides proof that exists.
 * (PR comments still attach only emitted screenshots.)
 */
export function listProofFiles(prDir: string, emitted: string[]): string[] {
  const out = [...emitted];
  const seen = new Set(emitted.map((p) => (isAbsolute(p) ? p : join(prDir, p))));
  const proofDir = join(prDir, "proof");
  let names: string[] = [];
  try {
    names = readdirSync(proofDir).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const abs = join(proofDir, name);
    if (seen.has(abs)) continue;
    try {
      if (!lstatSync(abs).isFile()) continue;
    } catch {
      continue;
    }
    out.push(abs);
  }
  return out;
}

function collectPrEntries(runDir: string): ReportPrEntry[] {
  const states = listPrStates(runDir);
  return states.map((state) => {
    const dir = prDirPath(runDir, state.repo, state.prNumber);
    const verifier = readVerifierRecord(runDir, state.repo, state.prNumber);

    const assessmentAbs = join(dir, "assessment.md");
    const assessmentText = existsSync(assessmentAbs)
      ? readFileSync(assessmentAbs, "utf8")
      : undefined;
    const assessmentRelPath = assessmentText
      ? relative(runDir, assessmentAbs)
      : undefined;

    const verifierAbs = join(dir, "verifier.md");
    const verifierRelPath = existsSync(verifierAbs)
      ? relative(runDir, verifierAbs)
      : undefined;

    const workerLogAbs = join(dir, "worker.log");
    const workerLogRelPath = existsSync(workerLogAbs)
      ? relative(runDir, workerLogAbs)
      : undefined;

    const verifierLogAbs = join(dir, "verifier.log");
    const verifierLogRelPath = existsSync(verifierLogAbs)
      ? relative(runDir, verifierLogAbs)
      : undefined;

    const proofItems: ReportPrEntry["proofItems"] = [];
    for (const rawProof of listProofFiles(dir, state.proofFiles ?? [])) {
      const absPath = isAbsolute(rawProof) ? rawProof : join(dir, rawProof);
      const relPath = existsSync(absPath)
        ? relative(runDir, absPath)
        : rawProof;
      const ext = extname(absPath).toLowerCase();
      const mime = IMAGE_MIME_BY_EXT[ext];
      let dataUri: string | undefined;
      const contained = mime ? containedFile(dir, absPath) : null;
      if (contained) {
        try {
          const st = statSync(contained);
          if (st.size > 0 && st.size <= MAX_INLINE_IMAGE_BYTES) {
            const b64 = readFileSync(contained).toString("base64");
            dataUri = `data:${mime};base64,${b64}`;
          }
        } catch {
          // Fallback to relative link.
        }
      }
      const missing = !/^https?:\/\//i.test(rawProof) && !existsSync(absPath);
      proofItems.push({
        label: basename(rawProof),
        relPath,
        absPath,
        ...(missing ? { missing } : {}),
        ...(mime ? { mime } : {}),
        ...(dataUri ? { dataUri } : {}),
      });
    }

    return {
      state,
      prDir: dir,
      verifier,
      assessmentText,
      assessmentRelPath,
      verifierRelPath,
      workerLogRelPath,
      verifierLogRelPath,
      proofItems,
    };
  });
}

/** Proof links for a table cell; a file that is gone is named, not linked. */
function proofCellMd(entry: ReportPrEntry): string {
  if (entry.proofItems.length === 0) return "—";
  return entry.proofItems
    .map((p) => {
      if (p.missing) return `${escapeMdCell(p.label)} (missing)`;
      const href = safeProofHref(p.relPath);
      return href ? `[${p.label}](${href})` : p.label;
    })
    .join(", ");
}

function collectRedBaseBranches(
  discovery: DiscoverResult | null,
  entries: ReportPrEntry[],
): Array<{ repo: string; checks: string[] }> {
  const byRepo = new Map<string, Set<string>>();
  for (const r of discovery?.repos ?? []) {
    if (r.defaultBranchRed && r.baselineFailingChecks.length > 0) {
      byRepo.set(r.repo, new Set(r.baselineFailingChecks));
    }
  }
  for (const e of entries) {
    if (e.state.baselineFailingChecks?.length) {
      const set = byRepo.get(e.state.repo) ?? new Set<string>();
      for (const c of e.state.baselineFailingChecks) set.add(c);
      byRepo.set(e.state.repo, set);
    }
  }
  return Array.from(byRepo.entries())
    .map(([repo, set]) => ({ repo, checks: Array.from(set).sort() }))
    .sort((a, b) => a.repo.localeCompare(b.repo));
}

/** One line per process the end-of-run sweep stopped or couldn't stop. */
export function leftoverProcessLines(meta: RunMeta | null): string[] {
  const l = meta?.leftovers;
  if (!l) return [];
  const where = (cwd?: string) => (cwd ? ` in \`${basename(cwd)}\`` : "");
  return [
    ...l.stopped.map((p) => `Stopped \`${p.args}\` (pid ${p.pid})${where(p.cwd)}, left running by the run.`),
    ...l.survived.map((p) => `Still running: \`${p.args}\` (pid ${p.pid})${where(p.cwd)}; stop it by hand.`),
  ];
}

/**
 * Target branches seen red when `safe-merge` checked a PR, one line per
 * commit: a branch can turn red mid-run (another PR merged on stale checks),
 * which discovery never sees.
 */
export function baseRedDuringRun(states: PrStateRecord[]): string[] {
  const byCommit = new Map<string, { repo: string; baseRef?: string; sha: string; checks: Set<string>; prs: number[] }>();
  for (const s of states) {
    const seen = s.baseRedSeen;
    if (!seen?.sha || !Array.isArray(seen.checks) || seen.checks.length === 0) continue;
    const key = `${s.repo}@${seen.sha}`;
    const row = byCommit.get(key) ?? { repo: s.repo, baseRef: seen.baseRef, sha: seen.sha, checks: new Set<string>(), prs: [] };
    for (const c of seen.checks) row.checks.add(c);
    row.prs.push(s.prNumber);
    byCommit.set(key, row);
  }
  return Array.from(byCommit.values())
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.sha.localeCompare(b.sha))
    .map((r) => {
      const prs = r.prs.sort((a, b) => a - b).map((n) => `#${n}`).join(", ");
      return (
        `${r.repo}: \`${r.baseRef ?? "the target branch"}\` was red at \`${r.sha.slice(0, 7)}\` when ${prs} was checked for merge ` +
        `(\`${Array.from(r.checks).sort().join("`, `")}\` failing there).`
      );
    });
}

/**
 * A plan-only run stops every PR at `planning`: that is its finished result,
 * not unfinished work.
 */
function isPlannedEntry(entry: ReportPrEntry, meta: RunMeta | null): boolean {
  return meta?.mode === "plan-only" && entry.state.phase === "planning";
}

const PLAN_TRACK_LABEL: Record<string, string> = {
  "fast-path": "fast-path (would merge as-is)",
  migrate: "migrate (would edit, verify, then merge)",
  hold: "hold",
};

function planTrackLabel(entry: ReportPrEntry): string {
  const track = entry.state.track;
  return track ? (PLAN_TRACK_LABEL[track] ?? track) : "—";
}

function computeCounts(
  entries: ReportPrEntry[],
  meta: RunMeta | null,
  now: Date,
): { counts: ReportSummaryCounts; scoreboard: string } {
  const mergedClean = entries.filter((e) => e.state.phase === "merged-clean").length;
  const migratedMerged = entries.filter(
    (e) => e.state.phase === "migrated-merged",
  ).length;
  const mergedTotal = mergedClean + migratedMerged;
  const dryRunVerified = entries.filter(
    (e) => e.state.phase === "dry-run-verified",
  ).length;
  const readyForHumanMerge = entries.filter(
    (e) => e.state.phase === "ready-for-human-merge",
  ).length;
  const held = entries.filter((e) => e.state.phase === "held").length;
  const skipped = entries.filter((e) => e.state.phase === "skipped").length;
  const failed = entries.filter((e) => e.state.phase === "failed").length;
  const planned = entries.filter((e) => isPlannedEntry(e, meta)).length;
  const inProgress =
    entries.length -
    (mergedTotal + dryRunVerified + readyForHumanMerge + held + skipped + failed + planned);

  const durationLabel = meta
    ? formatDuration(meta.startedAt, meta.finishedAt ?? now.toISOString())
    : "0s";

  const parts = [
    `Merged: ${mergedTotal} (${mergedClean} clean, ${migratedMerged} migrated)`,
    ...(dryRunVerified > 0 ? [`Dry-Run Verified: ${dryRunVerified}`] : []),
    `Ready for Human Merge: ${readyForHumanMerge}`,
    `Held: ${held}`,
    `Skipped: ${skipped}`,
    `Failed: ${failed}`,
    ...(planned > 0 ? [`Planned: ${planned}`] : []),
    ...(inProgress > 0 ? [`In Progress: ${inProgress}`] : []),
    `Duration: ${durationLabel}`,
  ];
  const scoreboard = parts.join(" · ");

  return {
    counts: {
      mergedTotal,
      mergedClean,
      migratedMerged,
      dryRunVerified,
      readyForHumanMerge,
      held,
      skipped,
      failed,
      planned,
      inProgress,
      durationLabel,
    },
    scoreboard,
  };
}

/** What a dry-run PR would have become; a publishing workflow that didn't run goes to a human (D5). */
function dryRunWouldOutcome(state: PrStateRecord): string {
  if (workflowsNeedingHuman(state.workflowCoverage).length > 0) return "ready-for-human-merge";
  return state.edited ? "migrated-merged" : "merged-clean";
}

/** PRs carrying discovery notes, except ones this run skipped. */
function entriesWithNotes(entries: ReportPrEntry[]): ReportPrEntry[] {
  return entries.filter((e) => (e.state.notes?.length ?? 0) > 0 && e.state.phase !== "skipped");
}

function formatPrLinkMd(state: PrStateRecord): string {
  const label = `${state.repo}#${state.prNumber}`;
  const url = safeHttpUrl(state.url);
  return url ? `[${label}](${url})` : label;
}

export function renderReportMarkdown(
  meta: RunMeta | null,
  discovery: DiscoverResult | null,
  entries: ReportPrEntry[],
  scoreboard: string,
): string {
  const lines: string[] = [];
  const runLabel = meta ? `${meta.runId} (${meta.mode})` : "run";

  lines.push(`# Renovate Dependency Upgrade Report — ${runLabel}`);
  lines.push("");
  lines.push(`> **Scoreboard:** ${scoreboard}`);
  const agentsLine = formatRunAgents(meta);
  if (agentsLine) {
    lines.push(">");
    lines.push(`> **Agents:** ${agentsLine}`);
  }
  const usageLine = formatRunUsageSummary(meta);
  if (usageLine) {
    lines.push(">");
    lines.push(`> **Usage:** ${usageLine}`);
  }
  const remoteLine = formatSandboxSummary(sandboxRecords(entries.map((e) => e.state)));
  if (remoteLine) {
    lines.push(">");
    lines.push(`> **Remote execution:** ${remoteLine}`);
  }
  const skillLine = formatSkillBuild(meta?.skill);
  if (skillLine) {
    lines.push(">");
    lines.push(`> **Skill:** ${skillLine}`);
  }
  lines.push("");

  const held = entries.filter((e) => e.state.phase === "held");
  const dryRunVerified = entries.filter(
    (e) => e.state.phase === "dry-run-verified",
  );
  const ready = entries.filter((e) => e.state.phase === "ready-for-human-merge");
  const migrated = entries.filter((e) => e.state.phase === "migrated-merged");
  const clean = entries.filter((e) => e.state.phase === "merged-clean");
  const skipped = entries.filter((e) => e.state.phase === "skipped");
  const failed = entries.filter((e) => e.state.phase === "failed");
  const planned = entries.filter((e) => isPlannedEntry(e, meta));
  const inProgress = entries.filter(
    (e) =>
      !isPlannedEntry(e, meta) &&
      ![
        "held",
        "dry-run-verified",
        "ready-for-human-merge",
        "migrated-merged",
        "merged-clean",
        "skipped",
        "failed",
      ].includes(e.state.phase),
  );
  const redBases = collectRedBaseBranches(discovery, entries);
  const scanErrors = (discovery?.repos ?? []).filter((r) => r.error);
  const bodyWarning = unrecognizedBodyWarning(discovery);

  // 1. Decisions Needed (Held PRs) — always first
  lines.push("## 1. Decisions Needed (Held PRs)");
  lines.push("");
  if (held.length === 0) {
    lines.push("None — no PRs require human product/architecture decisions.");
  } else {
    for (const entry of held) {
      const s = entry.state;
      const highlights = entry.assessmentText
        ? extractAssessmentHighlights(entry.assessmentText)
        : { options: [] };
      lines.push(`### ${formatPrLinkMd(s)} — ${s.title ?? "(untitled PR)"}`);
      lines.push(`- **Exact Risk / Reason:** ${s.holdReason ?? highlights.risk ?? s.message ?? "Held for human review"}`);
      if (highlights.recommendation) {
        lines.push(`- **Recommendation:** ${highlights.recommendation}`);
      }
      for (const opt of highlights.options) {
        lines.push(`- ${opt}`);
      }
      if (entry.assessmentRelPath) {
        lines.push(`- **Decision Brief:** [${entry.assessmentRelPath}](${entry.assessmentRelPath})`);
      }
      lines.push("");
    }
  }
  lines.push("");

  const noted = entriesWithNotes(entries);
  if (noted.length > 0) {
    lines.push("## Notes (no action needed to merge)");
    lines.push("");
    for (const entry of noted) {
      for (const note of entry.state.notes ?? []) lines.push(`- ${formatPrLinkMd(entry.state)}: ${note}`);
    }
    lines.push("");
  }

  // 2. Ready for Human Merge
  lines.push("## 2. Ready for Human Merge");
  lines.push("");
  if (ready.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| PR | Title | Why a human merges | Summary | Blind Verifier | Proof |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const entry of ready) {
      const s = entry.state;
      const proofs = proofCellMd(entry);
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | ${escapeMdCell(s.humanMergeReason ?? s.message ?? "—")} | ${escapeMdCell(s.refactorSummary ?? "Verified & CI-green")} | ${verifierCellMd(entry)} | ${proofs} |`,
      );
    }
  }
  lines.push("");

  if (dryRunVerified.length > 0) {
    lines.push("## Dry-Run Verified (Would Merge)");
    lines.push("");
    lines.push("| PR | Dependency / Title | Would Outcome | Summary | Blind Verifier | Proof |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const entry of dryRunVerified) {
      const s = entry.state;
      const proofs = proofCellMd(entry);
      const wouldOutcome = dryRunWouldOutcome(s);
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | \`${wouldOutcome}\` | ${escapeMdCell(s.refactorSummary ?? s.message ?? "Dry-run verified")} | ${verifierCellMd(entry)} | ${proofs} |`,
      );
    }
    lines.push("");
  }

  if (planned.length > 0) {
    lines.push("## Planned (Plan-Only Verdicts)");
    lines.push("");
    lines.push("| PR | Dependency / Title | Track | Plan |");
    lines.push("| --- | --- | --- | --- |");
    for (const entry of planned) {
      const s = entry.state;
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | ${escapeMdCell(planTrackLabel(entry))} | ${escapeMdCell(s.refactorSummary ?? s.message ?? "—")} |`,
      );
    }
    lines.push("");
  }

  // 3. Migrated & Merged
  lines.push("## 3. Migrated & Merged");
  lines.push("");
  if (migrated.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| PR | Dependency / Title | Refactor Summary | Diff Stats | Blind Verifier | Proof |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const entry of migrated) {
      const s = entry.state;
      const proofs = proofCellMd(entry);
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | ${escapeMdCell(s.refactorSummary ?? s.message ?? "Migrated")} | ${escapeMdCell(s.diffStats ?? "—")} | ${verifierCellMd(entry)} | ${proofs} |`,
      );
    }
  }
  lines.push("");

  // 4. Routine Upgrades (Merged Cleanly)
  lines.push("## 4. Routine Upgrades (Merged Cleanly)");
  lines.push("");
  if (clean.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| PR | Dependency / Title | Priority | Head SHA |");
    lines.push("| --- | --- | --- | --- |");
    for (const entry of clean) {
      const s = entry.state;
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | ${escapeMdCell(s.priority ?? "other")} | \`${(s.headSha ?? "").slice(0, 7) || "—"}\` |`,
      );
    }
  }
  lines.push("");

  // 5. Skipped, Red Base Branches & Failed
  lines.push("## 5. Skipped, Red Base Branches & Failed");
  lines.push("");

  if (redBases.length > 0) {
    lines.push("### Red Default Branches");
    for (const rb of redBases) {
      lines.push(`- **${rb.repo}**: failing baseline check(s): \`${rb.checks.join("`, `")}\``);
    }
    lines.push("");
  }

  const redDuringRun = baseRedDuringRun(entries.map((e) => e.state));
  if (redDuringRun.length > 0) {
    lines.push("### Target Branch Red During the Run");
    for (const line of redDuringRun) lines.push(`- ${line}`);
    lines.push("");
  }

  const leftovers = leftoverProcessLines(meta);
  if (leftovers.length > 0) {
    lines.push("### Processes Left Running");
    for (const line of leftovers) lines.push(`- ${line}`);
    lines.push("");
  }

  if (scanErrors.length > 0) {
    lines.push("### Discovery Errors");
    for (const r of scanErrors) {
      lines.push(`- **${r.repo}**: ${r.error}`);
    }
    lines.push("");
  }

  if (bodyWarning) {
    lines.push("### Discovery Warnings");
    lines.push(`- ${bodyWarning}`);
    lines.push("");
  }

  if (skipped.length > 0) {
    lines.push("### Skipped PRs");
    lines.push("| PR | Title | Reason | Details |");
    lines.push("| --- | --- | --- | --- |");
    for (const entry of skipped) {
      const s = entry.state;
      const actionNote = s.actionAgeFindings
        ?.filter((f) => !f.meetsAge)
        .map((f) =>
          f.error
            ? `${f.uses}: ${f.error}`
            : `${f.uses} (${f.ageDays ?? "?"}d < ${f.minAgeDays}d via ${f.timestampSource ?? "unknown"})`,
        )
        .join("; ");
      const detail = actionNote || s.message || "—";
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | \`${s.skipReason ?? "skipped"}\` | ${escapeMdCell(detail)} |`,
      );
    }
    lines.push("");
  }

  if (failed.length > 0) {
    lines.push("### Failed PRs");
    lines.push("| PR | Title | Error / Message | Logs |");
    lines.push("| --- | --- | --- | --- |");
    for (const entry of failed) {
      const s = entry.state;
      const logs = [
        entry.workerLogRelPath
          ? `[worker.log](${entry.workerLogRelPath})`
          : null,
        entry.verifierLogRelPath
          ? `[verifier.log](${entry.verifierLogRelPath})`
          : null,
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | ${escapeMdCell(s.message ?? "Failed")} | ${logs || "—"} |`,
      );
    }
    lines.push("");
  }

  if (inProgress.length > 0) {
    lines.push("### In Progress / Unfinished PRs");
    lines.push("| PR | Title | Phase | Message |");
    lines.push("| --- | --- | --- | --- |");
    for (const entry of inProgress) {
      const s = entry.state;
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | \`${s.phase}\` | ${escapeMdCell(s.message ?? "—")} |`,
      );
    }
    lines.push("");
  }

  if (
    redBases.length === 0 &&
    redDuringRun.length === 0 &&
    leftovers.length === 0 &&
    scanErrors.length === 0 &&
    !bodyWarning &&
    skipped.length === 0 &&
    failed.length === 0 &&
    inProgress.length === 0
  ) {
    lines.push("None.");
    lines.push("");
  }

  lines.push(...renderUsageMarkdown(meta, entries));

  return `${lines.join("\n").trimEnd()}\n`;
}

// ── HTML report: the monitor dashboard, run offline over embedded data ─────────

/** The web monitor's page; `report.html` is this file with the run embedded. */
export const DASHBOARD_TEMPLATE_PATH = fileURLToPath(new URL("../assets/dashboard.html", import.meta.url));
/** Where `report.html` injects its data (a comment in dashboard.html's `<head>`). */
export const STATIC_DATA_MARKER = "<!--@renovate-run-data-->";

const MAX_EMBEDDED_TEXT_BYTES = 256 * 1024; // markdown artifacts (brief, research, verifier.md)
const MAX_EMBEDDED_LOG_BYTES = 128 * 1024; // tail of worker.log / verifier.log
const MAX_EMBEDDED_PROOF_TEXT_BYTES = 64 * 1024; // .txt/.log/.md/.json proof previews
const MAX_EMBEDDED_EVENTS = 20000;

const TEXT_PROOF_MIME: Record<string, string> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
};

/** Package, versions and how many more updates a grouped PR carries. */
export interface DependencyLabel {
  name: string;
  from?: string;
  to?: string;
  more?: number;
}

/** Per-PR facts the dashboard shows but cannot derive from `state.json` alone. */
export interface PrViewExtras {
  dependency: DependencyLabel | null;
  /** `blocking`/`warning` Verifier findings, one line each (see verifierConcerns). */
  verifierConcerns: string[];
  /** `APPROVE (claude/…)`, `PENDING`, or `N/A (no edits)`. */
  verifierLabel: string;
  /** Dry-run only: what the PR would have become. */
  wouldOutcome?: string;
  /** Plan-only verdict (phase `planning` in a plan-only run) and its track label. */
  planned: boolean;
  planTrack?: string;
  usage: { worker?: string; verifier?: string };
  /** The PR's boat.dev sandbox (`execution.backend: boat`). */
  sandbox?: SandboxView;
}

export interface SandboxView {
  id: string;
  type: string;
  status: "running" | "deleted" | "expired" | "delete failed";
  /** Machine time and list-price estimate, e.g. "5 min, est. $0.0030". */
  usage: string;
  /** `sandbox exec` commands running now, with their start time (ISO). */
  running: Array<{ command: string; startedAt: string }>;
  background: Array<{ command: string; processId: number }>;
  last?: { command: string; exitCode: number; durationMs: number };
  host?: string;
  /** Sandboxes this PR used before, with why each was replaced. */
  replaced: Array<{ id: string; reason: string; usage: string; host?: string }>;
}

function sandboxView(state: PrStateRecord): SandboxView | undefined {
  const history = state.sandboxHistory ?? [];
  const sb = state.sandbox ?? history[history.length - 1];
  if (!sb) return undefined;
  const replaced = history
    .filter((h) => h.id !== sb.id)
    .map((h) => {
      const hu = sandboxUsage(h);
      return { id: h.id, reason: h.replacedReason ?? "replaced", usage: formatSandboxUsage(hu.minutes, hu.costUsd), ...(h.host ? { host: h.host } : {}) };
    });
  const u = sandboxUsage(sb);
  const live = !sb.deletedAt && u.live;
  return {
    id: sb.id,
    type: sb.type,
    status: sb.deletedAt ? "deleted" : sb.deleteError ? "delete failed" : u.live ? "running" : "expired",
    usage: formatSandboxUsage(u.minutes, u.costUsd),
    running: live ? (sb.running ?? []).map((r) => ({ command: r.command, startedAt: r.startedAt })) : [],
    background: live ? (sb.background ?? []).map((b) => ({ command: b.command, processId: b.processId })) : [],
    ...(sb.lastCommand
      ? { last: { command: sb.lastCommand.command, exitCode: sb.lastCommand.exitCode, durationMs: sb.lastCommand.durationMs } }
      : {}),
    ...(sb.host ? { host: sb.host } : {}),
    replaced,
  };
}

/** Run-level facts for the dashboard header and usage table. */
export interface RunViewExtras {
  agents: string | null;
  usageSummary: string | null;
  /** boat.dev sandboxes the run's PRs used (`execution.backend: boat`). */
  remoteExecution?: string | null;
  usageRows: Array<{
    agent: string;
    sessions: string;
    tokens?: number;
    toolCalls?: number;
    responses?: number;
    models: string[];
    costUsd?: number;
    note: string;
  }>;
  /** Orchestrator session not counted (no native role). */
  usageNote?: string;
  skillBuild: string | null;
  warnings: string[];
}

const stripRange = (v?: string): string | undefined => {
  const trimmed = v?.trim();
  if (!trimmed) return undefined;
  const unquoted = trimmed.replace(/^"([^"]+)"$|^'([^']+)'$/, "$1$2").trim();
  const t = unquoted.replace(/^[\^~=<>]+\s*/, "");
  return t ? t : undefined;
};

/**
 * What a PR updates: the first row of Renovate's update table (and how many
 * more rows a grouped PR has), else whatever the title says.
 */
export function describeDependency(state: PrStateRecord, discovered?: DiscoveredPr | null): DependencyLabel | null {
  const rows = discovered?.updates ?? [];
  if (rows.length > 0) {
    const first = rows[0];
    return {
      name: first.package,
      ...(stripRange(first.from) ? { from: stripRange(first.from) } : {}),
      ...(stripRange(first.to) ? { to: stripRange(first.to) } : {}),
      ...(rows.length > 1 ? { more: rows.length - 1 } : {}),
    };
  }
  const title = (state.title ?? "").replace(/^[\w-]+(\([^)]*\))?!?:\s*/, "").trim();
  if (!title) return null;
  const m = title.match(/^update (?:dependency |module |package )?(.+?) (?:docker tag |action |digest |image )?to (v?[\w.+-]+)/i);
  if (m) return { name: m[1].trim(), to: m[2] };
  return { name: title.replace(/^update\s+/i, "").replace(/\s*\((?:major|minor|patch)\)\s*$/i, "").trim() };
}

/** Index discovery.json PRs by `owner/repo#123`. */
export function indexDiscoveredPrs(discovery: DiscoverResult | null): Map<string, DiscoveredPr> {
  const out = new Map<string, DiscoveredPr>();
  const repos = Array.isArray(discovery?.repos) ? discovery.repos : [];
  for (const r of repos) {
    for (const pr of Array.isArray(r?.prs) ? r.prs : []) {
      if (pr && typeof pr.repo === "string" && typeof pr.number === "number") out.set(`${pr.repo}#${pr.number}`, pr);
    }
  }
  return out;
}

function usageCell(u?: AgentUsageRecord): string | undefined {
  if (!u) return undefined;
  return u.stats ? `${formatStatsLine(u.stats)} (${u.measured}/${u.spawns} runs)` : `no stats (${u.gaps?.[0] ?? "unknown"})`;
}

export function buildPrViewExtras(
  meta: RunMeta | null,
  state: PrStateRecord,
  verifier: VerifierRecord | null,
  discovered?: DiscoveredPr | null,
): PrViewExtras {
  const entry = { state, verifier } as Pick<ReportPrEntry, "state" | "verifier">;
  const planned = meta?.mode === "plan-only" && state.phase === "planning";
  const worker = workedInline(meta, state) ? INLINE_WORKER : usageCell(workerUsage(meta, state));
  const verifierUsage = usageCell(state.usage?.verifier);
  return {
    dependency: describeDependency(state, discovered),
    verifierConcerns: verifierConcerns(entry),
    verifierLabel: verifierBadge(entry as ReportPrEntry),
    ...(state.phase === "dry-run-verified" ? { wouldOutcome: dryRunWouldOutcome(state) } : {}),
    planned,
    ...(planned ? { planTrack: planTrackLabel(entry as ReportPrEntry) } : {}),
    usage: { ...(worker ? { worker } : {}), ...(verifierUsage ? { verifier: verifierUsage } : {}) },
    ...(state.sandbox || state.sandboxHistory?.length ? { sandbox: sandboxView(state) } : {}),
  };
}

export function buildRunViewExtras(
  meta: RunMeta | null,
  discovery: DiscoverResult | null,
  states: PrStateRecord[] = [],
): RunViewExtras {
  let warning: string | null = null;
  try {
    warning = unrecognizedBodyWarning(discovery);
  } catch {
    // A torn or older discovery.json: no warning rather than no dashboard.
  }
  return {
    agents: formatRunAgents(meta),
    usageSummary: formatRunUsageSummary(meta),
    remoteExecution: formatSandboxSummary(sandboxRecords(states)),
    usageRows: usageRows(meta).map((r) => ({
      agent: r.agent,
      sessions: r.sessions,
      ...(r.stats
        ? {
            tokens: r.stats.tokens.total,
            toolCalls: r.stats.toolCalls,
            responses: r.stats.assistantMessages,
            ...(r.stats.costUsd !== undefined ? { costUsd: r.stats.costUsd } : {}),
          }
        : {}),
      models: r.stats?.models ?? [],
      note: r.note,
    })),
    ...(meta?.usage && !meta.usage.host ? { usageNote: `The ${ORCHESTRATOR_NOT_MEASURED}.` } : {}),
    skillBuild: meta?.skill ? (formatSkillBuild(meta.skill) ?? null) : null,
    warnings: [...(warning ? [warning] : []), ...baseRedDuringRun(states), ...leftoverProcessLines(meta)],
  };
}

/** The same shape the web monitor streams as its SSE `snapshot`, plus embedded files. */
export interface StaticRunData {
  kind: "renovate-run-report";
  version: 1;
  generatedAt: string;
  detail: {
    runId: string;
    meta: RunMeta | null;
    active: boolean;
    discovery: {
      generatedAt?: string;
      totals?: DiscoverResult["totals"];
      redBaseBranches: Array<{ repo: string; checks: string[] }>;
      scanErrors: Array<{ repo: string; error: string }>;
    } | null;
    view: RunViewExtras;
    prs: Array<{
      prId: string;
      state: PrStateRecord;
      verifier: VerifierRecord | null;
      view: PrViewExtras;
      artifacts: Record<"research" | "assessment" | "verifierMd" | "verifierJson" | "workerLog" | "verifierLog", boolean>;
      proofs: Array<{ file: string; url: string; mime: string; isImage: boolean; sizeBytes: number; text?: string }>;
      embedded: Partial<Record<"research" | "assessment" | "verifierMd" | "workerLog" | "verifierLog", string>>;
    }>;
  };
  events: RunEvent[];
}

/**
 * A regular file inside `baseDir` (no symlink, no path that resolves outside
 * it), so a report never copies in files the run did not write.
 */
function containedFile(baseDir: string, path: string): string | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    const real = realpathSync(path);
    const rel = relative(realpathSync(baseDir), real);
    return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? null : real;
  } catch {
    return null;
  }
}

/** Up to `maxBytes` of a contained file, from the start or (logs) the end, read without loading the rest. */
function readTextCapped(baseDir: string, path: string, maxBytes: number, tail = false): string | undefined {
  const real = containedFile(baseDir, path);
  if (!real) return undefined;
  let fd: number | undefined;
  try {
    const size = statSync(real).size;
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    fd = openSync(real, "r");
    readSync(fd, buf, 0, length, tail ? size - length : 0);
    const text = buf.toString("utf8");
    if (size <= maxBytes) return text;
    return tail ? `… (${size - maxBytes} earlier bytes not embedded)\n${text}` : `${text}\n… (truncated)`;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A proof link the page may follow: relative, inside the run directory. */
function embeddableProofPath(raw: string): string | null {
  const href = safeProofHref(raw);
  if (!href || /^https?:\/\//i.test(href)) return href;
  return isAbsolute(href) || href.split(/[\\/]/).includes("..") ? null : href;
}

function readEventsLenient(runDir: string): RunEvent[] {
  let raw: string;
  try {
    raw = readFileSync(join(runDir, "events.ndjson"), "utf8");
  } catch {
    return [];
  }
  const events: RunEvent[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as RunEvent;
      if (ev && typeof ev === "object" && typeof ev.type === "string") events.push(ev);
    } catch {
      // Torn trailing line.
    }
  }
  return events.length > MAX_EMBEDDED_EVENTS ? events.slice(events.length - MAX_EMBEDDED_EVENTS) : events;
}

/** A copy of the PR state with every link the page could follow made safe. */
function sanitizeStateForEmbed(state: PrStateRecord): PrStateRecord {
  const copy: PrStateRecord = { ...state, proofFiles: (state.proofFiles ?? []).filter((p) => embeddableProofPath(p) !== null) };
  const url = safeHttpUrl(state.url);
  if (url) copy.url = url;
  else delete copy.url;
  const comment = safeHttpUrl(state.reviewCommentUrl);
  if (comment) copy.reviewCommentUrl = comment;
  else delete copy.reviewCommentUrl;
  return copy;
}

export function buildStaticRunData(
  runDir: string,
  meta: RunMeta | null,
  discovery: DiscoverResult | null,
  entries: ReportPrEntry[],
  now: Date,
): StaticRunData {
  const discovered = indexDiscoveredPrs(discovery);
  const scanErrors = (discovery?.repos ?? [])
    .filter((r) => typeof r.error === "string" && r.error.length > 0)
    .map((r) => ({ repo: r.repo, error: r.error as string }));
  const redBaseBranches = collectRedBaseBranches(discovery, entries);
  return {
    kind: "renovate-run-report",
    version: 1,
    generatedAt: now.toISOString(),
    detail: {
      runId: meta?.runId ?? basename(runDir),
      meta,
      active: Boolean(meta && !meta.finishedAt),
      discovery:
        discovery || redBaseBranches.length > 0
          ? {
              ...(discovery?.generatedAt ? { generatedAt: discovery.generatedAt } : {}),
              ...(discovery?.totals ? { totals: discovery.totals } : {}),
              redBaseBranches,
              scanErrors,
            }
          : null,
      view: buildRunViewExtras(meta, discovery, entries.map((e) => e.state)),
      prs: entries.map((e) => {
        const read = (name: string, max: number, tail = false) => readTextCapped(e.prDir, join(e.prDir, name), max, tail);
        const embedded: StaticRunData["detail"]["prs"][number]["embedded"] = {};
        const research = read("research.md", MAX_EMBEDDED_TEXT_BYTES);
        if (research !== undefined) embedded.research = research;
        const assessment = read("assessment.md", MAX_EMBEDDED_TEXT_BYTES);
        if (assessment !== undefined) embedded.assessment = assessment;
        const verifierMd = read("verifier.md", MAX_EMBEDDED_TEXT_BYTES);
        if (verifierMd !== undefined) embedded.verifierMd = verifierMd;
        const workerLog = read("worker.log", MAX_EMBEDDED_LOG_BYTES, true);
        if (workerLog !== undefined) embedded.workerLog = workerLog;
        const verifierLog = read("verifier.log", MAX_EMBEDDED_LOG_BYTES, true);
        if (verifierLog !== undefined) embedded.verifierLog = verifierLog;
        const proofs: StaticRunData["detail"]["prs"][number]["proofs"] = [];
        for (const p of e.proofItems) {
          // A proof file that is gone has nothing to show or link (D51).
          if (p.missing) continue;
          const href = embeddableProofPath(p.relPath);
          if (!href && !p.dataUri) continue;
          const ext = extname(p.absPath).toLowerCase();
          const contained = containedFile(e.prDir, p.absPath);
          const sizeBytes = contained ? statSync(contained).size : 0;
          const textMime = TEXT_PROOF_MIME[ext];
          const text = textMime ? readTextCapped(e.prDir, p.absPath, MAX_EMBEDDED_PROOF_TEXT_BYTES) : undefined;
          proofs.push({
            file: p.label,
            url: p.dataUri ?? href ?? "",
            mime: p.mime ?? textMime ?? "application/octet-stream",
            isImage: Boolean(p.dataUri),
            sizeBytes,
            ...(text !== undefined ? { text } : {}),
          });
        }
        return {
          prId: basename(e.prDir),
          state: sanitizeStateForEmbed(e.state),
          verifier: e.verifier,
          view: buildPrViewExtras(meta, e.state, e.verifier, discovered.get(`${e.state.repo}#${e.state.prNumber}`)),
          artifacts: {
            research: research !== undefined,
            assessment: assessment !== undefined,
            verifierMd: verifierMd !== undefined,
            verifierJson: containedFile(e.prDir, join(e.prDir, "verifier.json")) !== null,
            workerLog: workerLog !== undefined,
            verifierLog: verifierLog !== undefined,
          },
          proofs,
          embedded,
        };
      }),
    },
    events: readEventsLenient(runDir),
  };
}

/**
 * JSON for a `<script type="application/json">` block: `<`, `>` and `&` are
 * escaped so no value (a PR title, a log line) can close the element or start
 * markup, and U+2028/2029 so the text stays valid in every parser.
 */
export function serializeForScriptTag(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Reads the data a report.html carries (for tests and tooling). */
export function readEmbeddedReportData(html: string): StaticRunData | null {
  const m = html.match(/<script type="application\/json" id="renovate-run-data">([\s\S]*?)<\/script>/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as StaticRunData;
  } catch {
    return null;
  }
}

/**
 * The offline report: the web monitor's page with the run embedded as JSON
 * and a CSP that allows no network access. Opens straight from disk.
 */
export function renderReportHtml(data: StaticRunData, template?: string): string {
  const page = template ?? readFileSync(DASHBOARD_TEMPLATE_PATH, "utf8");
  if (!page.includes(STATIC_DATA_MARKER)) {
    throw new Error(`dashboard template is missing the ${STATIC_DATA_MARKER} marker`);
  }
  const csp = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data:",
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  const inject = [
    `<meta http-equiv="Content-Security-Policy" content="${csp}" />`,
    `<script type="application/json" id="renovate-run-data">${serializeForScriptTag(data)}</script>`,
  ].join("\n  ");
  return page.replace(STATIC_DATA_MARKER, () => inject);
}

export function generateReport(options: {
  runDir: string;
  outMd?: string;
  outHtml?: string;
  finalize?: boolean;
  now?: Date;
}): BuildReportResult {
  const now = options.now ?? new Date();
  let meta = readRunMeta(options.runDir);
  if (!meta) {
    throw new Error(`No run.json found in run directory ${options.runDir}`);
  }
  if (options.finalize) {
    meta = finishRun(options.runDir, now) ?? meta;
    const leaseRoot = stateRootForRunDir(options.runDir);
    if (leaseRoot) releaseRunLeases(leaseRoot, meta.runId);
  }

  const discovery = readDiscoveryResult(options.runDir);
  const entries = collectPrEntries(options.runDir);
  // Fresh on every report until the run is final; `--finalize` stores it in
  // run.json, and later reports reuse that copy (transcripts may be gone by then).
  if (options.finalize) {
    const usage = computeRunUsage(meta, entries.map((e) => e.state), now);
    meta = setRunUsage(options.runDir, usage) ?? { ...meta, usage };
  } else if (!(meta.finishedAt && meta.usage)) {
    meta = { ...meta, usage: computeRunUsage(meta, entries.map((e) => e.state), now) };
  }
  const { counts, scoreboard } = computeCounts(entries, meta, now);

  const mdPath = options.outMd ?? join(options.runDir, "report.md");
  const htmlPath = options.outHtml ?? join(options.runDir, "report.html");

  const md = renderReportMarkdown(meta, discovery, entries, scoreboard);
  const html = renderReportHtml(buildStaticRunData(options.runDir, meta, discovery, entries, now));

  writeFileSync(mdPath, md, "utf8");
  writeFileSync(htmlPath, html, "utf8");

  return {
    runDir: options.runDir,
    mdPath,
    htmlPath,
    scoreboard,
    counts,
  };
}

/**
 * End-of-run sweep: stop whatever still runs in this run's worktrees (a dev
 * server a Worker never stopped), record it for the report, and remove the
 * run's worktree folder once it is empty.
 */
export async function sweepRunWorktrees(
  runDir: string,
  options: { cacheRoot?: string; stop?: typeof stopProcessesUnder } = {},
): Promise<void> {
  const meta = readRunMeta(runDir);
  if (!meta) return;
  const root = join(worktreesRoot(options.cacheRoot ?? getCacheRoot()), meta.runId);
  const { stopped, survived } = await (options.stop ?? stopProcessesUnder)([root]);
  const brief = (p: { pid: number; args: string; cwd?: string }) => ({ pid: p.pid, args: p.args, ...(p.cwd ? { cwd: p.cwd } : {}) });
  if (stopped.length > 0 || survived.length > 0 || meta.leftovers) {
    setRunLeftovers(runDir, {
      checkedAt: new Date().toISOString(),
      // A second finalize keeps what the first one stopped.
      stopped: [...(meta.leftovers?.stopped ?? []), ...stopped.map(brief)],
      survived: survived.map(brief),
    });
  }
  try {
    if (existsSync(root) && readdirSync(root).length === 0) rmdirSync(root);
  } catch {
    // Not empty after all, or already gone.
  }
}

/**
 * End-of-run sandbox sweep: delete every boat sandbox the run recorded or
 * named. Skipped (no boat call) when the run never used boat.
 */
export async function sweepRunSandboxes(
  runDir: string,
  options: { client?: BoatClient } = {},
): Promise<{ deleted: string[]; failed: Array<{ id: string; error: string }> } | { error: string } | undefined> {
  const live = listPrStates(runDir).some((s) => s.sandbox && !s.sandbox.deletedAt);
  let usesBoat = live;
  if (!usesBoat) {
    try {
      usesBoat = configUsesBoat(loadConfig({ runDir }));
    } catch {
      usesBoat = false;
    }
  }
  if (!usesBoat) return undefined;
  const stateRoot = stateRootForRunDir(runDir);
  if (!stateRoot) return { error: `cannot find the state root of ${runDir}` };
  try {
    return await reapRunSandboxes(options.client ?? defaultBoatClient(), runDir, stateRoot);
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export async function cliReport(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["finalize", "help"],
    valueFlags: ["run-dir", "out-md", "out-html", "cache-root"],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts report --run-dir <path> [--out-md <path>] [--out-html <path>] [--finalize] [--cache-root <dir>]",
        "",
        "Renders an inverted-pyramid executive report.md and a self-contained offline report.html",
        "with embedded proof thumbnails. --finalize also stops processes left in the run's worktrees",
        "(under --cache-root, as given to workspace).",
      ].join("\n"),
    );
    return;
  }

  const runDir = getStringFlag(flags, "run-dir");
  if (!runDir) {
    throw new UsageError("report requires --run-dir <path>");
  }

  const finalize = getBoolFlag(flags, "finalize") ?? false;
  let sandboxes: Awaited<ReturnType<typeof sweepRunSandboxes>>;
  if (finalize) {
    await sweepRunWorktrees(runDir, { cacheRoot: getStringFlag(flags, "cache-root") });
    sandboxes = await sweepRunSandboxes(runDir);
  }

  const result = generateReport({
    runDir,
    outMd: getStringFlag(flags, "out-md"),
    outHtml: getStringFlag(flags, "out-html"),
    finalize,
  });

  console.log(JSON.stringify(sandboxes ? { ...result, sandboxes } : result, null, 2));
}

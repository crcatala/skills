import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative } from "node:path";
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
  setRunUsage,
} from "../lib/state.ts";
import type {
  AgentSessionStats,
  AgentUsageRecord,
  DiscoverResult,
  PrStateRecord,
  RunMeta,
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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

function verifierCellHtml(entry: ReportPrEntry): string {
  const concerns = verifierConcerns(entry)
    .map((c) => `<div class="verifier-concern">⚠ ${escapeHtml(c)}</div>`)
    .join("");
  return `<span class="badge badge-ok">${escapeHtml(verifierBadge(entry))}</span>${concerns}`;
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

function renderUsageMarkdown(meta: RunMeta | null, entries: ReportPrEntry[]): string[] {
  const rows = usageRows(meta);
  const lines: string[] = ["## 6. Agent Usage", ""];
  if (rows.length === 0) {
    lines.push("No session stats recorded.", "");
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
  return lines;
}

function renderUsageHtml(meta: RunMeta | null, entries: ReportPrEntry[]): string {
  const rows = usageRows(meta);
  if (rows.length === 0) {
    return '<section><h2>6. Agent Usage</h2><p class="muted">No session stats recorded.</p></section>';
  }
  const dash = '<span class="muted">—</span>';
  const n = (s: AgentSessionStats | undefined, f: (s: AgentSessionStats) => string) => (s ? escapeHtml(f(s)) : dash);
  const body = rows
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.agent)}</td><td>${escapeHtml(r.sessions)}</td><td>${n(r.stats, (s) => String(s.assistantMessages))}</td><td>${n(r.stats, (s) => String(s.toolCalls))}</td><td>${n(r.stats, (s) => formatTokenCount(s.tokens.input))}</td><td>${n(r.stats, (s) => formatTokenCount(s.tokens.output))}</td><td>${n(r.stats, (s) => formatTokenCount(s.tokens.cacheRead))}</td><td>${n(r.stats, (s) => formatTokenCount(s.tokens.cacheWrite))}</td><td>${n(r.stats, (s) => s.models.join(", ") || "—")}</td><td>${escapeHtml(r.note + costNote(r.stats))}</td></tr>`,
    )
    .join("");
  const perPr = entries.filter((e) => hasPrUsage(meta, e.state));
  const cell = (u?: AgentUsageRecord) =>
    !u ? dash : escapeHtml(u.stats ? `${formatStatsLine(u.stats)} (${u.measured}/${u.spawns} runs)` : `no stats (${u.gaps?.[0] ?? "unknown"})`);
  const perPrHtml =
    perPr.length === 0
      ? ""
      : `<table><thead><tr><th>PR</th><th>Worker</th><th>Verifier</th></tr></thead><tbody>${perPr
          .map((e) => `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${workedInline(meta, e.state) ? escapeHtml(INLINE_WORKER) : cell(workerUsage(meta, e.state))}</td><td>${cell(e.state.usage?.verifier)}</td></tr>`)
          .join("")}</tbody></table>`;
  const orchestratorNote = meta?.usage?.host
    ? ""
    : `<p class="muted">Note: the ${escapeHtml(ORCHESTRATOR_NOT_MEASURED)}.</p>`;
  return `<section><h2>6. Agent Usage</h2><table><thead><tr><th>Agent</th><th>Sessions</th><th>Responses</th><th>Tool calls</th><th>Input</th><th>Output</th><th>Cache read</th><th>Cache write</th><th>Models</th><th>Notes</th></tr></thead><tbody>${body}</tbody></table>${orchestratorNote}${perPrHtml}</section>`;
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
      if (mime && existsSync(absPath)) {
        try {
          const st = statSync(absPath);
          if (st.isFile() && st.size > 0 && st.size <= MAX_INLINE_IMAGE_BYTES) {
            const b64 = readFileSync(absPath).toString("base64");
            dataUri = `data:${mime};base64,${b64}`;
          }
        } catch {
          // Fallback to relative link.
        }
      }
      proofItems.push({
        label: basename(rawProof),
        relPath,
        absPath,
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
    lines.push("| PR | Title | Summary | Blind Verifier | Proof |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const entry of ready) {
      const s = entry.state;
      const proofs =
        entry.proofItems.length > 0
          ? entry.proofItems
              .map((p) => {
                const href = safeProofHref(p.relPath);
                return href ? `[${p.label}](${href})` : p.label;
              })
              .join(", ")
          : "—";
      lines.push(
        `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.title ?? "—")} | ${escapeMdCell(s.refactorSummary ?? s.message ?? "Verified & CI-green")} | ${verifierCellMd(entry)} | ${proofs} |`,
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
      const proofs =
        entry.proofItems.length > 0
          ? entry.proofItems
              .map((p) => {
                const href = safeProofHref(p.relPath);
                return href ? `[${p.label}](${href})` : p.label;
              })
              .join(", ")
          : "—";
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
      const proofs =
        entry.proofItems.length > 0
          ? entry.proofItems
              .map((p) => {
                const href = safeProofHref(p.relPath);
                return href ? `[${p.label}](${href})` : p.label;
              })
              .join(", ")
          : "—";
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

function renderPrLinkHtml(state: PrStateRecord): string {
  const label = escapeHtml(`${state.repo}#${state.prNumber}`);
  const url = safeHttpUrl(state.url);
  return url
    ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>`
    : `<span>${label}</span>`;
}

function renderProofGalleryHtml(entry: ReportPrEntry): string {
  if (entry.proofItems.length === 0) return '<span class="muted">—</span>';
  return `<div class="proofs">${entry.proofItems
    .map((p) => {
      const label = escapeHtml(p.label);
      const safeHref = safeProofHref(p.relPath);
      if (p.dataUri) {
        const img = `<img src="${p.dataUri}" alt="${label}" loading="lazy" />`;
        return `<figure class="thumb">${safeHref ? `<a href="${escapeHtml(safeHref)}">${img}</a>` : img}<figcaption>${label}</figcaption></figure>`;
      }
      return safeHref
        ? `<a class="pill-link" href="${escapeHtml(safeHref)}">${label}</a>`
        : `<span class="pill-link">${label}</span>`;
    })
    .join("")}</div>`;
}

export function renderReportHtml(
  meta: RunMeta | null,
  discovery: DiscoverResult | null,
  entries: ReportPrEntry[],
  counts: ReportSummaryCounts,
  scoreboard: string,
): string {
  const title = meta
    ? `Renovate Upgrade Report — ${meta.runId}`
    : "Renovate Upgrade Report";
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

  const heldHtml =
    held.length === 0
      ? '<p class="muted">None — no PRs require human decisions.</p>'
      : held
          .map((entry) => {
            const s = entry.state;
            const hl = entry.assessmentText
              ? extractAssessmentHighlights(entry.assessmentText)
              : { options: [] };
            return `<article class="card card-hold">
  <div class="card-head">
    <strong>${renderPrLinkHtml(s)}</strong>
    <span class="badge badge-warn">HELD</span>
    <span class="title">${escapeHtml(s.title ?? "(untitled PR)")}</span>
  </div>
  <p><strong>Risk:</strong> ${escapeHtml(s.holdReason ?? hl.risk ?? s.message ?? "Held for human decision")}</p>
  ${hl.recommendation ? `<p><strong>Recommendation:</strong> ${escapeHtml(hl.recommendation)}</p>` : ""}
  ${
    hl.options.length > 0
      ? `<ul>${hl.options.map((o) => `<li>${escapeHtml(o)}</li>`).join("")}</ul>`
      : ""
  }
  ${
    entry.assessmentText
      ? `<details><summary>Full Decision Brief (${escapeHtml(entry.assessmentRelPath ?? "assessment.md")})</summary><pre>${escapeHtml(entry.assessmentText)}</pre></details>`
      : ""
  }
</article>`;
          })
          .join("\n");

  const notedEntries = entriesWithNotes(entries);
  const notesHtml =
    notedEntries.length === 0
      ? ""
      : `<section><h2>Notes (no action needed to merge)</h2><ul>${notedEntries
          .flatMap((e) => (e.state.notes ?? []).map((n) => `<li>${renderPrLinkHtml(e.state)}: ${escapeHtml(n)}</li>`))
          .join("")}</ul></section>`;

  const readyHtml =
    ready.length === 0
      ? '<p class="muted">None.</p>'
      : `<table><thead><tr><th>PR</th><th>Title</th><th>Summary</th><th>Blind Verifier</th><th>Proof</th></tr></thead><tbody>${ready
          .map(
            (e) =>
              `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${escapeHtml(e.state.title ?? "—")}</td><td>${escapeHtml(e.state.refactorSummary ?? e.state.message ?? "Verified & CI-green")}</td><td>${verifierCellHtml(e)}</td><td>${renderProofGalleryHtml(e)}</td></tr>`,
          )
          .join("")}</tbody></table>`;

  const migratedHtml =
    migrated.length === 0
      ? '<p class="muted">None.</p>'
      : `<table><thead><tr><th>PR</th><th>Dependency / Title</th><th>Refactor Summary</th><th>Diff Stats</th><th>Blind Verifier</th><th>Proof</th></tr></thead><tbody>${migrated
          .map(
            (e) =>
              `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${escapeHtml(e.state.title ?? "—")}</td><td>${escapeHtml(e.state.refactorSummary ?? e.state.message ?? "Migrated")}</td><td><code>${escapeHtml(e.state.diffStats ?? "—")}</code></td><td>${verifierCellHtml(e)}</td><td>${renderProofGalleryHtml(e)}</td></tr>`,
          )
          .join("")}</tbody></table>`;

  const cleanHtml =
    clean.length === 0
      ? '<p class="muted">None.</p>'
      : `<table><thead><tr><th>PR</th><th>Dependency / Title</th><th>Priority</th><th>Head SHA</th></tr></thead><tbody>${clean
          .map(
            (e) =>
              `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${escapeHtml(e.state.title ?? "—")}</td><td><code>${escapeHtml(e.state.priority ?? "other")}</code></td><td><code>${escapeHtml((e.state.headSha ?? "").slice(0, 7) || "—")}</code></td></tr>`,
          )
          .join("")}</tbody></table>`;

  const redBaseHtml =
    redBases.length === 0
      ? ""
      : `<h3>Red Default Branches</h3><ul>${redBases
          .map(
            (rb) =>
              `<li><strong>${escapeHtml(rb.repo)}</strong>: ${rb.checks.map((c) => `<code>${escapeHtml(c)}</code>`).join(", ")}</li>`,
          )
          .join("")}</ul>`;

  const bodyWarnHtml = bodyWarning
    ? `<h3>Discovery Warnings</h3><ul><li>${escapeHtml(bodyWarning)}</li></ul>`
    : "";

  const scanErrHtml =
    scanErrors.length === 0
      ? ""
      : `<h3>Discovery Errors</h3><ul>${scanErrors
          .map(
            (r) =>
              `<li><strong>${escapeHtml(r.repo)}</strong>: ${escapeHtml(r.error ?? "")}</li>`,
          )
          .join("")}</ul>`;

  const skippedHtml =
    skipped.length === 0
      ? ""
      : `<h3>Skipped PRs</h3><table><thead><tr><th>PR</th><th>Title</th><th>Reason</th><th>Details</th></tr></thead><tbody>${skipped
          .map((e) => {
            const actionNote = e.state.actionAgeFindings
              ?.filter((f) => !f.meetsAge)
              .map((f) =>
                f.error
                  ? `${f.uses}: ${f.error}`
                  : `${f.uses} (${f.ageDays ?? "?"}d < ${f.minAgeDays}d via ${f.timestampSource ?? "unknown"})`,
              )
              .join("; ");
            return `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${escapeHtml(e.state.title ?? "—")}</td><td><code>${escapeHtml(e.state.skipReason ?? "skipped")}</code></td><td>${escapeHtml(actionNote || e.state.message || "—")}</td></tr>`;
          })
          .join("")}</tbody></table>`;

  const failedHtml =
    failed.length === 0
      ? ""
      : `<h3>Failed PRs</h3><table><thead><tr><th>PR</th><th>Title</th><th>Error</th><th>Logs</th></tr></thead><tbody>${failed
          .map((e) => {
            const logs = [
              e.workerLogRelPath
                ? `<a href="${escapeHtml(e.workerLogRelPath)}">worker.log</a>`
                : null,
              e.verifierLogRelPath
                ? `<a href="${escapeHtml(e.verifierLogRelPath)}">verifier.log</a>`
                : null,
            ]
              .filter(Boolean)
              .join(" · ");
            return `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${escapeHtml(e.state.title ?? "—")}</td><td>${escapeHtml(e.state.message ?? "Failed")}</td><td>${logs || "—"}</td></tr>`;
          })
          .join("")}</tbody></table>`;

  const dryRunHtml =
    dryRunVerified.length === 0
      ? ""
      : `<section>
      <h2>Dry-Run Verified (Would Merge)</h2>
      <table><thead><tr><th>PR</th><th>Dependency / Title</th><th>Would Outcome</th><th>Summary</th><th>Blind Verifier</th><th>Proof</th></tr></thead><tbody>${dryRunVerified
          .map(
            (e) =>
              `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${escapeHtml(e.state.title ?? "—")}</td><td><code>${dryRunWouldOutcome(e.state)}</code></td><td>${escapeHtml(e.state.refactorSummary ?? e.state.message ?? "Dry-run verified")}</td><td>${verifierCellHtml(e)}</td><td>${renderProofGalleryHtml(e)}</td></tr>`,
          )
          .join("")}</tbody></table>
    </section>`;

  const plannedHtml =
    planned.length === 0
      ? ""
      : `<section>
      <h2>Planned (Plan-Only Verdicts)</h2>
      <table><thead><tr><th>PR</th><th>Dependency / Title</th><th>Track</th><th>Plan</th></tr></thead><tbody>${planned
          .map(
            (e) =>
              `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${escapeHtml(e.state.title ?? "—")}</td><td><code>${escapeHtml(planTrackLabel(e))}</code></td><td>${escapeHtml(e.state.refactorSummary ?? e.state.message ?? "—")}</td></tr>`,
          )
          .join("")}</tbody></table>
    </section>`;

  const inProgressHtml =
    inProgress.length === 0
      ? ""
      : `<h3>In Progress / Unfinished PRs</h3><table><thead><tr><th>PR</th><th>Title</th><th>Phase</th><th>Message</th></tr></thead><tbody>${inProgress
          .map(
            (e) =>
              `<tr><td>${renderPrLinkHtml(e.state)}</td><td>${escapeHtml(e.state.title ?? "—")}</td><td><code>${escapeHtml(e.state.phase)}</code></td><td>${escapeHtml(e.state.message ?? "—")}</td></tr>`,
          )
          .join("")}</tbody></table>`;

  const section5Empty =
    !redBaseHtml && !scanErrHtml && !bodyWarnHtml && !skippedHtml && !failedHtml && !inProgressHtml
      ? '<p class="muted">None.</p>'
      : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --fg: #14171f;
      --muted: #5c6475;
      --card: #f6f8fb;
      --border: #dfe4ec;
      --ok-bg: #e7f6ec;
      --ok-fg: #136c36;
      --warn-bg: #fff5e5;
      --warn-fg: #9a5400;
      --err-bg: #fdecec;
      --err-fg: #a61d24;
      --accent: #2563eb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f131a;
        --fg: #e8ecf4;
        --muted: #98a2b3;
        --card: #171d27;
        --border: #2a3342;
        --ok-bg: #112d1d;
        --ok-fg: #6ee7a0;
        --warn-bg: #2f220c;
        --warn-fg: #fbbf24;
        --err-bg: #321518;
        --err-fg: #f87171;
        --accent: #60a5fa;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0 auto;
      max-width: 1120px;
      padding: 24px 20px 64px;
      background: var(--bg);
      color: var(--fg);
      font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    h1 { font-size: 22px; margin: 0 0 8px; }
    h2 { font-size: 16px; margin: 28px 0 12px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
    h3 { font-size: 14px; margin: 16px 0 8px; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .muted { color: var(--muted); }
    .meta { color: var(--muted); font-size: 13px; margin-bottom: 16px; }
    .scoreboard {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      margin: 12px 0 20px;
    }
    .stat {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 14px;
      min-width: 120px;
    }
    .stat .val { font-size: 20px; font-weight: 700; display: block; }
    .stat .lbl { font-size: 12px; color: var(--muted); }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      margin-bottom: 12px;
    }
    .card-hold { border-left: 4px solid var(--warn-fg); }
    .card-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
    }
    .badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
    .badge-err { background: var(--err-bg); color: var(--err-fg); }
    .verifier-concern { margin-top: 6px; font-size: 12px; color: var(--warn-fg); }
    table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { font-weight: 600; color: var(--muted); background: var(--card); }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    pre {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 12px;
      overflow-x: auto;
      white-space: pre-wrap;
      font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .proofs { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-start; }
    .thumb { margin: 0; max-width: 160px; }
    .thumb img {
      display: block;
      max-width: 160px;
      max-height: 110px;
      border-radius: 6px;
      border: 1px solid var(--border);
      object-fit: cover;
    }
    .thumb figcaption { font-size: 11px; color: var(--muted); margin-top: 2px; word-break: break-all; }
    .pill-link {
      display: inline-block;
      padding: 2px 8px;
      border: 1px solid var(--border);
      border-radius: 6px;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">Mode: <code>${escapeHtml(meta?.mode ?? "unknown")}</code> · ${escapeHtml(scoreboard)}</div>
    ${formatRunAgents(meta) ? `<div class="meta">Agents: ${escapeHtml(formatRunAgents(meta) ?? "")}</div>` : ""}
    ${formatRunUsageSummary(meta) ? `<div class="meta">Usage: ${escapeHtml(formatRunUsageSummary(meta) ?? "")}</div>` : ""}
    ${meta?.skill ? `<div class="meta">Skill: ${escapeHtml(formatSkillBuild(meta.skill) ?? "")}</div>` : ""}
    <section class="scoreboard" aria-label="Run scoreboard">
      <div class="stat"><span class="val">${counts.mergedTotal}</span><span class="lbl">Merged (${counts.mergedClean} clean, ${counts.migratedMerged} migrated)</span></div>
      ${counts.dryRunVerified > 0 ? `<div class="stat"><span class="val">${counts.dryRunVerified}</span><span class="lbl">Dry-Run Verified</span></div>` : ""}
      <div class="stat"><span class="val">${counts.readyForHumanMerge}</span><span class="lbl">Ready for Human Merge</span></div>
      <div class="stat"><span class="val">${counts.held}</span><span class="lbl">Held (Decisions Needed)</span></div>
      <div class="stat"><span class="val">${counts.skipped}</span><span class="lbl">Skipped</span></div>
      <div class="stat"><span class="val">${counts.failed}</span><span class="lbl">Failed</span></div>
      ${counts.planned > 0 ? `<div class="stat"><span class="val">${counts.planned}</span><span class="lbl">Planned</span></div>` : ""}
      ${counts.inProgress > 0 ? `<div class="stat"><span class="val">${counts.inProgress}</span><span class="lbl">In Progress</span></div>` : ""}
      <div class="stat"><span class="val">${escapeHtml(counts.durationLabel)}</span><span class="lbl">Duration</span></div>
    </section>
  </header>

  <main>
    <section>
      <h2>1. Decisions Needed (Held PRs)</h2>
      ${heldHtml}
    </section>

    ${notesHtml}

    <section>
      <h2>2. Ready for Human Merge</h2>
      ${readyHtml}
    </section>

    ${dryRunHtml}${plannedHtml}

    <section>
      <h2>3. Migrated &amp; Merged</h2>
      ${migratedHtml}
    </section>

    <section>
      <h2>4. Routine Upgrades (Merged Cleanly)</h2>
      ${cleanHtml}
    </section>

    <section>
      <h2>5. Skipped, Red Base Branches &amp; Failed</h2>
      ${redBaseHtml}${scanErrHtml}${bodyWarnHtml}${skippedHtml}${failedHtml}${inProgressHtml}${section5Empty}
    </section>

    ${renderUsageHtml(meta, entries)}
  </main>
</body>
</html>
`;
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
  const html = renderReportHtml(meta, discovery, entries, counts, scoreboard);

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

export async function cliReport(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["finalize", "help"],
    valueFlags: ["run-dir", "out-md", "out-html"],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts report --run-dir <path> [--out-md <path>] [--out-html <path>] [--finalize]",
        "",
        "Renders an inverted-pyramid executive report.md and a self-contained offline report.html",
        "with embedded proof thumbnails.",
      ].join("\n"),
    );
    return;
  }

  const runDir = getStringFlag(flags, "run-dir");
  if (!runDir) {
    throw new UsageError("report requires --run-dir <path>");
  }

  const result = generateReport({
    runDir,
    outMd: getStringFlag(flags, "out-md"),
    outHtml: getStringFlag(flags, "out-html"),
    finalize: getBoolFlag(flags, "finalize") ?? false,
  });

  console.log(JSON.stringify(result, null, 2));
}

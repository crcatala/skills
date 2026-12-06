/**
 * Read-only run/PR view-model, usage aggregation, and formatting helpers shared
 * across `commands/report.ts`, `lib/monitor/data.ts`, `lib/monitor/tui.ts`,
 * `commands/discover.ts`, `lib/finalize.ts`, and `lib/pr-comment.ts`.
 */
import { lstatSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { formatAgentLabel } from "./harnesses.ts";
import { formatSandboxSummary, formatSandboxUsage, sandboxUsage } from "./sandbox.ts";
import { addSpawnUsage, collectHostStats, mergeStats, readClaudeSubagentStats } from "./session-stats.ts";
import { formatSkillBuild } from "./skill-build.ts";
import { workflowsNeedingHuman } from "./workflow-coverage.ts";
import type {
  AgentSessionStats,
  AgentUsageRecord,
  DiscoveredPr,
  DiscoverResult,
  PrStateRecord,
  RunMeta,
  SandboxRecord,
  SpawnRole,
  VerifierRecord,
} from "./types.ts";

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

export function verifierBadge(entry: { state: PrStateRecord; verifier: VerifierRecord | null }): string {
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
export function verifierConcerns(entry: { verifier: VerifierRecord | null }): string[] {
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
export function workerUsage(meta: RunMeta | null, state: PrStateRecord): AgentUsageRecord | undefined {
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
export function workedInline(meta: RunMeta | null, state: PrStateRecord): boolean {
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

export const INLINE_WORKER = "inline (host session, no Worker subagent)";

export function hasPrUsage(meta: RunMeta | null, state: PrStateRecord): boolean {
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

export interface UsageRow {
  agent: string;
  sessions: string;
  stats?: AgentSessionStats;
  note: string;
}

export function usageRows(meta: RunMeta | null): UsageRow[] {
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

export function costNote(stats?: AgentSessionStats): string {
  return stats?.costUsd !== undefined ? ` · reported cost $${stats.costUsd.toFixed(2)}` : "";
}

/**
 * The orchestrating agent's own session is read only when a role runs
 * natively in it; otherwise the totals cover spawned agents alone.
 */
export const ORCHESTRATOR_NOT_MEASURED = "orchestrating agent's own session not counted (no native role)";

/** One-line summary for the report header, or null when nothing was measured. */
export function formatRunUsageSummary(meta: RunMeta | null): string | null {
  const rows = usageRows(meta).filter((r) => r.stats);
  if (rows.length === 0) return null;
  const line = rows
    .map((r) => `${r.agent.replace(/ \(native.*\)$/, "")}: ${formatStatsLine(r.stats!)}`)
    .join(" · ");
  return meta?.usage?.host ? line : `${line} · ${ORCHESTRATOR_NOT_MEASURED}`;
}

// ── Discovery / sandbox / run-health summaries ───────────────────────────────

/** `owner/repo#12, #13 (Renovate 45.12.0)` — shared by discover output and the report. */
export function formatUnrecognizedBodies(
  prs: Array<{ repo: string; number: number; renovateVersion?: string }>,
): string {
  const refs = prs.map((p) => `${p.repo}#${p.number}`).join(", ");
  const versions = [...new Set(prs.map((p) => p.renovateVersion).filter(Boolean))];
  const label = `${prs.length} PR${prs.length === 1 ? "" : "s"}`;
  return `${label} (${refs})${versions.length ? ` written by Renovate ${versions.join(", ")}` : ""}`;
}

/**
 * Surfaces Renovate body-format drift: PRs whose body had no update table, so
 * their priority came from title/branch hints only.
 */
export function unrecognizedBodyWarning(discovery: DiscoverResult | null): string | null {
  const prs = (discovery?.repos ?? [])
    .flatMap((r) => r.prs)
    .filter((p) => p.bodyFormat === "unrecognized");
  if (prs.length === 0) return null;
  return `Renovate PR body format not recognized on ${formatUnrecognizedBodies(prs)}. Priorities for these fell back to title/branch hints; the update-table parser in scripts/lib/sources/renovate.ts likely needs a new fixture.`;
}

/** Every sandbox a PR used: the ones it replaced (`sandboxHistory`), then the current one. */
export function prSandboxes(state: PrStateRecord): SandboxRecord[] {
  return [...(state.sandboxHistory ?? []), ...(state.sandbox ? [state.sandbox] : [])];
}

export function sandboxRecords(states: PrStateRecord[]): SandboxRecord[] {
  return states.flatMap(prSandboxes);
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
export function isPlannedEntry(entry: { state: PrStateRecord }, meta: RunMeta | null): boolean {
  return meta?.mode === "plan-only" && entry.state.phase === "planning";
}

const PLAN_TRACK_LABEL: Record<string, string> = {
  "fast-path": "fast-path (would merge as-is)",
  migrate: "migrate (would edit, verify, then merge)",
  hold: "hold",
};

export function planTrackLabel(entry: { state: PrStateRecord }): string {
  const track = entry.state.track;
  return track ? (PLAN_TRACK_LABEL[track] ?? track) : "—";
}

/** What a dry-run PR would have become; a publishing workflow that didn't run goes to a human (D5). */
export function dryRunWouldOutcome(state: PrStateRecord): string {
  if (workflowsNeedingHuman(state.workflowCoverage).length > 0) return "ready-for-human-merge";
  return state.edited ? "migrated-merged" : "merged-clean";
}

// ── Shared dashboard / report view extras ────────────────────────────────────

/** Package, versions and how many more updates a grouped PR carries. */
export interface DependencyLabel {
  name: string;
  from?: string;
  to?: string;
  more?: number;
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
  /** The PR's remote sandbox (`execution.backend: boat`). */
  sandbox?: SandboxView;
}

/** Run-level facts for the dashboard header and usage table. */
export interface RunViewExtras {
  agents: string | null;
  usageSummary: string | null;
  /** Remote sandboxes the run's PRs used (`execution.backend: boat`). */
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
  const entry = { state, verifier };
  const planned = meta?.mode === "plan-only" && state.phase === "planning";
  const worker = workedInline(meta, state) ? INLINE_WORKER : usageCell(workerUsage(meta, state));
  const verifierUsage = usageCell(state.usage?.verifier);
  return {
    dependency: describeDependency(state, discovered),
    verifierConcerns: verifierConcerns(entry),
    verifierLabel: verifierBadge(entry),
    ...(state.phase === "dry-run-verified" ? { wouldOutcome: dryRunWouldOutcome(state) } : {}),
    planned,
    ...(planned ? { planTrack: planTrackLabel(entry) } : {}),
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

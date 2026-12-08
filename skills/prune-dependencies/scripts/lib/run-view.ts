/**
 * Read-only view models, fleet aggregation (shortlist, cross-repo duplicates,
 * OSV upgrade handoffs, ledger re-checks), usage summaries, and formatting
 * helpers shared across `commands/report.ts`, `lib/monitor/{data,tui}.ts`,
 * and `lib/finalize.ts`.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { formatAgentLabel } from "./harnesses.ts";
import {
  addSpawnUsage,
  collectHostStats,
  mergeStats,
  readClaudeSubagentStats,
} from "./session-stats.ts";
import { formatSkillBuild } from "./skill-build.ts";
import { candidateKey, candidateSlug } from "./state.ts";
import {
  ACTIVE_REPO_AUDIT_PHASES,
  isLedgerSlug,
  TERMINAL_CANDIDATE_PHASES,
  type AgentSessionStats,
  type AgentUsageRecord,
  type AuditCandidateSummary,
  type CandidatePhase,
  type CandidateStateRecord,
  type DiscoverResult,
  type KeptDependencyItem,
  type LedgerRecheckItem,
  type OsvUpgradeAlert,
  type PreviouslyDecidedItem,
  type ProofPath,
  type PruneVerdict,
  type RepoStateRecord,
  type RubricLevel,
  type RunMeta,
  type RunUsageRecord,
  type SpawnRole,
  type VerifierRecord,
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

export function formatTokenCount(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function formatStatsLine(stats: AgentSessionStats): string {
  return `${formatTokenCount(stats.tokens.total)} tokens · ${plural(stats.toolCalls, "tool call")} · ${plural(stats.assistantMessages, "response")}`;
}

export function costNote(stats?: AgentSessionStats): string {
  return stats?.costUsd !== undefined ? ` · reported cost $${stats.costUsd.toFixed(2)}` : "";
}

export const INLINE_WORKER = "inline (host session, no Worker subagent)";
export const ORCHESTRATOR_NOT_MEASURED =
  "orchestrating agent's own session not counted (no native role)";

// ── Agents & Verifier Formatting ─────────────────────────────────────────────

export function formatRunAgents(meta: RunMeta | null): string | null {
  const agents = meta?.agents;
  if (!agents) return null;
  if (meta?.mode === "audit-only") {
    const hostAgent = [agents.worker, agents.verifier].find(
      (a) => a && (a.harness === "native" || a.harness === "self"),
    );
    if (hostAgent) {
      const hostVersion = hostAgent.host?.version ? `v${hostAgent.host.version}` : undefined;
      const selfReported =
        hostAgent.host?.modelSource === "declared" || hostAgent.host?.effortSource === "declared"
          ? "self-reported"
          : undefined;
      const detailParts = [hostVersion, selfReported].filter(Boolean);
      const detail = detailParts.length > 0 ? ` (${detailParts.join("; ")})` : "";
      return `orchestrator ${formatAgentLabel(hostAgent)}${detail}`;
    }
  }
  const parts: string[] = [];
  for (const role of ["worker", "verifier"] as const) {
    const a = agents[role];
    if (!a) continue;
    const preflight =
      a.preflight === "cached" && a.probedAt
        ? `probe cached ${a.probedAt.slice(0, 10)}`
        : a.preflight === "probed"
          ? "probed"
          : a.preflight === "offline-only"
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
      a.isolation === "guarded"
        ? "guarded"
        : a.isolation === "none" && role === "verifier"
          ? "native (no tamper guard)"
          : undefined;
    const detailParts = [a.cliVersion ?? hostVersion, preflight, selfReported, isolation].filter(
      Boolean,
    );
    const detail = detailParts.length > 0 ? ` (${detailParts.join("; ")})` : "";
    const served =
      a.resolvedModels && a.resolvedModels.length > 0 && !a.model
        ? ` [served by ${a.resolvedModels.join(", ")}]`
        : "";
    parts.push(`${role} ${formatAgentLabel(a)}${detail}${served}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function verifierBadge(entry: {
  state: CandidateStateRecord;
  verifier: VerifierRecord | null;
}): string {
  const v = entry.verifier ?? entry.state.verifier;
  if (v) {
    const rounds = v.rounds?.length ? ` · r${v.round}` : "";
    return `${v.verdict} (${formatAgentLabel(v)}${rounds})`;
  }
  if (entry.state.phase === "unverified") return "UNVERIFIED";
  if (
    entry.state.phase === "shortlisted" ||
    entry.state.phase === "queued" ||
    entry.state.phase === "not-pursued" ||
    entry.state.phase === "failed"
  ) {
    return "—";
  }
  return "PENDING";
}

const MAX_VERIFIER_CONCERNS = 4;
const MAX_CONCERN_CHARS = 240;

export function verifierConcerns(entry: {
  verifier: VerifierRecord | null;
  state?: CandidateStateRecord;
}): string[] {
  const v = entry.verifier ?? entry.state?.verifier;
  const concerns = (v?.findings ?? []).filter(
    (f) => f.severity === "blocking" || f.severity === "warning",
  );
  concerns.sort((a, b) =>
    a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1,
  );
  const lines = concerns.slice(0, MAX_VERIFIER_CONCERNS).map((f) => {
    const range = f.line ? `:${f.line}${f.endLine ? `-${f.endLine}` : ""}` : "";
    const where = f.file ? `${f.file}${range} — ` : "";
    let text = f.message.split("\n")[0].trim();
    if (text.length > MAX_CONCERN_CHARS) {
      text = `${text.slice(0, MAX_CONCERN_CHARS - 1).trimEnd()}…`;
    }
    return `${f.severity}: ${where}${text}`;
  });
  const more = concerns.length - lines.length;
  if (more > 0) lines.push(`+${more} more in verifier.md`);
  return lines;
}

// ── Usage Attribution ────────────────────────────────────────────────────────

const USAGE_ROLES: SpawnRole[] = ["worker", "verifier"];

/**
 * Matches a native Worker subagent description (`Worker <repo> <slug|pkg>`)
 * to a candidate key (`<repoKey>--<slug>`).
 */
export function candidateKeyForWorkerDescription(
  description: string,
  candidates: CandidateStateRecord[],
): string | undefined {
  if (!/^\s*worker\b/i.test(description)) return undefined;
  const lower = description.toLowerCase();
  const matchUnique = (
    predicate: (c: CandidateStateRecord) => boolean,
  ): string | undefined => {
    const fullHits: CandidateStateRecord[] = [];
    const shortHits: CandidateStateRecord[] = [];
    for (const c of candidates) {
      if (!predicate(c)) continue;
      const repoLower = c.repo.toLowerCase();
      const repoShort = repoLower.split("/")[1] ?? repoLower;
      if (lower.includes(repoLower)) fullHits.push(c);
      else if (lower.includes(repoShort)) shortHits.push(c);
    }
    if (fullHits.length === 1) return candidateKey(fullHits[0].repo, fullHits[0].slug);
    if (fullHits.length === 0 && shortHits.length === 1) {
      return candidateKey(shortHits[0].repo, shortHits[0].slug);
    }
    return undefined;
  };

  // 1. Exact slug or packageName substring match.
  const exact = matchUnique((c) => {
    const slug = c.slug.toLowerCase();
    const pkg = (c.packageName ?? c.slug).toLowerCase();
    return lower.includes(slug) || lower.includes(pkg);
  });
  if (exact) return exact;

  // 2. Shortened hyphenated slug prefix match (e.g. "dev-extra" -> "dev-extra-to-dependency-group").
  const tokens = lower.split(/\s+/).filter((t) => t.length >= 4 && t.includes("-"));
  if (tokens.length > 0) {
    const prefix = matchUnique((c) => {
      const slug = c.slug.toLowerCase();
      const repoLower = c.repo.toLowerCase();
      const repoShort = repoLower.split("/")[1] ?? repoLower;
      return tokens.some(
        (t) =>
          t !== repoLower &&
          t !== repoShort &&
          slug.startsWith(`${t}-`),
      );
    });
    if (prefix) return prefix;
  }

  // 3. Unique Phase B candidate in the matched repo.
  return matchUnique((c) => c.phase !== "shortlisted");
}

export function creditNativeWorkers(
  subagents: Array<{ description: string; stats: AgentSessionStats }>,
  candidates: CandidateStateRecord[],
): Record<string, AgentUsageRecord> {
  const out: Record<string, AgentUsageRecord> = {};
  for (const sub of subagents) {
    const key = candidateKeyForWorkerDescription(sub.description, candidates);
    if (key) out[key] = addSpawnUsage(out[key], { stats: sub.stats });
  }
  return out;
}

export function computeRunUsage(
  meta: RunMeta,
  candidates: CandidateStateRecord[],
  now: Date = new Date(),
): RunUsageRecord {
  const usage: RunUsageRecord = { computedAt: now.toISOString() };
  const host = USAGE_ROLES.map((r) => meta.agents?.[r]).find(
    (a) => a?.harness === "native" || a?.harness === "self",
  )?.host;
  if (host) {
    const since = Date.parse(meta.startedAt);
    const until = Date.parse(meta.finishedAt ?? now.toISOString());
    const outcome = collectHostStats(host, {
      ...(Number.isFinite(since) ? { since } : {}),
      ...(Number.isFinite(until) ? { until } : {}),
    });
    usage.host = {
      name: host.name,
      ...("stats" in outcome ? { stats: outcome.stats } : { unavailable: outcome.unavailable }),
    };
    if (host.name === "claude-code" && host.sessionFile) {
      const subagents = readClaudeSubagentStats(host.sessionFile, {
        ...(Number.isFinite(since) ? { since } : {}),
        ...(Number.isFinite(until) ? { until } : {}),
      });
      const workers = creditNativeWorkers(subagents, candidates);
      if (Object.keys(workers).length > 0) usage.nativeWorkers = workers;
      const uncredited = subagents.filter(
        (sub) =>
          (sub.description === "" || /^worker\b/i.test(sub.description)) &&
          !candidateKeyForWorkerDescription(sub.description, candidates),
      ).length;
      if (uncredited > 0) usage.uncreditedSubagents = uncredited;
    }
  }
  const spawns: Partial<Record<SpawnRole, AgentUsageRecord>> = {};
  for (const c of candidates) {
    for (const role of USAGE_ROLES) {
      const u = c.usage?.[role];
      if (!u) continue;
      const prev = spawns[role] ?? { spawns: 0, measured: 0 };
      spawns[role] = {
        spawns: prev.spawns + u.spawns,
        measured: prev.measured + u.measured,
        ...(prev.stats || u.stats
          ? {
              stats:
                prev.stats && u.stats
                  ? mergeStats(prev.stats, u.stats)
                  : (prev.stats ?? u.stats),
            }
          : {}),
        ...(prev.gaps || u.gaps
          ? { gaps: [...new Set([...(prev.gaps ?? []), ...(u.gaps ?? [])])].slice(0, 5) }
          : {}),
        ...(prev.harnesses || u.harnesses
          ? { harnesses: [...new Set([...(prev.harnesses ?? []), ...(u.harnesses ?? [])])] }
          : {}),
      };
    }
  }
  if (Object.keys(spawns).length > 0) usage.spawns = spawns;
  return usage;
}

export function workerUsage(
  meta: RunMeta | null,
  state: CandidateStateRecord,
): AgentUsageRecord | undefined {
  return (
    state.usage?.worker ?? meta?.usage?.nativeWorkers?.[candidateKey(state.repo, state.slug)]
  );
}

const WORKED_PHASES = new Set<CandidatePhase>([
  "verified",
  "draft-pr-opened",
  "dry-run-verified",
  "not-pursued",
  "unverified",
  "failed",
]);

export function workedInline(meta: RunMeta | null, state: CandidateStateRecord): boolean {
  return (
    (meta?.agents?.worker?.harness === "native" || meta?.agents?.worker?.harness === "self") &&
    meta.mode !== "audit-only" &&
    meta.usage?.host?.name === "claude-code" &&
    Boolean(meta.usage.host.stats) &&
    !meta.usage.uncreditedSubagents &&
    WORKED_PHASES.has(state.phase) &&
    !workerUsage(meta, state)
  );
}

export function hasCandidateUsage(meta: RunMeta | null, state: CandidateStateRecord): boolean {
  return Boolean(
    workerUsage(meta, state) || state.usage?.verifier || workedInline(meta, state),
  );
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
    const roles = USAGE_ROLES.filter(
      (r) => meta?.agents?.[r]?.harness === "native" || meta?.agents?.[r]?.harness === "self",
    );
    const sub = usage.host.stats?.subagents;
    const agentLabel =
      meta?.mode === "audit-only"
        ? `${usage.host.name} (orchestrator)`
        : `${usage.host.name} (native${roles.length ? `: ${roles.join(", ")}` : ""})`;
    rows.push({
      agent: agentLabel,
      sessions: usage.host.stats
        ? `1${sub ? ` + ${sub} subagent${sub === 1 ? "" : "s"}` : ""}`
        : "—",
      stats: usage.host.stats,
      note: usage.host.unavailable ?? "host session during the run window",
    });
  }
  for (const role of USAGE_ROLES) {
    const u = usage.spawns?.[role];
    if (!u) continue;
    const harness = u.harnesses?.join("+") ?? meta?.agents?.[role]?.harness ?? "external";
    const notes = [
      u.measured < u.spawns
        ? `${u.spawns - u.measured} run(s) without stats: ${(u.gaps ?? []).join("; ")}`
        : "",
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

export function formatRunUsageSummary(meta: RunMeta | null): string | null {
  const rows = usageRows(meta).filter((r) => r.stats);
  if (rows.length === 0) return null;
  const line = rows
    .map((r) => `${r.agent.replace(/ \((?:native.*|orchestrator)\)$/, "")}: ${formatStatsLine(r.stats!)}`)
    .join(" · ");
  return meta?.usage?.host ? line : `${line} · ${ORCHESTRATOR_NOT_MEASURED}`;
}

// ── Proof & Leftovers Helpers ────────────────────────────────────────────────

const VALID_PROOF_PATHS = new Set<ProofPath>(["characterization", "removal", "differential"]);

/**
 * Fallback reader for `<candDir>/proof/path.txt` when `state.proofPath` was
 * not passed via `cli.ts emit --proof-path`. Rejects symlink escapes.
 */
export function readProofPathFromDir(candDir: string): ProofPath | undefined {
  const pathFile = join(candDir, "proof", "path.txt");
  try {
    const st = lstatSync(pathFile);
    if (!st.isFile()) return undefined;
    const realBase = realpathSync(candDir);
    const realTarget = realpathSync(pathFile);
    const rel = relative(realBase, realTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    const firstLine = readFileSync(realTarget, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim().toLowerCase())
      .find(Boolean);
    return firstLine && VALID_PROOF_PATHS.has(firstLine as ProofPath)
      ? (firstLine as ProofPath)
      : undefined;
  } catch {
    return undefined;
  }
}

export function listProofFiles(candDir: string, emitted: string[]): string[] {
  const out = [...emitted];
  const seen = new Set(emitted.map((p) => (isAbsolute(p) ? p : join(candDir, p))));
  const proofDir = join(candDir, "proof");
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

export function leftoverProcessLines(meta: RunMeta | null): string[] {
  const l = meta?.leftovers;
  if (!l) return [];
  const where = (cwd?: string) => (cwd ? ` in \`${basename(cwd)}\`` : "");
  return [
    ...l.stopped.map(
      (p) => `Stopped \`${p.args}\` (pid ${p.pid})${where(p.cwd)}, left running by the run.`,
    ),
    ...l.survived.map(
      (p) => `Still running: \`${p.args}\` (pid ${p.pid})${where(p.cwd)}; stop it by hand.`,
    ),
  ];
}

// ── Fleet Shortlist, Cross-Repo Duplicates, OSV & Ledger Views ───────────────

export const ALL_VERDICTS: readonly PruneVerdict[] = [
  "remove",
  "trim",
  "replace-native",
  "swap",
  "regroup",
  "inline",
  "vendor",
  "keep",
  "keep-core",
] as const;

const PAYOFF_RANK: Record<RubricLevel, number> = { high: 0, medium: 1, low: 2 };
const COST_RANK: Record<RubricLevel, number> = { low: 0, medium: 1, high: 2 };
const CONF_RANK: Record<RubricLevel, number> = { high: 0, medium: 1, low: 2 };

export interface FleetShortlistItem extends AuditCandidateSummary {
  repo: string;
  candId: string;
  /**
   * 1-based position among items from finished audits, the ones `--from-audit`
   * loads, so the report and the selection gate number them the same way.
   * Unset for an item from a repo whose audit has not finished.
   */
  number?: number;
  candidatePhase?: CandidatePhase;
  prUrl?: string;
  prNumber?: number;
  metricDelta?: string;
  crossRepoCount: number;
}

export interface CrossRepoOpportunity {
  packageName: string;
  ecosystem: string;
  repos: string[];
  verdicts: PruneVerdict[];
  highestPayoff: RubricLevel;
  totalExclusivePackages: number;
  totalRuntimeClosureDelta?: number;
  items: Array<{
    repo: string;
    slug: string;
    candId: string;
    verdict: PruneVerdict;
    payoff: RubricLevel;
    effort: RubricLevel;
    risk: RubricLevel;
    reason: string;
    candidatePhase?: CandidatePhase;
  }>;
}

export interface FleetOsvAlert extends OsvUpgradeAlert {
  repo: string;
  countOnly?: boolean;
  alertCount?: number;
}

export interface FleetLedgerRecheck extends LedgerRecheckItem {
  repo: string;
  countOnly?: boolean;
  hitCount?: number;
}

export interface PruneScoreboardCounts {
  reposTotal: number;
  reposAudited: number;
  reposAuditing: number;
  reposBusy: number;
  reposFailed: number;
  directDepsTotal: number;
  shortlistTotal: number;
  shortlistByVerdict: Record<PruneVerdict, number>;
  removableExclusivePackages: number;
  candidatesTotal: number;
  phaseBTotal: number;
  draftPrsOpened: number;
  /** Draft PRs that only record ledger decisions (`ledger-<date>`), not counted in `draftPrsOpened`. */
  ledgerPrsOpened: number;
  dryRunVerified: number;
  verified: number;
  notPursued: number;
  unverified: number;
  failed: number;
  inProgress: number;
  osvUpgradeAlerts: number;
  ledgerRecheckHits: number;
  crossRepoDuplicates: number;
  leftoversStopped: number;
  leftoversSurvived: number;
  elapsedLabel: string;
}

export function buildFleetShortlist(
  repoStates: RepoStateRecord[],
  candidates: CandidateStateRecord[],
): {
  shortlist: FleetShortlistItem[];
  crossRepoOpportunities: CrossRepoOpportunity[];
} {
  const candMap = new Map<string, CandidateStateRecord>();
  for (const c of candidates) {
    candMap.set(candidateKey(c.repo, c.slug), c);
  }

  // First pass: count unique repos per (ecosystem, packageName) for actionable verdicts.
  const dupGroups = new Map<
    string,
    {
      packageName: string;
      ecosystem: string;
      repos: Set<string>;
      verdicts: Set<PruneVerdict>;
      highestPayoff: RubricLevel;
      totalExclusivePackages: number;
      totalRuntimeClosureDelta: number;
      runtimeClosureDeltaCount: number;
      items: CrossRepoOpportunity["items"];
    }
  >();

  const rawItems: Array<{
    repo: string;
    item: AuditCandidateSummary;
    normSlug: string;
    candId: string;
    cand?: CandidateStateRecord;
    dupKey: string;
  }> = [];

  for (const rs of repoStates) {
    if (!rs || typeof rs.repo !== "string") continue;
    for (const rawItem of Array.isArray(rs.shortlist) ? rs.shortlist : []) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const packageName =
        typeof rawItem.packageName === "string" && rawItem.packageName.trim()
          ? rawItem.packageName.trim()
          : typeof rawItem.slug === "string" && rawItem.slug.trim()
            ? rawItem.slug.trim()
            : "";
      if (!packageName) continue;
      let normSlug: string;
      try {
        normSlug = candidateSlug(
          typeof rawItem.slug === "string" && rawItem.slug.trim() ? rawItem.slug : packageName,
        );
      } catch {
        continue;
      }
      const ecosystem =
        typeof rawItem.ecosystem === "string" && rawItem.ecosystem.trim()
          ? rawItem.ecosystem.trim()
          : "unknown";
      const item: AuditCandidateSummary = {
        ...rawItem,
        slug: normSlug,
        packageName,
        ecosystem,
        role: typeof rawItem.role === "string" && rawItem.role.trim() ? rawItem.role : "runtime",
        verdict: (typeof rawItem.verdict === "string" ? rawItem.verdict : "keep") as PruneVerdict,
        payoff: (rawItem.payoff in PAYOFF_RANK ? rawItem.payoff : "medium") as RubricLevel,
        effort: (rawItem.effort in COST_RANK ? rawItem.effort : "medium") as RubricLevel,
        risk: (rawItem.risk in COST_RANK ? rawItem.risk : "medium") as RubricLevel,
        confidence: (rawItem.confidence in CONF_RANK ? rawItem.confidence : "medium") as RubricLevel,
        reason: typeof rawItem.reason === "string" ? rawItem.reason : "",
      };
      const candId = candidateKey(rs.repo, normSlug);
      const cand = candMap.get(candId);
      const dupKey = `${ecosystem.toLowerCase()}::${packageName.toLowerCase()}`;
      rawItems.push({ repo: rs.repo, item, normSlug, candId, cand, dupKey });

      if (item.verdict !== "keep" && item.verdict !== "keep-core") {
        let group = dupGroups.get(dupKey);
        if (!group) {
          group = {
            packageName: item.packageName,
            ecosystem: item.ecosystem || "unknown",
            repos: new Set<string>(),
            verdicts: new Set<PruneVerdict>(),
            highestPayoff: item.payoff,
            totalExclusivePackages: 0,
            totalRuntimeClosureDelta: 0,
            runtimeClosureDeltaCount: 0,
            items: [],
          };
          dupGroups.set(dupKey, group);
        }
        group.repos.add(rs.repo);
        group.verdicts.add(item.verdict);
        if ((PAYOFF_RANK[item.payoff] ?? 2) < (PAYOFF_RANK[group.highestPayoff] ?? 2)) {
          group.highestPayoff = item.payoff;
        }
        if (typeof item.exclusivePackages === "number" && item.exclusivePackages > 0) {
          group.totalExclusivePackages += item.exclusivePackages;
        }
        if (typeof item.runtimeClosureDelta === "number" && Number.isFinite(item.runtimeClosureDelta)) {
          group.totalRuntimeClosureDelta += item.runtimeClosureDelta;
          group.runtimeClosureDeltaCount += 1;
        }
        group.items.push({
          repo: rs.repo,
          slug: normSlug,
          candId,
          verdict: item.verdict,
          payoff: item.payoff,
          effort: item.effort,
          risk: item.risk,
          reason: item.reason,
          ...(cand ? { candidatePhase: cand.phase } : {}),
        });
      }
    }
  }

  const crossRepoOpportunities: CrossRepoOpportunity[] = [];
  for (const g of dupGroups.values()) {
    if (g.repos.size >= 2) {
      crossRepoOpportunities.push({
        packageName: g.packageName,
        ecosystem: g.ecosystem,
        repos: Array.from(g.repos).sort(),
        verdicts: Array.from(g.verdicts).sort() as PruneVerdict[],
        highestPayoff: g.highestPayoff,
        totalExclusivePackages: g.totalExclusivePackages,
        ...(g.runtimeClosureDeltaCount === g.items.length && g.items.length > 0
          ? { totalRuntimeClosureDelta: g.totalRuntimeClosureDelta }
          : {}),
        items: g.items.sort((a, b) => a.repo.localeCompare(b.repo)),
      });
    }
  }
  crossRepoOpportunities.sort((a, b) => {
    if (b.repos.length !== a.repos.length) return b.repos.length - a.repos.length;
    const pd = (PAYOFF_RANK[a.highestPayoff] ?? 2) - (PAYOFF_RANK[b.highestPayoff] ?? 2);
    if (pd !== 0) return pd;
    const weightA = Math.max(
      a.totalExclusivePackages,
      Math.max(0, -(a.totalRuntimeClosureDelta ?? 0)),
    );
    const weightB = Math.max(
      b.totalExclusivePackages,
      Math.max(0, -(b.totalRuntimeClosureDelta ?? 0)),
    );
    if (weightB !== weightA) return weightB - weightA;
    return a.packageName.localeCompare(b.packageName);
  });

  const shortlist: FleetShortlistItem[] = rawItems.map(({ repo, item, normSlug, candId, cand, dupKey }) => {
    const dupCount = dupGroups.get(dupKey)?.repos.size ?? 1;
    return {
      ...item,
      slug: normSlug,
      repo,
      candId,
      ...(cand ? { candidatePhase: cand.phase } : {}),
      ...(cand?.prUrl ? { prUrl: cand.prUrl } : {}),
      ...(cand?.prNumber !== undefined ? { prNumber: cand.prNumber } : {}),
      ...(cand?.metricDelta ? { metricDelta: cand.metricDelta } : {}),
      crossRepoCount: dupCount,
    };
  });

  shortlist.sort((a, b) => {
    const pa = PAYOFF_RANK[a.payoff] ?? 2;
    const pb = PAYOFF_RANK[b.payoff] ?? 2;
    if (pa !== pb) return pa - pb;
    const costA = (COST_RANK[a.effort] ?? 2) + (COST_RANK[a.risk] ?? 2);
    const costB = (COST_RANK[b.effort] ?? 2) + (COST_RANK[b.risk] ?? 2);
    if (costA !== costB) return costA - costB;
    const ca = CONF_RANK[a.confidence] ?? 2;
    const cb = CONF_RANK[b.confidence] ?? 2;
    if (ca !== cb) return ca - cb;
    const ea = a.exclusivePackages ?? 0;
    const eb = b.exclusivePackages ?? 0;
    if (eb !== ea) return eb - ea;
    return a.packageName.localeCompare(b.packageName) || a.repo.localeCompare(b.repo);
  });

  const auditedRepos = new Set(
    repoStates.filter((rs) => rs && rs.phase === "audited").map((rs) => rs.repo),
  );
  let next = 1;
  for (const item of shortlist) {
    if (auditedRepos.has(item.repo)) item.number = next++;
  }

  return { shortlist, crossRepoOpportunities };
}

export function collectOsvUpgrades(repoStates: RepoStateRecord[]): FleetOsvAlert[] {
  const out: FleetOsvAlert[] = [];
  for (const rs of repoStates) {
    if (!rs || typeof rs.repo !== "string") continue;
    if (Array.isArray(rs.osvUpgrades) && rs.osvUpgrades.length > 0) {
      for (const alert of rs.osvUpgrades) {
        if (!alert || typeof alert !== "object") continue;
        out.push({
          ...alert,
          repo: rs.repo,
          packageName:
            typeof alert.packageName === "string" && alert.packageName.trim()
              ? alert.packageName.trim()
              : "unknown",
          advisories: Array.isArray(alert.advisories)
            ? alert.advisories.filter((a): a is string => typeof a === "string")
            : [],
        });
      }
    } else if (typeof rs.osvUpgradeAlerts === "number" && rs.osvUpgradeAlerts > 0) {
      out.push({
        repo: rs.repo,
        packageName: `${rs.osvUpgradeAlerts} upgrade advisory${rs.osvUpgradeAlerts === 1 ? "" : "ies"}`,
        advisories: [],
        handoffTo: "Renovate / upgrade workflow",
        summary: `Reported ${rs.osvUpgradeAlerts} OSV upgrade alert(s) in audit state.`,
        countOnly: true,
        alertCount: rs.osvUpgradeAlerts,
      });
    }
  }
  return out.sort((a, b) => a.repo.localeCompare(b.repo) || a.packageName.localeCompare(b.packageName));
}

export function collectLedgerRechecks(repoStates: RepoStateRecord[]): FleetLedgerRecheck[] {
  const out: FleetLedgerRecheck[] = [];
  for (const rs of repoStates) {
    if (!rs || typeof rs.repo !== "string") continue;
    if (Array.isArray(rs.ledgerRechecks) && rs.ledgerRechecks.length > 0) {
      for (const item of rs.ledgerRechecks) {
        if (!item || typeof item !== "object") continue;
        out.push({
          ...item,
          repo: rs.repo,
          packageName:
            typeof item.packageName === "string" && item.packageName.trim()
              ? item.packageName.trim()
              : "unknown",
          advisories: Array.isArray(item.advisories)
            ? item.advisories.filter((a): a is string => typeof a === "string")
            : undefined,
          note: typeof item.note === "string" ? item.note : "",
        });
      }
    } else if (typeof rs.ledgerRecheckHits === "number" && rs.ledgerRecheckHits > 0) {
      out.push({
        repo: rs.repo,
        packageName: `${rs.ledgerRecheckHits} ledger re-check hit${rs.ledgerRecheckHits === 1 ? "" : "s"}`,
        note: `Reported ${rs.ledgerRecheckHits} ledger re-check hit(s) in audit state.`,
        countOnly: true,
        hitCount: rs.ledgerRecheckHits,
      });
    }
  }
  return out.sort((a, b) => a.repo.localeCompare(b.repo) || a.packageName.localeCompare(b.packageName));
}

export function collectPreviouslyDecided(
  repoStates: RepoStateRecord[],
): Array<PreviouslyDecidedItem & { repo: string }> {
  const out: Array<PreviouslyDecidedItem & { repo: string }> = [];
  for (const rs of repoStates) {
    if (!rs || typeof rs.repo !== "string") continue;
    for (const item of Array.isArray(rs.previouslyDecided) ? rs.previouslyDecided : []) {
      if (!item || typeof item !== "object" || typeof item.packageName !== "string") continue;
      out.push({
        ...item,
        repo: rs.repo,
        verdict: typeof item.verdict === "string" ? item.verdict : "keep",
      });
    }
  }
  return out.sort((a, b) => a.repo.localeCompare(b.repo) || a.packageName.localeCompare(b.packageName));
}

export function collectKeptDeps(
  repoStates: RepoStateRecord[],
): Array<KeptDependencyItem & { repo: string }> {
  const out: Array<KeptDependencyItem & { repo: string }> = [];
  for (const rs of repoStates) {
    if (!rs || typeof rs.repo !== "string") continue;
    for (const item of Array.isArray(rs.keptDeps) ? rs.keptDeps : []) {
      if (!item || typeof item !== "object" || typeof item.packageName !== "string") continue;
      out.push({
        ...item,
        repo: rs.repo,
        verdict: item.verdict === "keep-core" ? "keep-core" : "keep",
        reason: typeof item.reason === "string" ? item.reason : "",
      });
    }
  }
  return out.sort((a, b) => a.repo.localeCompare(b.repo) || a.packageName.localeCompare(b.packageName));
}

export function collectSuggestedGuardrails(
  repoStates: RepoStateRecord[],
): Array<{ repo: string; guardrail: string }> {
  const out: Array<{ repo: string; guardrail: string }> = [];
  for (const rs of repoStates) {
    if (!rs || typeof rs.repo !== "string") continue;
    for (const g of Array.isArray(rs.suggestedGuardrails) ? rs.suggestedGuardrails : []) {
      if (typeof g === "string" && g.trim()) out.push({ repo: rs.repo, guardrail: g.trim() });
    }
  }
  return out;
}

export function computePruneScoreboardCounts(
  meta: RunMeta | null,
  discovery: DiscoverResult | null,
  repoStates: RepoStateRecord[],
  candidates: CandidateStateRecord[],
  now: Date = new Date(),
): PruneScoreboardCounts {
  const byVerdict = Object.fromEntries(ALL_VERDICTS.map((v) => [v, 0])) as Record<
    PruneVerdict,
    number
  >;

  let reposAudited = 0;
  let reposAuditing = 0;
  let reposBusy = 0;
  let reposFailed = 0;
  let directDepsTotal = 0;
  let removableExclusivePackages = 0;
  let osvUpgradeAlerts = 0;
  let ledgerRecheckHits = 0;

  const repoNames = new Set<string>(meta?.repos ?? []);
  for (const dr of discovery?.repos ?? []) repoNames.add(dr.repo);
  for (const sb of discovery?.skippedBusy ?? []) repoNames.add(sb.repo);
  for (const rs of repoStates) {
    repoNames.add(rs.repo);
    if (rs.phase === "audited") reposAudited += 1;
    else if (ACTIVE_REPO_AUDIT_PHASES.has(rs.phase)) reposAuditing += 1;
    else if (rs.phase === "repo-busy") reposBusy += 1;
    else if (rs.phase === "failed") reposFailed += 1;
    if (typeof rs.directDepsCount === "number") directDepsTotal += rs.directDepsCount;
    osvUpgradeAlerts +=
      rs.osvUpgrades && rs.osvUpgrades.length > 0
        ? rs.osvUpgrades.length
        : (rs.osvUpgradeAlerts ?? 0);
    ledgerRecheckHits +=
      rs.ledgerRechecks && rs.ledgerRechecks.length > 0
        ? rs.ledgerRechecks.length
        : (rs.ledgerRecheckHits ?? 0);
  }
  if (reposBusy === 0 && discovery?.skippedBusy?.length) {
    reposBusy = discovery.skippedBusy.length;
  }

  const { shortlist, crossRepoOpportunities } = buildFleetShortlist(repoStates, candidates);
  for (const item of shortlist) {
    if (item.verdict in byVerdict) byVerdict[item.verdict] += 1;
    if (
      item.verdict !== "keep" &&
      item.verdict !== "keep-core" &&
      typeof item.exclusivePackages === "number" &&
      item.exclusivePackages > 0
    ) {
      removableExclusivePackages += item.exclusivePackages;
    }
  }

  let draftPrsOpened = 0;
  let ledgerPrsOpened = 0;
  let dryRunVerified = 0;
  let verified = 0;
  let notPursued = 0;
  let unverified = 0;
  let failed = 0;
  let inProgress = 0;
  let phaseBTotal = 0;

  for (const c of candidates) {
    if (isLedgerSlug(c.slug)) {
      if (c.phase === "draft-pr-opened") ledgerPrsOpened += 1;
      continue;
    }
    if (c.phase !== "shortlisted") phaseBTotal += 1;
    switch (c.phase) {
      case "draft-pr-opened":
        draftPrsOpened += 1;
        break;
      case "dry-run-verified":
        dryRunVerified += 1;
        break;
      case "verified":
        verified += 1;
        break;
      case "not-pursued":
        notPursued += 1;
        break;
      case "unverified":
        unverified += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "shortlisted":
        break;
      default:
        if (!TERMINAL_CANDIDATE_PHASES.has(c.phase)) inProgress += 1;
        break;
    }
  }

  const elapsedLabel = meta?.startedAt
    ? formatDuration(meta.startedAt, meta.finishedAt ?? now.toISOString())
    : "0s";

  return {
    reposTotal: Math.max(repoNames.size, repoStates.length),
    reposAudited,
    reposAuditing,
    reposBusy,
    reposFailed,
    directDepsTotal,
    shortlistTotal: shortlist.length,
    shortlistByVerdict: byVerdict,
    removableExclusivePackages,
    candidatesTotal: candidates.length,
    phaseBTotal,
    draftPrsOpened,
    ledgerPrsOpened,
    dryRunVerified,
    verified,
    notPursued,
    unverified,
    failed,
    inProgress,
    osvUpgradeAlerts,
    ledgerRecheckHits,
    crossRepoDuplicates: crossRepoOpportunities.length,
    leftoversStopped: meta?.leftovers?.stopped.length ?? 0,
    leftoversSurvived: meta?.leftovers?.survived.length ?? 0,
    elapsedLabel,
  };
}

// ── Shared Dashboard / Report View Extras ────────────────────────────────────

export interface CandidateViewExtras {
  verifierLabel: string;
  verifierConcerns: string[];
  warningCount: number;
  blockingCount: number;
  roundsCount: number;
  usage: { worker?: string; verifier?: string };
  rubric?: {
    payoff: RubricLevel;
    effort: RubricLevel;
    risk: RubricLevel;
    confidence: RubricLevel;
    exclusivePackages?: number;
    runtimeClosureDelta?: number;
  };
}

export interface RunViewExtras {
  agents: string | null;
  usageSummary: string | null;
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
  usageNote?: string;
  skillBuild: string | null;
  warnings: string[];
}

function usageCell(u?: AgentUsageRecord): string | undefined {
  if (!u) return undefined;
  return u.stats
    ? `${formatStatsLine(u.stats)} (${u.measured}/${u.spawns} runs)`
    : `no stats (${u.gaps?.[0] ?? "unknown"})`;
}

export function buildCandidateViewExtras(
  meta: RunMeta | null,
  state: CandidateStateRecord,
  verifier: VerifierRecord | null,
  shortlistItem?: AuditCandidateSummary | null,
): CandidateViewExtras {
  const effectiveVerifier = verifier ?? state.verifier ?? null;
  const allFindings = effectiveVerifier?.findings ?? [];
  const warningCount = allFindings.filter((f) => f.severity === "warning").length;
  const blockingCount = allFindings.filter((f) => f.severity === "blocking").length;
  const roundsCount = effectiveVerifier?.rounds?.length ?? (effectiveVerifier ? 1 : 0);
  const worker = workedInline(meta, state)
    ? INLINE_WORKER
    : usageCell(workerUsage(meta, state));
  const verifierUsage = usageCell(state.usage?.verifier);

  return {
    verifierLabel: verifierBadge({ state, verifier: effectiveVerifier }),
    verifierConcerns: verifierConcerns({ state, verifier: effectiveVerifier }),
    warningCount,
    blockingCount,
    roundsCount,
    usage: {
      ...(worker ? { worker } : {}),
      ...(verifierUsage ? { verifier: verifierUsage } : {}),
    },
    ...(shortlistItem
      ? {
          rubric: {
            payoff: shortlistItem.payoff,
            effort: shortlistItem.effort,
            risk: shortlistItem.risk,
            confidence: shortlistItem.confidence,
            ...(shortlistItem.exclusivePackages !== undefined
              ? { exclusivePackages: shortlistItem.exclusivePackages }
              : {}),
            ...(shortlistItem.runtimeClosureDelta !== undefined
              ? { runtimeClosureDelta: shortlistItem.runtimeClosureDelta }
              : {}),
          },
        }
      : {}),
  };
}

export function buildRunViewExtras(
  meta: RunMeta | null,
  discovery: DiscoverResult | null,
  repoStates: RepoStateRecord[] = [],
  _candidates: CandidateStateRecord[] = [],
): RunViewExtras {
  const warnings: string[] = [];
  for (const w of discovery?.warnings ?? []) warnings.push(w);
  if (discovery?.truncated) {
    warnings.push("Fleet repository discovery reached the 200-repo listing limit; pass --repos for complete coverage.");
  }
  for (const sb of discovery?.skippedBusy ?? []) {
    warnings.push(`Skipped busy repo ${sb.repo}: ${sb.reason}`);
  }
  for (const rs of repoStates) {
    if (rs.phase === "failed" && rs.error) {
      warnings.push(`Audit failed in ${rs.repo}: ${rs.error}`);
    }
  }
  warnings.push(...leftoverProcessLines(meta));

  return {
    agents: formatRunAgents(meta),
    usageSummary: formatRunUsageSummary(meta),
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
    skillBuild: meta?.skill ? formatSkillBuild(meta.skill) : null,
    warnings: Array.from(new Set(warnings)),
  };
}

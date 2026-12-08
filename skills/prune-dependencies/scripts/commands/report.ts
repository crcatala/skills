import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getBoolFlag, getStringFlag, parseArgs, UsageError } from "../lib/args.ts";
import { finalizeRunState, sweepRunWorktrees } from "../lib/finalize.ts";
import {
  ALL_VERDICTS,
  buildCandidateViewExtras,
  buildFleetShortlist,
  buildRunViewExtras,
  collectKeptDeps,
  collectLedgerRechecks,
  collectOsvUpgrades,
  collectPreviouslyDecided,
  collectSuggestedGuardrails,
  computePruneScoreboardCounts,
  computeRunUsage,
  costNote,
  formatRunAgents,
  formatRunUsageSummary,
  formatStatsLine,
  formatTokenCount,
  hasCandidateUsage,
  INLINE_WORKER,
  leftoverProcessLines,
  listProofFiles,
  ORCHESTRATOR_NOT_MEASURED,
  readProofPathFromDir,
  usageRows,
  verifierBadge,
  verifierConcerns,
  workedInline,
  workerUsage,
  type CandidateViewExtras,
  type CrossRepoOpportunity,
  type FleetLedgerRecheck,
  type FleetOsvAlert,
  type FleetShortlistItem,
  type PruneScoreboardCounts,
  type RunViewExtras,
} from "../lib/run-view.ts";
import { redactObjectSecrets, redactSecrets } from "../lib/security.ts";
import { formatSkillBuild } from "../lib/skill-build.ts";
import {
  candidateDirPath,
  candidateKey,
  listCandidateStates,
  listRepoStates,
  readDiscoveryResult,
  readRunMeta,
  readVerifierRecord,
  repoDirPath,
  repoKey,
} from "../lib/state.ts";
import {
  TERMINAL_CANDIDATE_PHASES,
  type AgentUsageRecord,
  type AuditCandidateSummary,
  type CandidateStateRecord,
  type DiscoverResult,
  type KeptDependencyItem,
  type PreviouslyDecidedItem,
  type RepoStateRecord,
  type RunEvent,
  type RunMeta,
  type VerifierRecord,
} from "../lib/types.ts";

export const DASHBOARD_TEMPLATE_PATH = fileURLToPath(
  new URL("../assets/dashboard.html", import.meta.url),
);
export const STATIC_DATA_MARKER = "<!--@prune-run-data-->";

const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB per embedded thumbnail
const MAX_EMBEDDED_TEXT_BYTES = 256 * 1024;
const MAX_EMBEDDED_LOG_BYTES = 128 * 1024;
const MAX_EMBEDDED_PROOF_TEXT_BYTES = 64 * 1024;
const MAX_EMBEDDED_EVENTS = 20_000;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const TEXT_PROOF_MIME: Record<string, string> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
};

export interface ReportCandidateEntry {
  candId: string;
  state: CandidateStateRecord;
  candDir: string;
  verifier: VerifierRecord | null;
  usedSurfaceRelPath?: string;
  verifierRelPath?: string;
  workerLogRelPath?: string;
  verifierLogRelPath?: string;
  proofItems: Array<{
    label: string;
    relPath: string;
    absPath: string;
    mime?: string;
    dataUri?: string;
    missing?: boolean;
  }>;
}

export interface BuildReportResult {
  runDir: string;
  mdPath: string;
  htmlPath: string;
  scoreboard: string;
  counts: PruneScoreboardCounts;
}

export function safeHttpUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // Reject malformed or non-http(s) URLs.
  }
  return null;
}

/**
 * Allows only safe relative file paths (no URI scheme like `javascript:` or `data:`,
 * no protocol-relative `//`) or valid `http(s)://` URLs for proof links.
 */
export function safeProofHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return safeHttpUrl(trimmed);
  if (trimmed.startsWith("//") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function embeddableProofPath(raw: string): string | null {
  const href = safeProofHref(raw);
  if (!href || /^https?:\/\//i.test(href)) return href;
  return isAbsolute(href) || href.split(/[\\/]/).includes("..") ? null : href;
}

function containedFile(baseDir: string, filePath: string): string | null {
  try {
    if (!lstatSync(filePath).isFile()) return null;
    const real = realpathSync(filePath);
    const rel = relative(realpathSync(baseDir), real);
    return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? null : real;
  } catch {
    return null;
  }
}

function readTextCappedRedacted(
  baseDir: string,
  filePath: string,
  maxBytes: number,
  tail = false,
): string | undefined {
  const real = containedFile(baseDir, filePath);
  if (!real) return undefined;
  let fd: number | undefined;
  try {
    const size = statSync(real).size;
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    fd = openSync(real, "r");
    readSync(fd, buf, 0, length, tail ? size - length : 0);
    const raw = redactSecrets(buf.toString("utf8"));
    if (size <= maxBytes) return raw;
    return tail
      ? `… (${size - maxBytes} earlier bytes not embedded)\n${raw}`
      : `${raw}\n… (truncated)`;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Escapes untrusted free-text for Markdown (cells and bullets) and scrubs
 * secrets so audited repo/advisory text cannot inject Markdown links, images,
 * raw HTML tags, or break table formatting.
 */
export function escapeMdText(text: string): string {
  return redactSecrets(String(text ?? ""))
    .replace(/\r?\n/g, " ")
    .replace(/([\\`[\]<>|])/g, "\\$1")
    .trim();
}

function escapeMdCell(text: string): string {
  return escapeMdText(text);
}

function formatPrLinkMd(state: CandidateStateRecord): string {
  const label = state.prNumber ? `${state.repo}#${state.prNumber}` : `${state.repo}:${state.slug}`;
  const url = safeHttpUrl(state.prUrl);
  return url ? `[${label}](${url})` : label;
}

function proofCellMd(entry: ReportCandidateEntry): string {
  if (entry.proofItems.length === 0) return "—";
  return entry.proofItems
    .map((p) => {
      if (p.missing) return `${escapeMdCell(p.label)} (missing)`;
      const href = embeddableProofPath(p.relPath);
      return href ? `[${escapeMdCell(p.label)}](${href})` : escapeMdCell(p.label);
    })
    .join(", ");
}

function verifierCellMd(entry: ReportCandidateEntry): string {
  return escapeMdCell(
    [verifierBadge(entry), ...verifierConcerns(entry).map((c) => `⚠ ${c}`)].join(" · "),
  );
}

function collectCandidateEntries(runDir: string): ReportCandidateEntry[] {
  const states = listCandidateStates(runDir);
  return states.map((rawState) => {
    const dir = candidateDirPath(runDir, rawState.repo, rawState.slug);
    const inferredProofPath = rawState.proofPath ? undefined : readProofPathFromDir(dir);
    const state = inferredProofPath ? { ...rawState, proofPath: inferredProofPath } : rawState;
    const verifier = readVerifierRecord(runDir, state.repo, state.slug);
    const relIfExists = (name: string) => {
      const abs = join(dir, name);
      return containedFile(dir, abs) ? relative(runDir, abs) : undefined;
    };

    const proofItems: ReportCandidateEntry["proofItems"] = [];
    for (const rawProof of listProofFiles(dir, state.proofPaths ?? [])) {
      const absPath = isAbsolute(rawProof) ? rawProof : join(dir, rawProof);
      const relPath = existsSync(absPath) ? relative(runDir, absPath) : rawProof;
      const ext = extname(absPath).toLowerCase();
      const mime = IMAGE_MIME_BY_EXT[ext];
      let dataUri: string | undefined;
      const contained = mime ? containedFile(dir, absPath) : null;
      if (contained) {
        try {
          const st = statSync(contained);
          if (st.size > 0 && st.size <= MAX_INLINE_IMAGE_BYTES) {
            dataUri = `data:${mime};base64,${readFileSync(contained).toString("base64")}`;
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
      candId: candidateKey(state.repo, state.slug),
      state,
      candDir: dir,
      verifier,
      usedSurfaceRelPath: relIfExists("used-surface.md"),
      verifierRelPath: relIfExists("verifier.md"),
      workerLogRelPath: relIfExists("worker.log"),
      verifierLogRelPath: relIfExists("verifier.log"),
      proofItems,
    };
  });
}

function formatScoreboardLine(counts: PruneScoreboardCounts): string {
  const verdictParts = ALL_VERDICTS.filter(
    (v) => v !== "keep" && v !== "keep-core" && counts.shortlistByVerdict[v] > 0,
  ).map((v) => `${counts.shortlistByVerdict[v]} ${v}`);

  const parts = [
    `Repos: ${counts.reposAudited}/${counts.reposTotal} audited${counts.reposBusy ? ` (${counts.reposBusy} busy)` : ""}`,
    `Shortlist: ${counts.shortlistTotal}${verdictParts.length ? ` (${verdictParts.join(", ")})` : ""}`,
    ...(counts.removableExclusivePackages > 0
      ? [`Removable exclusive pkgs: ${counts.removableExclusivePackages}`]
      : []),
    ...(counts.crossRepoDuplicates > 0
      ? [`Cross-repo duplicates: ${counts.crossRepoDuplicates}`]
      : []),
    `Draft PRs: ${counts.draftPrsOpened}`,
    ...(counts.dryRunVerified > 0 ? [`Dry-Run Verified: ${counts.dryRunVerified}`] : []),
    ...(counts.notPursued > 0 ? [`Not Pursued: ${counts.notPursued}`] : []),
    ...(counts.unverified > 0 ? [`Unverified: ${counts.unverified}`] : []),
    ...(counts.failed > 0 ? [`Failed: ${counts.failed}`] : []),
    ...(counts.inProgress > 0 ? [`In Progress: ${counts.inProgress}`] : []),
    ...(counts.osvUpgradeAlerts > 0 ? [`OSV Upgrades: ${counts.osvUpgradeAlerts}`] : []),
    ...(counts.ledgerRecheckHits > 0 ? [`Ledger Re-checks: ${counts.ledgerRecheckHits}`] : []),
    `Duration: ${counts.elapsedLabel}`,
  ];
  return parts.join(" · ");
}

function formatDeltaCell(delta: number | undefined): string {
  if (delta === undefined || !Number.isFinite(delta)) return "—";
  if (delta > 0) return `+${delta}`;
  return String(delta);
}

function renderUsageMarkdown(meta: RunMeta | null, entries: ReportCandidateEntry[]): string[] {
  const rows = usageRows(meta);
  const lines: string[] = ["## Agent Usage", ""];
  if (rows.length === 0) {
    lines.push("No session stats recorded.", "");
    return lines;
  }
  const hasReasoning = rows.some((r) => (r.stats?.tokens.reasoning ?? 0) > 0);
  lines.push(
    hasReasoning
      ? "| Agent | Sessions | Responses | Tool calls | Input | Output | Reasoning | Cache read | Cache write | Models | Notes |"
      : "| Agent | Sessions | Responses | Tool calls | Input | Output | Cache read | Cache write | Models | Notes |",
  );
  lines.push(
    hasReasoning
      ? "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
      : "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const r of rows) {
    const s = r.stats;
    const reasoningCol = hasReasoning
      ? ` ${s?.tokens.reasoning ? formatTokenCount(s.tokens.reasoning) : "—"} |`
      : "";
    lines.push(
      `| ${escapeMdCell(r.agent)} | ${r.sessions} | ${s ? s.assistantMessages : "—"} | ${s ? s.toolCalls : "—"} | ${s ? formatTokenCount(s.tokens.input) : "—"} | ${s ? formatTokenCount(s.tokens.output) : "—"} |${reasoningCol} ${s ? formatTokenCount(s.tokens.cacheRead) : "—"} | ${s ? formatTokenCount(s.tokens.cacheWrite) : "—"} | ${escapeMdCell(s?.models.join(", ") || "—")} | ${escapeMdCell(r.note + costNote(s))} |`,
    );
  }
  lines.push("");
  if (!meta?.usage?.host) lines.push(`Note: the ${ORCHESTRATOR_NOT_MEASURED}.`, "");
  const perCand = entries.filter((e) => hasCandidateUsage(meta, e.state));
  if (perCand.length > 0) {
    lines.push("| Candidate | Worker | Verifier |", "| --- | --- | --- |");
    for (const e of perCand) {
      const cell = (u?: AgentUsageRecord) =>
        !u
          ? "—"
          : u.stats
            ? `${formatStatsLine(u.stats)} (${u.measured}/${u.spawns} runs)`
            : `no stats (${u.gaps?.[0] ?? "unknown"})`;
      const worker = workedInline(meta, e.state)
        ? INLINE_WORKER
        : cell(workerUsage(meta, e.state));
      lines.push(
        `| ${escapeMdCell(`${e.state.repo}:${e.state.packageName ?? e.state.slug}`)} | ${escapeMdCell(worker)} | ${escapeMdCell(cell(e.state.usage?.verifier))} |`,
      );
    }
    lines.push("");
  }
  return lines;
}

export function renderReportMarkdown(
  meta: RunMeta | null,
  discovery: DiscoverResult | null,
  repoStates: RepoStateRecord[],
  entries: ReportCandidateEntry[],
  counts: PruneScoreboardCounts,
  scoreboard: string,
): string {
  const lines: string[] = [];
  const runLabel = meta ? `${meta.runId} (${meta.mode})` : "run";

  lines.push(`# Dependency Prune Report — ${runLabel}`);
  lines.push("");
  lines.push(`> **Scoreboard:** ${scoreboard}`);
  if (meta?.fromAuditRunId) {
    lines.push(">");
    lines.push(`> **From Audit:** \`${meta.fromAuditRunId}\``);
  }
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

  const { shortlist, crossRepoOpportunities } = buildFleetShortlist(
    repoStates,
    entries.map((e) => e.state),
  );
  const osvUpgrades = collectOsvUpgrades(repoStates);
  const ledgerRechecks = collectLedgerRechecks(repoStates);
  const previouslyDecided = collectPreviouslyDecided(repoStates);
  const keptDeps = collectKeptDeps(repoStates);
  const guardrails = collectSuggestedGuardrails(repoStates);

  // 1. Phase B Execution Outcomes (inverted pyramid: draft PRs & verified work first)
  const draftPrs = entries.filter((e) => e.state.phase === "draft-pr-opened");
  const dryRun = entries.filter((e) => e.state.phase === "dry-run-verified");
  const notPursued = entries.filter((e) => e.state.phase === "not-pursued");
  const unverified = entries.filter((e) => e.state.phase === "unverified");
  const failed = entries.filter((e) => e.state.phase === "failed");
  const activePhaseB = entries.filter((e) =>
    e.state.phase !== "shortlisted" && !TERMINAL_CANDIDATE_PHASES.has(e.state.phase),
  );

  if (draftPrs.length > 0 || dryRun.length > 0 || notPursued.length > 0 || unverified.length > 0 || failed.length > 0 || activePhaseB.length > 0) {
    lines.push("## Phase B Execution Outcomes");
    lines.push("");

    if (draftPrs.length > 0) {
      lines.push("### Draft PRs Opened");
      lines.push("");
      lines.push("| PR | Package | Verdict | Proof Path | Metric Delta | Blind Verifier | Proof |");
      lines.push("| --- | --- | --- | --- | --- | --- | --- |");
      for (const e of draftPrs) {
        const s = e.state;
        lines.push(
          `| ${formatPrLinkMd(s)} | ${escapeMdCell(s.packageName ?? s.slug)} | \`${s.verdict ?? "—"}\` | \`${s.proofPath ?? "—"}\` | ${escapeMdCell(s.metricDelta ?? "—")} | ${verifierCellMd(e)} | ${proofCellMd(e)} |`,
        );
      }
      lines.push("");
    }

    if (dryRun.length > 0) {
      lines.push("### Dry-Run Verified (Local Only)");
      lines.push("");
      lines.push("| Repo | Package | Verdict | Proof Path | Metric Delta | Blind Verifier | Proof |");
      lines.push("| --- | --- | --- | --- | --- | --- | --- |");
      for (const e of dryRun) {
        const s = e.state;
        lines.push(
          `| ${escapeMdCell(s.repo)} | ${escapeMdCell(s.packageName ?? s.slug)} | \`${s.verdict ?? "—"}\` | \`${s.proofPath ?? "—"}\` | ${escapeMdCell(s.metricDelta ?? "—")} | ${verifierCellMd(e)} | ${proofCellMd(e)} |`,
        );
      }
      lines.push("");
    }

    if (notPursued.length > 0 || unverified.length > 0 || failed.length > 0) {
      lines.push("### Not Pursued, Unverified & Failed");
      lines.push("");
      lines.push("| Repo | Package | Outcome | Verdict | Blind Verifier | Reason / Details |");
      lines.push("| --- | --- | --- | --- | --- | --- |");
      for (const e of [...notPursued, ...unverified, ...failed]) {
        const s = e.state;
        lines.push(
          `| ${escapeMdCell(s.repo)} | ${escapeMdCell(s.packageName ?? s.slug)} | \`${s.phase}\` | \`${s.verdict ?? "—"}\` | ${verifierCellMd(e)} | ${escapeMdCell(s.reason ?? s.message ?? "—")} |`,
        );
      }
      lines.push("");
    }

    if (activePhaseB.length > 0) {
      lines.push("### In Progress");
      lines.push("");
      lines.push("| Repo | Package | Phase | Message |");
      lines.push("| --- | --- | --- | --- |");
      for (const e of activePhaseB) {
        const s = e.state;
        lines.push(
          `| ${escapeMdCell(s.repo)} | ${escapeMdCell(s.packageName ?? s.slug)} | \`${s.phase}\` | ${escapeMdCell(s.message ?? "—")} |`,
        );
      }
      lines.push("");
    }
  }

  // 2. Cross-Repo Duplicate Opportunities
  if (crossRepoOpportunities.length > 0) {
    lines.push("## Cross-Repo Duplicate Opportunities");
    lines.push("");
    lines.push(
      "| Package | Ecosystem | Repos | Verdicts | Combined Exclusive Pkgs | Combined Runtime Δ |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const dup of crossRepoOpportunities) {
      lines.push(
        `| \`${escapeMdCell(dup.packageName)}\` | ${escapeMdCell(dup.ecosystem)} | ${escapeMdCell(dup.repos.join(", "))} | ${escapeMdCell(dup.verdicts.join(", "))} | ${dup.totalExclusivePackages > 0 ? `-${dup.totalExclusivePackages}` : "—"} | ${formatDeltaCell(dup.totalRuntimeClosureDelta)} |`,
      );
    }
    lines.push("");
  }

  // 3. Recommended Shortlist
  lines.push("## Recommended Shortlist");
  lines.push("");
  if (shortlist.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      "| # | Repo | Package | Role | Verdict | Payoff | Effort | Risk | Confidence | Excl | Runtime Δ | Status | Why |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    shortlist.forEach((item, idx) => {
      const status = item.candidatePhase ?? "shortlisted";
      lines.push(
        `| ${idx + 1} | ${escapeMdCell(item.repo)} | ${escapeMdCell(item.packageName)} | ${escapeMdCell(item.role)} | \`${item.verdict}\` | ${item.payoff} | ${item.effort} | ${item.risk} | ${item.confidence} | ${item.exclusivePackages !== undefined ? `-${item.exclusivePackages}` : "—"} | ${formatDeltaCell(item.runtimeClosureDelta)} | \`${status}\` | ${escapeMdCell(item.reason)} |`,
      );
    });
  }
  lines.push("");

  // 4. Out of scope: upgrades (OSV handoffs)
  lines.push("## Out of scope: upgrades");
  lines.push("");
  if (osvUpgrades.length === 0) {
    lines.push("None.");
  } else {
    for (const o of osvUpgrades) {
      const ver = o.version ? `@${escapeMdText(o.version)}` : "";
      const advList = Array.isArray(o.advisories) ? o.advisories : [];
      const adv = advList.length ? ` (${advList.map(escapeMdText).join(", ")})` : "";
      const fix = o.fixedVersion ? ` — fix >= ${escapeMdText(o.fixedVersion)}` : "";
      const handoff = o.handoffTo ? ` → hand off to ${escapeMdText(o.handoffTo)}` : "";
      const sum = o.summary ? `: ${escapeMdText(o.summary)}` : "";
      lines.push(`- **${escapeMdText(o.repo)}** — \`${escapeMdText(o.packageName)}${ver}\`${adv}${fix}${handoff}${sum}`);
    }
  }
  lines.push("");

  // 5. Ledger re-checks & Previously decided
  lines.push("## Ledger re-checks");
  lines.push("");
  if (ledgerRechecks.length === 0) {
    lines.push("None.");
  } else {
    for (const l of ledgerRechecks) {
      const ver = l.sourceVersion ? `@${escapeMdText(l.sourceVersion)}` : "";
      const advList = Array.isArray(l.advisories) ? l.advisories : [];
      const adv = advList.length ? ` [${advList.map(escapeMdText).join(", ")}]` : "";
      lines.push(`- **${escapeMdText(l.repo)}** — \`${escapeMdText(l.packageName)}${ver}\`${adv}: ${escapeMdText(l.note)}`);
    }
  }
  lines.push("");

  if (previouslyDecided.length > 0) {
    lines.push("## Previously decided");
    lines.push("");
    for (const p of previouslyDecided) {
      const when = p.decidedAt ? ` (${escapeMdText(p.decidedAt)})` : "";
      lines.push(
        `- **${escapeMdText(p.repo)}** — \`${escapeMdText(p.packageName)}\`: ${escapeMdText(p.verdict)}${when} — ${escapeMdText(p.note ?? (p.revisitTriggered ? "revisit trigger met" : "revisit trigger not met"))}`,
      );
    }
    lines.push("");
  }

  // 6. Leftover Processes & Run Warnings
  const leftovers = leftoverProcessLines(meta);
  const busyRepos = discovery?.skippedBusy ?? [];
  if (leftovers.length > 0 || busyRepos.length > 0) {
    lines.push("## Leftover Processes & Run Health");
    lines.push("");
    for (const line of leftovers) lines.push(`- ${redactSecrets(line)}`);
    for (const b of busyRepos) {
      lines.push(`- Skipped busy repo **${escapeMdText(b.repo)}**: ${escapeMdText(b.reason)}`);
    }
    lines.push("");
  }

  // 7. Kept Dependencies
  if (keptDeps.length > 0) {
    lines.push("## Kept");
    lines.push("");
    for (const k of keptDeps) {
      lines.push(
        `- **${escapeMdText(k.repo)}** — \`${escapeMdText(k.packageName)}\` (\`${escapeMdText(k.verdict)}\`): ${escapeMdText(k.reason)}`,
      );
    }
    lines.push("");
  }

  // 8. Suggested Guardrails
  if (guardrails.length > 0) {
    lines.push("## Suggested guardrails (not applied)");
    lines.push("");
    for (const g of guardrails) {
      lines.push(`- **${escapeMdText(g.repo)}**: ${escapeMdText(g.guardrail)}`);
    }
    lines.push("");
  }

  // 9. Usage Breakdown
  lines.push(...renderUsageMarkdown(meta, entries));

  return `${lines.join("\n").trimEnd()}\n`;
}

// ── Static Offline HTML Report ───────────────────────────────────────────────

export interface StaticRunData {
  kind: "prune-run-report";
  version: 1;
  generatedAt: string;
  detail: {
    runId: string;
    meta: RunMeta | null;
    active: boolean;
    counts: PruneScoreboardCounts;
    discovery: DiscoverResult | null;
    repos: Array<{
      repoId: string;
      state: RepoStateRecord;
      hasInventory: boolean;
      embeddedInventory?: string;
    }>;
    shortlist: FleetShortlistItem[];
    crossRepoOpportunities: CrossRepoOpportunity[];
    osvUpgrades: FleetOsvAlert[];
    ledgerRechecks: FleetLedgerRecheck[];
    previouslyDecided: Array<PreviouslyDecidedItem & { repo: string }>;
    keptDeps: Array<KeptDependencyItem & { repo: string }>;
    suggestedGuardrails: Array<{ repo: string; guardrail: string }>;
    candidates: Array<{
      candId: string;
      state: CandidateStateRecord;
      verifier: VerifierRecord | null;
      view: CandidateViewExtras;
      artifacts: Record<
        "usedSurface" | "verifierMd" | "verifierJson" | "workerLog" | "verifierLog",
        boolean
      >;
      proofs: Array<{
        file: string;
        url: string;
        mime: string;
        isImage: boolean;
        sizeBytes: number;
        text?: string;
      }>;
      embedded: Partial<
        Record<"usedSurface" | "verifierMd" | "workerLog" | "verifierLog", string>
      >;
    }>;
    view: RunViewExtras;
    recentEvents: RunEvent[];
  };
  events: RunEvent[];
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
  return events.length > MAX_EMBEDDED_EVENTS
    ? events.slice(events.length - MAX_EMBEDDED_EVENTS)
    : events;
}

function sanitizeCandidateForEmbed(state: CandidateStateRecord): CandidateStateRecord {
  const copy: CandidateStateRecord = redactObjectSecrets({
    ...state,
    ...(state.proofPaths
      ? { proofPaths: state.proofPaths.filter((p) => embeddableProofPath(p) !== null) }
      : {}),
  });
  const prUrl = safeHttpUrl(state.prUrl);
  if (prUrl) copy.prUrl = prUrl;
  else delete copy.prUrl;
  return copy;
}

function sanitizeMetaForEmbed(meta: RunMeta | null): RunMeta | null {
  if (!meta) return null;
  const copy: RunMeta = redactObjectSecrets(meta);
  if (copy.agents) {
    const cleanAgents: RunMeta["agents"] = {};
    for (const [role, rec] of Object.entries(copy.agents)) {
      if (!rec) continue;
      if (rec.host) {
        const { sessionFile: _strip, ...restHost } = rec.host;
        cleanAgents[role as keyof typeof cleanAgents] = { ...rec, host: restHost };
      } else {
        cleanAgents[role as keyof typeof cleanAgents] = rec;
      }
    }
    copy.agents = cleanAgents;
  }
  return copy;
}

export function buildStaticRunData(
  runDir: string,
  meta: RunMeta | null,
  discovery: DiscoverResult | null,
  repoStates: RepoStateRecord[],
  entries: ReportCandidateEntry[],
  counts: PruneScoreboardCounts,
  now: Date = new Date(),
): StaticRunData {
  const candStates = entries.map((e) => e.state);
  const { shortlist, crossRepoOpportunities } = buildFleetShortlist(repoStates, candStates);
  const shortlistByKey = new Map<string, AuditCandidateSummary>();
  for (const item of shortlist) shortlistByKey.set(item.candId, item);
  const events = redactObjectSecrets(readEventsLenient(runDir));
  const safeMeta = sanitizeMetaForEmbed(meta);

  return {
    kind: "prune-run-report",
    version: 1,
    generatedAt: now.toISOString(),
    detail: {
      runId: meta?.runId ?? basename(runDir),
      meta: safeMeta,
      active: Boolean(meta && !meta.finishedAt),
      counts,
      discovery: discovery ? redactObjectSecrets(discovery) : null,
      repos: repoStates.map((state) => {
        const rDir = repoDirPath(runDir, state.repo);
        const embeddedInventory = readTextCappedRedacted(
          rDir,
          join(rDir, "inventory.md"),
          MAX_EMBEDDED_TEXT_BYTES,
        );
        return {
          repoId: repoKey(state.repo),
          state: redactObjectSecrets(state),
          hasInventory: embeddedInventory !== undefined,
          ...(embeddedInventory !== undefined ? { embeddedInventory } : {}),
        };
      }),
      shortlist: redactObjectSecrets(
        shortlist.map((item) => {
          const safeUrl = safeHttpUrl(item.prUrl);
          return {
            ...item,
            ...(safeUrl ? { prUrl: safeUrl } : { prUrl: undefined }),
          };
        }),
      ),
      crossRepoOpportunities: redactObjectSecrets(crossRepoOpportunities),
      osvUpgrades: redactObjectSecrets(collectOsvUpgrades(repoStates)),
      ledgerRechecks: redactObjectSecrets(collectLedgerRechecks(repoStates)),
      previouslyDecided: redactObjectSecrets(collectPreviouslyDecided(repoStates)),
      keptDeps: redactObjectSecrets(collectKeptDeps(repoStates)),
      suggestedGuardrails: redactObjectSecrets(collectSuggestedGuardrails(repoStates)),
      candidates: entries.map((e) => {
        const read = (name: string, max: number, tail = false) =>
          readTextCappedRedacted(e.candDir, join(e.candDir, name), max, tail);
        const embedded: StaticRunData["detail"]["candidates"][number]["embedded"] = {};
        const usedSurface = read("used-surface.md", MAX_EMBEDDED_TEXT_BYTES);
        if (usedSurface !== undefined) embedded.usedSurface = usedSurface;
        const verifierMd = read("verifier.md", MAX_EMBEDDED_TEXT_BYTES);
        if (verifierMd !== undefined) embedded.verifierMd = verifierMd;
        const workerLog = read("worker.log", MAX_EMBEDDED_LOG_BYTES, true);
        if (workerLog !== undefined) embedded.workerLog = workerLog;
        const verifierLog = read("verifier.log", MAX_EMBEDDED_LOG_BYTES, true);
        if (verifierLog !== undefined) embedded.verifierLog = verifierLog;

        const proofs: StaticRunData["detail"]["candidates"][number]["proofs"] = [];
        for (const p of e.proofItems) {
          if (p.missing) continue;
          const href = embeddableProofPath(p.relPath);
          if (!href && !p.dataUri) continue;
          const ext = extname(p.absPath).toLowerCase();
          const contained = containedFile(e.candDir, p.absPath);
          const sizeBytes = contained ? statSync(contained).size : 0;
          const textMime = TEXT_PROOF_MIME[ext];
          const text = textMime
            ? readTextCappedRedacted(e.candDir, p.absPath, MAX_EMBEDDED_PROOF_TEXT_BYTES)
            : undefined;
          proofs.push({
            file: p.label,
            url: p.dataUri ?? href ?? "",
            mime: p.mime ?? textMime ?? "application/octet-stream",
            isImage: Boolean(p.dataUri),
            sizeBytes,
            ...(text !== undefined ? { text } : {}),
          });
        }

        const safeCandState = sanitizeCandidateForEmbed(e.state);
        const safeVerifier = e.verifier ? redactObjectSecrets(e.verifier) : null;
        return {
          candId: e.candId,
          state: safeCandState,
          verifier: safeVerifier,
          view: buildCandidateViewExtras(
            safeMeta,
            safeCandState,
            safeVerifier,
            shortlistByKey.get(e.candId),
          ),
          artifacts: {
            usedSurface: usedSurface !== undefined,
            verifierMd: verifierMd !== undefined,
            verifierJson: containedFile(e.candDir, join(e.candDir, "verifier.json")) !== null,
            workerLog: workerLog !== undefined,
            verifierLog: verifierLog !== undefined,
          },
          proofs,
          embedded,
        };
      }),
      view: redactObjectSecrets(buildRunViewExtras(safeMeta, discovery, repoStates, candStates)),
      recentEvents: events.slice(-300),
    },
    events,
  };
}

/**
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 so embedded JSON inside
 * `<script type="application/json">` can never break out or inject HTML/XSS.
 */
export function serializeForScriptTag(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function readEmbeddedReportData(html: string): StaticRunData | null {
  const m = html.match(
    /<script type="application\/json" id="prune-run-data">([\s\S]*?)<\/script>/,
  );
  if (!m) return null;
  try {
    return JSON.parse(m[1]) as StaticRunData;
  } catch {
    return null;
  }
}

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
    `<script type="application/json" id="prune-run-data">${serializeForScriptTag(data)}</script>`,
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
  let meta: RunMeta;
  if (options.finalize) {
    // Release leases, stamp finishedAt, and freeze usage BEFORE reading any artifacts.
    ({ meta } = finalizeRunState(options.runDir, { now }));
  } else {
    const existing = readRunMeta(options.runDir);
    if (!existing) {
      throw new Error(`No run.json found in run directory ${options.runDir}`);
    }
    meta = existing;
  }

  const discovery = readDiscoveryResult(options.runDir);
  const repoStates = listRepoStates(options.runDir);
  const entries = collectCandidateEntries(options.runDir);

  if (!options.finalize && !(meta.finishedAt && meta.usage)) {
    try {
      meta = {
        ...meta,
        usage: computeRunUsage(meta, entries.map((e) => e.state), now),
      };
    } catch {
      // Usage stats are best-effort.
    }
  }

  const counts = computePruneScoreboardCounts(
    meta,
    discovery,
    repoStates,
    entries.map((e) => e.state),
    now,
  );
  const scoreboard = formatScoreboardLine(counts);

  const mdPath = options.outMd ?? join(options.runDir, "report.md");
  const htmlPath = options.outHtml ?? join(options.runDir, "report.html");

  const md = renderReportMarkdown(meta, discovery, repoStates, entries, counts, scoreboard);
  const staticData = buildStaticRunData(
    options.runDir,
    meta,
    discovery,
    repoStates,
    entries,
    counts,
    now,
  );
  const html = renderReportHtml(staticData);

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
    valueFlags: ["run-dir", "out-md", "out-html", "cache-root"],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts report --run-dir <path> [--out-md <path>] [--out-html <path>] [--finalize] [--cache-root <dir>]",
        "",
        "Renders an inverted-pyramid executive report.md and a self-contained offline report.html",
        "with embedded proof thumbnails and secret-redacted log/artifact previews. With --finalize,",
        "also sweeps leftover worktree processes, releases per-repo leases, and freezes finishedAt/usage.",
      ].join("\n"),
    );
    return;
  }

  const runDir = getStringFlag(flags, "run-dir");
  if (!runDir) {
    throw new UsageError("report requires --run-dir <path>");
  }

  const finalize = getBoolFlag(flags, "finalize") ?? false;
  let worktreeProcesses: { stoppedCount: number; survivedCount: number } | undefined;
  if (finalize) {
    worktreeProcesses = await sweepRunWorktrees(runDir, {
      cacheRoot: getStringFlag(flags, "cache-root"),
    });
  }

  const result = generateReport({
    runDir,
    outMd: getStringFlag(flags, "out-md"),
    outHtml: getStringFlag(flags, "out-html"),
    finalize,
  });

  console.log(
    JSON.stringify(
      worktreeProcesses ? { ...result, worktreeProcesses } : result,
      null,
      2,
    ),
  );
}

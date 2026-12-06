import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getBoolFlag, getStringFlag, parseArgs, UsageError } from "../lib/args.ts";
import { finalizeRunState, sweepRunResources } from "../lib/finalize.ts";
import {
  INLINE_WORKER,
  ORCHESTRATOR_NOT_MEASURED,
  baseRedDuringRun,
  buildPrViewExtras,
  buildRunViewExtras,
  computeRunUsage,
  costNote,
  dryRunWouldOutcome,
  extractAssessmentHighlights,
  formatDuration,
  formatRunAgents,
  formatRunUsageSummary,
  formatStatsLine,
  formatTokenCount,
  hasPrUsage,
  indexDiscoveredPrs,
  isPlannedEntry,
  leftoverProcessLines,
  listProofFiles,
  planTrackLabel,
  prSandboxes,
  sandboxRecords,
  unrecognizedBodyWarning,
  usageRows,
  verifierBadge,
  verifierConcerns,
  workedInline,
  workerUsage,
  type PrViewExtras,
  type RunViewExtras,
} from "../lib/run-view.ts";
import { formatSandboxSummary, formatSandboxUsage, sandboxUsage } from "../lib/sandbox.ts";
import { formatSkillBuild } from "../lib/skill-build.ts";
import {
  listPrStates,
  prDirPath,
  readDiscoveryResult,
  readRunMeta,
  readVerifierRecord,
} from "../lib/state.ts";
import type {
  AgentUsageRecord,
  DiscoverResult,
  PrStateRecord,
  RunEvent,
  RunMeta,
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

function verifierCellMd(entry: ReportPrEntry): string {
  return escapeMdCell([verifierBadge(entry), ...verifierConcerns(entry).map((c) => `⚠ ${c}`)].join(" · "));
}

/** Per-PR remote sandbox machine time (`execution.backend: boat`). */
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
  let meta: RunMeta;
  if (options.finalize) {
    // Mark finished, release repo leases, and freeze usage BEFORE reading
    // discovery.json or per-PR artifacts so a corrupt input never strands leases.
    meta = finalizeRunState(options.runDir, { now });
  } else {
    const existing = readRunMeta(options.runDir);
    if (!existing) {
      throw new Error(`No run.json found in run directory ${options.runDir}`);
    }
    meta = existing;
  }

  const discovery = readDiscoveryResult(options.runDir);
  const entries = collectPrEntries(options.runDir);
  if (!options.finalize && !(meta.finishedAt && meta.usage)) {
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
  let sandboxes: Awaited<ReturnType<typeof sweepRunResources>>["sandboxes"];
  if (finalize) {
    ({ sandboxes } = await sweepRunResources(runDir, {
      cacheRoot: getStringFlag(flags, "cache-root"),
    }));
  }

  const result = generateReport({
    runDir,
    outMd: getStringFlag(flags, "out-md"),
    outHtml: getStringFlag(flags, "out-html"),
    finalize,
  });

  console.log(JSON.stringify(sandboxes ? { ...result, sandboxes } : result, null, 2));
}

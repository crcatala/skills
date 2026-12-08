/**
 * Zero-dependency ANSI terminal UI renderer for `cli.ts monitor`.
 */
import { formatRunAgents } from "../run-view.ts";
import {
  ACTIVE_REPO_AUDIT_PHASES,
  type CandidatePhase,
  type PruneVerdict,
  type RepoAuditPhase,
} from "../types.ts";
import {
  buildRunDetail,
  formatElapsed,
  formatRelativeTime,
  resolveTargetRun,
  RunWatcher,
  type RunDetailPayload,
} from "./data.ts";

/**
 * Strips ANSI escape sequences and C0/C1 control characters from untrusted text
 * before rendering into a terminal.
 */
export function stripTerminalControlChars(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .trim();
}

function truncateCell(text: string, width: number): string {
  const clean = stripTerminalControlChars(text);
  if (width <= 1) return clean.slice(0, Math.max(0, width));
  if (clean.length <= width) return clean.padEnd(width, " ");
  return `${clean.slice(0, width - 1)}…`;
}

function style(ansi: boolean, code: string, text: string): string {
  return ansi ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function colorizePhase(ansi: boolean, phase: CandidatePhase, padded: string): string {
  switch (phase) {
    case "draft-pr-opened":
    case "dry-run-verified":
    case "verified":
      return style(ansi, "32", padded);
    case "not-pursued":
    case "unverified":
      return style(ansi, "33;1", padded);
    case "failed":
      return style(ansi, "31;1", padded);
    case "shortlisted":
    case "queued":
      return style(ansi, "2", padded);
    default:
      return style(ansi, "34;1", padded);
  }
}

function colorizeVerdict(ansi: boolean, verdict: PruneVerdict | undefined, padded: string): string {
  switch (verdict) {
    case "remove":
    case "replace-native":
      return style(ansi, "32;1", padded);
    case "trim":
    case "regroup":
    case "swap":
      return style(ansi, "36", padded);
    case "inline":
    case "vendor":
      return style(ansi, "33", padded);
    default:
      return style(ansi, "2", padded);
  }
}

const AUDIT_STEP_LABEL: Partial<Record<RepoAuditPhase, string>> = {
  auditing: "preparing",
  inventorying: "inventory",
  triaging: "triage",
  researching: "research",
  scanning: "OSV scan",
};

function formatEventTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

export function renderTuiFrame(
  detail: RunDetailPayload | null,
  options: {
    ansi?: boolean;
    columns?: number;
    now?: Date;
    stateRoot?: string;
  } = {},
): string {
  const ansi = options.ansi ?? false;
  const cols = Math.max(80, options.columns ?? 120);
  const now = options.now ?? new Date();
  const divider = style(ansi, "2", "─".repeat(cols));

  if (!detail) {
    return [
      style(ansi, "1", "Prune Dependencies — Live Monitor"),
      divider,
      `No runs found${options.stateRoot ? ` in ${options.stateRoot}` : ""}.`,
      "Start a run with `node scripts/cli.ts init-run` or preview with `--demo`.",
      "",
    ].join("\n");
  }

  const mode = detail.meta?.mode ?? "unknown";
  const statusLabel = detail.active
    ? style(ansi, "32;1", "LIVE")
    : style(ansi, "2", "FINISHED");
  const elapsed = formatElapsed(detail.meta?.startedAt, detail.meta?.finishedAt, now);
  const c = detail.counts;

  const headerLine = `${style(ansi, "1", `Prune Monitor · ${stripTerminalControlChars(detail.runId)}`)}  [${stripTerminalControlChars(mode)}]  ${statusLabel}  Elapsed: ${elapsed}`;
  const scoreboardLine = [
    `Repos: ${c.reposAudited}/${c.reposTotal} audited${detail.meta?.fromAuditRunId ? " (carried over)" : ""}${c.reposBusy ? ` (${c.reposBusy} busy)` : ""}`,
    `Shortlist: ${c.shortlistTotal}${c.crossRepoDuplicates ? ` (${c.crossRepoDuplicates} cross-repo)` : ""}`,
    `Draft PRs: ${c.draftPrsOpened}`,
    ...(c.ledgerPrsOpened ? [`Ledger PR: ${c.ledgerPrsOpened}`] : []),
    ...(c.dryRunVerified ? [`Dry-Run: ${c.dryRunVerified}`] : []),
    `Not Pursued: ${c.notPursued}`,
    ...(c.unverified ? [`Unverified: ${c.unverified}`] : []),
    `Failed: ${c.failed}`,
    `In Progress: ${c.inProgress}`,
    ...(c.osvUpgradeAlerts ? [`OSV Upgrades: ${c.osvUpgradeAlerts}`] : []),
    ...(c.ledgerRecheckHits ? [`Ledger Hits: ${c.ledgerRecheckHits}`] : []),
  ].join(" · ");

  let agentsText: string | null = null;
  try {
    agentsText = formatRunAgents(detail.meta);
  } catch {
    // Ignore malformed metadata.
  }
  const agentsLine = agentsText
    ? style(ansi, "2", truncateCell(`Agents: ${agentsText}`, cols).trimEnd())
    : undefined;

  const lines: string[] = [
    headerLine,
    scoreboardLine,
    ...(agentsLine ? [agentsLine] : []),
    divider,
  ];

  // Repos whose audit is underway, with the audit step each one is on.
  const auditing = detail.repos.filter((r) => ACTIVE_REPO_AUDIT_PHASES.has(r.state.phase));
  if (auditing.length > 0) {
    lines.push(style(ansi, "1", "Auditing"));
    for (const r of auditing) {
      const s = r.state;
      const progress =
        s.phase === "researching" && s.researchProgress
          ? ` ${s.researchProgress.done}/${s.researchProgress.total}`
          : "";
      const shortlisted = s.shortlist?.length ? ` · ${s.shortlist.length} shortlisted so far` : "";
      lines.push(
        truncateCell(
          `  ${s.repo}  ${AUDIT_STEP_LABEL[s.phase] ?? s.phase}${progress}${shortlisted} · ${formatRelativeTime(s.updatedAt, now)}`,
          cols,
        ).trimEnd(),
      );
    }
    lines.push(divider);
  }

  // Phase B Candidates table (or Shortlist table if audit-only / no Phase B candidates)
  const phaseBCandidates = detail.candidates.filter((e) => e.state.phase !== "shortlisted");
  if (phaseBCandidates.length > 0) {
    const wRepo = 18;
    const wPkg = 18;
    const wVerdict = 14;
    const wPhase = 16;
    const wVerifier = 14;
    const wUpdated = 8;
    const fixed = wRepo + wPkg + wVerdict + wPhase + wVerifier + wUpdated + 6 * 2;
    const wNote = Math.max(14, cols - fixed);

    const tableHeader = [
      truncateCell("Repo", wRepo),
      truncateCell("Candidate", wPkg),
      truncateCell("Verdict", wVerdict),
      truncateCell("Phase", wPhase),
      truncateCell("Verifier", wVerifier),
      truncateCell("Updated", wUpdated),
      truncateCell("Metric Delta / Status", wNote),
    ].join("  ");
    lines.push(style(ansi, "1", "Phase B Execution"));
    lines.push(style(ansi, "1", tableHeader));
    lines.push(divider);

    for (const entry of phaseBCandidates) {
      const s = entry.state;
      const pkg = s.packageName ?? s.slug;
      const vBadge = entry.verifier
        ? `${entry.verifier.verdict} r${entry.verifier.round}`
        : s.phase === "unverified"
          ? "UNVERIFIED"
          : "—";
      const note =
        s.metricDelta ??
        s.message ??
        s.reason ??
        (s.prNumber ? `Draft PR #${s.prNumber}` : "—");
      lines.push(
        [
          truncateCell(s.repo, wRepo),
          truncateCell(pkg, wPkg),
          colorizeVerdict(ansi, s.verdict, truncateCell(s.verdict ?? "—", wVerdict)),
          colorizePhase(ansi, s.phase, truncateCell(s.phase, wPhase)),
          truncateCell(vBadge, wVerifier),
          truncateCell(formatRelativeTime(s.updatedAt, now), wUpdated),
          truncateCell(note, wNote),
        ].join("  "),
      );
    }
  } else if (detail.shortlist.length > 0) {
    const wRepo = 18;
    const wPkg = 18;
    const wVerdict = 14;
    const wRubric = 18;
    const wExcl = 7;
    const wRt = 7;
    const fixed = wRepo + wPkg + wVerdict + wRubric + wExcl + wRt + 6 * 2;
    const wWhy = Math.max(14, cols - fixed);

    lines.push(style(ansi, "1", "Recommended Shortlist"));
    lines.push(
      style(
        ansi,
        "1",
        [
          truncateCell("Repo", wRepo),
          truncateCell("Package", wPkg),
          truncateCell("Verdict", wVerdict),
          truncateCell("Payoff/Eff/Risk", wRubric),
          truncateCell("Excl", wExcl),
          truncateCell("Rt Δ", wRt),
          truncateCell("Why", wWhy),
        ].join("  "),
      ),
    );
    lines.push(divider);
    for (const item of detail.shortlist.slice(0, 15)) {
      const rtStr =
        item.runtimeClosureDelta === undefined
          ? "—"
          : item.runtimeClosureDelta > 0
            ? `+${item.runtimeClosureDelta}`
            : String(item.runtimeClosureDelta);
      lines.push(
        [
          truncateCell(item.repo, wRepo),
          truncateCell(item.packageName, wPkg),
          colorizeVerdict(ansi, item.verdict, truncateCell(item.verdict, wVerdict)),
          truncateCell(`${item.payoff}/${item.effort}/${item.risk}`, wRubric),
          truncateCell(
            item.exclusivePackages !== undefined ? `-${item.exclusivePackages}` : "—",
            wExcl,
          ),
          truncateCell(rtStr, wRt),
          truncateCell(item.reason, wWhy),
        ].join("  "),
      );
    }
  } else {
    lines.push(style(ansi, "2", "(No audited shortlist items or Phase B candidates yet)"));
  }

  if (detail.crossRepoOpportunities.length > 0) {
    lines.push(divider);
    const dups = detail.crossRepoOpportunities
      .slice(0, 4)
      .map((d) => `${d.packageName} (${d.repos.length} repos: ${d.repos.join(", ")})`)
      .join(" · ");
    lines.push(truncateCell(`Cross-Repo Opportunities: ${dups}`, cols));
  }

  lines.push(divider);
  lines.push(style(ansi, "1", "Recent Events"));
  const recent = detail.recentEvents.slice(-5);
  if (recent.length === 0) {
    lines.push(style(ansi, "2", "(No events yet)"));
  } else {
    for (const ev of recent) {
      const target =
        ev.repo && ev.slug ? `${ev.repo}:${ev.slug}` : ev.repo ?? detail.runId;
      const detailText = ev.message ?? ev.phase ?? ev.type;
      const line = `[${formatEventTime(ev.ts)}] ${stripTerminalControlChars(target)} (${stripTerminalControlChars(ev.type)}): ${stripTerminalControlChars(detailText)}`;
      lines.push(truncateCell(line, cols));
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function runMonitorTui(options: {
  stateRoot: string;
  runId?: string;
  runDir?: string;
  once: boolean;
  ansi: boolean;
  refreshMs: number;
  onStartLive?: () => void;
}): Promise<void> {
  const target = resolveTargetRun({
    stateRoot: options.stateRoot,
    runId: options.runId,
    runDir: options.runDir,
  });

  if (options.once) {
    const detail = target ? buildRunDetail(target.runDir, target.runId) : null;
    process.stdout.write(
      renderTuiFrame(detail, {
        ansi: options.ansi,
        columns: process.stdout.columns ?? 120,
        stateRoot: options.stateRoot,
      }),
    );
    return;
  }

  options.onStartLive?.();

  let currentTarget = target;
  let watcher: RunWatcher | null = null;
  let latestDetail: RunDetailPayload | null = currentTarget
    ? buildRunDetail(currentTarget.runDir, currentTarget.runId)
    : null;

  const paint = () => {
    const frame = renderTuiFrame(latestDetail, {
      ansi: options.ansi,
      columns: process.stdout.columns ?? 120,
      stateRoot: options.stateRoot,
    });
    process.stdout.write(`\x1b[2J\x1b[H${frame}`);
  };

  const attachToTarget = (t: { runDir: string; runId: string }) => {
    watcher?.close();
    watcher = new RunWatcher({
      runDir: t.runDir,
      runId: t.runId,
      pollIntervalMs: options.refreshMs,
      onEvent: () => {
        latestDetail = buildRunDetail(t.runDir, t.runId);
        paint();
      },
      onSnapshot: (snap) => {
        latestDetail = snap;
        paint();
      },
    });
    const started = watcher.start();
    latestDetail = started.snapshot;
    paint();
  };

  process.stdout.write("\x1b[?25l");
  if (currentTarget) {
    attachToTarget(currentTarget);
  } else {
    paint();
  }

  const tick = setInterval(() => {
    if (!currentTarget) {
      const discovered = resolveTargetRun({
        stateRoot: options.stateRoot,
        runId: options.runId,
        runDir: options.runDir,
      });
      if (discovered) {
        currentTarget = discovered;
        attachToTarget(discovered);
        return;
      }
    }
    paint();
  }, 1000);

  const onResize = () => paint();
  process.stdout.on("resize", onResize);

  await new Promise<void>((resolve) => {
    const cleanup = () => {
      clearInterval(tick);
      process.stdout.off("resize", onResize);
      watcher?.close();
      process.stdout.write("\x1b[?25h\n");
      resolve();
    };
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  });
}

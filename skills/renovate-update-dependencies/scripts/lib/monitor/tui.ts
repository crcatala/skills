/**
 * Standalone ANSI terminal UI renderer for `cli.ts monitor`.
 */
import { formatAgentLabel } from "../harnesses.ts";
import { formatRunAgents } from "../run-view.ts";
import type { PrPhase, PrPriority, PrStateRecord } from "../types.ts";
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
 * (PR titles, messages, repo names) before rendering into a terminal.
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

export function priorityBadge(priority?: PrPriority): string {
  switch (priority) {
    case "osv":
      return "OSV";
    case "stuck-automerge":
      return "STUCK";
    case "runtime":
      return "RUNTIME";
    case "major":
      return "Major";
    case "minor-0x":
      return "0.x";
    case "grouped":
      return "Group";
    default:
      return "Other";
  }
}

function style(ansi: boolean, code: string, text: string): string {
  return ansi ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function colorizePhase(ansi: boolean, phase: PrPhase, padded: string): string {
  switch (phase) {
    case "merged-clean":
    case "migrated-merged":
    case "dry-run-verified":
      return style(ansi, "32", padded);
    case "ready-for-human-merge":
      return style(ansi, "36", padded);
    case "held":
      return style(ansi, "33;1", padded);
    case "failed":
      return style(ansi, "31;1", padded);
    case "skipped":
      return style(ansi, "2", padded);
    default:
      return style(ansi, "34;1", padded);
  }
}

function colorizePriority(ansi: boolean, priority: PrPriority | undefined, padded: string): string {
  switch (priority) {
    case "osv":
      return style(ansi, "31;1", padded);
    case "stuck-automerge":
    case "runtime":
      return style(ansi, "35;1", padded);
    case "major":
    case "minor-0x":
      return style(ansi, "33", padded);
    default:
      return style(ansi, "2", padded);
  }
}

function formatHarnessCell(state: PrStateRecord): string {
  if (state.phase === "verifying" && (state.verifierHarness || state.verifierModel)) {
    return formatAgentLabel({
      harness: state.verifierHarness,
      model: state.verifierModel,
      effort: state.verifierEffort,
    });
  }
  if (state.harness || state.model) {
    return formatAgentLabel({
      harness: state.harness,
      model: state.model,
      effort: state.effort,
    });
  }
  return "—";
}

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
      style(ansi, "1", "Renovate Update Dependencies — Live Monitor"),
      divider,
      `No runs found${options.stateRoot ? ` in ${options.stateRoot}` : ""}.`,
      "Start a run with `node scripts/cli.ts init-run` or pass `--run <id>`.",
      "",
    ].join("\n");
  }

  const mode = detail.meta?.mode ?? "unknown";
  const statusLabel = detail.active
    ? style(ansi, "32;1", "LIVE")
    : style(ansi, "2", "FINISHED");
  const elapsed = formatElapsed(detail.meta?.startedAt, detail.meta?.finishedAt, now);
  const c = detail.counts;

  const headerLine = `${style(ansi, "1", `Renovate Monitor · ${stripTerminalControlChars(detail.runId)}`)}  [${stripTerminalControlChars(mode)}]  ${statusLabel}  Elapsed: ${elapsed}`;
  const scoreboardLine = [
    `Merged: ${c.mergedTotal} (${c.mergedClean} clean, ${c.migratedMerged} migrated)`,
    `Dry-Run Verified: ${c.dryRunVerified}`,
    `Ready for Human Merge: ${c.readyForHumanMerge}`,
    `Held: ${c.held}`,
    `Skipped: ${c.skipped}`,
    `Failed: ${c.failed}`,
    `In Progress: ${c.inProgress}`,
  ].join(" · ");

  // Adaptive column widths
  const wPr = 20;
  const wPri = 7;
  const wPhase = 21;
  const wHarness = 14;
  const wCi = 7;
  const wUpdated = 8;
  const fixedTotal = wPr + wPri + wPhase + wHarness + wCi + wUpdated + 7 * 2; // 2 spaces between 8 columns
  const remaining = Math.max(24, cols - fixedTotal);
  const wTitle = Math.max(14, Math.floor(remaining * 0.48));
  const wHeartbeat = Math.max(10, remaining - wTitle);

  const tableHeader = [
    truncateCell("Repo / PR", wPr),
    truncateCell("Title / Dependency", wTitle),
    truncateCell("Priority", wPri),
    truncateCell("Phase", wPhase),
    truncateCell("Harness/Model", wHarness),
    truncateCell("CI", wCi),
    truncateCell("Updated", wUpdated),
    truncateCell("Latest Heartbeat", wHeartbeat),
  ].join("  ");

  // Names the host agent, version, model and effort behind native roles; the
  // per-PR Harness/Model column is too narrow for them.
  let agentsText: string | null = null;
  try {
    agentsText = formatRunAgents(detail.meta);
  } catch {
    // A malformed run.json must not break the live view.
  }
  const agentsLine = agentsText
    ? style(ansi, "2", truncateCell(`Agents: ${agentsText}`, cols).trimEnd())
    : undefined;

  const lines: string[] = [
    headerLine,
    scoreboardLine,
    ...(agentsLine ? [agentsLine] : []),
    divider,
    style(ansi, "1", tableHeader),
    divider,
  ];

  if (detail.prs.length === 0) {
    lines.push(style(ansi, "2", "(No PRs discovered yet)"));
  } else {
    for (const entry of detail.prs) {
      const s = entry.state;
      const prLabel = `${s.repo}#${s.prNumber}`;
      const titleText = s.title ?? "(untitled PR)";
      const priText = truncateCell(priorityBadge(s.priority), wPri);
      const phaseText = truncateCell(s.phase, wPhase);
      const harnessText = truncateCell(formatHarnessCell(s), wHarness);
      const ciText = truncateCell(s.ciState ?? "—", wCi);
      const updatedText = truncateCell(formatRelativeTime(s.updatedAt, now), wUpdated);
      const heartbeat =
        s.holdReason ??
        s.message ??
        (s.skipReason ? `skipped:${s.skipReason}` : s.refactorSummary ?? "—");

      lines.push(
        [
          truncateCell(prLabel, wPr),
          truncateCell(titleText, wTitle),
          colorizePriority(ansi, s.priority, priText),
          colorizePhase(ansi, s.phase, phaseText),
          harnessText,
          ciText,
          updatedText,
          truncateCell(heartbeat, wHeartbeat),
        ].join("  "),
      );
    }
  }

  lines.push(divider);
  lines.push(style(ansi, "1", "Recent Events"));
  const recent = detail.recentEvents.slice(-5);
  if (recent.length === 0) {
    lines.push(style(ansi, "2", "(No events yet)"));
  } else {
    for (const ev of recent) {
      const target =
        ev.repo && ev.prNumber !== undefined
          ? `${ev.repo}#${ev.prNumber}`
          : ev.runId ?? "run";
      const detailText = ev.message ?? ev.details?.join("; ") ?? ev.phase ?? ev.type;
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

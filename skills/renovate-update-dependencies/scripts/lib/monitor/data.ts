/**
 * Read-only run/PR/event projection, path containment, and `RunWatcher` shared
 * by the ANSI TUI (`tui.ts`) and localhost HTTP+SSE dashboard (`web.ts`).
 */
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { extname, isAbsolute, join, relative } from "node:path";
import { UsageError } from "../args.ts";
import {
  buildPrViewExtras,
  buildRunViewExtras,
  indexDiscoveredPrs,
  type PrViewExtras,
  type RunViewExtras,
} from "../run-view.ts";
import { prKey, runsDir } from "../state.ts";
import { TERMINAL_PR_PHASES } from "../types.ts";
import type {
  DiscoverResult,
  ExecutionMode,
  PrPhase,
  PrPriority,
  PrStateRecord,
  RunEvent,
  RunMeta,
  VerifierRecord,
} from "../types.ts";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_SEGMENT_LEN = 200;
const MAX_DIR_WATCHERS = 64;
const MAX_RECENT_EVENTS = 250;

export const MAX_LOG_BYTES = 2 * 1024 * 1024;
export const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
export const MAX_PROOF_BYTES = 16 * 1024 * 1024;

export const ALLOWED_ARTIFACTS = new Set([
  "research.md",
  "assessment.md",
  "verifier.md",
  "verifier.json",
]);

export const ALLOWED_LOG_KINDS = new Set(["worker", "verifier"]);

export const PROOF_MIME_BY_EXT: Record<
  string,
  { mime: string; isImage: boolean; isSvg?: boolean }
> = {
  ".png": { mime: "image/png", isImage: true },
  ".jpg": { mime: "image/jpeg", isImage: true },
  ".jpeg": { mime: "image/jpeg", isImage: true },
  ".webp": { mime: "image/webp", isImage: true },
  ".gif": { mime: "image/gif", isImage: true },
  ".svg": { mime: "image/svg+xml", isImage: true, isSvg: true },
  ".txt": { mime: "text/plain; charset=utf-8", isImage: false },
  ".log": { mime: "text/plain; charset=utf-8", isImage: false },
  ".md": { mime: "text/plain; charset=utf-8", isImage: false },
  ".json": { mime: "application/json; charset=utf-8", isImage: false },
};

const TERMINAL_PHASES = TERMINAL_PR_PHASES;

const PRIORITY_SORT_ORDER: Record<PrPriority, number> = {
  osv: 0,
  "stuck-automerge": 1,
  runtime: 2,
  major: 3,
  "minor-0x": 4,
  grouped: 5,
  other: 6,
};

export interface RunScoreboardCounts {
  total: number;
  mergedTotal: number;
  mergedClean: number;
  migratedMerged: number;
  dryRunVerified: number;
  readyForHumanMerge: number;
  held: number;
  skipped: number;
  failed: number;
  inProgress: number;
  elapsedLabel: string;
}

export interface RunSummaryItem {
  runId: string;
  mode: ExecutionMode | "unknown";
  startedAt?: string;
  finishedAt?: string;
  active: boolean;
  scope: { repos: string[]; owner?: string };
  counts: RunScoreboardCounts;
  hasReportMd: boolean;
  hasReportHtml: boolean;
}

export interface MonitorProofInfo {
  file: string;
  url: string;
  mime: string;
  isImage: boolean;
  sizeBytes: number;
}

export interface MonitorPrEntry {
  prId: string;
  state: PrStateRecord;
  verifier: VerifierRecord | null;
  /** Dependency, verifier concerns, usage lines (shared with report.html). */
  view: PrViewExtras;
  artifacts: {
    research: boolean;
    assessment: boolean;
    verifierMd: boolean;
    verifierJson: boolean;
    workerLog: boolean;
    verifierLog: boolean;
  };
  proofs: MonitorProofInfo[];
}

export interface RunDetailPayload {
  runId: string;
  meta: RunMeta | null;
  active: boolean;
  counts: RunScoreboardCounts;
  discovery: {
    generatedAt?: string;
    totals?: DiscoverResult["totals"];
    redBaseBranches: Array<{ repo: string; checks: string[] }>;
    scanErrors: Array<{ repo: string; error: string }>;
  } | null;
  /** Agents, usage table and discovery warnings (shared with report.html). */
  view: RunViewExtras;
  prs: MonitorPrEntry[];
  recentEvents: RunEvent[];
  hasReportMd: boolean;
  hasReportHtml: boolean;
}

export interface ContainedPathResult {
  ok: boolean;
  status: number;
  path?: string;
  error?: string;
}

export function isSafeSegment(value: string): boolean {
  if (!value || value.length > MAX_SEGMENT_LEN) return false;
  if (value === "." || value === "..") return false;
  if (
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    return false;
  }
  return SAFE_SEGMENT_RE.test(value);
}

/**
 * Resolves `join(containerDir, ...segments)` and verifies via `realpathSync`
 * that the canonical target stays strictly inside `realpathSync(containerDir)`.
 * Rejects symlink escapes with 403 and missing non-symlink targets with 404.
 */
export function resolveContainedPath(
  containerDir: string,
  segments: string[],
  expect: "file" | "dir",
): ContainedPathResult {
  for (const seg of segments) {
    if (!isSafeSegment(seg)) {
      return { ok: false, status: 400, error: `Invalid path segment: ${seg}` };
    }
  }

  let realContainer: string;
  try {
    realContainer = realpathSync(containerDir);
  } catch {
    return { ok: false, status: 404, error: "Container directory not found" };
  }

  const candidate = join(realContainer, ...segments);
  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(candidate);
  } catch {
    return { ok: false, status: 404, error: "Not found" };
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    // Broken symlink is treated as a forbidden escape rather than a plain 404.
    return lstat.isSymbolicLink()
      ? { ok: false, status: 403, error: "Symlink target is inaccessible" }
      : { ok: false, status: 404, error: "Not found" };
  }

  const rel = relative(realContainer, realTarget);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    return {
      ok: false,
      status: 403,
      error: "Resolved path escapes allowed directory",
    };
  }

  let targetStat: ReturnType<typeof statSync>;
  try {
    targetStat = statSync(realTarget);
  } catch {
    return { ok: false, status: 404, error: "Not found" };
  }

  if (expect === "file" && !targetStat.isFile()) {
    return { ok: false, status: 403, error: "Target is not a regular file" };
  }
  if (expect === "dir" && !targetStat.isDirectory()) {
    return { ok: false, status: 404, error: "Target is not a directory" };
  }

  return { ok: true, status: 200, path: realTarget };
}

export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/.test(trimmed);
}

export function formatElapsed(startedAt?: string, endedAt?: string, now: Date = new Date()): string {
  if (!startedAt) return "0s";
  const startMs = Date.parse(startedAt);
  const endMs = endedAt ? Date.parse(endedAt) : now.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return "0s";
  }
  const totalSeconds = Math.floor((endMs - startMs) / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return mins < 10 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatRelativeTime(iso?: string, now: Date = new Date()): string {
  if (!iso) return "—";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "—";
  const diffSec = Math.max(0, Math.floor((now.getTime() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

export function computeScoreboardCounts(
  states: PrStateRecord[],
  meta: RunMeta | null,
  now: Date = new Date(),
): RunScoreboardCounts {
  let mergedClean = 0;
  let migratedMerged = 0;
  let dryRunVerified = 0;
  let readyForHumanMerge = 0;
  let held = 0;
  let skipped = 0;
  let failed = 0;
  let inProgress = 0;

  for (const s of states) {
    switch (s.phase) {
      case "merged-clean":
        mergedClean += 1;
        break;
      case "migrated-merged":
        migratedMerged += 1;
        break;
      case "dry-run-verified":
        dryRunVerified += 1;
        break;
      case "ready-for-human-merge":
        readyForHumanMerge += 1;
        break;
      case "held":
        held += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
      case "failed":
        failed += 1;
        break;
      default:
        inProgress += 1;
        break;
    }
  }

  return {
    total: states.length,
    mergedTotal: mergedClean + migratedMerged,
    mergedClean,
    migratedMerged,
    dryRunVerified,
    readyForHumanMerge,
    held,
    skipped,
    failed,
    inProgress,
    elapsedLabel: formatElapsed(meta?.startedAt, meta?.finishedAt, now),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readContainedJsonSafe<T>(
  containerDir: string,
  fileName: string,
): T | null {
  const check = resolveContainedPath(containerDir, [fileName], "file");
  if (!check.ok || !check.path) return null;
  try {
    const parsed = JSON.parse(readFileSync(check.path, "utf8")) as unknown;
    return isPlainObject(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function isValidPrStateObject(value: unknown): value is PrStateRecord {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.repo === "string" &&
    typeof value.prNumber === "number" &&
    Number.isFinite(value.prNumber) &&
    typeof value.phase === "string"
  );
}

function readContainedPrStates(
  runDir: string,
): Array<{ prId: string; prDir: string; state: PrStateRecord }> {
  const prsRootCheck = resolveContainedPath(runDir, ["prs"], "dir");
  if (!prsRootCheck.ok || !prsRootCheck.path) return [];
  const prsRoot = prsRootCheck.path;

  let entries: ReturnType<typeof readdirSync>;
  try {
    entries = readdirSync(prsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: Array<{ prId: string; prDir: string; state: PrStateRecord }> = [];
  for (const entry of entries) {
    if (!isSafeSegment(entry.name)) continue;
    const prDirCheck = resolveContainedPath(prsRoot, [entry.name], "dir");
    if (!prDirCheck.ok || !prDirCheck.path) continue;
    const raw = readContainedJsonSafe<PrStateRecord>(prDirCheck.path, "state.json");
    if (!isValidPrStateObject(raw)) continue;
    out.push({
      prId: entry.name,
      prDir: prDirCheck.path,
      state: {
        ...raw,
        proofFiles: Array.isArray(raw.proofFiles) ? raw.proofFiles : [],
      },
    });
  }
  return out.sort((a, b) => {
    if (a.state.repo !== b.state.repo) return a.state.repo.localeCompare(b.state.repo);
    return a.state.prNumber - b.state.prNumber;
  });
}

function readContainedVerifier(prDir: string): VerifierRecord | null {
  const raw = readContainedJsonSafe<VerifierRecord>(prDir, "verifier.json");
  if (!raw || typeof raw.verdict !== "string" || typeof raw.headSha !== "string") {
    return null;
  }
  return raw;
}

export function readEventsTolerant(runDir: string, limit?: number): RunEvent[] {
  const check = resolveContainedPath(runDir, ["events.ndjson"], "file");
  if (!check.ok || !check.path) return [];
  let raw: string;
  try {
    raw = readFileSync(check.path, "utf8");
  } catch {
    return [];
  }
  const events: RunEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as RunEvent;
      if (isPlainObject(parsed) && typeof parsed.type === "string") {
        events.push(parsed);
      }
    } catch {
      // Skip partial/malformed trailing line safely.
    }
  }
  if (limit !== undefined && events.length > limit) {
    return events.slice(events.length - limit);
  }
  return events;
}

function hasRegularFile(containerDir: string, fileName: string): boolean {
  const check = resolveContainedPath(containerDir, [fileName], "file");
  return check.ok;
}

function listPrProofs(
  runId: string,
  prId: string,
  prDir: string,
): MonitorProofInfo[] {
  const proofDirCheck = resolveContainedPath(prDir, ["proof"], "dir");
  if (!proofDirCheck.ok || !proofDirCheck.path) return [];
  const proofDir = proofDirCheck.path;

  let entries: ReturnType<typeof readdirSync>;
  try {
    entries = readdirSync(proofDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const proofs: MonitorProofInfo[] = [];
  for (const entry of entries) {
    const name = entry.name;
    if (!isSafeSegment(name)) continue;
    const check = resolveContainedPath(proofDir, [name], "file");
    if (!check.ok || !check.path) continue;
    let sizeBytes = 0;
    try {
      sizeBytes = statSync(check.path).size;
    } catch {
      continue;
    }
    const ext = extname(name).toLowerCase();
    const mapped = PROOF_MIME_BY_EXT[ext] ?? {
      mime: "application/octet-stream",
      isImage: false,
    };
    proofs.push({
      file: name,
      url: `/api/runs/${encodeURIComponent(runId)}/prs/${encodeURIComponent(prId)}/proof/${encodeURIComponent(name)}`,
      mime: mapped.mime,
      isImage: mapped.isImage,
      sizeBytes,
    });
  }

  return proofs.sort((a, b) => a.file.localeCompare(b.file));
}

function phaseSortBucket(phase: PrPhase): number {
  if (!TERMINAL_PHASES.has(phase)) return 0; // Active / in progress first
  if (phase === "held" || phase === "failed") return 1;
  if (phase === "ready-for-human-merge" || phase === "dry-run-verified") return 2;
  if (phase === "migrated-merged" || phase === "merged-clean") return 3;
  return 4; // skipped
}

function sortPrEntries(entries: MonitorPrEntry[]): MonitorPrEntry[] {
  return [...entries].sort((a, b) => {
    const bucketDiff = phaseSortBucket(a.state.phase) - phaseSortBucket(b.state.phase);
    if (bucketDiff !== 0) return bucketDiff;
    const priA = PRIORITY_SORT_ORDER[a.state.priority ?? "other"] ?? 6;
    const priB = PRIORITY_SORT_ORDER[b.state.priority ?? "other"] ?? 6;
    if (priA !== priB) return priA - priB;
    if (a.state.repo !== b.state.repo) return a.state.repo.localeCompare(b.state.repo);
    return a.state.prNumber - b.state.prNumber;
  });
}

export function listRuns(
  stateRoot: string,
  now: Date = new Date(),
): RunSummaryItem[] {
  const root = runsDir(stateRoot);
  if (!existsSync(root)) return [];

  let dirs: string[];
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && isSafeSegment(d.name))
      .map((d) => d.name)
      .sort()
      .reverse(); // Newest first (lexicographic YYYYMMDD-HHMMSS-*).
  } catch {
    return [];
  }

  const runs: RunSummaryItem[] = [];
  for (const dirRunId of dirs) {
    const contained = resolveContainedPath(root, [dirRunId], "dir");
    if (!contained.ok || !contained.path) continue;
    const runDir = contained.path;
    const meta = readContainedJsonSafe<RunMeta>(runDir, "run.json");
    const prItems = readContainedPrStates(runDir);
    const states = prItems.map((p) => p.state);
    const counts = computeScoreboardCounts(states, meta, now);
    const scopeRepos = Array.isArray(meta?.scope?.repos) ? meta.scope.repos : [];
    runs.push({
      runId: dirRunId,
      mode: typeof meta?.mode === "string" ? meta.mode : "unknown",
      startedAt: typeof meta?.startedAt === "string" ? meta.startedAt : undefined,
      finishedAt: typeof meta?.finishedAt === "string" ? meta.finishedAt : undefined,
      active: Boolean(meta && !meta.finishedAt),
      scope: {
        repos: scopeRepos,
        ...(typeof meta?.scope?.owner === "string" ? { owner: meta.scope.owner } : {}),
      },
      counts,
      hasReportMd: hasRegularFile(runDir, "report.md"),
      hasReportHtml: hasRegularFile(runDir, "report.html"),
    });
  }
  return runs;
}

/** View extras never break a snapshot: a malformed file yields empty extras. */
function safePrView(...args: Parameters<typeof buildPrViewExtras>): PrViewExtras {
  try {
    return buildPrViewExtras(...args);
  } catch {
    return { dependency: null, verifierConcerns: [], verifierLabel: "", planned: false, usage: {} };
  }
}

function safeRunView(...args: Parameters<typeof buildRunViewExtras>): RunViewExtras {
  try {
    return buildRunViewExtras(...args);
  } catch {
    return { agents: null, usageSummary: null, usageRows: [], skillBuild: null, warnings: [] };
  }
}

export function buildRunDetail(
  runDir: string,
  runIdHint?: string,
  now: Date = new Date(),
): RunDetailPayload {
  const meta = readContainedJsonSafe<RunMeta>(runDir, "run.json");
  const runId = runIdHint ?? (typeof meta?.runId === "string" ? meta.runId : "unknown");
  const prItems = readContainedPrStates(runDir);
  const states = prItems.map((p) => p.state);
  const discovery = readContainedJsonSafe<DiscoverResult>(runDir, "discovery.json");
  const counts = computeScoreboardCounts(states, meta, now);
  const discovered = (() => {
    try {
      return indexDiscoveredPrs(discovery);
    } catch {
      return new Map<string, never>();
    }
  })();

  const prs: MonitorPrEntry[] = prItems.map(({ prId, prDir, state }) => {
    const verifier = readContainedVerifier(prDir);
    return {
      prId: prId || prKey(state.repo, state.prNumber),
      state,
      verifier,
      view: safePrView(meta, state, verifier, discovered.get(`${state.repo}#${state.prNumber}`)),
      artifacts: {
        research: hasRegularFile(prDir, "research.md"),
        assessment: hasRegularFile(prDir, "assessment.md"),
        verifierMd: hasRegularFile(prDir, "verifier.md"),
        verifierJson: hasRegularFile(prDir, "verifier.json"),
        workerLog: hasRegularFile(prDir, "worker.log"),
        verifierLog: hasRegularFile(prDir, "verifier.log"),
      },
      proofs: listPrProofs(runId, prId, prDir),
    };
  });

  const discoveryRepos = Array.isArray(discovery?.repos) ? discovery.repos : [];
  const redByRepo = new Map<string, Set<string>>();
  for (const r of discoveryRepos) {
    if (
      isPlainObject(r) &&
      typeof r.repo === "string" &&
      r.defaultBranchRed &&
      Array.isArray(r.baselineFailingChecks) &&
      r.baselineFailingChecks.length > 0
    ) {
      redByRepo.set(
        r.repo,
        new Set(r.baselineFailingChecks.filter((c): c is string => typeof c === "string")),
      );
    }
  }
  for (const s of states) {
    if (Array.isArray(s.baselineFailingChecks) && s.baselineFailingChecks.length > 0) {
      const set = redByRepo.get(s.repo) ?? new Set<string>();
      for (const c of s.baselineFailingChecks) {
        if (typeof c === "string") set.add(c);
      }
      redByRepo.set(s.repo, set);
    }
  }

  const redBaseBranches = Array.from(redByRepo.entries())
    .map(([repo, set]) => ({ repo, checks: Array.from(set).sort() }))
    .sort((a, b) => a.repo.localeCompare(b.repo));

  const scanErrors = discoveryRepos
    .filter(
      (r): r is DiscoverResult["repos"][number] =>
        isPlainObject(r) && typeof r.repo === "string" && typeof r.error === "string" && r.error.length > 0,
    )
    .map((r) => ({ repo: r.repo, error: r.error! }));

  return {
    runId,
    meta,
    active: Boolean(meta && !meta.finishedAt),
    counts,
    discovery: discovery
      ? {
          generatedAt: discovery.generatedAt,
          totals: discovery.totals,
          redBaseBranches,
          scanErrors,
        }
      : redBaseBranches.length > 0
        ? { redBaseBranches, scanErrors: [] }
        : null,
    view: safeRunView(meta, discovery, states),
    prs: sortPrEntries(prs),
    recentEvents: readEventsTolerant(runDir, MAX_RECENT_EVENTS),
    hasReportMd: hasRegularFile(runDir, "report.md"),
    hasReportHtml: hasRegularFile(runDir, "report.html"),
  };
}

export function resolveTargetRun(options: {
  stateRoot: string;
  runId?: string;
  runDir?: string;
}): { runDir: string; runId: string } | null {
  if (options.runDir) {
    if (!existsSync(options.runDir)) {
      throw new Error(`Run directory does not exist: ${options.runDir}`);
    }
    const meta = readContainedJsonSafe<RunMeta>(options.runDir, "run.json");
    return {
      runDir: options.runDir,
      runId: (typeof meta?.runId === "string" ? meta.runId : undefined) ?? options.runId ?? "run",
    };
  }

  if (options.runId) {
    if (!isSafeSegment(options.runId)) {
      throw new UsageError(`Invalid --run "${options.runId}"`);
    }
    const check = resolveContainedPath(runsDir(options.stateRoot), [options.runId], "dir");
    if (!check.ok || !check.path) {
      throw new Error(`Run not found: ${options.runId}`);
    }
    return { runDir: check.path, runId: options.runId };
  }

  const runs = listRuns(options.stateRoot);
  if (runs.length === 0) return null;
  const latest = runs[0];
  const check = resolveContainedPath(runsDir(options.stateRoot), [latest.runId], "dir");
  if (!check.ok || !check.path) return null;
  return { runDir: check.path, runId: latest.runId };
}

function snapshotSignature(detail: RunDetailPayload): string {
  // Exclude elapsedLabel so time progression alone doesn't spam SSE snapshots.
  const { counts, ...rest } = detail;
  const { elapsedLabel: _ignored, ...stableCounts } = counts;
  return JSON.stringify({ counts: stableCounts, ...rest });
}

export interface RunWatcherOptions {
  runDir: string;
  runId?: string;
  pollIntervalMs?: number;
  debounceMs?: number;
  onEvent?: (seq: number, event: RunEvent) => void;
  onSnapshot?: (snapshot: RunDetailPayload) => void;
}

/**
 * Watches `events.ndjson` (byte-offset tailer) and `run.json` / `prs/*` via
 * `fs.watch` + a lightweight polling fallback so atomic rename updates and
 * newly created PR subdirectories are never missed.
 */
export class RunWatcher {
  private readonly runDir: string;
  private readonly runId?: string;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly onEvent?: (seq: number, event: RunEvent) => void;
  private readonly onSnapshot?: (snapshot: RunDetailPayload) => void;

  private readonly watchers = new Map<string, FSWatcher>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  private eventsOffset = 0;
  private eventsRemainder = "";
  private eventSeq = 0;
  private lastSig = "";

  constructor(options: RunWatcherOptions) {
    this.runDir = options.runDir;
    this.runId = options.runId;
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1000);
    this.debounceMs = Math.max(10, options.debounceMs ?? 60);
    this.onEvent = options.onEvent;
    this.onSnapshot = options.onSnapshot;
  }

  /**
   * Reads existing events and initial snapshot, then attaches fs.watch and the
   * polling fallback. Returns the replayed events (with 1-based sequence IDs)
   * and the initial snapshot.
   */
  start(): {
    events: Array<{ seq: number; event: RunEvent }>;
    snapshot: RunDetailPayload;
  } {
    const initialEvents = this.tailEvents(false);
    const snapshot = buildRunDetail(this.runDir, this.runId);
    this.lastSig = snapshotSignature(snapshot);

    this.attachWatchers();
    this.pollTimer = setInterval(() => {
      this.pollOnce();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();

    return { events: initialEvents, snapshot };
  }

  pollOnce(): void {
    if (this.closed) return;
    try {
      this.attachWatchers();
      this.tailEvents(true);
      const snapshot = buildRunDetail(this.runDir, this.runId);
      const sig = snapshotSignature(snapshot);
      if (sig !== this.lastSig) {
        this.lastSig = sig;
        this.onSnapshot?.(snapshot);
      }
    } catch {
      // Never crash the server or TUI on transient/corrupt state file reads.
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    for (const w of this.watchers.values()) {
      try {
        w.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.watchers.clear();
  }

  private scheduleCheck(): void {
    if (this.closed || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.pollOnce();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private watchDir(dirPath: string): void {
    if (this.closed || this.watchers.has(dirPath)) return;
    if (this.watchers.size >= MAX_DIR_WATCHERS) return;
    if (!existsSync(dirPath)) return;
    try {
      const watcher = watch(dirPath, { persistent: false }, () => {
        this.scheduleCheck();
      });
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {
          // Ignore.
        }
        this.watchers.delete(dirPath);
      });
      this.watchers.set(dirPath, watcher);
    } catch {
      // Fall back to polling if fs.watch is unavailable for this directory.
    }
  }

  private attachWatchers(): void {
    this.watchDir(this.runDir);
    const prsRootCheck = resolveContainedPath(this.runDir, ["prs"], "dir");
    if (!prsRootCheck.ok || !prsRootCheck.path) return;
    const prsRoot = prsRootCheck.path;
    this.watchDir(prsRoot);
    try {
      for (const entry of readdirSync(prsRoot, { withFileTypes: true })) {
        if (!isSafeSegment(entry.name)) continue;
        const prDirCheck = resolveContainedPath(prsRoot, [entry.name], "dir");
        if (!prDirCheck.ok || !prDirCheck.path) continue;
        this.watchDir(prDirCheck.path);
      }
    } catch {
      // Ignore transient directory errors.
    }
  }

  private tailEvents(emit: boolean): Array<{ seq: number; event: RunEvent }> {
    const eventsCheck = resolveContainedPath(this.runDir, ["events.ndjson"], "file");
    if (!eventsCheck.ok || !eventsCheck.path) {
      this.eventsOffset = 0;
      this.eventsRemainder = "";
      return [];
    }
    const eventsPath = eventsCheck.path;
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(eventsPath);
    } catch {
      this.eventsOffset = 0;
      this.eventsRemainder = "";
      return [];
    }

    if (st.size < this.eventsOffset) {
      this.eventsOffset = 0;
      this.eventsRemainder = "";
    }
    if (st.size === this.eventsOffset) {
      return [];
    }

    const toRead = st.size - this.eventsOffset;
    const buf = Buffer.alloc(toRead);
    let bytesRead = 0;
    let fd: number | null = null;
    try {
      fd = openSync(eventsPath, "r");
      bytesRead = readSync(fd, buf, 0, toRead, this.eventsOffset);
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore.
        }
      }
    }
    if (bytesRead <= 0) return [];
    this.eventsOffset += bytesRead;

    const text = this.eventsRemainder + buf.subarray(0, bytesRead).toString("utf8");
    const lines = text.split("\n");
    this.eventsRemainder = lines.pop() ?? "";

    const out: Array<{ seq: number; event: RunEvent }> = [];
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as RunEvent;
        if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
          this.eventSeq += 1;
          out.push({ seq: this.eventSeq, event: parsed });
          if (emit) {
            this.onEvent?.(this.eventSeq, parsed);
          }
        }
      } catch {
        // Ignore malformed NDJSON lines safely.
      }
    }
    return out;
  }
}

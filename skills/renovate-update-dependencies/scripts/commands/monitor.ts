import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getBoolFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { getStateRoot, loadConfig } from "../lib/config.ts";
import { formatAgentLabel } from "../lib/harnesses.ts";
import {
  buildPrViewExtras,
  buildRunViewExtras,
  formatRunAgents,
  indexDiscoveredPrs,
  type PrViewExtras,
  type RunViewExtras,
} from "./report.ts";
import { seedDemoState, startDemoSimulation } from "../lib/demo-fixture.ts";
import { prKey, runsDir } from "../lib/state.ts";
import type {
  DiscoverResult,
  ExecutionMode,
  PrPhase,
  PrPriority,
  PrStateRecord,
  RunEvent,
  RunMeta,
  VerifierRecord,
} from "../lib/types.ts";

const DASHBOARD_HTML_PATH = fileURLToPath(
  new URL("../assets/dashboard.html", import.meta.url),
);

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_SEGMENT_LEN = 200;
const MAX_DIR_WATCHERS = 64;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_PROOF_BYTES = 16 * 1024 * 1024;
const MAX_RECENT_EVENTS = 250;

const ALLOWED_ARTIFACTS = new Set([
  "research.md",
  "assessment.md",
  "verifier.md",
  "verifier.json",
]);

const ALLOWED_LOG_KINDS = new Set(["worker", "verifier"]);

const PROOF_MIME_BY_EXT: Record<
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

const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

const SVG_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const TERMINAL_PHASES = new Set<PrPhase>([
  "dry-run-verified",
  "merged-clean",
  "migrated-merged",
  "ready-for-human-merge",
  "held",
  "skipped",
  "failed",
]);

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

function readContainedJsonSafe<T>(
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

// ---------------------------------------------------------------------------
// ANSI TUI Renderer
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Localhost HTTP + SSE Server
// ---------------------------------------------------------------------------

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headOnly = false,
): void {
  const payload = `${JSON.stringify(body, null, 2)}\n`;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (headOnly) {
    res.end();
  } else {
    res.end(payload);
  }
}

function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  headOnly = false,
): void {
  sendJson(res, status, { error: message }, headOnly);
}

function hasRawTraversal(rawPathname: string): boolean {
  if (
    rawPathname.includes("\0") ||
    /%00/i.test(rawPathname) ||
    rawPathname.includes("\\") ||
    /%5c/i.test(rawPathname) ||
    /%2f/i.test(rawPathname)
  ) {
    return true;
  }
  const parts = rawPathname.split("/");
  for (const part of parts) {
    if (!part) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return true;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return true;
    }
  }
  return false;
}

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isSafeSegment(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function readTailLog(
  filePath: string,
  tailLines: number,
): { text: string; sizeBytes: number; truncated: boolean } {
  const st = statSync(filePath);
  const sizeBytes = st.size;
  const readSize = Math.min(sizeBytes, MAX_LOG_BYTES);
  const startOffset = sizeBytes - readSize;
  const buf = Buffer.alloc(readSize);
  let bytesRead = 0;
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    if (readSize > 0) {
      bytesRead = readSync(fd, buf, 0, readSize, startOffset);
    }
  } finally {
    if (fd !== null) closeSync(fd);
  }
  let text = buf.subarray(0, bytesRead).toString("utf8");
  let truncated = startOffset > 0;
  if (tailLines > 0) {
    const lines = text.split("\n");
    if (lines.length > tailLines) {
      text = lines.slice(lines.length - tailLines).join("\n");
      truncated = true;
    }
  }
  return { text, sizeBytes, truncated };
}

export interface MonitorWebServerOptions {
  stateRoot: string;
  port?: number;
  defaultRunId?: string;
  pollIntervalMs?: number;
  keepaliveMs?: number;
  dashboardHtmlPath?: string;
}

export interface MonitorWebServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export async function startMonitorWebServer(
  options: MonitorWebServerOptions,
): Promise<MonitorWebServerHandle> {
  const host = "127.0.0.1";
  const requestedPort = options.port ?? 0;
  if (
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  ) {
    throw new UsageError(
      `Invalid --port "${String(requestedPort)}" (expected integer 0..65535)`,
    );
  }

  const stateRoot = options.stateRoot;
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 500);
  const keepaliveMs = Math.max(500, options.keepaliveMs ?? 15_000);
  const htmlPath = options.dashboardHtmlPath ?? DASHBOARD_HTML_PATH;

  const activeCleanups = new Set<() => void>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const headOnly = method === "HEAD";
    try {
      if (method !== "GET" && method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        sendError(res, 405, `Method ${method} not allowed`);
        return;
      }

      if (!isLoopbackHostHeader(req.headers.host)) {
        sendError(res, 403, "Forbidden Host header", headOnly);
        return;
      }

    const rawUrl = req.url ?? "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const rawQuery = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1);

    if (hasRawTraversal(rawPath)) {
      sendError(res, 400, "Invalid path", headOnly);
      return;
    }

    const query = new URLSearchParams(rawQuery);
    const segments = rawPath
      .split("/")
      .filter((s) => s.length > 0);

    // 1. Dashboard HTML
    if (segments.length === 0 || (segments.length === 1 && segments[0] === "index.html")) {
      let html: string;
      try {
        html = readFileSync(htmlPath, "utf8");
      } catch {
        sendError(res, 500, "Dashboard asset not found", headOnly);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": DASHBOARD_CSP,
      });
      if (headOnly) {
        res.end();
      } else {
        res.end(html);
      }
      return;
    }

    // 2. API routes: /api/runs...
    if (segments[0] !== "api" || segments[1] !== "runs") {
      sendError(res, 404, "Not found", headOnly);
      return;
    }

    // GET /api/runs
    if (segments.length === 2) {
      const runs = listRuns(stateRoot);
      const defaultRunId =
        options.defaultRunId && runs.some((r) => r.runId === options.defaultRunId)
          ? options.defaultRunId
          : runs[0]?.runId ?? null;
      sendJson(res, 200, { defaultRunId, runs }, headOnly);
      return;
    }

    // Validate :id and resolve run directory strictly inside runsDir(stateRoot)
    const runId = decodeSegment(segments[2]);
    if (!runId) {
      sendError(res, 400, "Invalid run ID", headOnly);
      return;
    }
    const runCheck = resolveContainedPath(runsDir(stateRoot), [runId], "dir");
    if (!runCheck.ok || !runCheck.path) {
      sendError(res, runCheck.status, runCheck.error ?? "Run not found", headOnly);
      return;
    }
    const runDir = runCheck.path;

    // GET /api/runs/:id
    if (segments.length === 3) {
      const detail = buildRunDetail(runDir, runId);
      sendJson(res, 200, detail, headOnly);
      return;
    }

    // GET /api/runs/:id/events (SSE)
    if (segments.length === 4 && segments[3] === "events") {
      if (headOnly) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store, no-transform",
          "X-Content-Type-Options": "nosniff",
        });
        res.end();
        return;
      }

      const lastIdRaw = req.headers["last-event-id"] ?? query.get("lastEventId");
      const lastEventId =
        typeof lastIdRaw === "string" && /^\d+$/.test(lastIdRaw)
          ? Number.parseInt(lastIdRaw, 10)
          : 0;

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, no-transform",
        Connection: "keep-alive",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      res.flushHeaders?.();

      const writeSse = (eventName: string, data: unknown, id?: number): void => {
        if (res.writableEnded || res.destroyed) return;
        const lines: string[] = [];
        if (id !== undefined) lines.push(`id: ${id}`);
        lines.push(`event: ${eventName}`);
        lines.push(`data: ${JSON.stringify(data)}`);
        res.write(`${lines.join("\n")}\n\n`);
      };

      const watcher = new RunWatcher({
        runDir,
        runId,
        pollIntervalMs,
        onEvent: (seq, ev) => {
          writeSse("run-event", ev, seq);
        },
        onSnapshot: (snap) => {
          writeSse("snapshot", snap);
        },
      });

      const { events, snapshot } = watcher.start();
      writeSse("snapshot", snapshot);
      for (const item of events) {
        if (item.seq > lastEventId) {
          writeSse("run-event", item.event, item.seq);
        }
      }

      const keepalive = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(": keepalive\n\n");
        }
      }, keepaliveMs);
      keepalive.unref?.();

      const cleanup = () => {
        activeCleanups.delete(cleanup);
        clearInterval(keepalive);
        watcher.close();
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      };
      activeCleanups.add(cleanup);
      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }

    // Per-PR endpoints: /api/runs/:id/prs/:prId/...
    if (segments.length >= 6 && segments[3] === "prs") {
      const prId = decodeSegment(segments[4]);
      if (!prId) {
        sendError(res, 400, "Invalid PR ID", headOnly);
        return;
      }
      const prsRootCheck = resolveContainedPath(runDir, ["prs"], "dir");
      if (!prsRootCheck.ok || !prsRootCheck.path) {
        sendError(
          res,
          prsRootCheck.status,
          prsRootCheck.error ?? "PRs directory not found",
          headOnly,
        );
        return;
      }
      const prDirCheck = resolveContainedPath(prsRootCheck.path, [prId], "dir");
      if (!prDirCheck.ok || !prDirCheck.path) {
        sendError(
          res,
          prDirCheck.status,
          prDirCheck.error ?? "PR directory not found",
          headOnly,
        );
        return;
      }
      const prDir = prDirCheck.path;

      // GET /api/runs/:id/prs/:prId/log?kind=worker|verifier[&tail=500][&stream=1]
      if (segments.length === 6 && segments[5] === "log") {
        const kind = query.get("kind") ?? "worker";
        if (!ALLOWED_LOG_KINDS.has(kind)) {
          sendError(res, 400, `Invalid log kind "${kind}" (expected worker or verifier)`, headOnly);
          return;
        }
        const fileName = `${kind}.log`;
        const streamMode = query.get("stream") === "1" || query.get("stream") === "true";

        if (streamMode && !headOnly) {
          const initialCheck = resolveContainedPath(prDir, [fileName], "file");
          if (!initialCheck.ok && initialCheck.status === 403) {
            sendError(res, 403, initialCheck.error ?? "Forbidden");
            return;
          }

          const lastOffsetRaw = req.headers["last-event-id"] ?? query.get("offset");
          let offset =
            typeof lastOffsetRaw === "string" && /^\d+$/.test(lastOffsetRaw)
              ? Number.parseInt(lastOffsetRaw, 10)
              : 0;
          const resumedFromClient = offset > 0;

          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-store, no-transform",
            Connection: "keep-alive",
            "X-Content-Type-Options": "nosniff",
          });
          res.flushHeaders?.();

          const pushChunk = (): void => {
            if (res.writableEnded || res.destroyed) return;
            const check = resolveContainedPath(prDir, [fileName], "file");
            if (!check.ok || !check.path) return;
            let st: ReturnType<typeof statSync>;
            try {
              st = statSync(check.path);
            } catch {
              return;
            }
            if (st.size < offset) {
              offset = 0;
              res.write(`id: 0\nevent: reset\ndata: {}\n\n`);
            }
            if (st.size === offset) return;
            // On initial connect (not resuming), cap replay to last MAX_LOG_BYTES.
            if (!resumedFromClient && offset === 0 && st.size > MAX_LOG_BYTES) {
              offset = st.size - MAX_LOG_BYTES;
            }
            const len = Math.min(st.size - offset, MAX_LOG_BYTES);
            const buf = Buffer.alloc(len);
            let read = 0;
            let fd: number | null = null;
            try {
              fd = openSync(check.path, "r");
              read = readSync(fd, buf, 0, len, offset);
            } catch {
              return;
            } finally {
              if (fd !== null) closeSync(fd);
            }
            if (read > 0) {
              offset += read;
              res.write(
                `id: ${offset}\nevent: log\ndata: ${JSON.stringify({ chunk: buf.subarray(0, read).toString("utf8"), offset })}\n\n`,
              );
            }
          };

          pushChunk();

          let watcher: FSWatcher | null = null;
          try {
            watcher = watch(prDir, { persistent: false }, () => pushChunk());
            watcher.on("error", () => {
              watcher?.close();
              watcher = null;
            });
          } catch {
            // Polling handles fallback.
          }

          const poll = setInterval(pushChunk, pollIntervalMs);
          poll.unref?.();
          const keepalive = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) {
              res.write(": keepalive\n\n");
            }
          }, keepaliveMs);
          keepalive.unref?.();

          const cleanup = () => {
            activeCleanups.delete(cleanup);
            clearInterval(poll);
            clearInterval(keepalive);
            try {
              watcher?.close();
            } catch {
              // Ignore.
            }
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          };
          activeCleanups.add(cleanup);
          req.on("close", cleanup);
          res.on("close", cleanup);
          return;
        }

        const logCheck = resolveContainedPath(prDir, [fileName], "file");
        if (!logCheck.ok || !logCheck.path) {
          sendError(res, logCheck.status, logCheck.error ?? "Log file not found", headOnly);
          return;
        }

        const tailRaw = query.get("tail");
        let tailLines = 500;
        if (tailRaw !== null) {
          const parsed = Number.parseInt(tailRaw, 10);
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10_000) {
            sendError(res, 400, "Invalid tail parameter", headOnly);
            return;
          }
          tailLines = parsed;
        }

        const { text, sizeBytes, truncated } = readTailLog(logCheck.path, tailLines);
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-Log-Size": String(sizeBytes),
          "X-Log-Truncated": truncated ? "1" : "0",
        });
        if (headOnly) {
          res.end();
        } else {
          res.end(text);
        }
        return;
      }

      // GET /api/runs/:id/prs/:prId/artifact/:name
      if (segments.length === 7 && segments[5] === "artifact") {
        const name = decodeSegment(segments[6]);
        if (!name || !ALLOWED_ARTIFACTS.has(name)) {
          sendError(
            res,
            400,
            "Invalid artifact name (expected research.md, assessment.md, verifier.md, or verifier.json)",
            headOnly,
          );
          return;
        }

        const artCheck = resolveContainedPath(prDir, [name], "file");
        if (!artCheck.ok || !artCheck.path) {
          sendError(
            res,
            artCheck.status,
            artCheck.error ?? "Artifact not found",
            headOnly,
          );
          return;
        }

        const st = statSync(artCheck.path);
        if (st.size > MAX_ARTIFACT_BYTES) {
          sendError(res, 413, "Artifact exceeds size limit", headOnly);
          return;
        }

        const content = readFileSync(artCheck.path, "utf8");
        const contentType = name.endsWith(".json")
          ? "application/json; charset=utf-8"
          : "text/plain; charset=utf-8";
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        if (headOnly) {
          res.end();
        } else {
          res.end(content);
        }
        return;
      }

      // GET /api/runs/:id/prs/:prId/proof/:file
      if (segments.length === 7 && segments[5] === "proof") {
        const fileName = decodeSegment(segments[6]);
        if (!fileName) {
          sendError(res, 400, "Invalid proof filename", headOnly);
          return;
        }

        const proofDirCheck = resolveContainedPath(prDir, ["proof"], "dir");
        if (!proofDirCheck.ok || !proofDirCheck.path) {
          sendError(
            res,
            proofDirCheck.status,
            proofDirCheck.error ?? "Proof directory not found",
            headOnly,
          );
          return;
        }

        const fileCheck = resolveContainedPath(proofDirCheck.path, [fileName], "file");
        if (!fileCheck.ok || !fileCheck.path) {
          sendError(
            res,
            fileCheck.status,
            fileCheck.error ?? "Proof file not found",
            headOnly,
          );
          return;
        }

        const st = statSync(fileCheck.path);
        if (st.size > MAX_PROOF_BYTES) {
          sendError(res, 413, "Proof file exceeds size limit", headOnly);
          return;
        }

        const ext = extname(fileName).toLowerCase();
        const mapped = PROOF_MIME_BY_EXT[ext];
        const headers: Record<string, string> = {
          "Content-Type": mapped?.mime ?? "application/octet-stream",
          "Content-Length": String(st.size),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        };
        if (mapped?.isSvg) {
          headers["Content-Security-Policy"] = SVG_SANDBOX_CSP;
        } else if (!mapped) {
          headers["Content-Disposition"] = `attachment; filename="${fileName}"`;
          headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
        }

        res.writeHead(200, headers);
        if (headOnly) {
          res.end();
        } else {
          res.end(readFileSync(fileCheck.path));
        }
        return;
      }
    }

      sendError(res, 404, "Not found", headOnly);
    } catch {
      if (!res.headersSent) {
        sendError(res, 500, "Internal server error", headOnly);
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const url = `http://${host}:${actualPort}`;

  const close = async (): Promise<void> => {
    for (const cleanup of Array.from(activeCleanups)) {
      cleanup();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return { server, host, port: actualPort, url, close };
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function resolveTargetRun(options: {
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

function writeReadyFile(filePath: string, payload: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

async function stopRecordedWebMonitor(stateRoot: string): Promise<{
  stopped: boolean;
  pid?: number;
  message: string;
}> {
  const stateReadyPath = join(stateRoot, "monitor-web.json");
  if (!existsSync(stateReadyPath)) {
    return { stopped: false, message: `No active web monitor recorded in ${stateRoot}` };
  }
  let record: { pid?: number; baseUrl?: string };
  try {
    record = JSON.parse(readFileSync(stateReadyPath, "utf8")) as {
      pid?: number;
      baseUrl?: string;
    };
  } catch {
    rmSync(stateReadyPath, { force: true });
    return { stopped: false, message: "Removed invalid monitor-web.json record" };
  }

  const pid = record.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    rmSync(stateReadyPath, { force: true });
    return { stopped: false, message: "Removed invalid PID from monitor-web.json" };
  }

  // Verify the recorded URL is actually our loopback monitor before signaling PID.
  let verifiedLoopback = false;
  if (typeof record.baseUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(record.baseUrl)) {
    try {
      const resp = await fetch(`${record.baseUrl}/api/runs`, {
        signal: AbortSignal.timeout(800),
      });
      verifiedLoopback = resp.ok;
    } catch {
      verifiedLoopback = false;
    }
  }

  if (!verifiedLoopback) {
    rmSync(stateReadyPath, { force: true });
    return {
      stopped: false,
      pid,
      message: `Recorded web monitor (pid ${pid}) is no longer responding; cleaned up stale record`,
    };
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already exited.
  }
  rmSync(stateReadyPath, { force: true });
  return { stopped: true, pid, message: `Stopped web monitor (pid ${pid})` };
}

export async function cliMonitor(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["web", "stop", "demo", "sim", "once", "no-color", "help"],
    valueFlags: [
      "run",
      "run-dir",
      "port",
      "state-root",
      "refresh-ms",
      "config",
      "ready-file",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage:",
        "  cli.ts monitor [--run <id> | --run-dir <path>] [--state-root <path>] [--once] [--no-color]",
        "  cli.ts monitor --web [--port <p>] [--run <id>] [--state-root <path>]",
        "  cli.ts monitor --web --demo [--port <p>] [--no-sim]",
        "  cli.ts monitor --demo [--once] [--no-sim]",
        "  cli.ts monitor --stop [--state-root <path>]",
        "",
        "Options:",
        "  --run <id>            Run ID to monitor (default: latest run in state root)",
        "  --run-dir <path>      Explicit run directory (TUI mode)",
        "  --web                 Start localhost (127.0.0.1) HTTP + SSE dashboard server",
        "  --demo                Seed an isolated temporary multi-repo fixture with live updates",
        "  --no-sim              Disable periodic live phase updates in --demo mode",
        "  --stop                Stop a detached --web monitor recorded in state root",
        "  --port <p>            Port for --web mode (default: monitor.web_port or 0 for ephemeral)",
        "  --state-root <path>   Override XDG state root directory",
        "  --once                Render a single TUI snapshot and exit (also default on non-TTY)",
        "  --no-color            Disable ANSI colors in TUI output",
        "  --refresh-ms <ms>     Watcher poll fallback interval in milliseconds (default: 1000)",
        "  --config <path>       Explicit config JSON path",
        "  --ready-file <path>   Write JSON { url, port, pid } once --web server is listening",
      ].join("\n"),
    );
    return;
  }

  const cfg = loadConfig({ configPath: getStringFlag(flags, "config") });
  const demoMode = getBoolFlag(flags, "demo") === true;
  const simEnabled = getBoolFlag(flags, "sim") !== false;
  let stateRoot = getStringFlag(flags, "state-root") ?? getStateRoot();
  let runIdFlag = getStringFlag(flags, "run");
  const runDirFlag = getStringFlag(flags, "run-dir");
  const refreshMs = getNumberFlag(flags, "refresh-ms") ?? 1000;

  if (getBoolFlag(flags, "stop")) {
    const result = await stopRecordedWebMonitor(stateRoot);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  let demoTempDir: string | null = null;
  let stopSim: (() => void) | null = null;
  let demoActiveRunDir: string | null = null;
  if (demoMode) {
    demoTempDir = mkdtempSync(join(tmpdir(), "renovate-monitor-demo-"));
    stateRoot = demoTempDir;
    const seeded = seedDemoState(demoTempDir);
    demoActiveRunDir = seeded.activeRunDir;
    if (!runIdFlag) runIdFlag = seeded.activeRunId;
  }

  const cleanupDemo = () => {
    stopSim?.();
    stopSim = null;
    if (demoTempDir) {
      try {
        rmSync(demoTempDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp dir cleanup.
      }
      demoTempDir = null;
    }
  };

  try {
    if (getBoolFlag(flags, "web")) {
      if (runIdFlag && !isSafeSegment(runIdFlag)) {
        throw new UsageError(`Invalid --run "${runIdFlag}"`);
      }
      const port = getNumberFlag(flags, "port") ?? cfg.monitor.web_port;
      const handle = await startMonitorWebServer({
        stateRoot,
        port,
        defaultRunId: runIdFlag,
        pollIntervalMs: refreshMs,
      });

      const displayUrl = runIdFlag
        ? `${handle.url}/#run=${encodeURIComponent(runIdFlag)}`
        : handle.url;
      console.log(`Monitor web dashboard listening on ${displayUrl}`);
      if (demoMode) {
        console.log(
          `Demo mode: synthetic multi-repo fixture in ${stateRoot}${simEnabled ? " (live simulation active; pass --no-sim for static)" : " (static snapshot)"}`,
        );
        if (simEnabled && demoActiveRunDir) {
          stopSim = startDemoSimulation(demoActiveRunDir);
        }
      } else {
        console.log(`API base: ${handle.url}/api/runs (bound strictly to 127.0.0.1)`);
      }

      const readyPayload = {
        url: displayUrl,
        baseUrl: handle.url,
        host: handle.host,
        port: handle.port,
        pid: process.pid,
        ...(runIdFlag ? { runId: runIdFlag } : {}),
        startedAt: new Date().toISOString(),
      };
      const stateReadyPath = join(stateRoot, "monitor-web.json");
      if (!demoMode) {
        writeReadyFile(stateReadyPath, readyPayload);
      }

      const readyFile = getStringFlag(flags, "ready-file");
      if (readyFile) {
        writeReadyFile(readyFile, readyPayload);
      }

      await new Promise<void>((resolve) => {
        const shutdown = () => {
          stopSim?.();
          stopSim = null;
          if (!demoMode) {
            try {
              if (existsSync(stateReadyPath)) {
                const cur = JSON.parse(readFileSync(stateReadyPath, "utf8")) as {
                  pid?: number;
                };
                if (cur.pid === process.pid) {
                  rmSync(stateReadyPath, { force: true });
                }
              }
            } catch {
              // Best-effort cleanup.
            }
          }
          void handle.close().finally(resolve);
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
      return;
    }

    // TUI mode
    const isTty = Boolean(process.stdout.isTTY);
    const once = getBoolFlag(flags, "once") === true || !isTty;
    const noColor =
      getBoolFlag(flags, "no-color") === true ||
      Boolean(process.env.NO_COLOR) ||
      !isTty;
    const ansi = !noColor;

    const target = resolveTargetRun({
      stateRoot,
      runId: runIdFlag,
      runDir: runDirFlag,
    });

    if (once) {
      const detail = target ? buildRunDetail(target.runDir, target.runId) : null;
      process.stdout.write(
        renderTuiFrame(detail, {
          ansi,
          columns: process.stdout.columns ?? 120,
          stateRoot,
        }),
      );
      return;
    }

    if (demoMode && simEnabled && demoActiveRunDir) {
      stopSim = startDemoSimulation(demoActiveRunDir);
    }

    // Interactive live TTY dashboard
    let currentTarget = target;
    let watcher: RunWatcher | null = null;
    let latestDetail: RunDetailPayload | null = currentTarget
      ? buildRunDetail(currentTarget.runDir, currentTarget.runId)
      : null;

    const paint = () => {
      const frame = renderTuiFrame(latestDetail, {
        ansi,
        columns: process.stdout.columns ?? 120,
        stateRoot,
      });
      process.stdout.write(`\x1b[2J\x1b[H${frame}`);
    };

    const attachToTarget = (t: { runDir: string; runId: string }) => {
      watcher?.close();
      watcher = new RunWatcher({
        runDir: t.runDir,
        runId: t.runId,
        pollIntervalMs: refreshMs,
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
          stateRoot,
          runId: runIdFlag,
          runDir: runDirFlag,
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
  } finally {
    cleanupDemo();
  }
}

/**
 * Read-only run/repo/candidate/event projection, strict path containment,
 * loopback Host validation, and `RunWatcher` shared by the ANSI TUI (`tui.ts`)
 * and localhost HTTP+SSE dashboard (`web.ts`).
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
import { buildRunDecisions, type DecideView } from "../decisions.ts";
import { redactObjectSecrets } from "../security.ts";
import {
  buildCandidateViewExtras,
  buildFleetShortlist,
  buildRunViewExtras,
  collectKeptDeps,
  collectLedgerRechecks,
  collectOsvUpgrades,
  collectPreviouslyDecided,
  collectSuggestedGuardrails,
  computePruneScoreboardCounts,
  readProofPathFromDir,
  type CandidateViewExtras,
  type CrossRepoOpportunity,
  type FleetLedgerRecheck,
  type FleetOsvAlert,
  type FleetShortlistItem,
  type PruneScoreboardCounts,
  type RunViewExtras,
} from "../run-view.ts";
import { candidateKey, runsDir } from "../state.ts";
import {
  TERMINAL_CANDIDATE_PHASES,
  USED_SURFACE_PATHS,
  type AuditCandidateSummary,
  type CandidatePhase,
  type CandidateStateRecord,
  type DiscoverResult,
  type KeptDependencyItem,
  type PreviouslyDecidedItem,
  type PruneMode,
  type RepoStateRecord,
  type RunEvent,
  type RunMeta,
  type VerifierRecord,
} from "../types.ts";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_SEGMENT_LEN = 200;
const MAX_DIR_WATCHERS = 64;
const MAX_RECENT_EVENTS = 300;

export const MAX_LOG_BYTES = 2 * 1024 * 1024;
export const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
export const MAX_PROOF_BYTES = 16 * 1024 * 1024;

export const ALLOWED_ARTIFACTS = new Set([
  "used-surface.md",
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

export interface RunSummaryItem {
  runId: string;
  mode: PruneMode | "unknown";
  startedAt?: string;
  finishedAt?: string;
  active: boolean;
  fromAuditRunId?: string;
  scope: { repos: string[]; owner?: string; here?: boolean };
  counts: PruneScoreboardCounts;
  hasReportMd: boolean;
  hasReportHtml: boolean;
}

export interface MonitorProofInfo {
  file: string;
  url: string;
  mime: string;
  isImage: boolean;
  sizeBytes: number;
  text?: string;
}

export interface MonitorRepoEntry {
  repoId: string;
  state: RepoStateRecord;
  hasInventory: boolean;
}

export interface MonitorCandidateEntry {
  candId: string;
  state: CandidateStateRecord;
  verifier: VerifierRecord | null;
  view: CandidateViewExtras;
  artifacts: {
    usedSurface: boolean;
    verifierMd: boolean;
    verifierJson: boolean;
    workerLog: boolean;
    verifierLog: boolean;
  };
  proofs: MonitorProofInfo[];
  embedded?: Partial<Record<"usedSurface" | "verifierMd" | "workerLog" | "verifierLog", string>>;
}

export interface RunDetailPayload {
  runId: string;
  meta: RunMeta | null;
  active: boolean;
  counts: PruneScoreboardCounts;
  discovery: DiscoverResult | null;
  repos: MonitorRepoEntry[];
  shortlist: FleetShortlistItem[];
  crossRepoOpportunities: CrossRepoOpportunity[];
  decide: DecideView;
  osvUpgrades: FleetOsvAlert[];
  ledgerRechecks: FleetLedgerRecheck[];
  previouslyDecided: Array<PreviouslyDecidedItem & { repo: string }>;
  keptDeps: Array<KeptDependencyItem & { repo: string }>;
  suggestedGuardrails: Array<{ repo: string; guardrail: string }>;
  candidates: MonitorCandidateEntry[];
  view: RunViewExtras;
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

export function formatElapsed(
  startedAt?: string,
  endedAt?: string,
  now: Date = new Date(),
): string {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readContainedJsonSafe<T>(containerDir: string, fileName: string): T | null {
  const check = resolveContainedPath(containerDir, [fileName], "file");
  if (!check.ok || !check.path) return null;
  try {
    const parsed = JSON.parse(readFileSync(check.path, "utf8")) as unknown;
    return isPlainObject(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function hasRegularFile(containerDir: string, fileName: string): boolean {
  return resolveContainedPath(containerDir, [fileName], "file").ok;
}

/** The contained path of a candidate's `used-surface.md` (see `USED_SURFACE_PATHS`), or null. */
export function findUsedSurface(candDir: string): string | null {
  for (const segments of USED_SURFACE_PATHS) {
    const check = resolveContainedPath(candDir, [...segments], "file");
    if (check.ok && check.path) return check.path;
  }
  return null;
}

function readContainedRepoStates(
  runDir: string,
): Array<{ repoId: string; repoDir: string; state: RepoStateRecord }> {
  const rootCheck = resolveContainedPath(runDir, ["repos"], "dir");
  if (!rootCheck.ok || !rootCheck.path) return [];
  let entries: ReturnType<typeof readdirSync>;
  try {
    entries = readdirSync(rootCheck.path, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ repoId: string; repoDir: string; state: RepoStateRecord }> = [];
  for (const entry of entries) {
    if (!isSafeSegment(entry.name)) continue;
    const dirCheck = resolveContainedPath(rootCheck.path, [entry.name], "dir");
    if (!dirCheck.ok || !dirCheck.path) continue;
    const raw = readContainedJsonSafe<RepoStateRecord>(dirCheck.path, "state.json");
    if (!raw || typeof raw.repo !== "string" || typeof raw.phase !== "string") continue;
    out.push({ repoId: entry.name, repoDir: dirCheck.path, state: raw });
  }
  return out.sort((a, b) => a.state.repo.localeCompare(b.state.repo));
}

function readContainedCandidateStates(
  runDir: string,
): Array<{ candId: string; candDir: string; state: CandidateStateRecord }> {
  const rootCheck = resolveContainedPath(runDir, ["candidates"], "dir");
  if (!rootCheck.ok || !rootCheck.path) return [];
  let entries: ReturnType<typeof readdirSync>;
  try {
    entries = readdirSync(rootCheck.path, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ candId: string; candDir: string; state: CandidateStateRecord }> = [];
  for (const entry of entries) {
    if (!isSafeSegment(entry.name)) continue;
    const dirCheck = resolveContainedPath(rootCheck.path, [entry.name], "dir");
    if (!dirCheck.ok || !dirCheck.path) continue;
    const raw = readContainedJsonSafe<CandidateStateRecord>(dirCheck.path, "state.json");
    if (
      !raw ||
      typeof raw.repo !== "string" ||
      typeof raw.slug !== "string" ||
      typeof raw.phase !== "string"
    ) {
      continue;
    }
    out.push({ candId: entry.name, candDir: dirCheck.path, state: raw });
  }
  return out.sort((a, b) =>
    `${a.state.repo}:${a.state.slug}`.localeCompare(`${b.state.repo}:${b.state.slug}`),
  );
}

function readContainedVerifier(candDir: string): VerifierRecord | null {
  const raw = readContainedJsonSafe<VerifierRecord>(candDir, "verifier.json");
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

function listCandidateProofs(
  runId: string,
  candId: string,
  candDir: string,
): MonitorProofInfo[] {
  const proofDirCheck = resolveContainedPath(candDir, ["proof"], "dir");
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
      url: `/api/runs/${encodeURIComponent(runId)}/candidates/${encodeURIComponent(candId)}/proof/${encodeURIComponent(name)}`,
      mime: mapped.mime,
      isImage: mapped.isImage,
      sizeBytes,
    });
  }

  return proofs.sort((a, b) => a.file.localeCompare(b.file));
}

function phaseSortBucket(phase: CandidatePhase): number {
  if (phase !== "shortlisted" && !TERMINAL_CANDIDATE_PHASES.has(phase)) return 0; // Active
  if (phase === "failed" || phase === "unverified") return 1;
  if (phase === "draft-pr-opened" || phase === "dry-run-verified") return 2;
  if (phase === "not-pursued") return 3;
  return 4; // shortlisted
}

function sortCandidateEntries(entries: MonitorCandidateEntry[]): MonitorCandidateEntry[] {
  return [...entries].sort((a, b) => {
    const bucketDiff = phaseSortBucket(a.state.phase) - phaseSortBucket(b.state.phase);
    if (bucketDiff !== 0) return bucketDiff;
    if (a.state.repo !== b.state.repo) return a.state.repo.localeCompare(b.state.repo);
    return a.state.slug.localeCompare(b.state.slug);
  });
}

export function listRuns(stateRoot: string, now: Date = new Date()): RunSummaryItem[] {
  const root = runsDir(stateRoot);
  if (!existsSync(root)) return [];

  let dirs: string[];
  try {
    dirs = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && isSafeSegment(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }

  const runs: RunSummaryItem[] = [];
  for (const dirRunId of dirs) {
    try {
      const contained = resolveContainedPath(root, [dirRunId], "dir");
      if (!contained.ok || !contained.path) continue;
      const runDir = contained.path;
      const meta = readContainedJsonSafe<RunMeta>(runDir, "run.json");
      const discovery = readContainedJsonSafe<DiscoverResult>(runDir, "discovery.json");
      const repoStates = readContainedRepoStates(runDir).map((r) => r.state);
      const candStates = readContainedCandidateStates(runDir).map((c) => c.state);
      const counts = computePruneScoreboardCounts(meta, discovery, repoStates, candStates, now);
      runs.push({
        runId: dirRunId,
        mode: typeof meta?.mode === "string" ? meta.mode : "unknown",
        startedAt: typeof meta?.startedAt === "string" ? meta.startedAt : undefined,
        finishedAt: typeof meta?.finishedAt === "string" ? meta.finishedAt : undefined,
        active: Boolean(meta && !meta.finishedAt),
        ...(meta?.fromAuditRunId ? { fromAuditRunId: meta.fromAuditRunId } : {}),
        scope: {
          repos: Array.isArray(meta?.repos) ? meta.repos : [],
          ...(typeof meta?.owner === "string" ? { owner: meta.owner } : {}),
          ...(meta?.here ? { here: true } : {}),
        },
        counts,
        hasReportMd: hasRegularFile(runDir, "report.md"),
        hasReportHtml: hasRegularFile(runDir, "report.html"),
      });
    } catch {
      // Isolate per-run read errors so one corrupt run never breaks /api/runs.
    }
  }
  return runs;
}

function safeCandidateView(
  ...args: Parameters<typeof buildCandidateViewExtras>
): CandidateViewExtras {
  try {
    return buildCandidateViewExtras(...args);
  } catch {
    return {
      verifierLabel: "",
      verifierConcerns: [],
      warningCount: 0,
      blockingCount: 0,
      roundsCount: 0,
      usage: {},
    };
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
  const discovery = readContainedJsonSafe<DiscoverResult>(runDir, "discovery.json");
  const repoItems = readContainedRepoStates(runDir);
  const candItems = readContainedCandidateStates(runDir);
  const repoStates = repoItems.map((r) => r.state);
  const candStates = candItems.map((c) => c.state);

  const counts = computePruneScoreboardCounts(meta, discovery, repoStates, candStates, now);
  const { shortlist, crossRepoOpportunities } = buildFleetShortlist(repoStates, candStates);

  const shortlistByKey = new Map<string, AuditCandidateSummary>();
  for (const item of shortlist) {
    shortlistByKey.set(item.candId, item);
  }

  const repos: MonitorRepoEntry[] = repoItems.map(({ repoId, repoDir, state }) => ({
    repoId,
    state: redactObjectSecrets(state),
    hasInventory: hasRegularFile(repoDir, "inventory.md"),
  }));

  const candidates: MonitorCandidateEntry[] = candItems.map(({ candId, candDir, state }) => {
    const verifier = readContainedVerifier(candDir);
    const inferredProofPath = state.proofPath ? undefined : readProofPathFromDir(candDir);
    const safeState = redactObjectSecrets(
      inferredProofPath ? { ...state, proofPath: inferredProofPath } : state,
    );
    const safeVerifier = verifier ? redactObjectSecrets(verifier) : null;
    const id = candId || candidateKey(state.repo, state.slug);
    return {
      candId: id,
      state: safeState,
      verifier: safeVerifier,
      view: safeCandidateView(meta, safeState, safeVerifier, shortlistByKey.get(id)),
      artifacts: {
        usedSurface: findUsedSurface(candDir) !== null,
        verifierMd: hasRegularFile(candDir, "verifier.md"),
        verifierJson: hasRegularFile(candDir, "verifier.json"),
        workerLog: hasRegularFile(candDir, "worker.log"),
        verifierLog: hasRegularFile(candDir, "verifier.log"),
      },
      proofs: listCandidateProofs(runId, id, candDir),
    };
  });

  return {
    runId,
    meta,
    active: Boolean(meta && !meta.finishedAt),
    counts,
    discovery,
    repos,
    shortlist: redactObjectSecrets(shortlist),
    crossRepoOpportunities: redactObjectSecrets(crossRepoOpportunities),
    decide: redactObjectSecrets(buildRunDecisions(runDir, meta, repoStates, shortlist)),
    osvUpgrades: redactObjectSecrets(collectOsvUpgrades(repoStates)),
    ledgerRechecks: redactObjectSecrets(collectLedgerRechecks(repoStates)),
    previouslyDecided: redactObjectSecrets(collectPreviouslyDecided(repoStates)),
    keptDeps: redactObjectSecrets(collectKeptDeps(repoStates)),
    suggestedGuardrails: redactObjectSecrets(collectSuggestedGuardrails(repoStates)),
    candidates: sortCandidateEntries(candidates),
    view: safeRunView(meta, discovery, repoStates, candStates),
    recentEvents: redactObjectSecrets(readEventsTolerant(runDir, MAX_RECENT_EVENTS)),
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
 * Watches `events.ndjson` (byte-offset tailer) and `run.json` / `repos/*` /
 * `candidates/*` via `fs.watch` + lightweight polling fallback.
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
      // Never crash on transient/corrupt state file reads.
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

  private schedulePoll(): void {
    if (this.closed || this.debounceTimer) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.pollOnce();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private watchDir(dirPath: string): void {
    if (this.watchers.has(dirPath) || this.watchers.size >= MAX_DIR_WATCHERS) return;
    if (!existsSync(dirPath)) return;
    try {
      const watcher = watch(dirPath, { persistent: false }, () => {
        this.schedulePoll();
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
      // Polling handles fallback if fs.watch fails.
    }
  }

  private attachWatchers(): void {
    this.watchDir(this.runDir);
    for (const sub of ["repos", "candidates"]) {
      const subDir = join(this.runDir, sub);
      if (!existsSync(subDir)) continue;
      this.watchDir(subDir);
      try {
        for (const entry of readdirSync(subDir, { withFileTypes: true })) {
          if (entry.isDirectory() && isSafeSegment(entry.name)) {
            this.watchDir(join(subDir, entry.name));
          }
        }
      } catch {
        // Ignore transient directory listing error.
      }
    }
  }

  private tailEvents(emit: boolean): Array<{ seq: number; event: RunEvent }> {
    const check = resolveContainedPath(this.runDir, ["events.ndjson"], "file");
    if (!check.ok || !check.path) return [];

    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(check.path);
    } catch {
      return [];
    }

    if (st.size < this.eventsOffset) {
      this.eventsOffset = 0;
      this.eventsRemainder = "";
    }
    if (st.size === this.eventsOffset) return [];

    const toRead = st.size - this.eventsOffset;
    const buf = Buffer.alloc(toRead);
    let bytesRead = 0;
    let fd: number | null = null;
    try {
      fd = openSync(check.path, "r");
      bytesRead = readSync(fd, buf, 0, toRead, this.eventsOffset);
    } catch {
      return [];
    } finally {
      if (fd !== null) closeSync(fd);
    }
    this.eventsOffset += bytesRead;

    const chunk = this.eventsRemainder + buf.subarray(0, bytesRead).toString("utf8");
    const lines = chunk.split("\n");
    this.eventsRemainder = lines.pop() ?? "";

    const parsed: Array<{ seq: number; event: RunEvent }> = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const ev = JSON.parse(trimmed) as RunEvent;
        if (isPlainObject(ev) && typeof ev.type === "string") {
          this.eventSeq += 1;
          parsed.push({ seq: this.eventSeq, event: ev });
          if (emit) this.onEvent?.(this.eventSeq, redactObjectSecrets(ev));
        }
      } catch {
        // Skip malformed line.
      }
    }
    return parsed;
  }
}

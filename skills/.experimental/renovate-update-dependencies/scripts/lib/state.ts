import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  ExecutionMode,
  HoldRecord,
  PrStateRecord,
  RunEvent,
  RunMeta,
} from "./types.ts";

const HOLD_MARKER_PREFIX = "renovate-update-dependencies:hold";

export function prKey(repo: string, prNumber: number): string {
  const safeRepo = repo.replace(/[^a-zA-Z0-9._-]/g, "__");
  return `${safeRepo}__${prNumber}`;
}

export function holdKey(repo: string, prNumber: number): string {
  return `${repo}#${prNumber}`;
}

export function formatHoldMarker(headSha: string): string {
  return `<!-- ${HOLD_MARKER_PREFIX} sha=${headSha} -->`;
}

export function parseHoldMarker(text: string): string | null {
  const match = text.match(
    /<!--\s*renovate-update-dependencies:hold\s+sha=([0-9a-fA-F]{7,40})\s*-->/,
  );
  return match ? match[1] : null;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

export function generateRunId(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export function runsDir(stateRoot: string): string {
  return join(stateRoot, "runs");
}

export function runDirPath(stateRoot: string, runId: string): string {
  return join(runsDir(stateRoot), runId);
}

export function prDirPath(
  runDir: string,
  repo: string,
  prNumber: number,
): string {
  return join(runDir, "prs", prKey(repo, prNumber));
}

export function initRun(options: {
  stateRoot: string;
  mode: ExecutionMode;
  repos: string[];
  owner?: string;
  configSources: string[];
  keepRuns: number;
  runId?: string;
  now?: Date;
}): { runDir: string; meta: RunMeta } {
  const now = options.now ?? new Date();
  const runId = options.runId ?? generateRunId(now);
  const dir = runDirPath(options.stateRoot, runId);
  mkdirSync(join(dir, "prs"), { recursive: true });

  const meta: RunMeta = {
    runId,
    startedAt: now.toISOString(),
    mode: options.mode,
    scope: {
      repos: [...options.repos],
      ...(options.owner ? { owner: options.owner } : {}),
    },
    stateDir: dir,
    configSources: [...options.configSources],
  };

  writeJsonAtomic(join(dir, "run.json"), meta);
  appendEvent(dir, {
    ts: now.toISOString(),
    type: "run.started",
    runId,
    message: `Started ${options.mode} run (${options.repos.length} repo(s))`,
    data: { mode: options.mode, repos: options.repos },
  });

  if (options.keepRuns > 0) {
    pruneOldRuns(options.stateRoot, options.keepRuns);
  }

  return { runDir: dir, meta };
}

export function pruneOldRuns(stateRoot: string, keepRuns: number): string[] {
  if (keepRuns <= 0) return [];
  const root = runsDir(stateRoot);
  if (!existsSync(root)) return [];

  const entries = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(); // Lexicographic matches YYYYMMDD-HHMMSS-* chronological order.

  if (entries.length <= keepRuns) return [];
  const toDelete = entries.slice(0, entries.length - keepRuns);
  for (const name of toDelete) {
    rmSync(join(root, name), { recursive: true, force: true });
  }
  return toDelete;
}

export function readRunMeta(runDir: string): RunMeta | null {
  const p = join(runDir, "run.json");
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as RunMeta;
}

export function appendEvent(runDir: string, event: RunEvent): void {
  mkdirSync(runDir, { recursive: true });
  const line = `${JSON.stringify(event)}\n`;
  appendFileSync(join(runDir, "events.ndjson"), line, "utf8");
}

export function readEvents(runDir: string): RunEvent[] {
  const p = join(runDir, "events.ndjson");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RunEvent);
}

export function readPrState(
  runDir: string,
  repo: string,
  prNumber: number,
): PrStateRecord | null {
  const p = join(prDirPath(runDir, repo, prNumber), "state.json");
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as PrStateRecord;
}

export function upsertPrState(
  runDir: string,
  repo: string,
  prNumber: number,
  patch: Partial<PrStateRecord>,
  now: Date = new Date(),
): PrStateRecord {
  const dir = prDirPath(runDir, repo, prNumber);
  mkdirSync(join(dir, "proof"), { recursive: true });

  const existing = readPrState(runDir, repo, prNumber);
  const next: PrStateRecord = {
    repo,
    prNumber,
    phase: existing?.phase ?? "queued",
    proofFiles: existing?.proofFiles ?? [],
    ...existing,
    ...patch,
    updatedAt: now.toISOString(),
  };

  if (patch.proofFiles && existing?.proofFiles) {
    next.proofFiles = Array.from(
      new Set([...existing.proofFiles, ...patch.proofFiles]),
    );
  }

  writeJsonAtomic(join(dir, "state.json"), next);
  appendEvent(runDir, {
    ts: next.updatedAt,
    type: patch.phase && patch.phase !== existing?.phase ? "pr.phase" : "pr.updated",
    repo,
    prNumber,
    phase: next.phase,
    message: patch.message,
    data: {
      ...(next.headSha ? { headSha: next.headSha } : {}),
      ...(next.track ? { track: next.track } : {}),
      ...(next.ciState ? { ciState: next.ciState } : {}),
      ...(next.skipReason ? { skipReason: next.skipReason } : {}),
    },
  });

  return next;
}

function holdsIndexPath(stateRoot: string): string {
  return join(stateRoot, "holds.json");
}

export function readHoldIndex(stateRoot: string): Record<string, HoldRecord> {
  const p = holdsIndexPath(stateRoot);
  if (!existsSync(p)) return {};
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export function recordLocalHold(stateRoot: string, record: HoldRecord): void {
  const index = readHoldIndex(stateRoot);
  index[holdKey(record.repo, record.prNumber)] = record;
  writeJsonAtomic(holdsIndexPath(stateRoot), index);
}

export function getLocalHold(
  stateRoot: string,
  repo: string,
  prNumber: number,
): HoldRecord | null {
  const index = readHoldIndex(stateRoot);
  return index[holdKey(repo, prNumber)] ?? null;
}

export function clearLocalHold(
  stateRoot: string,
  repo: string,
  prNumber: number,
): boolean {
  const index = readHoldIndex(stateRoot);
  const k = holdKey(repo, prNumber);
  if (!(k in index)) return false;
  delete index[k];
  writeJsonAtomic(holdsIndexPath(stateRoot), index);
  return true;
}

import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  isRemoteExecutionBackend,
  sandboxProviderDisplayName,
} from "./executors/index.ts";
import {
  VALID_PR_PHASES,
  type DiscoverResult,
  type ExecutionMode,
  type HoldRecord,
  type PrPhase,
  type PrStateRecord,
  type RunEvent,
  type RunLeftoversRecord,
  type RunMeta,
  type RunUsageRecord,
  type VerifierRecord,
} from "./types.ts";

const HOLD_MARKER_PREFIX = "renovate-update-dependencies:hold";

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, Math.max(1, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface FileLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  retryDelayMs?: number;
  /**
   * Whether a lock older than `staleMs` may be taken from a holder whose PID
   * is still alive (default true, for short locks a hung process might hold).
   * Long-running holders such as a git clone pass false.
   */
  expireLiveHolder?: boolean;
}

/**
 * Cross-process advisory lock using atomic `O_CREAT | O_EXCL` (`wx`) lockfile
 * creation. Recovers stale locks left by crashed processes (dead PID or age > staleMs).
 */
function acquireFileLock(lockPath: string, options: FileLockOptions = {}): () => void {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryDelayMs = options.retryDelayMs ?? 15;
  mkdirSync(dirname(lockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;
  const token = JSON.stringify({
    pid: process.pid,
    createdAt: Date.now(),
    nonce: randomBytes(4).toString("hex"),
  });

  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, `${token}\n`, "utf8");
      closeSync(fd);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;

      // Check whether the existing lockfile is stale (crashed process or expired).
      let stale = false;
      try {
        const raw = readFileSync(lockPath, "utf8").trim();
        if (raw) {
          const info = JSON.parse(raw) as { pid?: number; createdAt?: number };
          const alive = typeof info.pid === "number" && isPidAlive(info.pid);
          if (typeof info.pid === "number" && !alive) {
            stale = true;
          } else if (
            (options.expireLiveHolder !== false || !alive) &&
            typeof info.createdAt === "number" &&
            Date.now() - info.createdAt > staleMs
          ) {
            stale = true;
          }
        } else {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) stale = true;
        }
      } catch {
        // Lockfile disappeared or is being initialized; retry normally.
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) stale = true;
        } catch {
          // Already removed.
        }
      }

      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Another process beat us to removing the stale lock.
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for lockfile ${lockPath} after ${timeoutMs}ms`,
        );
      }
      sleepSync(retryDelayMs);
    }
  }

  // Release only our own lock: if it was declared stale and taken over, the
  // file now belongs to the new holder.
  return () => {
    try {
      if (readFileSync(lockPath, "utf8").trim() === token) unlinkSync(lockPath);
    } catch {
      // Best-effort unlock.
    }
  };
}

export function withFileLock<T>(
  lockPath: string,
  fn: () => T,
  options: FileLockOptions = {},
): T {
  const release = acquireFileLock(lockPath, options);
  try {
    return fn();
  } finally {
    release();
  }
}

/**
 * `withFileLock` for async work, such as a git fetch. Waiting blocks this
 * process (it has nothing else to do); pass a `staleMs` longer than the work.
 */
export async function withFileLockAsync<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const release = acquireFileLock(lockPath, { retryDelayMs: 200, ...options });
  try {
    return await fn();
  } finally {
    release();
  }
}

export function isValidPrPhase(phase: string): phase is PrPhase {
  return VALID_PR_PHASES.has(phase as PrPhase);
}

export function prKey(repo: string, prNumber: number): string {
  const safeRepo = repo.toLowerCase().replace(/[^a-z0-9._-]/g, "__");
  return `${safeRepo}__${prNumber}`;
}

export function holdKey(repo: string, prNumber: number): string {
  return `${repo.toLowerCase()}#${prNumber}`;
}

export function formatHoldMarker(headSha: string): string {
  return `<!-- ${HOLD_MARKER_PREFIX} sha=${headSha} -->`;
}

export function parseHoldMarker(text: string): string | null {
  // A marker counts only on a line of its own, so one quoted inside other text
  // (a code span, a sentence) is never read as a hold.
  const match = text.match(
    /^[ \t]*<!--\s*renovate-update-dependencies:hold\s+sha=([0-9a-fA-F]{7,40})\s*-->[ \t]*\r?$/m,
  );
  return match ? match[1] : null;
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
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

export function verifierJsonPath(
  runDir: string,
  repo: string,
  prNumber: number,
): string {
  return join(prDirPath(runDir, repo, prNumber), "verifier.json");
}

export function verifierMdPath(
  runDir: string,
  repo: string,
  prNumber: number,
): string {
  return join(prDirPath(runDir, repo, prNumber), "verifier.md");
}

export function initRun(options: {
  stateRoot: string;
  mode: ExecutionMode;
  repos: string[];
  owner?: string;
  configSources: string[];
  keepRuns: number;
  agents?: RunMeta["agents"];
  /** Raw global config at start; written to `<runDir>/config.json` for every later command. */
  configSnapshot?: Record<string, unknown>;
  /** `--set` overrides for this run only. */
  configOverrides?: Record<string, unknown>;
  skill?: RunMeta["skill"];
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
    ...(options.configOverrides && Object.keys(options.configOverrides).length > 0
      ? { configOverrides: options.configOverrides }
      : {}),
    ...(options.skill ? { skill: options.skill } : {}),
    ...(options.agents ? { agents: options.agents } : {}),
  };

  if (options.configSnapshot) {
    writeJsonAtomic(join(dir, "config.json"), options.configSnapshot);
  }
  writeJsonAtomic(join(dir, "run.json"), meta);
  appendEvent(dir, {
    ts: now.toISOString(),
    type: "run.started",
    runId,
    message: `Started ${options.mode} run (${options.repos.length} repo(s))`,
    data: {
      mode: options.mode,
      repos: options.repos,
      ...(options.agents ? { agents: options.agents } : {}),
    },
  });

  if (options.keepRuns > 0) {
    pruneOldRuns(options.stateRoot, options.keepRuns);
  }

  return { runDir: dir, meta };
}

export function finishRun(runDir: string, now: Date = new Date()): RunMeta | null {
  const metaPath = join(runDir, "run.json");
  return withFileLock(`${metaPath}.lock`, () => {
    const existing = readRunMeta(runDir);
    if (!existing) return null;
    const next: RunMeta = {
      ...existing,
      finishedAt: now.toISOString(),
    };
    writeJsonAtomic(metaPath, next);
    appendEvent(runDir, {
      ts: next.finishedAt!,
      type: "run.finished",
      runId: existing.runId,
      message: `Finished ${existing.mode} run`,
    });
    return next;
  });
}

/** Stores what the end-of-run sweep stopped (written by `report --finalize`). */
export function setRunLeftovers(runDir: string, leftovers: RunLeftoversRecord): RunMeta | null {
  const metaPath = join(runDir, "run.json");
  return withFileLock(`${metaPath}.lock`, () => {
    const existing = readRunMeta(runDir);
    if (!existing) return null;
    const next: RunMeta = { ...existing, leftovers };
    writeJsonAtomic(metaPath, next);
    return next;
  });
}

/** Stores session stats in run.json (written by `report --finalize`). */
export function setRunUsage(runDir: string, usage: RunUsageRecord): RunMeta | null {
  const metaPath = join(runDir, "run.json");
  return withFileLock(`${metaPath}.lock`, () => {
    const existing = readRunMeta(runDir);
    if (!existing) return null;
    const next: RunMeta = { ...existing, usage };
    writeJsonAtomic(metaPath, next);
    return next;
  });
}

export const PRUNE_PROTECT_ACTIVE_MS = 24 * 60 * 60 * 1000;

function isRecentlyActiveUnfinished(runDir: string, now: number): boolean {
  try {
    const meta = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8")) as RunMeta;
    if (meta.finishedAt) return false;
    let last = Date.parse(meta.startedAt) || 0;
    const events = join(runDir, "events.ndjson");
    if (existsSync(events)) last = Math.max(last, statSync(events).mtimeMs);
    return now - last < PRUNE_PROTECT_ACTIVE_MS;
  } catch {
    return false;
  }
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
  // Never delete a run another session may still be using: an unfinished run
  // with activity in the last day is kept even past `keepRuns`.
  const now = Date.now();
  const toDelete = entries
    .slice(0, entries.length - keepRuns)
    .filter((name) => !isRecentlyActiveUnfinished(join(root, name), now));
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

export function writeDiscoveryResult(
  runDir: string,
  result: DiscoverResult,
): string {
  const p = join(runDir, "discovery.json");
  writeJsonAtomic(p, result);
  return p;
}

export function readDiscoveryResult(runDir: string): DiscoverResult | null {
  const p = join(runDir, "discovery.json");
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf8")) as DiscoverResult;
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

export function listPrStates(runDir: string): PrStateRecord[] {
  const prsRoot = join(runDir, "prs");
  if (!existsSync(prsRoot)) return [];
  const records: PrStateRecord[] = [];
  for (const entry of readdirSync(prsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const statePath = join(prsRoot, entry.name, "state.json");
    if (!existsSync(statePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf8")) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof (parsed as PrStateRecord).repo === "string" &&
        typeof (parsed as PrStateRecord).prNumber === "number" &&
        typeof (parsed as PrStateRecord).phase === "string"
      ) {
        records.push(parsed as PrStateRecord);
      }
    } catch {
      // Skip malformed partial file if any.
    }
  }
  return records.sort((a, b) => {
    if (a.repo !== b.repo) return a.repo.localeCompare(b.repo);
    return a.prNumber - b.prNumber;
  });
}

const MAX_PROOF_NAMES = 5;
// Letters and digits in any script, plus common file-name punctuation; no
// colon, slash, quote or angle bracket.
const PROOF_NAME = /^[\p{L}\p{N}\p{M}_@+()[\] .,#~-]{1,120}$/u;

/**
 * Short notes describing what a state update changed, for the step log in the
 * monitor and report. Only facts a reader can't get from the phase alone are
 * described: fields that are new or different from `existing`. A note the
 * update's own `message` already says is left out: the message contains the
 * note itself (`Blind verifier: APPROVE — …`) or the phrase given for that
 * field (`CI green on …` for `CI: green`). Bare values are never matched, so
 * "Nothing to migrate" doesn't hide `Track: migrate`.
 */
export function describePrChange(
  existing: PrStateRecord | null,
  patch: Partial<PrStateRecord>,
): string[] {
  const notes: string[] = [];
  const said = patch.message ?? "";
  const add = (note: string, ...phrases: string[]): void => {
    if ([note, ...phrases].some((p) => said.includes(p))) return;
    notes.push(note);
  };
  const changed = <K extends keyof PrStateRecord>(key: K): boolean =>
    patch[key] !== undefined && patch[key] !== null && patch[key] !== existing?.[key];

  if (changed("track")) add(`Track: ${patch.track}`);
  // `discover` says "Skipped during discovery: cooldown".
  if (changed("skipReason")) add(`Skip reason: ${patch.skipReason}`, `: ${patch.skipReason}`);
  // Free text is matched whole: a message quoting the summary or reason already says it.
  if (changed("refactorSummary")) add(`Summary: ${patch.refactorSummary}`, patch.refactorSummary!);
  if (patch.diffScope && patch.diffScope.checkedAt !== existing?.diffScope?.checkedAt) {
    const d = patch.diffScope;
    const files = `${d.changedFiles.length} file${d.changedFiles.length === 1 ? "" : "s"} changed`;
    const forbidden = d.forbiddenTouches.length ? `; forbidden: ${d.forbiddenTouches.join(", ")}` : "";
    notes.push(`Diff scope: ${files}${d.hasEdits ? " (agent edits)" : ""}${forbidden}`);
  }
  if (changed("diffStats")) add(`Diff: ${patch.diffStats}`, patch.diffStats!);
  if (patch.proofFiles?.length) {
    const had = new Set(existing?.proofFiles ?? []);
    // Only plain file names: a registered path is a string from the agent,
    // and the note is shown verbatim in the monitor and the report.
    // A name that isn't plain is counted but not shown.
    const added = patch.proofFiles.filter((f) => !had.has(f));
    const names = added.map((f) => basename(f)).filter((name) => PROOF_NAME.test(name));
    const shown = names.slice(0, MAX_PROOF_NAMES);
    const more = added.length - shown.length;
    if (shown.length) notes.push(`Proof added: ${shown.join(", ")}${more ? ` +${more} more` : ""}`);
    else if (added.length) notes.push(`Proof added: ${added.length} file${added.length === 1 ? "" : "s"}`);
  }
  if (
    patch.verifierVerdict &&
    (patch.verifierVerdict !== existing?.verifierVerdict ||
      (patch.verifierApprovedSha !== undefined && patch.verifierApprovedSha !== existing?.verifierApprovedSha))
  ) {
    add(`Blind verifier: ${patch.verifierVerdict}`);
  }
  // `ci-wait` messages start "CI green on …", "CI failed on …" and so on.
  if (changed("ciState")) add(`CI: ${patch.ciState}`, `CI ${patch.ciState}`);
  if (changed("holdReason")) add(`Hold: ${patch.holdReason}`, patch.holdReason!);
  if (changed("execution") && isRemoteExecutionBackend(patch.execution)) {
    notes.push(`Project commands run in a ${sandboxProviderDisplayName(patch.execution!)} sandbox`);
  }
  notes.push(...describeSandboxChange(existing?.sandbox, patch.sandbox));
  const hadHistory = new Set((existing?.sandboxHistory ?? []).map((h) => h.id));
  for (const h of patch.sandboxHistory ?? []) {
    if (hadHistory.has(h.id) || !h.replacedReason || h.replacedReason === "deleted") continue;
    notes.push(`Sandbox replaced: ${SANDBOX_ID.test(h.id) ? h.id : "sandbox"}: ${sandboxCommandLabel(h.replacedReason, 200)}`);
  }
  return notes;
}

const SANDBOX_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A command as one short line (it comes from the agent and is shown verbatim). */
export function sandboxCommandLabel(command: string, max = 80): string {
  const line = command.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function describeSandboxChange(before: PrStateRecord["sandbox"], after: PrStateRecord["sandbox"]): string[] {
  if (!after) return [];
  const notes: string[] = [];
  const id = SANDBOX_ID.test(after.id) ? after.id : "sandbox";
  if (after.id !== before?.id) {
    notes.push(`Sandbox started: ${id} (${sandboxProviderDisplayName(after.provider)}, ${after.type})`);
  }
  if (after.deletedAt && !before?.deletedAt) {
    const mins = (Date.parse(after.deletedAt) - Date.parse(after.createdAt)) / 60_000;
    notes.push(`Sandbox deleted: ${id}${Number.isFinite(mins) && mins >= 0 ? ` after ${mins < 1 ? "<1" : Math.round(mins)} min` : ""}`);
  }
  if (after.deleteError && after.deleteError !== before?.deleteError) {
    notes.push(`Sandbox delete failed: ${sandboxCommandLabel(after.deleteError, 160)}`);
  }
  const last = after.lastCommand;
  if (last && last.startedAt !== before?.lastCommand?.startedAt) {
    notes.push(`In sandbox: ${last.command} → exit ${last.exitCode} (${(last.durationMs / 1000).toFixed(1)}s)`);
  }
  const hadBg = new Set((before?.background ?? []).map((b) => b.processId));
  for (const b of after.background ?? []) {
    if (!hadBg.has(b.processId)) notes.push(`In sandbox, in the background: ${b.command} (process ${b.processId})`);
  }
  return notes;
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
  const statePath = join(dir, "state.json");

  return withFileLock(`${statePath}.lock`, () => {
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

    writeJsonAtomic(statePath, next);
    const details = describePrChange(existing, patch);
    appendEvent(runDir, {
      ts: next.updatedAt,
      type:
        patch.phase && patch.phase !== existing?.phase
          ? "pr.phase"
          : "pr.updated",
      repo,
      prNumber,
      phase: next.phase,
      message: patch.message,
      ...(details.length ? { details } : {}),
      data: {
        ...(next.headSha ? { headSha: next.headSha } : {}),
        ...(next.track ? { track: next.track } : {}),
        ...(next.ciState ? { ciState: next.ciState } : {}),
        ...(next.skipReason ? { skipReason: next.skipReason } : {}),
      },
    });

    return next;
  });
}

/**
 * Writes `verifier.json` (the latest verdict, which gates merging) and keeps a
 * copy of every round as `verifier-r<N>.json` / `verifier-r<N>.md`, so earlier
 * rounds' findings survive the next review.
 */
export function writeVerifierRecord(
  runDir: string,
  repo: string,
  prNumber: number,
  record: VerifierRecord,
): string {
  const dir = prDirPath(runDir, repo, prNumber);
  mkdirSync(dir, { recursive: true });
  const p = verifierJsonPath(runDir, repo, prNumber);
  withFileLock(`${p}.lock`, () => {
    writeJsonAtomic(p, record);
    const round = readdirSync(dir).filter((f) => /^verifier-r\d+\.json$/.test(f)).length + 1;
    writeJsonAtomic(join(dir, `verifier-r${round}.json`), record);
    if (record.verifierFile && existsSync(record.verifierFile)) {
      copyFileSync(record.verifierFile, join(dir, `verifier-r${round}.md`));
    }
  });
  return p;
}

export function readVerifierRecord(
  runDir: string,
  repo: string,
  prNumber: number,
): VerifierRecord | null {
  const p = verifierJsonPath(runDir, repo, prNumber);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as VerifierRecord;
  } catch {
    return null;
  }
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
  const p = holdsIndexPath(stateRoot);
  withFileLock(`${p}.lock`, () => {
    const index = readHoldIndex(stateRoot);
    index[holdKey(record.repo, record.prNumber)] = record;
    writeJsonAtomic(p, index);
  });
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
  const p = holdsIndexPath(stateRoot);
  return withFileLock(`${p}.lock`, () => {
    const index = readHoldIndex(stateRoot);
    const k = holdKey(repo, prNumber);
    if (!(k in index)) return false;
    delete index[k];
    writeJsonAtomic(p, index);
    return true;
  });
}

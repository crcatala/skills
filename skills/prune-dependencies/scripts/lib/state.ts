import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  VALID_CANDIDATE_PHASES,
  VALID_REPO_PHASES,
  type AgentUsageRecord,
  type AuditCandidateSummary,
  type CandidatePhase,
  type CandidateStateRecord,
  type DiscoverResult,
  type PruneMode,
  type RepoAuditPhase,
  type RepoStateRecord,
  type RunAgentRecord,
  type RunEvent,
  type RunLeftoversRecord,
  type RunMeta,
  type RunUsageRecord,
  type SkillBuild,
  type SpawnRole,
  type VerifierRecord,
  type VerifierVerdict,
} from "./types.ts";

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
  expireLiveHolder?: boolean;
}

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
          // Another process beat us.
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lockfile ${lockPath} after ${timeoutMs}ms`);
      }
      sleepSync(retryDelayMs);
    }
  }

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

export function isValidRepoPhase(phase: string): phase is RepoAuditPhase {
  return VALID_REPO_PHASES.has(phase as RepoAuditPhase);
}

/** The candidate phase a persisted verdict leads to (REJECT stays put until the orchestrator records `not-pursued`). */
export function phaseAfterVerdict(verdict: VerifierVerdict): "verified" | "working" | undefined {
  if (verdict === "APPROVE") return "verified";
  if (verdict === "REQUEST_CHANGES") return "working";
  return undefined;
}

export function isValidCandidatePhase(phase: string): phase is CandidatePhase {
  return VALID_CANDIDATE_PHASES.has(phase as CandidatePhase);
}

export function repoKey(repo: string): string {
  return repo.toLowerCase().replace(/[^a-z0-9._-]/g, "__");
}

export function candidateSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/^@/, "at-")
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || slug === "." || slug === "..") {
    throw new Error(`Invalid candidate slug: "${raw}"`);
  }
  return slug;
}

export function candidateKey(repo: string, slug: string): string {
  return `${repoKey(repo)}--${candidateSlug(slug)}`;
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

export function repoDirPath(runDir: string, repo: string): string {
  return join(runDir, "repos", repoKey(repo));
}

export function candidateDirPath(runDir: string, repo: string, slug: string): string {
  return join(runDir, "candidates", candidateKey(repo, slug));
}

export function candidateProofDir(runDir: string, repo: string, slug: string): string {
  return join(candidateDirPath(runDir, repo, slug), "proof");
}

export function candidatePrBodyPath(runDir: string, repo: string, slug: string): string {
  return join(runDir, "pr", `${candidateKey(repo, slug)}.md`);
}

export function verifierMdPath(runDir: string, repo: string, slug: string): string {
  return join(candidateDirPath(runDir, repo, slug), "verifier.md");
}

export function verifierJsonPath(runDir: string, repo: string, slug: string): string {
  return join(candidateDirPath(runDir, repo, slug), "verifier.json");
}

export function pruneOldRuns(stateRoot: string, keepRuns: number): string[] {
  const root = runsDir(stateRoot);
  if (!existsSync(root) || keepRuns < 1) return [];
  const entries = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();
  const removed: string[] = [];
  for (const name of entries.slice(keepRuns)) {
    const dir = join(root, name);
    // Never delete an active/unfinished run so concurrent leases and proofs stay intact.
    const meta = readRunMeta(dir);
    if (meta && !meta.finishedAt) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Best-effort cleanup.
    }
  }
  return removed;
}

export function initRun(options: {
  stateRoot: string;
  mode: PruneMode;
  repos: string[];
  owner?: string;
  here?: boolean;
  fromAuditRunId?: string;
  configSources: string[];
  keepRuns: number;
  agents?: Partial<Record<SpawnRole, RunAgentRecord>>;
  configSnapshot?: Record<string, unknown>;
  configOverrides?: Record<string, string>;
  skill?: SkillBuild;
  runId?: string;
  now?: Date;
}): { runDir: string; meta: RunMeta } {
  const now = options.now ?? new Date();
  const runId = options.runId ?? generateRunId(now);
  const runDir = runDirPath(options.stateRoot, runId);
  mkdirSync(join(runDir, "repos"), { recursive: true });
  mkdirSync(join(runDir, "candidates"), { recursive: true });
  mkdirSync(join(runDir, "pr"), { recursive: true });

  const meta: RunMeta = {
    runId,
    startedAt: now.toISOString(),
    mode: options.mode,
    ...(options.fromAuditRunId ? { fromAuditRunId: options.fromAuditRunId } : {}),
    repos: options.repos,
    ...(options.owner ? { owner: options.owner } : {}),
    ...(options.here ? { here: true } : {}),
    configSources: options.configSources,
    ...(options.configOverrides && Object.keys(options.configOverrides).length > 0
      ? { configOverrides: options.configOverrides }
      : {}),
    ...(options.agents ? { agents: options.agents } : {}),
    ...(options.skill ? { skill: options.skill } : {}),
  };

  writeJsonAtomic(join(runDir, "run.json"), meta);
  writeJsonAtomic(join(runDir, "config.json"), options.configSnapshot ?? {});
  appendEvent(runDir, {
    ts: now.toISOString(),
    type: "run-started",
    message: `Started ${meta.mode} run ${runId}`,
    data: {
      mode: meta.mode,
      repos: meta.repos,
      ...(meta.owner ? { owner: meta.owner } : {}),
      ...(meta.fromAuditRunId ? { fromAuditRunId: meta.fromAuditRunId } : {}),
    },
  });

  pruneOldRuns(options.stateRoot, options.keepRuns);
  return { runDir, meta };
}

export function readRunMeta(runDir: string): RunMeta | null {
  const path = join(runDir, "run.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RunMeta;
  } catch {
    return null;
  }
}

export function updateRunMeta(
  runDir: string,
  updater: (meta: RunMeta) => RunMeta,
): RunMeta | null {
  const path = join(runDir, "run.json");
  if (!existsSync(path)) return null;
  return withFileLock(`${path}.lock`, () => {
    const cur = readRunMeta(runDir);
    if (!cur) return null;
    const next = updater(cur);
    writeJsonAtomic(path, next);
    return next;
  });
}

export function finishRun(runDir: string, now: Date = new Date()): RunMeta | null {
  const updated = updateRunMeta(runDir, (meta) => ({
    ...meta,
    finishedAt: meta.finishedAt ?? now.toISOString(),
  }));
  if (updated) {
    appendEvent(runDir, {
      ts: now.toISOString(),
      type: "run-finished",
      message: `Finished run ${updated.runId}`,
    });
  }
  return updated;
}

export function setRunLeftovers(
  runDir: string,
  leftovers: RunLeftoversRecord,
): RunMeta | null {
  return updateRunMeta(runDir, (meta) => ({ ...meta, leftovers }));
}

export function setRunUsage(
  runDir: string,
  usage: RunUsageRecord,
): RunMeta | null {
  return updateRunMeta(runDir, (meta) => ({ ...meta, usage }));
}

export function appendEvent(runDir: string, event: RunEvent): void {
  const file = join(runDir, "events.ndjson");
  mkdirSync(dirname(file), { recursive: true });
  withFileLock(`${file}.lock`, () => {
    appendFileSync(file, `${JSON.stringify(event)}\n`, "utf8");
  });
}

export function readEvents(runDir: string): RunEvent[] {
  const file = join(runDir, "events.ndjson");
  if (!existsSync(file)) return [];
  const out: RunEvent[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as RunEvent);
    } catch {
      // Skip malformed line.
    }
  }
  return out;
}

export function writeDiscoveryResult(runDir: string, result: DiscoverResult): void {
  writeJsonAtomic(join(runDir, "discovery.json"), result);
}

export function readDiscoveryResult(runDir: string): DiscoverResult | null {
  const p = join(runDir, "discovery.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as DiscoverResult;
  } catch {
    return null;
  }
}

export function readRepoState(runDir: string, repo: string): RepoStateRecord | null {
  const p = join(repoDirPath(runDir, repo), "state.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as RepoStateRecord;
  } catch {
    return null;
  }
}

export function upsertRepoState(
  runDir: string,
  repo: string,
  patch: Partial<RepoStateRecord>,
  now: Date = new Date(),
): RepoStateRecord {
  const p = join(repoDirPath(runDir, repo), "state.json");
  return withFileLock(`${p}.lock`, () => {
    const existing = readRepoState(runDir, repo);
    const next: RepoStateRecord = {
      repo,
      phase: "discovered",
      ...existing,
      ...patch,
      updatedAt: now.toISOString(),
    };
    writeJsonAtomic(p, next);
    return next;
  });
}

export function listRepoStates(runDir: string): RepoStateRecord[] {
  const root = join(runDir, "repos");
  if (!existsSync(root)) return [];
  const out: RepoStateRecord[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const p = join(root, entry.name, "state.json");
    if (!existsSync(p)) continue;
    try {
      out.push(JSON.parse(readFileSync(p, "utf8")) as RepoStateRecord);
    } catch {
      // Skip unreadable state.
    }
  }
  return out.sort((a, b) => a.repo.localeCompare(b.repo));
}

export function readCandidateState(
  runDir: string,
  repo: string,
  slug: string,
): CandidateStateRecord | null {
  const p = join(candidateDirPath(runDir, repo, slug), "state.json");
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as CandidateStateRecord;
  } catch {
    return null;
  }
}

export function upsertCandidateState(
  runDir: string,
  repo: string,
  slug: string,
  patch: Partial<CandidateStateRecord>,
  now: Date = new Date(),
): CandidateStateRecord {
  const normSlug = candidateSlug(slug);
  const p = join(candidateDirPath(runDir, repo, normSlug), "state.json");
  return withFileLock(`${p}.lock`, () => {
    const existing = readCandidateState(runDir, repo, normSlug);
    const next: CandidateStateRecord = {
      repo,
      slug: normSlug,
      phase: "shortlisted",
      ...existing,
      ...patch,
      updatedAt: now.toISOString(),
    };
    writeJsonAtomic(p, next);
    return next;
  });
}

/**
 * Drop `shortlisted` candidate stubs for `repo` whose slug is not in `keepSlugs`.
 * Shortlist items can be emitted as research progresses, so the final
 * `audited` shortlist may no longer contain an earlier item. Only untouched
 * stubs are removed: anything that reached Phase B keeps its state.
 */
export function pruneStaleShortlistedCandidates(
  runDir: string,
  repo: string,
  keepSlugs: ReadonlySet<string>,
): string[] {
  const removed: string[] = [];
  for (const state of listCandidateStates(runDir)) {
    if (state.repo !== repo || state.phase !== "shortlisted" || keepSlugs.has(state.slug)) continue;
    const dir = candidateDirPath(runDir, repo, state.slug);
    const p = join(dir, "state.json");
    const dropped = withFileLock(`${p}.lock`, () => {
      const current = readCandidateState(runDir, repo, state.slug);
      if (!current || current.phase !== "shortlisted") return false;
      unlinkSync(p);
      return true;
    });
    if (!dropped) continue;
    removed.push(state.slug);
    try {
      if (readdirSync(dir).length === 0) rmdirSync(dir);
    } catch {
      // Leave a non-empty or racing directory alone.
    }
  }
  return removed;
}

export function recordCandidateUsage(
  runDir: string,
  repo: string,
  slug: string,
  role: SpawnRole,
  updater: (prev: AgentUsageRecord | undefined) => AgentUsageRecord,
  extra?: Partial<Pick<CandidateStateRecord, "harness" | "model" | "effort">>,
  now: Date = new Date(),
): CandidateStateRecord {
  const normSlug = candidateSlug(slug);
  const p = join(candidateDirPath(runDir, repo, normSlug), "state.json");
  return withFileLock(`${p}.lock`, () => {
    const existing = readCandidateState(runDir, repo, normSlug);
    const prevUsage = existing?.usage ?? {};
    const nextRoleUsage = updater(prevUsage[role]);
    const next: CandidateStateRecord = {
      repo,
      slug: normSlug,
      phase: "working",
      ...existing,
      ...(extra ?? {}),
      usage: { ...prevUsage, [role]: nextRoleUsage },
      updatedAt: now.toISOString(),
    };
    writeJsonAtomic(p, next);
    return next;
  });
}

export function listCandidateStates(runDir: string): CandidateStateRecord[] {
  const root = join(runDir, "candidates");
  if (!existsSync(root)) return [];
  const out: CandidateStateRecord[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const p = join(root, entry.name, "state.json");
    if (!existsSync(p)) continue;
    try {
      out.push(JSON.parse(readFileSync(p, "utf8")) as CandidateStateRecord);
    } catch {
      // Skip unreadable state.
    }
  }
  return out.sort((a, b) =>
    `${a.repo}:${a.slug}`.localeCompare(`${b.repo}:${b.slug}`),
  );
}

export function writeVerifierRecord(
  runDir: string,
  repo: string,
  slug: string,
  record: VerifierRecord,
): void {
  writeJsonAtomic(verifierJsonPath(runDir, repo, slug), record);
  upsertCandidateState(runDir, repo, slug, { verifier: record });
}

export function readVerifierRecord(
  runDir: string,
  repo: string,
  slug: string,
): VerifierRecord | null {
  const p = verifierJsonPath(runDir, repo, slug);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as VerifierRecord;
  } catch {
    return null;
  }
}

/**
 * Loads shortlisted candidates from a prior audit run (`--from-audit <runId>`)
 * so Phase B can execute selected candidates without re-running Phase A.
 */
const SAFE_RUN_ID = /^[A-Za-z0-9_.-]+$/;

export function loadAuditCandidates(
  stateRoot: string,
  auditRunId: string,
): {
  auditRunDir: string;
  auditMeta: RunMeta;
  repoStates: RepoStateRecord[];
  candidates: Array<{ repo: string; candidate: AuditCandidateSummary }>;
  /** Repos whose audit never reached `audited`; a partial shortlist from them is not loaded. */
  unfinishedRepos: string[];
} {
  if (!SAFE_RUN_ID.test(auditRunId) || auditRunId === "." || auditRunId === "..") {
    throw new Error(`Invalid audit run id: "${auditRunId}"`);
  }
  const auditRunDir = runDirPath(stateRoot, auditRunId);
  const auditMeta = readRunMeta(auditRunDir);
  if (!auditMeta) {
    throw new Error(`Audit run "${auditRunId}" not found under ${runsDir(stateRoot)}`);
  }
  // Shortlist items are emitted while research runs, so only a finished audit's
  // shortlist is final; an interrupted repo's partial one must not reach the gate.
  const allStates = listRepoStates(auditRunDir);
  const repoStates = allStates.filter((rs) => rs.phase === "audited");
  const unfinishedRepos = allStates
    .filter((rs) => rs.phase !== "audited" && rs.phase !== "repo-busy" && rs.phase !== "skipped")
    .map((rs) => rs.repo);
  const candidates: Array<{ repo: string; candidate: AuditCandidateSummary }> = [];
  for (const repoState of repoStates) {
    for (const candidate of repoState.shortlist ?? []) {
      candidates.push({ repo: repoState.repo, candidate });
    }
  }
  return { auditRunDir, auditMeta, repoStates, candidates, unfinishedRepos };
}

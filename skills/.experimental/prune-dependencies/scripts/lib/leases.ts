import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readRunMeta, repoKey, runDirPath, withFileLock, writeJsonAtomic } from "./state.ts";
import type { PruneMode, RunMeta } from "./types.ts";

/**
 * Per-repo leases between runs on one machine.
 * Writing runs (`draft-pr`) claim each repo before pushing or creating PRs;
 * read-only runs (`audit-only`, `dry-run`) never claim and are never blocked.
 */
export const LEASE_IDLE_MS = 2 * 60 * 60 * 1000;

export interface RepoLease {
  repo: string;
  runId: string;
  mode: PruneMode;
  acquiredAt: string;
  renewedAt: string;
}

export type LeaseClaim =
  | { ok: true; lease: RepoLease }
  | { ok: false; holder: RepoLease; idleMinutes: number };

export function writesToGitHub(mode: PruneMode): boolean {
  return mode === "draft-pr";
}

function leasesDir(stateRoot: string): string {
  return join(stateRoot, "leases");
}

function leasePath(stateRoot: string, repo: string): string {
  return join(leasesDir(stateRoot), `${repoKey(repo)}.json`);
}

/** `<stateRoot>/runs/<runId>` -> `<stateRoot>`; undefined for other layouts. */
export function stateRootForRunDir(runDir: string): string | undefined {
  const parent = dirname(resolve(runDir));
  return basename(parent) === "runs" ? dirname(parent) : undefined;
}

function readLease(path: string): RepoLease | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as RepoLease;
    return typeof parsed.runId === "string" && typeof parsed.repo === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function holderIdleMs(stateRoot: string, lease: RepoLease, now: number): number | null {
  const runDir = runDirPath(stateRoot, lease.runId);
  let meta: RunMeta | null = null;
  try {
    meta = readRunMeta(runDir);
  } catch {
    meta = null;
  }
  if (!meta || meta.finishedAt) return null;
  let last = Date.parse(lease.renewedAt) || 0;
  const events = join(runDir, "events.ndjson");
  if (existsSync(events)) last = Math.max(last, statSync(events).mtimeMs);
  const idle = now - last;
  return idle < LEASE_IDLE_MS ? idle : null;
}

export function claimRepoLease(options: {
  stateRoot: string;
  repo: string;
  runId: string;
  mode: PruneMode;
  now?: Date;
}): LeaseClaim {
  const now = options.now ?? new Date();
  const path = leasePath(options.stateRoot, options.repo);
  return withFileLock(`${path}.lock`, () => {
    const existing = existsSync(path) ? readLease(path) : null;
    if (existing && existing.runId !== options.runId) {
      const idle = holderIdleMs(options.stateRoot, existing, now.getTime());
      if (idle !== null) {
        return { ok: false, holder: existing, idleMinutes: Math.floor(idle / 60_000) };
      }
    }
    const lease: RepoLease = {
      repo: options.repo,
      runId: options.runId,
      mode: options.mode,
      acquiredAt: existing?.runId === options.runId ? existing.acquiredAt : now.toISOString(),
      renewedAt: now.toISOString(),
    };
    writeJsonAtomic(path, lease);
    return { ok: true, lease };
  });
}

export function repoBusyMessage(repo: string, claim: Extract<LeaseClaim, { ok: false }>): string {
  return (
    `${repo} is being worked on by run ${claim.holder.runId} (${claim.holder.mode}, last active ${claim.idleMinutes} min ago). ` +
    `It is released when that run finalizes, or after ${LEASE_IDLE_MS / 3_600_000}h idle. ` +
    "Skip this repo or wait; never write to it from two runs at once."
  );
}

export function assertRepoLease(runDir: string, repo: string, mode: PruneMode): void {
  if (!writesToGitHub(mode)) return;
  const stateRoot = stateRootForRunDir(runDir);
  if (!stateRoot) return;
  const claim = claimRepoLease({
    stateRoot,
    repo,
    runId: basename(resolve(runDir)),
    mode,
  });
  if (!claim.ok) throw new Error(repoBusyMessage(repo, claim));
}

export function releaseRunLeases(stateRoot: string, runId: string): string[] {
  const dir = leasesDir(stateRoot);
  if (!existsSync(dir)) return [];
  const released: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    withFileLock(`${path}.lock`, () => {
      const lease = readLease(path);
      if (lease?.runId === runId) {
        unlinkSync(path);
        released.push(lease.repo);
      }
    });
  }
  return released;
}

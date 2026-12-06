/**
 * End-of-run lifecycle finalization, decoupled from Markdown/HTML reporting:
 * releases per-repo leases, stops leftover worktree processes, reaps remote
 * sandboxes, and freezes run metadata (`finishedAt` and session `usage`).
 */
import { existsSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { getCacheRoot, loadConfig } from "./config.ts";
import {
  remoteExecutionBackends,
  requireSandboxProvider,
  type SandboxProvider,
} from "./executors/index.ts";
import { worktreesRoot } from "./git.ts";
import { releaseRunLeases, stateRootForRunDir } from "./leases.ts";
import { stopProcessesUnder } from "./processes.ts";
import { computeRunUsage } from "./run-view.ts";
import { reapRunSandboxes } from "./sandbox.ts";
import { finishRun, listPrStates, readRunMeta, setRunLeftovers, setRunUsage } from "./state.ts";
import type { PrStateRecord, RunMeta } from "./types.ts";

/**
 * Marks the run finished, releases any per-repo leases it holds, and persists
 * session usage totals into `run.json`. Safe to call without rendering reports.
 */
export function finalizeRunState(
  runDir: string,
  options: { now?: Date; states?: PrStateRecord[] } = {},
): RunMeta {
  const now = options.now ?? new Date();
  let meta = readRunMeta(runDir);
  if (!meta) {
    throw new Error(`No run.json found in run directory ${runDir}`);
  }
  meta = finishRun(runDir, now) ?? meta;
  const leaseRoot = stateRootForRunDir(runDir);
  if (leaseRoot) releaseRunLeases(leaseRoot, meta.runId);
  const states = options.states ?? listPrStates(runDir);
  const usage = computeRunUsage(meta, states, now);
  meta = setRunUsage(runDir, usage) ?? { ...meta, usage };
  return meta;
}

/**
 * End-of-run sweep: stop whatever still runs in this run's worktrees (a dev
 * server a Worker never stopped), record it for the report, and remove the
 * run's worktree folder once it is empty.
 */
export async function sweepRunWorktrees(
  runDir: string,
  options: { cacheRoot?: string; stop?: typeof stopProcessesUnder } = {},
): Promise<void> {
  const meta = readRunMeta(runDir);
  if (!meta) return;
  const root = join(worktreesRoot(options.cacheRoot ?? getCacheRoot()), meta.runId);
  const { stopped, survived } = await (options.stop ?? stopProcessesUnder)([root]);
  const brief = (p: { pid: number; args: string; cwd?: string }) => ({ pid: p.pid, args: p.args, ...(p.cwd ? { cwd: p.cwd } : {}) });
  if (stopped.length > 0 || survived.length > 0 || meta.leftovers) {
    setRunLeftovers(runDir, {
      checkedAt: new Date().toISOString(),
      // A second finalize keeps what the first one stopped.
      stopped: [...(meta.leftovers?.stopped ?? []), ...stopped.map(brief)],
      survived: survived.map(brief),
    });
  }
  try {
    if (existsSync(root) && readdirSync(root).length === 0) rmdirSync(root);
  } catch {
    // Not empty after all, or already gone.
  }
}

/**
 * End-of-run sandbox sweep: delete every remote sandbox the run recorded or
 * named. Skipped (no provider call) when the run never used remote execution.
 */
export async function sweepRunSandboxes(
  runDir: string,
  options: { provider?: SandboxProvider } = {},
): Promise<{ deleted: string[]; failed: Array<{ id: string; error: string }> } | { error: string } | undefined> {
  const backends = new Set<string>();
  for (const s of listPrStates(runDir)) {
    if (s.sandbox && !s.sandbox.deletedAt) backends.add(s.sandbox.provider);
  }
  try {
    for (const b of remoteExecutionBackends(loadConfig({ runDir }))) backends.add(b);
  } catch {
    // Missing or unreadable config snapshot; still sweep any live recorded sandboxes.
  }
  if (backends.size === 0) return undefined;
  const stateRoot = stateRootForRunDir(runDir);
  if (!stateRoot) return { error: `cannot find the state root of ${runDir}` };
  try {
    const providers = options.provider
      ? [options.provider]
      : [...backends].map((b) => requireSandboxProvider(b));
    const deleted: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const provider of providers) {
      const res = await reapRunSandboxes(provider, runDir, stateRoot);
      deleted.push(...res.deleted);
      failed.push(...res.failed);
    }
    return { deleted, failed };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** Runs async end-of-run sweeps (worktree processes + remote sandboxes). */
export async function sweepRunResources(
  runDir: string,
  options: { cacheRoot?: string; provider?: SandboxProvider; stop?: typeof stopProcessesUnder } = {},
): Promise<{ sandboxes: Awaited<ReturnType<typeof sweepRunSandboxes>> }> {
  await sweepRunWorktrees(runDir, { cacheRoot: options.cacheRoot, stop: options.stop });
  const sandboxes = await sweepRunSandboxes(runDir, { provider: options.provider });
  return { sandboxes };
}

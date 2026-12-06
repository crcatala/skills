/**
 * End-of-run lifecycle finalization, decoupled from Markdown/HTML reporting:
 * releases per-repo leases, stops leftover worktree processes, and freezes
 * `finishedAt` in `run.json`.
 */
import { existsSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { getCacheRoot } from "./config.ts";
import { worktreesRoot } from "./git.ts";
import { releaseRunLeases, stateRootForRunDir } from "./leases.ts";
import { stopProcessesUnder } from "./processes.ts";
import { computeRunUsage } from "./run-view.ts";
import {
  finishRun,
  listCandidateStates,
  readRunMeta,
  setRunLeftovers,
  setRunUsage,
} from "./state.ts";
import type { CandidateStateRecord, RunMeta } from "./types.ts";

export function finalizeRunState(
  runDir: string,
  options: { now?: Date; candidates?: CandidateStateRecord[] } = {},
): { meta: RunMeta; releasedLeases: string[] } {
  const now = options.now ?? new Date();
  let meta = readRunMeta(runDir);
  if (!meta) throw new Error(`No run.json found in run directory ${runDir}`);
  meta = finishRun(runDir, now) ?? meta;
  const leaseRoot = stateRootForRunDir(runDir);
  const releasedLeases = leaseRoot ? releaseRunLeases(leaseRoot, meta.runId) : [];
  try {
    const candidates = options.candidates ?? listCandidateStates(runDir);
    const usage = computeRunUsage(meta, candidates, now);
    meta = setRunUsage(runDir, usage) ?? { ...meta, usage };
  } catch {
    // Session usage attribution is best-effort and must never fail finalization.
  }
  return { meta, releasedLeases };
}

export async function sweepRunWorktrees(
  runDir: string,
  options: { cacheRoot?: string; stop?: typeof stopProcessesUnder } = {},
): Promise<{ stoppedCount: number; survivedCount: number }> {
  const meta = readRunMeta(runDir);
  if (!meta) return { stoppedCount: 0, survivedCount: 0 };
  const root = join(worktreesRoot(options.cacheRoot ?? getCacheRoot()), meta.runId);
  const { stopped, survived } = await (options.stop ?? stopProcessesUnder)([root]);
  const brief = (p: { pid: number; args: string; cwd?: string }) => ({
    pid: p.pid,
    args: p.args,
    ...(p.cwd ? { cwd: p.cwd } : {}),
  });
  if (stopped.length > 0 || survived.length > 0 || meta.leftovers) {
    setRunLeftovers(runDir, {
      checkedAt: new Date().toISOString(),
      stopped: [...(meta.leftovers?.stopped ?? []), ...stopped.map(brief)],
      survived: survived.map(brief),
    });
  }
  try {
    if (existsSync(root) && readdirSync(root).length === 0) rmdirSync(root);
  } catch {
    // Not empty or already gone.
  }
  return { stoppedCount: stopped.length, survivedCount: survived.length };
}

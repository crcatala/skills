import { getBoolFlag, getStringFlag, parseArgs, UsageError } from "../lib/args.ts";
import { finalizeRunState, sweepRunWorktrees } from "../lib/finalize.ts";

export async function cliFinalize(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["help"],
    valueFlags: ["run-dir", "cache-root"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts finalize --run-dir <dir> [--cache-root <dir>]",
        "",
        "Marks the run finished, releases any per-repo leases it holds, and stops any leftover",
        "processes running inside the run's ephemeral worktrees.",
      ].join("\n"),
    );
    return;
  }

  const runDir = getStringFlag(flags, "run-dir");
  if (!runDir) throw new UsageError("--run-dir is required");

  const sweep = await sweepRunWorktrees(runDir, {
    cacheRoot: getStringFlag(flags, "cache-root"),
  });
  const { meta, releasedLeases } = finalizeRunState(runDir);

  console.log(
    JSON.stringify(
      {
        runId: meta.runId,
        finishedAt: meta.finishedAt,
        releasedLeases,
        worktreeProcesses: sweep,
        ...(meta.leftovers ? { leftovers: meta.leftovers } : {}),
      },
      null,
      2,
    ),
  );
}

import {
  getBoolFlag,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
} from "../lib/args.ts";
import { loadConfig } from "../lib/config.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
import { detectRepoFromCwd, repoRootForTarget } from "../lib/git.ts";
import {
  fetchFailingLogTails,
  fetchPrLiveStatus,
  missingRequiredChecks,
  type PrLiveStatus,
} from "../lib/github.ts";
import {
  defaultPrSources,
  failingArtifactGates,
  findPendingCooldownGate,
  type PrSource,
} from "../lib/sources/index.ts";
import { readPrState, upsertPrState } from "../lib/state.ts";
import {
  TERMINAL_PR_PHASES,
  type CommandRunner,
  type NormalizedCheck,
  type PrStateRecord,
} from "../lib/types.ts";

export interface CiWaitOptions {
  repo: string;
  prNumber: number;
  expectedHeadSha: string;
  baselineFailingChecks?: string[];
  respectStabilityDays?: boolean;
  allowNoChecks?: boolean;
  graceSeconds?: number;
  pollSeconds?: number;
  timeoutMinutes?: number;
  tailLines?: number;
  /** Consecutive failed status fetches tolerated before giving up (default 3). */
  maxFetchErrors?: number;
  /**
   * The head this run's push replaced (`pushReplacedSha` in state). GitHub can
   * keep reporting it for a few seconds after the push; while it does, the wait
   * keeps polling for up to `pushLagSeconds` instead of reporting `sha-mismatch`.
   * Any other head is a real move and still stops the wait at once.
   */
  pushReplacedSha?: string;
  /** How long to wait for GitHub to show the pushed head (default 60). */
  pushLagSeconds?: number;
  sources?: readonly PrSource[];
  runner?: CommandRunner;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CiWaitResult {
  status:
    | "green"
    | "failed"
    | "timeout"
    | "sha-mismatch"
    | "cooldown-pending"
    | "closed";
  repo: string;
  prNumber: number;
  expectedHeadSha: string;
  observedHeadSha: string;
  elapsedSeconds: number;
  polls: number;
  checks: NormalizedCheck[];
  renovateGates: NormalizedCheck[];
  effectiveFailingChecks: NormalizedCheck[];
  effectivePendingChecks: NormalizedCheck[];
  /** Required contexts of the target branch that have not reported yet. */
  missingRequiredChecks: string[];
  failingLogs: Array<{ name: string; jobId?: string; url?: string; tail: string }>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function runCiWait(options: CiWaitOptions): Promise<CiWaitResult> {
  const runner = options.runner ?? defaultCommandRunner;
  const sources = options.sources ?? defaultPrSources();
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const graceMs = (options.graceSeconds ?? 20) * 1000;
  const pollMs = Math.max(1000, (options.pollSeconds ?? 15) * 1000);
  const timeoutMs = (options.timeoutMinutes ?? 30) * 60 * 1000;
  const tailLines = options.tailLines ?? 80;
  const respectStabilityDays = options.respectStabilityDays ?? true;

  const maxFetchErrors = options.maxFetchErrors ?? 3;
  const pushLagMs = (options.pushLagSeconds ?? 60) * 1000;

  const startedAt = now();
  // When GitHub first showed the expected head (ms into the wait). The grace window for checks
  // to register runs from here: time spent waiting out the replaced head
  // after a push must not use it up, or a head with no checks yet reads green.
  let expectedSeenAt: number | undefined;
  let polls = 0;
  let fetchErrors = 0;

  while (true) {
    polls += 1;
    let live: PrLiveStatus;
    try {
      live = await fetchPrLiveStatus(options.repo, options.prNumber, {
        baselineFailingChecks: options.baselineFailingChecks,
        sources,
        runner,
      });
      fetchErrors = 0;
    } catch (err) {
      // One flaky `gh` call should not abort a long poll; persistent errors still do.
      fetchErrors += 1;
      if (fetchErrors >= maxFetchErrors || now() - startedAt >= timeoutMs) {
        throw err;
      }
      await sleep(pollMs);
      continue;
    }
    const elapsedMs = now() - startedAt;
    const elapsedSeconds = Math.round(elapsedMs / 1000);

    if (live.state !== "OPEN") {
      return {
        status: "closed",
        repo: options.repo,
        prNumber: options.prNumber,
        expectedHeadSha: options.expectedHeadSha,
        observedHeadSha: live.headSha,
        elapsedSeconds,
        polls,
        checks: live.checks,
        renovateGates: live.renovateGates,
        effectiveFailingChecks: [],
        effectivePendingChecks: [],
        missingRequiredChecks: [],
        failingLogs: [],
      };
    }

    if (live.headSha !== options.expectedHeadSha) {
      if (options.pushReplacedSha && live.headSha === options.pushReplacedSha && elapsedMs < pushLagMs) {
        await sleep(Math.max(1, Math.min(pollMs, 5000, pushLagMs - elapsedMs)));
        continue;
      }
      return {
        status: "sha-mismatch",
        repo: options.repo,
        prNumber: options.prNumber,
        expectedHeadSha: options.expectedHeadSha,
        observedHeadSha: live.headSha,
        elapsedSeconds,
        polls,
        checks: live.checks,
        renovateGates: live.renovateGates,
        effectiveFailingChecks: [],
        effectivePendingChecks: [],
        missingRequiredChecks: [],
        failingLogs: [],
      };
    }

    const cooldownGate = findPendingCooldownGate(live.renovateGates, sources);
    if (respectStabilityDays && cooldownGate) {
      return {
        status: "cooldown-pending",
        repo: options.repo,
        prNumber: options.prNumber,
        expectedHeadSha: options.expectedHeadSha,
        observedHeadSha: live.headSha,
        elapsedSeconds,
        polls,
        checks: live.checks,
        renovateGates: live.renovateGates,
        effectiveFailingChecks: [],
        effectivePendingChecks: [],
        missingRequiredChecks: [],
        failingLogs: [],
      };
    }

    const effectiveFailingChecks = [
      ...live.checks.filter((c) => c.state === "fail" && !c.isBaselineFailure),
      // A failed artifact gate means the lockfile/artifact update is broken.
      ...failingArtifactGates(live.renovateGates, sources),
    ];
    const effectivePendingChecks = live.checks.filter((c) => c.state === "pending");
    const missing = missingRequiredChecks(live.branchProtection, live.checks);

    // Wait through the post-push grace window if no real checks have registered yet.
    // The first poll counts from the wait's start, as before.
    expectedSeenAt ??= polls === 1 ? 0 : elapsedMs;
    const sinceSeenMs = elapsedMs - expectedSeenAt;
    if (live.checks.length === 0 && sinceSeenMs < graceMs) {
      const waitMs = Math.min(pollMs, graceMs - sinceSeenMs);
      await sleep(Math.max(1, waitMs));
      continue;
    }

    if (effectiveFailingChecks.length > 0 && effectivePendingChecks.length === 0) {
      const failingLogs = await fetchFailingLogTails(
        options.repo,
        effectiveFailingChecks,
        tailLines,
        runner,
      );
      return {
        status: "failed",
        repo: options.repo,
        prNumber: options.prNumber,
        expectedHeadSha: options.expectedHeadSha,
        observedHeadSha: live.headSha,
        elapsedSeconds,
        polls,
        checks: live.checks,
        renovateGates: live.renovateGates,
        effectiveFailingChecks,
        effectivePendingChecks,
        missingRequiredChecks: missing,
        failingLogs,
      };
    }

    // Required checks that have not reported yet keep the wait going.
    if (
      effectivePendingChecks.length === 0 &&
      effectiveFailingChecks.length === 0 &&
      missing.length === 0
    ) {
      if (
        live.checks.length > 0 ||
        options.allowNoChecks ||
        !live.branchProtection.requiresStatusChecks
      ) {
        return {
          status: "green",
          repo: options.repo,
          prNumber: options.prNumber,
          expectedHeadSha: options.expectedHeadSha,
          observedHeadSha: live.headSha,
          elapsedSeconds,
          polls,
          checks: live.checks,
          renovateGates: live.renovateGates,
          effectiveFailingChecks: [],
          effectivePendingChecks: [],
          missingRequiredChecks: [],
          failingLogs: [],
        };
      }
    }

    if (elapsedMs >= timeoutMs) {
      const failingLogs =
        effectiveFailingChecks.length > 0
          ? await fetchFailingLogTails(
              options.repo,
              effectiveFailingChecks,
              tailLines,
              runner,
            )
          : [];
      return {
        status: "timeout",
        repo: options.repo,
        prNumber: options.prNumber,
        expectedHeadSha: options.expectedHeadSha,
        observedHeadSha: live.headSha,
        elapsedSeconds,
        polls,
        checks: live.checks,
        renovateGates: live.renovateGates,
        effectiveFailingChecks,
        effectivePendingChecks,
        missingRequiredChecks: missing,
        failingLogs,
      };
    }

    const remainingMs = timeoutMs - elapsedMs;
    await sleep(Math.min(pollMs, Math.max(1, remainingMs)));
  }
}

function formatWait(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

function listChecks(checks: NormalizedCheck[], max = 4): string {
  const names = checks.map((c) => c.name);
  return names.slice(0, max).join(", ") + (names.length > max ? ` +${names.length - max} more` : "");
}

/** One-line description of a CI wait result, for the PR's CI step log. */
export function describeCiWait(
  result: CiWaitResult,
  sources: readonly PrSource[] = defaultPrSources(),
): string {
  const sha = result.expectedHeadSha.slice(0, 7);
  const took = formatWait(result.elapsedSeconds);
  switch (result.status) {
    case "green": {
      // Only real passes count as passed; skipped, neutral and baseline failures are named apart.
      const count = (n: number, what: string) => (n ? `${n} ${what}` : "");
      const parts = [
        count(result.checks.filter((c) => c.state === "pass").length, "passed"),
        count(result.checks.filter((c) => c.state === "skipped" || c.state === "neutral").length, "skipped"),
        count(result.checks.filter((c) => c.isBaselineFailure).length, "failing on the base branch too (ignored)"),
      ].filter(Boolean);
      return `CI green on ${sha}: ${parts.length ? parts.join(", ") : "no checks"} (${took})`;
    }
    case "failed":
      return `CI failed on ${sha}: ${listChecks(result.effectiveFailingChecks)} (${took})`;
    case "timeout": {
      const waiting = [...result.effectivePendingChecks.map((c) => c.name), ...result.missingRequiredChecks];
      return `CI timeout on ${sha} after ${took}${waiting.length ? `; still waiting on ${waiting.slice(0, 4).join(", ")}` : ""}`;
    }
    case "sha-mismatch":
      return `Head moved during the CI wait: expected ${sha}, found ${result.observedHeadSha.slice(0, 7)}`;
    case "cooldown-pending": {
      const gateName = findPendingCooldownGate(result.renovateGates, sources)?.name ?? "cooldown gate";
      return `CI pending on ${sha}: ${gateName} has not passed yet`;
    }
    case "closed":
      return "PR was closed or merged during the CI wait";
  }
}

/**
 * `ciState` after each result. A moved head or a closed PR says nothing about
 * the tested head's checks, so the wait's `pending` becomes `unknown`.
 */
const CI_STATE: Record<CiWaitResult["status"], PrStateRecord["ciState"]> = {
  green: "green",
  failed: "failed",
  timeout: "timeout",
  "cooldown-pending": "pending",
  "sha-mismatch": "unknown",
  closed: "unknown",
};

const MAX_ERROR_NOTE = 200;

/**
 * Records the wait's start and its result or error on the PR's state, so the
 * monitor's CI step says what CI did. Nothing is recorded for a PR that isn't
 * in the run or has already finished (a stray wait must not reopen it), and a
 * result is recorded only while its wait is the PR's latest (`ciWaitSha`), so
 * an older wait ending late can't overwrite a newer one. A state write never
 * fails the wait.
 */
export function recordCiWait(
  runDir: string,
  repo: string,
  prNumber: number,
  update: { start: string } | { result: CiWaitResult; sources?: readonly PrSource[] } | { sha: string; error: unknown },
): void {
  try {
    const state = readPrState(runDir, repo, prNumber);
    if (!state || TERMINAL_PR_PHASES.has(state.phase)) return;
    if ("start" in update) {
      upsertPrState(runDir, repo, prNumber, {
        phase: "ci-wait",
        ciState: "pending",
        ciWaitSha: update.start,
        message: `CI pending on ${update.start.slice(0, 7)}; waiting for checks`,
      });
      return;
    }
    const sha = "result" in update ? update.result.expectedHeadSha : update.sha;
    if (state.ciWaitSha !== sha) return;
    if ("result" in update) {
      upsertPrState(runDir, repo, prNumber, {
        ciState: CI_STATE[update.result.status],
        message: describeCiWait(update.result, update.sources),
      });
    } else {
      const reason = (update.error instanceof Error ? update.error.message : String(update.error)).split("\n")[0];
      upsertPrState(runDir, repo, prNumber, {
        ciState: "unknown",
        message: `CI wait on ${sha.slice(0, 7)} failed: ${reason.slice(0, MAX_ERROR_NOTE)}`,
      });
    }
  } catch {
    // The wait's JSON result (or its error) is what the orchestrator acts on.
  }
}

export async function cliCiWait(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["ignore-cooldown", "allow-no-checks", "help"],
    multiFlags: ["baseline-failing"],
    valueFlags: [
      "repo",
      "pr",
      "expected-sha",
      "grace-seconds",
      "poll-seconds",
      "timeout-minutes",
      "tail-lines",
      "config",
      "run-dir",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts ci-wait --repo <owner/repo> --pr <number> --expected-sha <sha> [options]",
        "",
        "Options:",
        "  --baseline-failing <name>  Baseline failing check name to subtract (repeatable/comma-separated)",
        "  --grace-seconds <n>        Post-push grace window before accepting 0 checks",
        "  --poll-seconds <n>         Poll interval in seconds (default 15)",
        "  --timeout-minutes <n>      Max wait duration in minutes",
        "  --tail-lines <n>           Lines of failing job log tail to fetch (default 80)",
        "  --ignore-cooldown          Do not stop on pending renovate/stability-days",
        "  --allow-no-checks          Treat 0 checks after grace window as green even on protected branches",
        "  --run-dir <path>           Read the run's config snapshot and --set overrides, and record",
        "                             the wait and its result on the PR's state (CI step in the monitor)",
        "  --config <path>            Explicit config JSON path",
      ].join("\n"),
    );
    return;
  }

  const repo = getStringFlag(flags, "repo");
  const prNumber = getNumberFlag(flags, "pr");
  const expectedHeadSha = getStringFlag(flags, "expected-sha");
  if (!repo || prNumber === undefined || !expectedHeadSha) {
    throw new Error("ci-wait requires --repo, --pr, and --expected-sha");
  }

  const detected = await detectRepoFromCwd(process.cwd());
  const cfg = loadConfig({
    configPath: getStringFlag(flags, "config"),
    runDir: getStringFlag(flags, "run-dir"),
    repo,
    repoRoot: repoRootForTarget(detected, repo),
    cliOverrides: {
      ...(getBoolFlag(flags, "ignore-cooldown") ? { ignoreCooldown: true } : {}),
    },
  });

  const runDir = getStringFlag(flags, "run-dir");
  // Only a head this run pushed can lag behind on GitHub; the replaced head is
  // then the one it may still report.
  const prState = runDir ? readPrState(runDir, repo, prNumber) : undefined;
  const pushReplacedSha =
    prState?.pushedSha && prState.pushedSha.toLowerCase() === expectedHeadSha.toLowerCase()
      ? prState.pushReplacedSha
      : undefined;
  if (runDir) recordCiWait(runDir, repo, prNumber, { start: expectedHeadSha });
  let result: CiWaitResult;
  try {
    result = await runCiWait({
      repo,
      prNumber,
      expectedHeadSha,
      baselineFailingChecks: getListFlag(flags, "baseline-failing"),
      respectStabilityDays: cfg.policy.respect_stability_days,
      allowNoChecks: getBoolFlag(flags, "allow-no-checks") ?? false,
      graceSeconds:
        getNumberFlag(flags, "grace-seconds") ?? cfg.orchestration.ci_grace_seconds,
      pollSeconds: getNumberFlag(flags, "poll-seconds") ?? 15,
      timeoutMinutes:
        getNumberFlag(flags, "timeout-minutes") ??
        cfg.orchestration.ci_timeout_minutes,
      tailLines: getNumberFlag(flags, "tail-lines") ?? 80,
      pushReplacedSha,
    });
  } catch (err) {
    if (runDir) recordCiWait(runDir, repo, prNumber, { sha: expectedHeadSha, error: err });
    throw err;
  }

  if (runDir) recordCiWait(runDir, repo, prNumber, { result });
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== "green") {
    process.exitCode = 1;
  }
}

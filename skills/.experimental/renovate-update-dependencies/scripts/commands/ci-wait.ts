import {
  getBoolFlag,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
} from "../lib/args.ts";
import { loadConfig } from "../lib/config.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
import { fetchFailingLogTails, fetchPrLiveStatus } from "../lib/github.ts";
import type { CommandRunner, NormalizedCheck } from "../lib/types.ts";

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
  failingLogs: Array<{ name: string; jobId?: string; url?: string; tail: string }>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export async function runCiWait(options: CiWaitOptions): Promise<CiWaitResult> {
  const runner = options.runner ?? defaultCommandRunner;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const graceMs = (options.graceSeconds ?? 20) * 1000;
  const pollMs = Math.max(1000, (options.pollSeconds ?? 15) * 1000);
  const timeoutMs = (options.timeoutMinutes ?? 30) * 60 * 1000;
  const tailLines = options.tailLines ?? 80;
  const respectStabilityDays = options.respectStabilityDays ?? true;

  const startedAt = now();
  let polls = 0;

  while (true) {
    polls += 1;
    const live = await fetchPrLiveStatus(options.repo, options.prNumber, {
      baselineFailingChecks: options.baselineFailingChecks,
      runner,
    });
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
        failingLogs: [],
      };
    }

    if (live.headSha !== options.expectedHeadSha) {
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
        failingLogs: [],
      };
    }

    const stabilityGate = live.renovateGates.find(
      (g) => g.name.toLowerCase() === "renovate/stability-days",
    );
    if (
      respectStabilityDays &&
      stabilityGate &&
      (stabilityGate.state === "pending" || stabilityGate.state === "fail")
    ) {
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
        failingLogs: [],
      };
    }

    const effectiveFailingChecks = live.checks.filter(
      (c) => c.state === "fail" && !c.isBaselineFailure,
    );
    const effectivePendingChecks = live.checks.filter((c) => c.state === "pending");

    // Wait through the post-push grace window if no real checks have registered yet.
    if (live.checks.length === 0 && elapsedMs < graceMs) {
      const waitMs = Math.min(pollMs, graceMs - elapsedMs);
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
        failingLogs,
      };
    }

    if (effectivePendingChecks.length === 0 && effectiveFailingChecks.length === 0) {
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
        failingLogs,
      };
    }

    const remainingMs = timeoutMs - elapsedMs;
    await sleep(Math.min(pollMs, Math.max(1, remainingMs)));
  }
}

export async function cliCiWait(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["ignore-cooldown", "allow-no-checks", "help"],
    multiFlags: ["baseline-failing"],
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

  const cfg = loadConfig({
    configPath: getStringFlag(flags, "config"),
    repo,
    cliOverrides: {
      ...(getBoolFlag(flags, "ignore-cooldown") ? { ignoreCooldown: true } : {}),
    },
  });

  const result = await runCiWait({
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
  });

  console.log(JSON.stringify(result, null, 2));
  if (result.status !== "green") {
    process.exitCode = 1;
  }
}

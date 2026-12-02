import { existsSync, readFileSync } from "node:fs";
import {
  getBoolFlag,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
} from "../lib/args.ts";
import { loadConfig, shouldPostCommentForOutcome } from "../lib/config.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
import { detectRepoFromCwd, repoRootForTarget } from "../lib/git.ts";
import {
  failingArtifactGates,
  fetchPrLiveStatus,
  mergePrWithShaPin,
  missingRequiredChecks,
  postPrComment,
} from "../lib/github.ts";
import { readPrState, readRunMeta, upsertPrState } from "../lib/state.ts";
import type {
  CommandRunner,
  CommentPolicy,
  ExecutionMode,
  MergeStrategy,
} from "../lib/types.ts";

export interface SafeMergeOptions {
  repo: string;
  prNumber: number;
  expectedHeadSha: string;
  mode: ExecutionMode;
  mergeStrategy: MergeStrategy;
  edited: boolean;
  requireBlindVerifierOnEdits: boolean;
  verifierApprovedSha?: string | null;
  respectStabilityDays: boolean;
  baselineFailingChecks?: string[];
  /** Allow merging when the head commit reports no checks at all. */
  allowNoChecks?: boolean;
  postComments: CommentPolicy;
  attachProof: boolean;
  commentBody?: string;
  attachments?: string[];
  runDir?: string;
  runner?: CommandRunner;
}

export interface SafeMergeResult {
  action:
    | "merged"
    | "ready-for-human-merge"
    | "dry-run-verified"
    | "plan-only-blocked"
    | "rejected";
  outcome?: "merged-clean" | "migrated-merged" | "ready-for-human-merge";
  reason?: string;
  repo: string;
  prNumber: number;
  expectedHeadSha: string;
  observedHeadSha?: string;
  commentPosted: boolean;
  mergeStrategy: MergeStrategy;
  /** Effective mode after applying the run's recorded mode. */
  mode: ExecutionMode;
}

const MODE_RESTRICTIVENESS: Record<ExecutionMode, number> = {
  "plan-only": 0,
  "dry-run": 1,
  "pr-only": 2,
  autonomous: 3,
};

/** The more restrictive of two execution modes. */
export function mostRestrictiveMode(a: ExecutionMode, b: ExecutionMode): ExecutionMode {
  return MODE_RESTRICTIVENESS[a] <= MODE_RESTRICTIVENESS[b] ? a : b;
}

export async function runSafeMerge(
  rawOptions: SafeMergeOptions,
): Promise<SafeMergeResult> {
  const runner = rawOptions.runner ?? defaultCommandRunner;

  // The run's recorded mode is binding: a dry-run started with
  // `init-run --mode dry-run` stays a dry-run even if this call omits --dry-run.
  let mode = rawOptions.mode;
  if (rawOptions.runDir) {
    const meta = readRunMeta(rawOptions.runDir);
    if (!meta) {
      throw new Error(`No run.json found in run directory ${rawOptions.runDir}`);
    }
    mode = mostRestrictiveMode(mode, meta.mode);
  }
  const options: SafeMergeOptions = { ...rawOptions, mode };
  const base = {
    repo: options.repo,
    prNumber: options.prNumber,
    expectedHeadSha: options.expectedHeadSha,
    mergeStrategy: options.mergeStrategy,
    mode,
  };

  if (options.mode === "plan-only") {
    return {
      action: "plan-only-blocked",
      reason: "Execution mode is plan-only; GitHub writes and merges are disabled.",
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }

  // Hydrate verifier approval / edited status from run state if present.
  let edited = options.edited;
  let verifierApprovedSha = options.verifierApprovedSha ?? null;
  if (options.runDir) {
    const state = readPrState(options.runDir, options.repo, options.prNumber);
    if (state) {
      if (state.edited) edited = true;
      if (!verifierApprovedSha && state.verifierApprovedSha) {
        verifierApprovedSha = state.verifierApprovedSha;
      }
    }
  }

  // Gate 1: Blind Verifier sign-off required on every PR with code/config/test edits.
  if (
    edited &&
    options.requireBlindVerifierOnEdits &&
    verifierApprovedSha !== options.expectedHeadSha
  ) {
    return {
      action: "rejected",
      reason: `Blind Verifier approval is required for edited PR at SHA ${options.expectedHeadSha} (recorded: ${verifierApprovedSha ?? "none"}).`,
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }

  // Gate 2: Dry-run never mutates GitHub (no comment, no merge), even if checks would pass.
  if (options.mode === "dry-run") {
    return {
      action: "dry-run-verified",
      outcome: edited ? "migrated-merged" : "merged-clean",
      reason: "Dry-run mode: all local gates passed; skipped GitHub comment and merge.",
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }

  // Gate 3: Verify live PR state, exact headSha, stability-days, and CI checks.
  const live = await fetchPrLiveStatus(options.repo, options.prNumber, {
    baselineFailingChecks: options.baselineFailingChecks,
    runner,
  });

  if (live.state !== "OPEN") {
    return {
      action: "rejected",
      reason: `PR is not open (state=${live.state}).`,
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      observedHeadSha: live.headSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }

  if (live.isDraft) {
    return {
      action: "rejected",
      reason: "PR is marked as draft.",
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      observedHeadSha: live.headSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }

  if (live.headSha !== options.expectedHeadSha) {
    return {
      action: "rejected",
      reason: `Head SHA changed on GitHub (expected ${options.expectedHeadSha}, observed ${live.headSha}). Re-verify before merging.`,
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      observedHeadSha: live.headSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }

  if (options.respectStabilityDays) {
    const stability = live.renovateGates.find(
      (g) => g.name.toLowerCase() === "renovate/stability-days",
    );
    if (stability && (stability.state === "pending" || stability.state === "fail")) {
      return {
        action: "rejected",
        reason: `Renovate stability-days cooldown gate is ${stability.rawState}.`,
        repo: options.repo,
        prNumber: options.prNumber,
        expectedHeadSha: options.expectedHeadSha,
        observedHeadSha: live.headSha,
        commentPosted: false,
        mergeStrategy: options.mergeStrategy,
        mode,
      };
    }
  }

  const reject = (reason: string): SafeMergeResult => ({
    ...base,
    action: "rejected",
    reason,
    observedHeadSha: live.headSha,
    commentPosted: false,
  });

  // A failed `renovate/artifacts` gate means Renovate could not update the
  // lockfile/artifacts; the PR is broken even if the rest of CI is green.
  const brokenArtifacts = failingArtifactGates(live.renovateGates);
  if (brokenArtifacts.length > 0) {
    return reject(
      `Renovate artifact update failed: ${brokenArtifacts.map((g) => g.name).join(", ")}.`,
    );
  }

  const failing = live.checks.filter(
    (c) => c.state === "fail" && !c.isBaselineFailure,
  );
  const pending = live.checks.filter((c) => c.state === "pending");
  if (failing.length > 0) {
    return {
      action: "rejected",
      reason: `Failing CI checks: ${failing.map((c) => c.name).join(", ")}.`,
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      observedHeadSha: live.headSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }
  if (pending.length > 0) {
    return {
      action: "rejected",
      reason: `Pending CI checks: ${pending.map((c) => c.name).join(", ")}.`,
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      observedHeadSha: live.headSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }
  // No checks at all usually means CI has not registered yet (right after a
  // push); merging then would skip CI entirely.
  if (live.checks.length === 0 && !options.allowNoChecks) {
    return reject(
      "No CI checks reported on the head commit; wait for CI (ci-wait) or pass --allow-no-checks.",
    );
  }
  const missing = missingRequiredChecks(live.branchProtection, live.checks);
  if (missing.length > 0) {
    return reject(
      `Required checks on ${live.baseRef} have not reported: ${missing.join(", ")}.`,
    );
  }
  if (live.mergeable === "UNKNOWN") {
    return reject("GitHub has not computed mergeability yet (mergeable=UNKNOWN); retry shortly.");
  }
  if (live.mergeable === "CONFLICTING" || live.mergeStateStatus === "DIRTY") {
    return {
      action: "rejected",
      reason: `PR has merge conflicts (mergeable=${live.mergeable}, mergeStateStatus=${live.mergeStateStatus}).`,
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      observedHeadSha: live.headSha,
      commentPosted: false,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }

  const blockedByHumanPolicy =
    options.mode === "pr-only" ||
    (live.branchProtection.requiresApprovingReviews &&
      live.branchProtection.requiredApprovingReviewCount > 0) ||
    live.branchProtection.requiresCommitSignatures ||
    live.mergeStateStatus === "BLOCKED";

  const targetOutcome: "merged-clean" | "migrated-merged" | "ready-for-human-merge" =
    blockedByHumanPolicy
      ? "ready-for-human-merge"
      : edited
        ? "migrated-merged"
        : "merged-clean";

  let commentPosted = false;
  if (
    options.commentBody &&
    shouldPostCommentForOutcome(options.postComments, targetOutcome)
  ) {
    const attachments = options.attachProof ? options.attachments ?? [] : [];
    await postPrComment(
      options.repo,
      options.prNumber,
      options.commentBody,
      attachments,
      runner,
    );
    commentPosted = true;
  }

  if (blockedByHumanPolicy) {
    if (options.runDir) {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        phase: "ready-for-human-merge",
        headSha: options.expectedHeadSha,
        ciState: "green",
        message:
          options.mode === "pr-only"
            ? "Mode is pr-only; verified & CI-green, ready for human merge."
            : "Branch protection requires human approval/signing; verified & CI-green.",
      });
    }
    return {
      action: "ready-for-human-merge",
      outcome: "ready-for-human-merge",
      reason:
        options.mode === "pr-only"
          ? "Execution mode is pr-only."
          : `Blocked by branch protection (mergeStateStatus=${live.mergeStateStatus}).`,
      repo: options.repo,
      prNumber: options.prNumber,
      expectedHeadSha: options.expectedHeadSha,
      observedHeadSha: live.headSha,
      commentPosted,
      mergeStrategy: options.mergeStrategy,
      mode,
    };
  }

  await mergePrWithShaPin(
    options.repo,
    options.prNumber,
    options.expectedHeadSha,
    options.mergeStrategy,
    runner,
  );

  if (options.runDir) {
    upsertPrState(options.runDir, options.repo, options.prNumber, {
      phase: targetOutcome,
      headSha: options.expectedHeadSha,
      ciState: "green",
      message: `Merged via ${options.mergeStrategy} at ${options.expectedHeadSha.slice(0, 7)}`,
    });
  }

  return {
    action: "merged",
    outcome: targetOutcome,
    repo: options.repo,
    prNumber: options.prNumber,
    expectedHeadSha: options.expectedHeadSha,
    observedHeadSha: live.headSha,
    commentPosted,
    mergeStrategy: options.mergeStrategy,
    mode,
  };
}

export async function cliSafeMerge(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: [
      "edited",
      "dry-run",
      "plan-only",
      "ignore-cooldown",
      "allow-no-checks",
      "help",
    ],
    multiFlags: ["baseline-failing", "attach"],
    valueFlags: [
      "repo",
      "pr",
      "expected-sha",
      "mode",
      "verifier-approved-sha",
      "merge-strategy",
      "post-comments",
      "comment-file",
      "run-dir",
      "config",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts safe-merge --repo <owner/repo> --pr <number> --expected-sha <sha> [options]",
        "",
        "Options:",
        "  --mode <plan-only|dry-run|pr-only|autonomous>",
        "  --dry-run                       Shorthand for --mode dry-run",
        "  --plan-only                     Shorthand for --mode plan-only",
        "  --edited                        PR includes agent source/config/test edits",
        "  --verifier-approved-sha <sha>   Exact headSha approved by blind Verifier",
        "  --merge-strategy <squash|merge|rebase|auto>",
        "  --post-comments <never|holds-only|migrated-and-holds|all>",
        "  --comment-file <path>           Markdown summary file for optional PR comment",
        "  --attach <path>                 Proof file to attach via gh pr comment --attach (repeatable)",
        "  --baseline-failing <name>       Baseline failing check to subtract (repeatable)",
        "  --run-dir <path>                Run directory; its recorded mode applies if more restrictive",
        "  --allow-no-checks               Allow merging when the head commit reports no checks",
        "  --ignore-cooldown               Bypass renovate/stability-days check",
        "  --config <path>                 Explicit config JSON path",
      ].join("\n"),
    );
    return;
  }

  const repo = getStringFlag(flags, "repo");
  const prNumber = getNumberFlag(flags, "pr");
  const expectedHeadSha = getStringFlag(flags, "expected-sha");
  if (!repo || prNumber === undefined || !expectedHeadSha) {
    throw new Error("safe-merge requires --repo, --pr, and --expected-sha");
  }

  const modeFlag = getBoolFlag(flags, "plan-only")
    ? "plan-only"
    : getBoolFlag(flags, "dry-run")
      ? "dry-run"
      : (getStringFlag(flags, "mode") as ExecutionMode | undefined);

  const detected = await detectRepoFromCwd(process.cwd());
  const cfg = loadConfig({
    configPath: getStringFlag(flags, "config"),
    repo,
    repoRoot: repoRootForTarget(detected, repo),
    cliOverrides: {
      ...(modeFlag ? { mode: modeFlag } : {}),
      ...(getStringFlag(flags, "merge-strategy")
        ? { mergeStrategy: getStringFlag(flags, "merge-strategy") as MergeStrategy }
        : {}),
      ...(getStringFlag(flags, "post-comments")
        ? { postComments: getStringFlag(flags, "post-comments") as CommentPolicy }
        : {}),
      ...(getBoolFlag(flags, "ignore-cooldown") ? { ignoreCooldown: true } : {}),
    },
  });

  const commentFile = getStringFlag(flags, "comment-file");
  let commentBody: string | undefined;
  if (commentFile) {
    if (!existsSync(commentFile)) {
      throw new Error(`Comment file does not exist: ${commentFile}`);
    }
    commentBody = readFileSync(commentFile, "utf8");
  }

  const result = await runSafeMerge({
    repo,
    prNumber,
    expectedHeadSha,
    mode: cfg.orchestration.mode,
    mergeStrategy: cfg.policy.merge_strategy,
    edited: getBoolFlag(flags, "edited") ?? false,
    requireBlindVerifierOnEdits: cfg.policy.require_blind_verifier_on_edits,
    verifierApprovedSha: getStringFlag(flags, "verifier-approved-sha") ?? null,
    respectStabilityDays: cfg.policy.respect_stability_days,
    baselineFailingChecks: getListFlag(flags, "baseline-failing"),
    allowNoChecks: getBoolFlag(flags, "allow-no-checks") ?? false,
    postComments: cfg.github.post_comments,
    attachProof: cfg.github.attach_proof,
    commentBody,
    attachments: getListFlag(flags, "attach"),
    runDir: getStringFlag(flags, "run-dir"),
  });

  console.log(JSON.stringify(result, null, 2));
  if (result.action === "rejected") {
    process.exitCode = 1;
  }
}

import { existsSync, readFileSync, statSync } from "node:fs";
import { verifyPinnedActionAges } from "../lib/action-age.ts";
import {
  getBoolFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { loadConfig, mostRestrictiveMode, shouldPostCommentForOutcome } from "../lib/config.ts";
import { assertRepoLease } from "../lib/leases.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
import { detectRepoFromCwd, repoRootForTarget } from "../lib/git.ts";
import {
  fetchPrLiveStatus,
  mergePrWithShaPin,
  missingRequiredChecks,
} from "../lib/github.ts";
import { publishReviewComment } from "../lib/pr-comment.ts";
import { explainMergeBlock } from "../lib/merge-block.ts";
import {
  defaultPrSources,
  failingArtifactGates,
  findPendingCooldownGate,
  sourceDisplayNameForGate,
  type PrSource,
} from "../lib/sources/index.ts";
import { fetchWorkflowCoverage, refreshWorkflowNote, workflowsNeedingHuman } from "../lib/workflow-coverage.ts";
import { isFullCommitSha, parseVerifierOutput } from "../lib/security.ts";
import {
  readDiscoveryResult,
  readPrState,
  readRunMeta,
  readVerifierRecord,
  upsertPrState,
  verifierMdPath,
} from "../lib/state.ts";
import type {
  CommandRunner,
  CommentPolicy,
  ExecutionMode,
  MergeStrategy,
  PrStateRecord,
  VerifierRecord,
} from "../lib/types.ts";

export interface SafeMergeOptions {
  repo: string;
  prNumber: number;
  expectedHeadSha: string;
  mode: ExecutionMode;
  mergeStrategy: MergeStrategy;
  /** Tighten-only hint; authoritative edited status is derived from run state and live PR commits. */
  edited?: boolean;
  requireBlindVerifierOnEdits: boolean;
  respectStabilityDays: boolean;
  verifyPinnedActionAge?: boolean;
  requireVerifiedActionTimestamp?: boolean;
  minActionAgeDays?: number;
  /** Allow merging when the head commit reports no checks at all. */
  allowNoChecks?: boolean;
  postComments: CommentPolicy;
  /** Attach image proof to the review comment (`github.attach_screenshots`). */
  attachScreenshots: boolean;
  runDir?: string;
  sources?: readonly PrSource[];
  runner?: CommandRunner;
  now?: Date;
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
  /** Why the review comment was not posted, or why posting failed (the merge still proceeds). */
  commentNote?: string;
  commentUrl?: string;
  mergeStrategy: MergeStrategy;
  /** Effective mode after applying the run's recorded mode. */
  mode: ExecutionMode;
}

export { mostRestrictiveMode };

function checkPersistedVerifierApproval(
  runDir: string | undefined,
  repo: string,
  prNumber: number,
  expectedHeadSha: string,
  state: PrStateRecord | null,
): { ok: boolean; reason?: string; record?: VerifierRecord } {
  const targetSha = expectedHeadSha.toLowerCase();
  if (!runDir) {
    return {
      ok: false,
      reason:
        "Blind Verifier approval requires a persisted verifier record in --run-dir.",
    };
  }
  const record = readVerifierRecord(runDir, repo, prNumber);
  if (!record) {
    return {
      ok: false,
      reason: `Blind Verifier approval is required for edited PR at SHA ${expectedHeadSha} (no verifier.json recorded in run directory).`,
    };
  }
  if (record.verdict !== "APPROVE") {
    return {
      ok: false,
      reason: `Blind Verifier verdict is ${record.verdict} (APPROVE required for SHA ${expectedHeadSha}).`,
    };
  }
  if (!isFullCommitSha(record.headSha) || record.headSha.toLowerCase() !== targetSha) {
    return {
      ok: false,
      reason: `Blind Verifier approval is required for edited PR at SHA ${expectedHeadSha} (recorded approval is for ${record.headSha}).`,
    };
  }
  if (state && state.verifierApprovedSha?.toLowerCase() !== targetSha) {
    return {
      ok: false,
      reason: `PR state verifierApprovedSha (${state.verifierApprovedSha ?? "none"}) does not match expected SHA ${expectedHeadSha}.`,
    };
  }
  const mdPath = record.verifierFile || verifierMdPath(runDir, repo, prNumber);
  if (!existsSync(mdPath) || statSync(mdPath).size === 0) {
    return {
      ok: false,
      reason: `Blind Verifier markdown artifact missing or empty at ${mdPath}.`,
    };
  }
  const parsedMd = parseVerifierOutput(readFileSync(mdPath, "utf8"));
  if (parsedMd.verdict !== "APPROVE") {
    return {
      ok: false,
      reason: `Blind Verifier markdown artifact at ${mdPath} does not contain VERDICT: APPROVE (${parsedMd.error ?? parsedMd.verdict ?? "missing"}).`,
    };
  }
  if (!parsedMd.headSha || parsedMd.headSha.toLowerCase() !== targetSha) {
    return {
      ok: false,
      reason: `Blind Verifier markdown artifact at ${mdPath} HEAD_SHA (${parsedMd.headSha ?? "missing"}) does not match expected SHA ${expectedHeadSha}.`,
    };
  }
  return { ok: true, record };
}

function checkPersistedDiffScope(
  state: PrStateRecord | null,
  expectedHeadSha: string,
  requirePresent: boolean,
): string | null {
  if (!state?.diffScope) {
    return requirePresent
      ? `Edited PR requires a recorded workspace diff-scope matching SHA ${expectedHeadSha}.`
      : null;
  }
  if (state.diffScope.forbiddenTouches.length > 0) {
    return `Forbidden path(s) modified in worktree: ${state.diffScope.forbiddenTouches.join(", ")}.`;
  }
  if (state.diffScope.headSha.toLowerCase() !== expectedHeadSha.toLowerCase()) {
    return `Recorded diffScope.headSha (${state.diffScope.headSha}) does not match expected SHA ${expectedHeadSha}; re-run workspace diff-scope --run-dir.`;
  }
  return null;
}

function persistedBaselineForRepo(
  runDir: string | undefined,
  repo: string,
  state: PrStateRecord | null,
): string[] {
  if (state?.baselineFailingChecks && state.baselineFailingChecks.length > 0) {
    return state.baselineFailingChecks;
  }
  if (!runDir) return [];
  const discovery = readDiscoveryResult(runDir);
  const summary = discovery?.repos.find(
    (r) => r.repo.toLowerCase() === repo.toLowerCase(),
  );
  return summary?.baselineFailingChecks ?? [];
}

export async function runSafeMerge(
  rawOptions: SafeMergeOptions,
): Promise<SafeMergeResult> {
  const runner = rawOptions.runner ?? defaultCommandRunner;
  const sources = rawOptions.sources ?? defaultPrSources();

  // The run's recorded mode is binding: a dry-run started with
  // `init-run --mode dry-run` stays a dry-run even if this call passes autonomous.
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
      ...base,
      action: "plan-only-blocked",
      reason: "Execution mode is plan-only; GitHub writes and merges are disabled.",
      commentPosted: false,
    };
  }

  if (!isFullCommitSha(options.expectedHeadSha)) {
    return {
      ...base,
      action: "rejected",
      reason: `Invalid expectedHeadSha "${options.expectedHeadSha}" (expected full 40-character hex commit SHA).`,
      commentPosted: false,
    };
  }

  // Hydrate persisted state from runDir; fail closed if --run-dir was supplied
  // but no PR state exists (prevents case mismatch or unrecorded PRs from
  // silently appearing unedited).
  const state = options.runDir
    ? readPrState(options.runDir, options.repo, options.prNumber)
    : null;
  if (options.runDir && !state) {
    return {
      ...base,
      action: "rejected",
      reason: `No persisted PR state found in ${options.runDir} for ${options.repo}#${options.prNumber}; run discover --run-dir or emit first.`,
      commentPosted: false,
    };
  }

  // Determine local edited status (caller --edited can only tighten, never weaken).
  const localEdited = Boolean(
    options.edited ||
      state?.edited ||
      state?.diffScope?.hasEdits ||
      state?.hasExternalCommits,
  );

  // Gate 0: Enforce persisted diff-scope (forbidden paths & exact headSha match).
  const diffScopeErr = checkPersistedDiffScope(
    state,
    options.expectedHeadSha,
    Boolean(options.runDir && localEdited),
  );
  if (diffScopeErr) {
    return {
      ...base,
      action: "rejected",
      reason: diffScopeErr,
      commentPosted: false,
    };
  }

  // Gate 1: Blind Verifier sign-off required on every PR with code/config/test edits.
  if (localEdited && options.requireBlindVerifierOnEdits) {
    const verification = checkPersistedVerifierApproval(
      options.runDir,
      options.repo,
      options.prNumber,
      options.expectedHeadSha,
      state,
    );
    if (!verification.ok) {
      return {
        ...base,
        action: "rejected",
        reason: verification.reason,
        commentPosted: false,
      };
    }
  }

  // Gate 1b: In dry-run (no GitHub calls), still enforce persisted Action-age failures.
  const verifyActionAge = options.verifyPinnedActionAge ?? true;
  if (
    verifyActionAge &&
    state?.actionAgeFindings?.some((f) => !f.meetsAge)
  ) {
    const bad = state.actionAgeFindings.filter((f) => !f.meetsAge);
    return {
      ...base,
      action: "rejected",
      reason: `Pinned GitHub Action age gate failed: ${bad.map((f) => `${f.uses}${f.error ? ` (${f.error})` : ` (${f.ageDays ?? "?"}d < ${f.minAgeDays}d)`}`).join(", ")}.`,
      commentPosted: false,
    };
  }

  // Gate 2: Dry-run never mutates GitHub (no comment, no merge), even if checks would pass.
  // Persist dry-run-verified phase so report.md/report.html capture dry-run outcomes.
  if (options.mode === "dry-run") {
    // Discovery's workflow coverage stands in for the live check (no GitHub calls here).
    const humanWorkflows = workflowsNeedingHuman(state?.workflowCoverage);
    const wouldHuman = humanWorkflows.length > 0;
    if (options.runDir) {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        phase: "dry-run-verified",
        headSha: options.expectedHeadSha,
        edited: localEdited,
        message: wouldHuman
          ? `Dry-run verified (would go to a human: ${humanWorkflows.map((w) => w.path).join(", ")} publishes or deploys, didn't run on the PR, and changes more than a version)`
          : `${localEdited ? "Dry-run verified (would migrate-merge)" : "Dry-run verified (would merge cleanly)"}${
              state?.workflowCoverageError
                ? `; unknown whether its changed workflows ran (${state.workflowCoverageError}), a real run checks before merging`
                : ""
            }`,
      });
    }
    return {
      ...base,
      action: "dry-run-verified",
      outcome: wouldHuman ? "ready-for-human-merge" : localEdited ? "migrated-merged" : "merged-clean",
      reason: "Dry-run mode: all local gates passed; skipped GitHub comment and merge.",
      commentPosted: false,
    };
  }

  // Gate 3: Verify live PR state, exact headSha, fork status, external commits,
  // stability-days, live base-branch baseline CI subtraction, and CI checks.
  const fallbackBaseline = persistedBaselineForRepo(
    options.runDir,
    options.repo,
    state,
  );
  const live = await fetchPrLiveStatus(options.repo, options.prNumber, {
    baselineFailingChecks: fallbackBaseline,
    sources,
    runner,
  });

  // A red target branch seen mid-run (another PR merged on stale checks)
  // never shows in discovery; record it so the report can say so.
  // Kept once seen: it stays true of that commit even after main recovers.
  if (options.runDir && live.baseSha && live.baselineFailingChecks.length > 0) {
    upsertPrState(options.runDir, options.repo, options.prNumber, {
      baseRedSeen: { baseRef: live.baseRef, sha: live.baseSha, checks: [...live.baselineFailingChecks].sort(), at: new Date().toISOString() },
    });
  }

  const reject = (reason: string): SafeMergeResult => ({
    ...base,
    action: "rejected",
    reason,
    observedHeadSha: live.headSha,
    commentPosted: false,
  });

  if (live.isCrossRepository) {
    return reject("Refusing to merge cross-repository fork pull request.");
  }

  if (live.state !== "OPEN") {
    return reject(`PR is not open (state=${live.state}).`);
  }

  if (live.isDraft) {
    return reject("PR is marked as draft.");
  }

  if (live.headSha.toLowerCase() !== options.expectedHeadSha.toLowerCase()) {
    return reject(
      `Head SHA changed on GitHub (expected ${options.expectedHeadSha}, observed ${live.headSha}). Re-verify before merging.`,
    );
  }

  // Renovate (or anyone) can re-push the branch after this skill pushed the
  // commit its proof ran on. Merge a different commit only if it has exactly
  // the same files; otherwise the proof does not cover what would merge.
  if (state?.pushedSha && state.pushedTreeSha && state.pushedSha.toLowerCase() !== options.expectedHeadSha.toLowerCase()) {
    const treeArgs = ["api", `repos/${options.repo}/commits/${options.expectedHeadSha}`, "--jq", ".commit.tree.sha"];
    const treeRes = await runner("gh", treeArgs);
    const tree = treeRes.exitCode === 0 ? treeRes.stdout.trim() : "";
    if (tree !== state.pushedTreeSha) {
      return reject(
        `The PR head ${options.expectedHeadSha.slice(0, 7)} is not the commit this run pushed and tested (${state.pushedSha.slice(0, 7)}), ` +
          `and its files differ${tree ? "" : " (could not read its tree)"}. Re-run the PR so the proof covers what merges.`,
      );
    }
    if (options.runDir) {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        message: `Head moved to ${options.expectedHeadSha.slice(0, 7)} with the same files as the tested ${state.pushedSha.slice(0, 7)}`,
      });
    }
  }

  // Authoritative edited check: combine persisted state with live GitHub commit authors.
  const edited = localEdited || live.hasExternalCommits;
  if (edited) {
    const liveDiffErr = checkPersistedDiffScope(
      state,
      options.expectedHeadSha,
      Boolean(options.runDir),
    );
    if (liveDiffErr) {
      return reject(liveDiffErr);
    }
  }
  if (edited && options.requireBlindVerifierOnEdits) {
    const verification = checkPersistedVerifierApproval(
      options.runDir,
      options.repo,
      options.prNumber,
      options.expectedHeadSha,
      state,
    );
    if (!verification.ok) {
      return reject(
        `${verification.reason}${live.hasExternalCommits && !localEdited ? " (detected non-Renovate commit(s) on GitHub)" : ""}`,
      );
    }
  }

  // Re-check SHA-pinned GitHub Action age live at merge time.
  if (verifyActionAge) {
    const actionFindings = await verifyPinnedActionAges(
      options.repo,
      options.prNumber,
      options.minActionAgeDays ?? 7,
      {
        runner,
        now: options.now,
        requireVerifiedTimestamp: options.requireVerifiedActionTimestamp ?? false,
      },
    );
    const failedActions = actionFindings.filter((f) => !f.meetsAge);
    if (failedActions.length > 0) {
      return reject(
        `Pinned GitHub Action age gate failed at merge time: ${failedActions.map((f) => `${f.uses}${f.error ? ` (${f.error})` : ` (${f.ageDays ?? "?"}d < ${f.minAgeDays}d)`}`).join(", ")}.`,
      );
    }
  }

  if (options.respectStabilityDays) {
    const cooldownGate = findPendingCooldownGate(live.renovateGates, sources);
    if (cooldownGate) {
      const label = sourceDisplayNameForGate(cooldownGate.name, sources);
      return reject(
        `${label} cooldown gate (${cooldownGate.name}) is ${cooldownGate.rawState}.`,
      );
    }
  }

  // A failed artifact gate means the bot could not update the lockfile/artifacts;
  // the PR is broken even if the rest of CI is green.
  const brokenArtifacts = failingArtifactGates(live.renovateGates, sources);
  if (brokenArtifacts.length > 0) {
    const label = sourceDisplayNameForGate(brokenArtifacts[0].name, sources);
    return reject(
      `${label} artifact update failed: ${brokenArtifacts.map((g) => g.name).join(", ")}.`,
    );
  }

  const failing = live.checks.filter(
    (c) => c.state === "fail" && !c.isBaselineFailure,
  );
  const pending = live.checks.filter((c) => c.state === "pending");
  if (failing.length > 0) {
    return reject(`Failing CI checks: ${failing.map((c) => c.name).join(", ")}.`);
  }
  if (pending.length > 0) {
    return reject(`Pending CI checks: ${pending.map((c) => c.name).join(", ")}.`);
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
    return reject(
      "GitHub has not computed mergeability yet (mergeable=UNKNOWN); retry shortly.",
    );
  }
  if (live.mergeable === "CONFLICTING" || live.mergeStateStatus === "DIRTY") {
    return reject(
      `PR has merge conflicts (mergeable=${live.mergeable}, mergeStateStatus=${live.mergeStateStatus}).`,
    );
  }

  // Changed workflow files that never ran on this head (D5). Fail closed: if
  // GitHub can't say which workflows ran, don't merge yet.
  const coverage = await fetchWorkflowCoverage(options.repo, options.prNumber, live.headSha, runner);
  if ("error" in coverage) {
    return reject(`Could not check which changed workflows ran on the PR: ${coverage.error}. Nothing was merged; retrying later is safe.`);
  }
  const humanWorkflows = workflowsNeedingHuman(coverage.coverage);
  if (options.runDir && (coverage.coverage.length > 0 || state?.workflowCoverage)) {
    upsertPrState(options.runDir, options.repo, options.prNumber, {
      workflowCoverage: coverage.coverage,
      notes: refreshWorkflowNote(state?.notes, coverage.coverage),
    });
  }

  const blockedByHumanPolicy =
    humanWorkflows.length > 0 ||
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

  // The review comment is built from recorded state (never free-form) and
  // scrubbed. It is posted after the state is final (and after the merge), so
  // it never claims more than happened; a comment problem never blocks a merge.
  const postReviewComment = async (): Promise<{
    commentPosted: boolean;
    commentNote?: string;
    commentUrl?: string;
  }> => {
    if (!shouldPostCommentForOutcome(options.postComments, targetOutcome)) {
      return { commentPosted: false };
    }
    if (!options.runDir) {
      return { commentPosted: false, commentNote: "no run directory, so no recorded state to build the comment from" };
    }
    try {
      const posted = await publishReviewComment({
        runDir: options.runDir,
        repo: options.repo,
        prNumber: options.prNumber,
        outcome: targetOutcome,
        headSha: options.expectedHeadSha,
        policy: options.postComments,
        attachScreenshots: options.attachScreenshots,
        mode: options.mode,
        runner,
      });
      return {
        commentPosted: posted.posted,
        ...(posted.skipped ? { commentNote: posted.skipped } : {}),
        ...(posted.commentUrl ? { commentUrl: posted.commentUrl } : {}),
      };
    } catch (err) {
      return {
        commentPosted: false,
        commentNote: `comment not posted: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  if (blockedByHumanPolicy) {
    // Say what GitHub requires, not just that it blocks (D50).
    const protectionReason =
      options.mode === "pr-only" || humanWorkflows.length > 0
        ? undefined
        : await explainMergeBlock(options.repo, live.baseRef, options.prNumber, runner, live.branchProtection).catch(() => undefined);
    const humanMergeReason =
      options.mode === "pr-only"
        ? "The run's mode is pr-only."
        : humanWorkflows.length > 0
          ? `${humanWorkflows.map((w) => `\`${w.path}\``).join(", ")} publishes or deploys, didn't run on the PR, and changes more than a version.`
          : (protectionReason ?? `GitHub blocks the merge (branch protection or rules; mergeStateStatus=${live.mergeStateStatus}).`);
    if (options.runDir) {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        phase: "ready-for-human-merge",
        headSha: options.expectedHeadSha,
        edited,
        ciState: "green",
        humanMergeReason,
        message: `Verified & CI-green; a human merges it. ${humanMergeReason}`,
      });
    }
    return {
      ...base,
      action: "ready-for-human-merge",
      outcome: "ready-for-human-merge",
      reason:
        options.mode === "pr-only"
          ? "Execution mode is pr-only."
          : humanWorkflows.length > 0
            ? `Unexercised publishing workflow changed beyond a version bump: ${humanWorkflows.map((w) => `${w.path} (${w.publishSignals.join("; ")})`).join(", ")}.`
            : protectionReason
              ? `Blocked by branch protection (mergeStateStatus=${live.mergeStateStatus}). ${protectionReason}`
              : `Blocked by branch protection (mergeStateStatus=${live.mergeStateStatus}).`,
      observedHeadSha: live.headSha,
      ...(await postReviewComment()),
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
      edited,
      ciState: "green",
      message: `Merged via ${options.mergeStrategy} at ${options.expectedHeadSha.slice(0, 7)}`,
    });
  }

  return {
    ...base,
    action: "merged",
    outcome: targetOutcome,
    observedHeadSha: live.headSha,
    ...(await postReviewComment()),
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
    valueFlags: [
      "repo",
      "pr",
      "expected-sha",
      "mode",
      "merge-strategy",
      "post-comments",
      "run-dir",
      "config",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts safe-merge --run-dir <path> --repo <owner/repo> --pr <number> --expected-sha <sha> [options]",
        "",
        "Gates read persisted state (run.json, state.json, verifier.json, discovery.json) and live",
        "GitHub PR/base-branch status rather than trusting caller-supplied verifier or baseline flags.",
        "When --mode is omitted, the mode recorded in run.json applies.",
        "",
        "Options:",
        "  --run-dir <path>                Run directory (required; binding mode + verifier/diff state)",
        "  --mode <plan-only|dry-run|pr-only|autonomous>",
        "  --dry-run                       Shorthand for --mode dry-run",
        "  --plan-only                     Shorthand for --mode plan-only",
        "  --edited                        Tighten-only flag forcing blind Verifier check",
        "  --merge-strategy <squash|merge|rebase|auto>",
        "  --post-comments <never|holds-only|migrated-and-holds|all>",
        "                                  The review comment is built from run state and scrubbed;",
        "                                  see references/pr-comments.md. Preview with cli.ts comment --print.",
        "  --allow-no-checks               Allow merging when the head commit reports no checks",
        "  --ignore-cooldown               Bypass renovate/stability-days and Action-age checks",
        "  --config <path>                 Explicit config JSON path",
      ].join("\n"),
    );
    return;
  }

  const runDir = getStringFlag(flags, "run-dir");
  const repo = getStringFlag(flags, "repo");
  const prNumber = getNumberFlag(flags, "pr");
  const expectedHeadSha = getStringFlag(flags, "expected-sha");
  if (!runDir || !repo || prNumber === undefined || !expectedHeadSha) {
    throw new UsageError(
      "safe-merge requires --run-dir, --repo, --pr, and --expected-sha",
    );
  }

  const meta = readRunMeta(runDir);
  if (!meta) {
    throw new Error(`No run.json found in run directory ${runDir}`);
  }

  const modeFlag = getBoolFlag(flags, "plan-only")
    ? "plan-only"
    : getBoolFlag(flags, "dry-run")
      ? "dry-run"
      : (getStringFlag(flags, "mode") as ExecutionMode | undefined);

  const detected = await detectRepoFromCwd(process.cwd());
  const cfg = loadConfig({
    configPath: getStringFlag(flags, "config"),
    runDir,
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

  // Honor run.json's mode when no explicit CLI mode flag is passed; an explicit
  // flag can only tighten it (never escalate a dry-run run to autonomous).
  const effectiveMode = modeFlag
    ? mostRestrictiveMode(meta.mode, modeFlag)
    : meta.mode;
  assertRepoLease(runDir, repo, effectiveMode);

  const result = await runSafeMerge({
    repo,
    prNumber,
    expectedHeadSha,
    mode: effectiveMode,
    mergeStrategy: cfg.policy.merge_strategy,
    edited: getBoolFlag(flags, "edited") ?? false,
    requireBlindVerifierOnEdits: cfg.policy.require_blind_verifier_on_edits,
    respectStabilityDays: cfg.policy.respect_stability_days,
    verifyPinnedActionAge: cfg.policy.verify_pinned_action_age,
    requireVerifiedActionTimestamp: cfg.policy.require_verified_action_timestamp,
    minActionAgeDays: cfg.policy.min_action_age_days,
    allowNoChecks: getBoolFlag(flags, "allow-no-checks") ?? false,
    postComments: cfg.github.post_comments,
    attachScreenshots: cfg.github.attach_screenshots,
    runDir,
  });

  console.log(JSON.stringify(result, null, 2));
  if (result.action === "rejected") {
    process.exitCode = 1;
  }
}

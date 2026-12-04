/**
 * `cli.ts comment`: posts (or previews) the skill's review comment for one PR
 * from its recorded state. safe-merge posts it for merged and ready-for-human-
 * merge PRs; the orchestrator calls this for holds. See references/pr-comments.md.
 */
import { getBoolFlag, getNumberFlag, getStringFlag, parseArgs, UsageError } from "../lib/args.ts";
import { loadConfig } from "../lib/config.ts";
import { assertRepoLease } from "../lib/leases.ts";
import { detectRepoFromCwd, repoRootForTarget } from "../lib/git.ts";
import { type CommentOutcome, publishReviewComment } from "../lib/pr-comment.ts";
import { readPrState, readRunMeta } from "../lib/state.ts";
import type { PrPhase } from "../lib/types.ts";

const OUTCOME_BY_PHASE: Partial<Record<PrPhase, CommentOutcome>> = {
  held: "held",
  "ready-for-human-merge": "ready-for-human-merge",
  "merged-clean": "merged-clean",
  "migrated-merged": "migrated-merged",
};

export async function cliComment(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["print", "help"],
    valueFlags: ["run-dir", "repo", "pr", "config"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts comment --run-dir <path> --repo <owner/repo> --pr <number> [--print]",
        "",
        "Posts the review comment for a held, ready-for-human-merge or merged PR, built from",
        "recorded state and scrubbed (no local paths, logs, mentions, links or secrets).",
        "Posts only in pr-only/autonomous runs and when github.post_comments allows the outcome;",
        "once per run, commit and outcome. Screenshots attach only with github.attach_screenshots.",
        "",
        "  --print    Print the comment and attachment list without posting (any mode)",
      ].join("\n"),
    );
    return;
  }
  const runDir = getStringFlag(flags, "run-dir");
  const repo = getStringFlag(flags, "repo");
  const prNumber = getNumberFlag(flags, "pr");
  if (!runDir || !repo || prNumber === undefined) {
    throw new UsageError("comment requires --run-dir, --repo and --pr");
  }
  const meta = readRunMeta(runDir);
  const state = readPrState(runDir, repo, prNumber);
  if (!meta || !state) {
    throw new Error(`No recorded state for ${repo}#${prNumber} in ${runDir}`);
  }
  const outcome = OUTCOME_BY_PHASE[state.phase];
  if (!outcome) {
    throw new UsageError(
      `Nothing to comment on yet: ${repo}#${prNumber} is in phase "${state.phase}" (expected held, ready-for-human-merge or merged).`,
    );
  }
  if (!state.headSha) {
    throw new Error(`${repo}#${prNumber} has no recorded headSha`);
  }
  const detected = await detectRepoFromCwd(process.cwd());
  const cfg = loadConfig({
    configPath: getStringFlag(flags, "config"),
    runDir,
    repo,
    repoRoot: repoRootForTarget(detected, repo),
  });
  const preview = getBoolFlag(flags, "print") ?? false;
  if (!preview) assertRepoLease(runDir, repo, meta.mode);
  const res = await publishReviewComment({
    runDir,
    repo,
    prNumber,
    outcome,
    headSha: state.headSha,
    policy: cfg.github.post_comments,
    attachScreenshots: cfg.github.attach_screenshots,
    mode: meta.mode,
    preview,
  });
  if (preview) {
    process.stdout.write(res.body);
    if (res.attachments.length > 0) {
      console.log(`\n[attachments: ${res.attachments.length} screenshot(s)]`);
    }
    return;
  }
  console.log(
    JSON.stringify(
      {
        posted: res.posted,
        ...(res.skipped ? { skipped: res.skipped } : {}),
        ...(res.commentUrl ? { commentUrl: res.commentUrl } : {}),
        attachments: res.attachments.length,
      },
      null,
      2,
    ),
  );
}

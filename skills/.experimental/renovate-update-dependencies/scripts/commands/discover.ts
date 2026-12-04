import { getBoolFlag, getListFlag, getStringFlag, parseArgs } from "../lib/args.ts";
import { getStateRoot, loadConfig } from "../lib/config.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
import { detectRepoFromCwd, repoRootForTarget } from "../lib/git.ts";
import {
  discoverRepoPrs,
  listOwnerRepos,
  type ResolvedActionTimestamp,
} from "../lib/github.ts";
import { claimRepoLease, stateRootForRunDir, writesToGitHub } from "../lib/leases.ts";
import {
  readPrState,
  readRunMeta,
  upsertPrState,
  writeDiscoveryResult,
} from "../lib/state.ts";
import type {
  CommandRunner,
  DiscoverResult,
  DiscoveredRepoSummary,
} from "../lib/types.ts";

export interface RunDiscoverOptions {
  cwd?: string;
  configPath?: string;
  runDir?: string;
  repo?: string;
  repos?: string[];
  owner?: string;
  all?: boolean;
  includeEmpty?: boolean;
  recheck?: boolean;
  ignoreCooldown?: boolean;
  concurrency?: number;
  env?: NodeJS.ProcessEnv;
  runner?: CommandRunner;
  now?: Date;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        results[index] = await fn(items[index], index);
      }
    }),
  );
  return results;
}

export async function runDiscover(
  options: RunDiscoverOptions = {},
): Promise<DiscoverResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const runner = options.runner ?? defaultCommandRunner;
  const now = options.now ?? new Date();
  const stateRoot = getStateRoot(env);

  const detected = await detectRepoFromCwd(cwd, runner);
  const baseRepo = options.repo ?? detected?.repo;
  const baseConfig = loadConfig({
    configPath: options.configPath,
    runDir: options.runDir,
    repo: baseRepo,
    repoRoot: repoRootForTarget(detected, baseRepo),
    env,
    cliOverrides: {
      ...(options.ignoreCooldown ? { ignoreCooldown: true } : {}),
    },
  });

  let scopeMode: DiscoverResult["scope"]["mode"];
  let targetOwner: string | undefined;
  let targetRepos: string[] = [];

  const explicitRepos = [
    ...(options.repo ? [options.repo] : []),
    ...(options.repos ?? []),
  ];

  if (explicitRepos.length > 0) {
    scopeMode = "explicit-repos";
    targetRepos = Array.from(new Set(explicitRepos));
  } else if (options.owner || options.all) {
    scopeMode = "owner";
    targetOwner = options.owner || baseConfig.scope.default_owner;
    if (!targetOwner) {
      throw new Error(
        "Fleet discovery requires --owner <owner> or scope.default_owner in config.json",
      );
    }
    targetRepos = await listOwnerRepos(targetOwner, {
      includePatterns: baseConfig.scope.include_repos,
      excludePatterns: baseConfig.scope.exclude_repos,
      onlyWithOpenRenovatePrs: !options.includeEmpty,
      runner,
    });
  } else if (detected) {
    scopeMode = "current-repo";
    targetRepos = [detected.repo];
  } else {
    // Fleet-wide scans always need an explicit flag (--owner or --all), even
    // when scope.default_owner is configured.
    throw new Error(
      "Not inside a GitHub git repository and no --repo, --repos, --owner, or --all specified.",
    );
  }

  const commitDateCache = new Map<string, Promise<ResolvedActionTimestamp>>();
  const repoSummaries = await mapWithConcurrency(
    targetRepos,
    options.concurrency ?? 6,
    async (repo): Promise<DiscoveredRepoSummary> => {
      const repoCfg = loadConfig({
        configPath: options.configPath,
        runDir: options.runDir,
        repo,
        repoRoot: detected?.repo === repo ? detected.repoRoot : undefined,
        env,
        cliOverrides: {
          ...(options.ignoreCooldown ? { ignoreCooldown: true } : {}),
        },
      });
      try {
        return await discoverRepoPrs(repo, {
          stateRoot,
          prioritizeOsv: repoCfg.scope.prioritize_osv,
          respectStabilityDays: repoCfg.policy.respect_stability_days,
          verifyPinnedActionAge: repoCfg.policy.verify_pinned_action_age,
          requireVerifiedActionTimestamp:
            repoCfg.policy.require_verified_action_timestamp,
          minActionAgeDays: repoCfg.policy.min_action_age_days,
          recheck: Boolean(options.recheck),
          runner,
          now,
          commitDateCache,
        });
      } catch (err) {
        return {
          repo,
          defaultBranch: "main",
          baselineFailingChecks: [],
          defaultBranchRed: false,
          branchProtection: {
            requiresApprovingReviews: false,
            requiredApprovingReviewCount: 0,
            requiresCommitSignatures: false,
            requiresStatusChecks: false,
            requiredStatusCheckContexts: [],
            isProtected: false,
          },
          prs: [],
          error: (err as Error).message,
        };
      }
    },
  );

  // A run that writes to GitHub claims each repo; a repo another live writing
  // run holds is skipped (its PRs become `repo-busy`), the rest go ahead.
  const meta = options.runDir ? readRunMeta(options.runDir) : null;
  const leaseRoot = options.runDir ? stateRootForRunDir(options.runDir) : undefined;
  if (meta && leaseRoot && writesToGitHub(meta.mode)) {
    for (const summary of repoSummaries) {
      if (summary.error || summary.prs.length === 0) continue;
      const claim = claimRepoLease({
        stateRoot: leaseRoot,
        repo: summary.repo,
        runId: meta.runId,
        mode: meta.mode,
        now,
      });
      if (claim.ok) continue;
      summary.busy = { runId: claim.holder.runId, mode: claim.holder.mode, idleMinutes: claim.idleMinutes };
      for (const pr of summary.prs) {
        if (pr.skipReason === null) pr.skipReason = "repo-busy";
      }
    }
  }

  const allPrs = repoSummaries.flatMap((r) => r.prs);
  const queue = allPrs
    .filter((pr) => pr.skipReason === null)
    .sort((a, b) => {
      if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
      if (a.repo !== b.repo) return a.repo.localeCompare(b.repo);
      return a.number - b.number;
    });

  const result: DiscoverResult = {
    generatedAt: now.toISOString(),
    scope: {
      mode: scopeMode,
      ...(targetOwner ? { owner: targetOwner } : {}),
      repos: targetRepos,
    },
    totals: {
      reposScanned: repoSummaries.length,
      reposWithRedBase: repoSummaries.filter((r) => r.defaultBranchRed).length,
      prsFound: allPrs.length,
      actionable: queue.length,
      skippedCooldown: allPrs.filter((p) => p.skipReason === "cooldown").length,
      skippedActionAge: allPrs.filter((p) => p.skipReason === "action-age").length,
      skippedAlreadyHeld: allPrs.filter((p) => p.skipReason === "already-held").length,
      skippedAutomergeGreen: allPrs.filter((p) => p.skipReason === "automerge-green")
        .length,
      skippedRepoBusy: allPrs.filter((p) => p.skipReason === "repo-busy").length,
      osvCount: allPrs.filter((p) => p.isOsv).length,
      unrecognizedBodies: allPrs.filter((p) => p.bodyFormat === "unrecognized").length,
    },
    repos: repoSummaries,
    queue,
  };

  if (options.runDir) {
    writeDiscoveryResult(options.runDir, result);
    // `generatedAt` marks the scan's start; PR events mark its end, which the
    // monitor uses as the Discover → Work boundary and the start of queue waits.
    const scannedAt = options.now ?? new Date();
    for (const pr of allPrs) {
      const existing = readPrState(options.runDir, pr.repo, pr.number);
      upsertPrState(
        options.runDir,
        pr.repo,
        pr.number,
        {
          title: pr.title,
          url: pr.url,
          headRef: pr.headRef,
          baseRef: pr.baseRef,
          headSha: existing?.headSha ?? pr.headSha,
          discoveredHeadSha: existing?.discoveredHeadSha ?? pr.headSha,
          priority: pr.priority,
          hasExternalCommits: pr.hasExternalCommits,
          requiresHumanMerge: pr.requiresHumanMerge,
          baselineFailingChecks: pr.baselineFailingChecks,
          actionAgeFindings: pr.actionAgeFindings,
          notes: pr.notes ?? [],
          // Always written, so a second discover into the same run replaces stale coverage.
          workflowCoverage: pr.workflowCoverage ?? [],
          workflowCoverageError: pr.workflowCoverageError ?? null,
          skipReason: pr.skipReason,
          phase: existing ? existing.phase : pr.skipReason ? "skipped" : "queued",
          ...(pr.skipReason && !existing
            ? { message: `Skipped during discovery: ${pr.skipReason}` }
            : {}),
        },
        scannedAt,
      );
    }
  }

  return result;
}

/** `owner/repo#12, #13 (Renovate 45.12.0)` — shared by discover output and the report. */
export function formatUnrecognizedBodies(
  prs: Array<{ repo: string; number: number; renovateVersion?: string }>,
): string {
  const refs = prs.map((p) => `${p.repo}#${p.number}`).join(", ");
  const versions = [...new Set(prs.map((p) => p.renovateVersion).filter(Boolean))];
  const label = `${prs.length} PR${prs.length === 1 ? "" : "s"}`;
  return `${label} (${refs})${versions.length ? ` written by Renovate ${versions.join(", ")}` : ""}`;
}

export function formatDiscoverHuman(result: DiscoverResult): string {
  const lines: string[] = [];
  const t = result.totals;
  lines.push(
    `Scope: ${result.scope.mode} (${t.reposScanned} repo(s)) · ${t.prsFound} Renovate PR(s) · ${t.actionable} actionable · ${t.osvCount} OSV`,
  );
  if (t.reposWithRedBase > 0) {
    const red = result.repos
      .filter((r) => r.defaultBranchRed)
      .map((r) => `${r.repo} (${r.baselineFailingChecks.join(", ")})`)
      .join("; ");
    lines.push(`Red default branch(es): ${red}`);
  }
  for (const r of result.repos.filter((repo) => repo.busy)) {
    lines.push(
      `Busy: ${r.repo} is held by run ${r.busy!.runId} (${r.busy!.mode}, active ${r.busy!.idleMinutes} min ago); its PRs are skipped as repo-busy.`,
    );
  }
  lines.push(
    `Skipped: cooldown=${t.skippedCooldown}, action-age=${t.skippedActionAge}, already-held=${t.skippedAlreadyHeld}, automerge-green=${t.skippedAutomergeGreen}, repo-busy=${t.skippedRepoBusy ?? 0}`,
  );
  const unrecognized = result.repos
    .flatMap((r) => r.prs)
    .filter((p) => p.bodyFormat === "unrecognized");
  if (unrecognized.length > 0) {
    lines.push(
      `Warning: ${formatUnrecognizedBodies(unrecognized)} — no Renovate update table found, so priority fell back to title/branch hints. Read these PR bodies yourself before trusting their [priority].`,
    );
  }
  lines.push("");

  if (result.queue.length === 0) {
    lines.push("No actionable Renovate PRs.");
  } else {
    lines.push("Actionable queue (priority order):");
    for (const pr of result.queue) {
      const ciSummary =
        pr.effectiveFailingChecks.length > 0
          ? `FAIL(${pr.effectiveFailingChecks.length})`
          : pr.effectivePendingChecks.length > 0
            ? `PENDING(${pr.effectivePendingChecks.length})`
            : "GREEN";
      const humanFlag =
        (pr.requiresHumanMerge ? " [human-merge]" : "") +
        (pr.bodyFormat === "unrecognized" ? " [body-unparsed]" : "");
      lines.push(
        `  [${pr.priority}] ${pr.repo}#${pr.number} · ${ciSummary}${humanFlag} · ${pr.title}`,
      );
      for (const note of pr.notes ?? []) lines.push(`      note: ${note}`);
    }
  }

  for (const r of result.repos) {
    if (r.error) {
      lines.push(`Error scanning ${r.repo}: ${r.error}`);
    }
  }
  return lines.join("\n");
}

export async function cliDiscover(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: [
      "all",
      "include-empty",
      "recheck",
      "ignore-cooldown",
      "human",
      "help",
    ],
    multiFlags: ["repos"],
    valueFlags: ["repo", "owner", "config", "run-dir"],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts discover [options]",
        "",
        "Exits 1 when any repository could not be scanned (see repos[].error).",
        "",
        "Options:",
        "  --repo <owner/repo>     Discover PRs in one repository",
        "  --repos <a,b>           Discover PRs in comma-separated repositories",
        "  --owner <owner>         Discover PRs across repos with open Renovate PRs for owner",
        "  --all                   Fleet discovery using scope.default_owner from config",
        "  --include-empty         Scan all non-archived owner repos, not only those with open Renovate PRs",
        "  --recheck               Include PRs previously held at the same headSha",
        "  --ignore-cooldown       Ignore renovate/stability-days and Action age checks",
        "  --run-dir <path>        Persist discovery.json and seed per-PR state.json entries",
        "  --config <path>         Explicit config JSON path",
        "  --human                 Print human-readable summary instead of JSON",
      ].join("\n"),
    );
    return;
  }

  const result = await runDiscover({
    configPath: getStringFlag(flags, "config"),
    runDir: getStringFlag(flags, "run-dir"),
    repo: getStringFlag(flags, "repo"),
    repos: getListFlag(flags, "repos"),
    owner: getStringFlag(flags, "owner"),
    all: getBoolFlag(flags, "all"),
    includeEmpty: getBoolFlag(flags, "include-empty"),
    recheck: getBoolFlag(flags, "recheck"),
    ignoreCooldown: getBoolFlag(flags, "ignore-cooldown"),
  });

  if (getBoolFlag(flags, "human")) {
    console.log(formatDiscoverHuman(result));
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
  // An unscanned repo must not read as "nothing to do".
  if (result.repos.some((r) => r.error)) {
    process.exitCode = 1;
  }
}

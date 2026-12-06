import {
  getBoolFlag,
  getListFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { loadConfig } from "../lib/config.ts";
import { defaultCommandRunner, runGhWithRetry } from "../lib/exec.ts";
import { assertRepoSlug, detectRepoFromCwd } from "../lib/git.ts";
import {
  claimRepoLease,
  repoBusyMessage,
  stateRootForRunDir,
  writesToGitHub,
} from "../lib/leases.ts";
import {
  appendEvent,
  readRunMeta,
  upsertRepoState,
  writeDiscoveryResult,
} from "../lib/state.ts";
import type {
  CommandRunner,
  DiscoveredRepo,
  DiscoverResult,
  ExistingPrunePr,
} from "../lib/types.ts";

interface GhRepoListItem {
  nameWithOwner: string;
  defaultBranchRef?: { name?: string } | null;
  isPrivate?: boolean;
  isFork?: boolean;
  isArchived?: boolean;
  primaryLanguage?: { name?: string } | null;
}

interface GhPrListItem {
  number: number;
  url: string;
  title: string;
  headRefName: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  updatedAt?: string;
}

async function listOwnerRepos(
  owner: string,
  options: { includeForks: boolean; includeArchived: boolean; runner: CommandRunner },
): Promise<GhRepoListItem[]> {
  const args = [
    "repo",
    "list",
    owner,
    "--limit",
    "200",
    "--json",
    "nameWithOwner,defaultBranchRef,isPrivate,isFork,isArchived,primaryLanguage",
  ];
  const res = await runGhWithRetry(options.runner, args);
  if (res.exitCode !== 0) {
    throw new Error(`Failed to list repos for owner "${owner}": ${res.stderr.trim()}`);
  }
  const parsed = JSON.parse(res.stdout) as GhRepoListItem[];
  return parsed.filter((r) => {
    if (!options.includeForks && r.isFork) return false;
    if (!options.includeArchived && r.isArchived) return false;
    return true;
  });
}

async function fetchRepoMetadata(
  repo: string,
  runner: CommandRunner,
): Promise<GhRepoListItem> {
  assertRepoSlug(repo);
  const res = await runGhWithRetry(runner, [
    "repo",
    "view",
    repo,
    "--json",
    "nameWithOwner,defaultBranchRef,isPrivate,isFork,isArchived,primaryLanguage",
  ]);
  if (res.exitCode !== 0) {
    return { nameWithOwner: repo, defaultBranchRef: { name: "main" } };
  }
  return JSON.parse(res.stdout) as GhRepoListItem;
}

async function listExistingPrunePrs(
  repo: string,
  runner: CommandRunner,
): Promise<ExistingPrunePr[]> {
  const res = await runGhWithRetry(runner, [
    "pr",
    "list",
    "--repo",
    repo,
    "--state",
    "all",
    "--search",
    "head:prune-deps/",
    "--limit",
    "30",
    "--json",
    "number,url,title,headRefName,state,isDraft,updatedAt",
  ]);
  if (res.exitCode !== 0) return [];
  try {
    const items = JSON.parse(res.stdout) as GhPrListItem[];
    return items
      .filter((pr) => pr.headRefName?.startsWith("prune-deps/"))
      .map((pr) => ({
        number: pr.number,
        url: pr.url,
        title: pr.title,
        headRefName: pr.headRefName,
        state: pr.state,
        isDraft: Boolean(pr.isDraft),
        ...(pr.updatedAt ? { updatedAt: pr.updatedAt } : {}),
      }));
  } catch {
    return [];
  }
}

export async function discoverRepos(options: {
  runDir: string;
  repos?: string[];
  owner?: string;
  all?: boolean;
  here?: boolean;
  includeForks?: boolean;
  includeArchived?: boolean;
  skipPrLookup?: boolean;
  cwd?: string;
  runner?: CommandRunner;
}): Promise<DiscoverResult> {
  const runner = options.runner ?? defaultCommandRunner;
  const meta = readRunMeta(options.runDir);
  if (!meta) throw new Error(`No run.json found in ${options.runDir}`);
  const cfg = loadConfig({ runDir: options.runDir });

  const includeForks = options.includeForks ?? cfg.scope.include_forks;
  const includeArchived = options.includeArchived ?? cfg.scope.include_archived;
  const excludeSet = new Set(cfg.scope.exclude_repos.map((r) => r.toLowerCase()));

  let rawItems: GhRepoListItem[] = [];
  let effectiveOwner = options.owner;

  if (options.repos && options.repos.length > 0) {
    rawItems = await Promise.all(options.repos.map((r) => fetchRepoMetadata(r, runner)));
  } else if (options.owner || options.all) {
    effectiveOwner = options.owner ?? cfg.scope.default_owner;
    if (!effectiveOwner) {
      throw new UsageError("--all requires scope.default_owner in config or an explicit --owner");
    }
    rawItems = await listOwnerRepos(effectiveOwner, {
      includeForks,
      includeArchived,
      runner,
    });
  } else {
    const detected = await detectRepoFromCwd(options.cwd ?? process.cwd(), runner);
    if (!detected) {
      throw new UsageError(
        "Could not detect GitHub repository from cwd; pass --repo, --repos, --owner, or --all",
      );
    }
    rawItems = [await fetchRepoMetadata(detected.repo, runner)];
  }

  const excludedRepos: string[] = [];
  const filtered: GhRepoListItem[] = [];
  for (const item of rawItems) {
    if (excludeSet.has(item.nameWithOwner.toLowerCase())) {
      excludedRepos.push(item.nameWithOwner);
    } else {
      filtered.push(item);
    }
  }

  const stateRoot = stateRootForRunDir(options.runDir);
  const writing = writesToGitHub(meta.mode);
  const repos: DiscoveredRepo[] = [];
  const skippedBusy: Array<{ repo: string; reason: string }> = [];

  for (const item of filtered) {
    const repo = item.nameWithOwner;
    const defaultBranch = item.defaultBranchRef?.name || "main";
    let busyReason: string | undefined;

    if (writing && stateRoot) {
      const claim = claimRepoLease({
        stateRoot,
        repo,
        runId: meta.runId,
        mode: meta.mode,
      });
      if (!claim.ok) {
        busyReason = repoBusyMessage(repo, claim);
        skippedBusy.push({ repo, reason: busyReason });
      }
    }

    const existingPrunePrs = options.skipPrLookup
      ? []
      : await listExistingPrunePrs(repo, runner);

    const discovered: DiscoveredRepo = {
      repo,
      defaultBranch,
      ...(item.isPrivate !== undefined ? { isPrivate: item.isPrivate } : {}),
      ...(item.isFork !== undefined ? { isFork: item.isFork } : {}),
      ...(item.isArchived !== undefined ? { isArchived: item.isArchived } : {}),
      ...(item.primaryLanguage?.name ? { primaryLanguage: item.primaryLanguage.name } : {}),
      ...(busyReason ? { busyReason } : {}),
      existingPrunePrs,
    };
    repos.push(discovered);

    upsertRepoState(options.runDir, repo, {
      phase: busyReason ? "repo-busy" : "discovered",
      defaultBranch,
      existingPrunePrs,
      ...(busyReason ? { busyReason } : {}),
    });
  }

  const result: DiscoverResult = {
    runId: meta.runId,
    discoveredAt: new Date().toISOString(),
    scope: {
      ...(effectiveOwner ? { owner: effectiveOwner } : {}),
      ...(options.repos?.length ? { repos: options.repos } : {}),
      ...(options.all ? { all: true } : {}),
      ...(options.here ? { here: true } : {}),
    },
    repos,
    skippedBusy,
    excludedRepos,
  };

  writeDiscoveryResult(options.runDir, result);
  appendEvent(options.runDir, {
    ts: result.discoveredAt,
    type: "discover",
    message: `Discovered ${repos.length} repo(s) (${skippedBusy.length} busy, ${excludedRepos.length} excluded)`,
    data: {
      total: repos.length,
      busy: skippedBusy.length,
      excluded: excludedRepos.length,
    },
  });

  return result;
}

export async function cliDiscover(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["all", "here", "include-forks", "include-archived", "skip-pr-lookup", "help"],
    multiFlags: ["repos"],
    valueFlags: ["run-dir", "repo", "owner"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts discover --run-dir <dir> [--repo <o/r> | --repos <a,b> | --owner <owner> | --all]",
        "                       [--here] [--include-forks] [--include-archived] [--skip-pr-lookup]",
        "",
        "Resolves target repositories, checks per-repo leases in draft-pr mode, records existing",
        "prune-deps/* PRs, and writes discovery.json + per-repo state.json.",
      ].join("\n"),
    );
    return;
  }

  const runDir = getStringFlag(flags, "run-dir");
  if (!runDir) throw new UsageError("--run-dir is required");

  const repoSingle = getStringFlag(flags, "repo");
  const repos = Array.from(
    new Set([...(repoSingle ? [repoSingle] : []), ...getListFlag(flags, "repos")]),
  );

  const result = await discoverRepos({
    runDir,
    repos: repos.length > 0 ? repos : undefined,
    owner: getStringFlag(flags, "owner"),
    all: getBoolFlag(flags, "all"),
    here: getBoolFlag(flags, "here"),
    includeForks: getBoolFlag(flags, "include-forks"),
    includeArchived: getBoolFlag(flags, "include-archived"),
    skipPrLookup: getBoolFlag(flags, "skip-pr-lookup"),
  });
  console.log(JSON.stringify(result, null, 2));
}

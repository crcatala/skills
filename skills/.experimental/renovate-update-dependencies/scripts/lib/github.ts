import { assertCommandOk, defaultCommandRunner } from "./exec.ts";
import { matchGlob } from "./git.ts";
import { getLocalHold, parseHoldMarker } from "./state.ts";
import type {
  ActionAgeFinding,
  BranchProtectionInfo,
  CheckState,
  CommandResult,
  CommandRunner,
  DiscoveredPr,
  DiscoveredRepoSummary,
  HoldMarkerInfo,
  MergeStrategy,
  NormalizedCheck,
  PrPriority,
  SkipReason,
} from "./types.ts";

const RENOVATE_AUTHORS = new Set([
  "renovate",
  "renovate[bot]",
  "app/renovate",
  "mend-for-github-com",
  "mend-for-github-com[bot]",
]);

const RENOVATE_GATE_PREFIXES = [
  "renovate/stability-days",
  "renovate/merge-confidence",
  "renovate/artifacts",
];

const PRIORITY_RANK: Record<PrPriority, number> = {
  osv: 1,
  "stuck-automerge": 2,
  runtime: 3,
  major: 4,
  "minor-0x": 5,
  grouped: 6,
  other: 7,
};

export function isRenovatePr(input: {
  author?: string | null;
  headRefName?: string | null;
}): boolean {
  const author = (input.author ?? "").toLowerCase();
  const headRef = input.headRefName ?? "";
  return RENOVATE_AUTHORS.has(author) || headRef.startsWith("renovate/");
}

export function isRenovateGateName(name: string): boolean {
  const lower = name.toLowerCase();
  return RENOVATE_GATE_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

export function mapCheckRunState(
  status?: string | null,
  conclusion?: string | null,
): { state: CheckState; rawState: string } {
  const s = (status ?? "").toUpperCase();
  const c = (conclusion ?? "").toUpperCase();
  if (s && s !== "COMPLETED") {
    return { state: "pending", rawState: s };
  }
  switch (c) {
    case "SUCCESS":
      return { state: "pass", rawState: c };
    case "NEUTRAL":
      return { state: "neutral", rawState: c };
    case "SKIPPED":
      return { state: "skipped", rawState: c };
    case "FAILURE":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
    case "CANCELLED":
    case "STALE":
      return { state: "fail", rawState: c };
    default:
      return { state: "pending", rawState: c || s || "UNKNOWN" };
  }
}

export function mapStatusContextState(
  state?: string | null,
): { state: CheckState; rawState: string } {
  const s = (state ?? "").toUpperCase();
  switch (s) {
    case "SUCCESS":
      return { state: "pass", rawState: s };
    case "PENDING":
    case "EXPECTED":
      return { state: "pending", rawState: s };
    case "FAILURE":
    case "ERROR":
      return { state: "fail", rawState: s };
    default:
      return { state: "pending", rawState: s || "UNKNOWN" };
  }
}

export interface RawStatusRollupNode {
  __typename?: string;
  // CheckRun
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  databaseId?: number | null;
  // StatusContext
  context?: string;
  state?: string;
  targetUrl?: string | null;
}

export function normalizeStatusRollup(
  nodes: RawStatusRollupNode[] | undefined | null,
  baselineFailingNames: Iterable<string> = [],
): NormalizedCheck[] {
  const baseline = new Set(baselineFailingNames);
  const byName = new Map<string, NormalizedCheck>();

  for (const node of nodes ?? []) {
    if (!node) continue;
    const isCheckRun =
      node.__typename === "CheckRun" ||
      (node.name !== undefined && node.context === undefined);

    const name = isCheckRun ? node.name ?? "" : node.context ?? "";
    if (!name) continue;

    const mapped = isCheckRun
      ? mapCheckRunState(node.status, node.conclusion)
      : mapStatusContextState(node.state);

    const isGate = isRenovateGateName(name);
    const check: NormalizedCheck = {
      name,
      state: mapped.state,
      rawState: mapped.rawState,
      kind: isCheckRun ? "check-run" : "status",
      ...(isCheckRun && node.detailsUrl ? { url: node.detailsUrl } : {}),
      ...(!isCheckRun && node.targetUrl ? { url: node.targetUrl } : {}),
      ...(isCheckRun && node.databaseId
        ? { jobId: String(node.databaseId) }
        : {}),
      isRenovateGate: isGate,
      isBaselineFailure: !isGate && mapped.state === "fail" && baseline.has(name),
    };
    // Several checks can share a name (e.g. a `test` job in two workflows).
    // Keep the worst state so one green run never hides a red one.
    const existing = byName.get(name);
    if (!existing || CHECK_STATE_SEVERITY[check.state] > CHECK_STATE_SEVERITY[existing.state]) {
      byName.set(name, check);
    }
  }

  return Array.from(byName.values());
}

const CHECK_STATE_SEVERITY: Record<CheckState, number> = {
  pass: 0,
  neutral: 0,
  skipped: 0,
  pending: 1,
  fail: 2,
};

/**
 * Renovate gates that signal a broken update rather than a waiting period:
 * a failing `renovate/artifacts` means the lockfile or artifact update failed.
 */
export function failingArtifactGates(gates: NormalizedCheck[]): NormalizedCheck[] {
  return gates.filter((g) => {
    const lower = g.name.toLowerCase();
    return (
      (lower === "renovate/artifacts" || lower.startsWith("renovate/artifacts/")) &&
      g.state === "fail"
    );
  });
}

/** Required status contexts of the target branch that have not reported on the PR. */
export function missingRequiredChecks(
  branchProtection: BranchProtectionInfo,
  reported: NormalizedCheck[],
): string[] {
  if (!branchProtection.requiresStatusChecks) return [];
  const names = new Set(reported.map((c) => c.name));
  return branchProtection.requiredStatusCheckContexts.filter((ctx) => !names.has(ctx));
}

/** Runs a `gh` command, retrying once on transient network/server errors. */
async function runGhWithRetry(
  runner: CommandRunner,
  args: string[],
): Promise<CommandResult> {
  const res = await runner("gh", args);
  if (res.exitCode !== 0 && /HTTP 50[0234]|timeout|EOF|connection reset/i.test(res.stderr)) {
    return runner("gh", args);
  }
  return res;
}

interface RawBranchProtection {
  requiresApprovingReviews?: boolean;
  requiredApprovingReviewCount?: number;
  requiresCommitSignatures?: boolean;
  requiresStatusChecks?: boolean;
  requiredStatusCheckContexts?: string[];
}

function toBranchProtection(
  bpRaw: RawBranchProtection | null | undefined,
): BranchProtectionInfo {
  return {
    requiresApprovingReviews: Boolean(bpRaw?.requiresApprovingReviews),
    requiredApprovingReviewCount: bpRaw?.requiredApprovingReviewCount ?? 0,
    requiresCommitSignatures: Boolean(bpRaw?.requiresCommitSignatures),
    requiresStatusChecks: Boolean(bpRaw?.requiresStatusChecks),
    requiredStatusCheckContexts: bpRaw?.requiredStatusCheckContexts ?? [],
    isProtected: Boolean(bpRaw),
  };
}

export function classifyPr(input: {
  title: string;
  body: string;
  labels: string[];
  headRef: string;
  autoMergeEnabled: boolean;
  mergeable: string;
  effectiveFailingChecks: NormalizedCheck[];
  prioritizeOsv: boolean;
}): {
  isOsv: boolean;
  isMajor: boolean;
  isZeroX: boolean;
  isGrouped: boolean;
  isRuntime: boolean;
  priority: PrPriority;
  priorityRank: number;
} {
  const lowerTitle = input.title.toLowerCase();
  const lowerBody = input.body.toLowerCase();
  const lowerLabels = input.labels.map((l) => l.toLowerCase());
  const lowerBranch = input.headRef.toLowerCase();

  const isOsv =
    lowerLabels.some((l) => l.includes("security") || l.includes("vulnerability")) ||
    lowerTitle.includes("[security]") ||
    lowerBody.includes("osv.dev") ||
    lowerBody.includes("renovate has detected a vulnerability") ||
    /\*\*vulnerability alerts?\*\*/i.test(input.body);

  const isMajor =
    /\(major\)/i.test(input.title) ||
    /\bto v?\d+(?:\s+\[security\])?\s*$/i.test(input.title.trim()) ||
    /major/i.test(lowerBranch) ||
    /\|\s*`?major`?\s*\|/i.test(input.body);

  const isZeroX =
    /to v?0\.\d+/i.test(input.title) ||
    /`0\.\d+\.\d+`\s*->\s*`0\.\d+/i.test(input.body);

  const isRuntime =
    /\b(ruby|node\.?js|node|python|golang|go|rust|typescript)\b/i.test(input.title) &&
    (lowerBranch.includes("ruby") ||
      lowerBranch.includes("node") ||
      lowerBranch.includes("python") ||
      lowerBranch.includes("typescript") ||
      /update\s+(?:dependency\s+)?(ruby|node\.?js|node|python|typescript)/i.test(
        input.title,
      ));

  const isGrouped =
    lowerTitle.includes("non-major") ||
    lowerTitle.includes("dependencies") ||
    lowerTitle.includes("group") ||
    lowerTitle.includes("monorepo") ||
    lowerBranch.includes("-group") ||
    lowerBranch.includes("all-minor-patch");

  const isStuckAutomerge =
    input.autoMergeEnabled &&
    (input.effectiveFailingChecks.length > 0 || input.mergeable === "CONFLICTING");

  let priority: PrPriority = "other";
  if (isOsv && input.prioritizeOsv) {
    priority = "osv";
  } else if (isStuckAutomerge) {
    priority = "stuck-automerge";
  } else if (isRuntime) {
    priority = "runtime";
  } else if (isMajor) {
    priority = "major";
  } else if (isZeroX) {
    priority = "minor-0x";
  } else if (isGrouped) {
    priority = "grouped";
  }

  return {
    isOsv,
    isMajor,
    isZeroX,
    isGrouped,
    isRuntime,
    priority,
    priorityRank: PRIORITY_RANK[priority],
  };
}

export function extractPinnedActionsFromPatch(
  workflowPath: string,
  patch: string,
): Array<{ workflowPath: string; uses: string; actionRepo: string; sha: string }> {
  const results: Array<{
    workflowPath: string;
    uses: string;
    actionRepo: string;
    sha: string;
  }> = [];
  const seen = new Set<string>();

  for (const line of patch.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const match = line.match(
      /uses:\s*["']?([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)(?:\/[^@\s"']+)?@([0-9a-fA-F]{40})["']?/,
    );
    if (!match) continue;
    const actionRepo = match[1];
    const sha = match[2].toLowerCase();
    const key = `${workflowPath}:${actionRepo}@${sha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      workflowPath,
      uses: `${actionRepo}@${sha}`,
      actionRepo,
      sha,
    });
  }

  return results;
}

export async function verifyPinnedActionAges(
  repo: string,
  prNumber: number,
  minAgeDays: number,
  options: {
    runner?: CommandRunner;
    now?: Date;
    commitDateCache?: Map<string, Promise<string | null>>;
  } = {},
): Promise<ActionAgeFinding[]> {
  const runner = options.runner ?? defaultCommandRunner;
  const now = options.now ?? new Date();
  const commitDateCache = options.commitDateCache ?? new Map<string, Promise<string | null>>();

  // If the changed files cannot be read, the age check is unverified, not
  // passed: report a failing finding so the PR is skipped as `action-age`.
  const unverified = (error: string): ActionAgeFinding[] => [
    {
      workflowPath: "",
      uses: "(pull request files)",
      actionRepo: "",
      sha: "",
      minAgeDays,
      meetsAge: false,
      error,
    },
  ];

  const filesRes = await runGhWithRetry(runner, [
    "api",
    `repos/${repo}/pulls/${prNumber}/files`,
    "--paginate",
  ]);
  if (filesRes.exitCode !== 0) {
    return unverified(
      `Unable to list pull request files: ${(filesRes.stderr || `exit ${filesRes.exitCode}`).trim()}`,
    );
  }

  let files: Array<{ filename?: string; patch?: string }> = [];
  try {
    const parsed = JSON.parse(filesRes.stdout);
    if (!Array.isArray(parsed)) throw new Error("expected a JSON array");
    files = parsed;
  } catch (err) {
    return unverified(`Unable to parse pull request files: ${(err as Error).message}`);
  }

  const pinnedRefs = files
    .filter(
      (f) =>
        typeof f.filename === "string" &&
        f.filename.startsWith(".github/workflows/") &&
        typeof f.patch === "string",
    )
    .flatMap((f) => extractPinnedActionsFromPatch(f.filename!, f.patch!));

  const fetchCommitDate = (actionRepo: string, sha: string): Promise<string | null> => {
    const key = `${actionRepo}@${sha}`;
    let pending = commitDateCache.get(key);
    if (!pending) {
      pending = runner("gh", [
        "api",
        `repos/${actionRepo}/commits/${sha}`,
        "--jq",
        ".commit.committer.date // .commit.author.date",
      ]).then((res) => (res.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : null));
      commitDateCache.set(key, pending);
    }
    return pending;
  };

  const findings: ActionAgeFinding[] = [];
  for (const ref of pinnedRefs) {
    const committedAt = await fetchCommitDate(ref.actionRepo, ref.sha);
    if (!committedAt) {
      findings.push({
        ...ref,
        minAgeDays,
        meetsAge: false,
        error: `Unable to resolve commit date for ${ref.uses}`,
      });
      continue;
    }
    const committedMs = Date.parse(committedAt);
    if (!Number.isFinite(committedMs)) {
      findings.push({
        ...ref,
        committedAt,
        minAgeDays,
        meetsAge: false,
        error: `Unparseable commit date "${committedAt}"`,
      });
      continue;
    }
    const ageDays = Math.max(0, (now.getTime() - committedMs) / (1000 * 60 * 60 * 24));
    findings.push({
      ...ref,
      committedAt,
      ageDays: Math.round(ageDays * 100) / 100,
      minAgeDays,
      meetsAge: ageDays >= minAgeDays,
    });
  }

  return findings;
}

export function evaluateSkipReason(input: {
  headSha: string;
  autoMergeEnabled: boolean;
  mergeable: string;
  renovateGates: NormalizedCheck[];
  effectiveFailingChecks: NormalizedCheck[];
  actionAgeFindings: ActionAgeFinding[];
  holdMarker: HoldMarkerInfo | null;
  respectStabilityDays: boolean;
  verifyPinnedActionAge: boolean;
  recheck: boolean;
}): SkipReason | null {
  if (input.respectStabilityDays) {
    const stability = input.renovateGates.find(
      (g) => g.name.toLowerCase() === "renovate/stability-days",
    );
    if (stability && (stability.state === "pending" || stability.state === "fail")) {
      return "cooldown";
    }
  }

  if (
    input.verifyPinnedActionAge &&
    input.actionAgeFindings.some((f) => !f.meetsAge)
  ) {
    return "action-age";
  }

  if (!input.recheck && input.holdMarker && input.holdMarker.headSha === input.headSha) {
    return "already-held";
  }

  if (
    input.autoMergeEnabled &&
    input.mergeable !== "CONFLICTING" &&
    input.effectiveFailingChecks.length === 0
  ) {
    return "automerge-green";
  }

  return null;
}

const REPO_DISCOVERY_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    defaultBranchRef {
      name
      target {
        ... on Commit {
          oid
          statusCheckRollup {
            contexts(first: 100) {
              nodes {
                __typename
                ... on CheckRun {
                  name
                  status
                  conclusion
                  detailsUrl
                  databaseId
                }
                ... on StatusContext {
                  context
                  state
                  targetUrl
                }
              }
            }
          }
        }
      }
      branchProtectionRule {
        requiresApprovingReviews
        requiredApprovingReviewCount
        requiresCommitSignatures
        requiresStatusChecks
        requiredStatusCheckContexts
      }
    }
    pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        url
        body
        isDraft
        headRefName
        baseRefName
        baseRef {
          branchProtectionRule {
            requiresApprovingReviews
            requiredApprovingReviewCount
            requiresCommitSignatures
            requiresStatusChecks
            requiredStatusCheckContexts
          }
        }
        headRefOid
        mergeable
        mergeStateStatus
        autoMergeRequest {
          mergeMethod
        }
        author {
          login
        }
        labels(first: 30) {
          nodes {
            name
          }
        }
        commits(last: 10) {
          nodes {
            commit {
              oid
              author {
                user {
                  login
                }
                name
              }
              statusCheckRollup {
                contexts(first: 100) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                      detailsUrl
                      databaseId
                    }
                    ... on StatusContext {
                      context
                      state
                      targetUrl
                    }
                  }
                }
              }
            }
          }
        }
        comments(last: 20) {
          nodes {
            body
            createdAt
          }
        }
      }
    }
  }
}
`;

interface GraphQlRepoResponse {
  data?: {
    repository?: {
      nameWithOwner?: string;
      defaultBranchRef?: {
        name?: string;
        target?: {
          oid?: string;
          statusCheckRollup?: {
            contexts?: {
              nodes?: RawStatusRollupNode[];
            };
          } | null;
        } | null;
        branchProtectionRule?: {
          requiresApprovingReviews?: boolean;
          requiredApprovingReviewCount?: number;
          requiresCommitSignatures?: boolean;
          requiresStatusChecks?: boolean;
          requiredStatusCheckContexts?: string[];
        } | null;
      } | null;
      pullRequests?: {
        nodes?: Array<{
          number: number;
          title: string;
          url: string;
          body: string;
          isDraft: boolean;
          headRefName: string;
          baseRefName: string;
          baseRef?: { branchProtectionRule?: RawBranchProtection | null } | null;
          headRefOid: string;
          mergeable: string;
          mergeStateStatus: string;
          autoMergeRequest?: { mergeMethod?: string } | null;
          author?: { login?: string } | null;
          labels?: { nodes?: Array<{ name: string }> };
          commits?: {
            nodes?: Array<{
              commit?: {
                oid?: string;
                author?: { user?: { login?: string } | null; name?: string | null };
                statusCheckRollup?: {
                  contexts?: {
                    nodes?: RawStatusRollupNode[];
                  };
                } | null;
              };
            }>;
          };
          comments?: {
            nodes?: Array<{ body?: string; createdAt?: string }>;
          };
        }>;
      };
    } | null;
  };
  errors?: Array<{ message: string }>;
}

export async function discoverRepoPrs(
  repo: string,
  options: {
    stateRoot: string;
    prioritizeOsv: boolean;
    respectStabilityDays: boolean;
    verifyPinnedActionAge: boolean;
    minActionAgeDays: number;
    recheck: boolean;
    runner?: CommandRunner;
    now?: Date;
    commitDateCache?: Map<string, Promise<string | null>>;
  },
): Promise<DiscoveredRepoSummary> {
  const runner = options.runner ?? defaultCommandRunner;
  const [owner, name] = repo.split("/");
  if (!owner || !name) {
    throw new Error(`Invalid repository slug (expected owner/repo): "${repo}"`);
  }

  const ghArgs = [
    "api",
    "graphql",
    "-f",
    `query=${REPO_DISCOVERY_QUERY}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
  ];
  const res = await runGhWithRetry(runner, ghArgs);
  const stdout = assertCommandOk("gh", ["api", "graphql"], res);
  const payload = JSON.parse(stdout) as GraphQlRepoResponse;
  if (payload.errors?.length && !payload.data?.repository) {
    throw new Error(
      `GitHub GraphQL error for ${repo}: ${payload.errors.map((e) => e.message).join("; ")}`,
    );
  }
  const repository = payload.data?.repository;
  if (!repository) {
    throw new Error(`Repository not found or inaccessible: ${repo}`);
  }

  const defaultBranch = repository.defaultBranchRef?.name ?? "main";
  const baseRollup = normalizeStatusRollup(
    repository.defaultBranchRef?.target?.statusCheckRollup?.contexts?.nodes,
  );
  const baselineFailingChecks = baseRollup
    .filter((c) => !c.isRenovateGate && c.state === "fail")
    .map((c) => c.name);

  const branchProtection = toBranchProtection(
    repository.defaultBranchRef?.branchProtectionRule,
  );

  const prs: DiscoveredPr[] = [];
  for (const node of repository.pullRequests?.nodes ?? []) {
    const author = node.author?.login ?? "";
    if (!isRenovatePr({ author, headRefName: node.headRefName })) {
      continue;
    }

    const commitNodes = node.commits?.nodes ?? [];
    const lastCommit = commitNodes[commitNodes.length - 1]?.commit;
    const allChecks = normalizeStatusRollup(
      lastCommit?.statusCheckRollup?.contexts?.nodes,
      baselineFailingChecks,
    );
    const renovateGates = allChecks.filter((c) => c.isRenovateGate);
    const ciChecks = allChecks.filter((c) => !c.isRenovateGate);
    // A failed `renovate/artifacts` gate is a real failure (broken lockfile update).
    const effectiveFailingChecks = [
      ...ciChecks.filter((c) => c.state === "fail" && !c.isBaselineFailure),
      ...failingArtifactGates(renovateGates),
    ];
    // Protection of the branch this PR targets (Renovate may use baseBranches).
    const prProtection =
      node.baseRefName && node.baseRefName !== defaultBranch
        ? toBranchProtection(node.baseRef?.branchProtectionRule)
        : branchProtection;
    const effectivePendingChecks = ciChecks.filter((c) => c.state === "pending");

    const hasExternalCommits = commitNodes.some((c) => {
      const login = (c.commit?.author?.user?.login ?? "").toLowerCase();
      const authorName = (c.commit?.author?.name ?? "").toLowerCase();
      if (login && RENOVATE_AUTHORS.has(login)) return false;
      if (authorName.includes("renovate")) return false;
      return Boolean(login || authorName);
    });

    const labels = (node.labels?.nodes ?? []).map((l) => l.name);
    const autoMergeEnabled = Boolean(node.autoMergeRequest);

    const classified = classifyPr({
      title: node.title,
      body: node.body ?? "",
      labels,
      headRef: node.headRefName,
      autoMergeEnabled,
      mergeable: node.mergeable ?? "UNKNOWN",
      effectiveFailingChecks,
      prioritizeOsv: options.prioritizeOsv,
    });

    // Hold marker check: prefer local state first, then GitHub comment marker.
    let holdMarker: HoldMarkerInfo | null = null;
    const localHold = getLocalHold(options.stateRoot, repo, node.number);
    if (localHold) {
      holdMarker = {
        source: "local",
        headSha: localHold.headSha,
        reason: localHold.reason,
        heldAt: localHold.heldAt,
      };
    } else {
      const comments = node.comments?.nodes ?? [];
      for (let i = comments.length - 1; i >= 0; i -= 1) {
        const sha = parseHoldMarker(comments[i].body ?? "");
        if (sha) {
          holdMarker = {
            source: "github",
            headSha: sha,
            heldAt: comments[i].createdAt,
          };
          break;
        }
      }
    }

    // Check commit ages on SHA-pinned GitHub Actions. Always read the changed
    // files: title/branch heuristics miss third-party Action bumps.
    let actionAgeFindings: ActionAgeFinding[] = [];
    if (options.verifyPinnedActionAge) {
      actionAgeFindings = await verifyPinnedActionAges(
        repo,
        node.number,
        options.minActionAgeDays,
        {
          runner,
          now: options.now,
          commitDateCache: options.commitDateCache,
        },
      );
    }

    const skipReason = evaluateSkipReason({
      headSha: node.headRefOid,
      autoMergeEnabled,
      mergeable: node.mergeable ?? "UNKNOWN",
      renovateGates,
      effectiveFailingChecks,
      actionAgeFindings,
      holdMarker,
      respectStabilityDays: options.respectStabilityDays,
      verifyPinnedActionAge: options.verifyPinnedActionAge,
      recheck: options.recheck,
    });

    const requiresHumanMerge =
      (prProtection.requiresApprovingReviews &&
        prProtection.requiredApprovingReviewCount > 0) ||
      prProtection.requiresCommitSignatures ||
      node.mergeStateStatus === "BLOCKED";

    prs.push({
      repo,
      number: node.number,
      title: node.title,
      url: node.url,
      author,
      headRef: node.headRefName,
      baseRef: node.baseRefName,
      headSha: node.headRefOid,
      isDraft: node.isDraft,
      labels,
      mergeable: node.mergeable ?? "UNKNOWN",
      mergeStateStatus: node.mergeStateStatus ?? "UNKNOWN",
      autoMergeEnabled,
      ...classified,
      hasExternalCommits,
      checks: ciChecks,
      renovateGates,
      baselineFailingChecks,
      effectiveFailingChecks,
      effectivePendingChecks,
      actionAgeFindings,
      branchProtection: prProtection,
      skipReason,
      holdMarker,
      requiresHumanMerge,
    });
  }

  prs.sort((a, b) => {
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    return a.number - b.number;
  });

  return {
    repo,
    defaultBranch,
    baselineFailingChecks,
    defaultBranchRed: baselineFailingChecks.length > 0,
    branchProtection,
    prs,
  };
}

function filterRepoSlugs(
  slugs: string[],
  includePatterns: string[] = [],
  excludePatterns: string[] = [],
): string[] {
  return Array.from(new Set(slugs))
    .filter((slug) => {
      const shortName = slug.split("/")[1] ?? slug;
      if (
        includePatterns.length > 0 &&
        !includePatterns.some(
          (pat) => matchGlob(pat, slug) || matchGlob(pat, shortName),
        )
      ) {
        return false;
      }
      if (
        excludePatterns.some(
          (pat) => matchGlob(pat, slug) || matchGlob(pat, shortName),
        )
      ) {
        return false;
      }
      return true;
    })
    .sort();
}

export async function listOwnerRepos(
  owner: string,
  options: {
    includePatterns?: string[];
    excludePatterns?: string[];
    onlyWithOpenRenovatePrs?: boolean;
    runner?: CommandRunner;
  } = {},
): Promise<string[]> {
  const runner = options.runner ?? defaultCommandRunner;

  if (options.onlyWithOpenRenovatePrs) {
    const searchRes = await runner("gh", [
      "search",
      "prs",
      "--owner",
      owner,
      "--state",
      "open",
      "--author",
      "app/renovate",
      "--archived=false",
      "--limit",
      "200",
      "--json",
      "repository",
    ]);
    if (searchRes.exitCode === 0) {
      try {
        const items = JSON.parse(searchRes.stdout) as Array<{
          repository?: { nameWithOwner?: string };
        }>;
        const slugs = items
          .map((item) => item.repository?.nameWithOwner)
          .filter((s): s is string => typeof s === "string" && s.includes("/"));
        return filterRepoSlugs(
          slugs,
          options.includePatterns,
          options.excludePatterns,
        );
      } catch {
        // Fall through to full repo listing on unexpected output.
      }
    }
  }

  const res = await runner("gh", [
    "repo",
    "list",
    owner,
    "--limit",
    "200",
    "--no-archived",
    "--json",
    "nameWithOwner,isFork,isArchived",
  ]);
  const stdout = assertCommandOk("gh", ["repo", "list", owner], res);
  const rows = JSON.parse(stdout) as Array<{
    nameWithOwner: string;
    isFork?: boolean;
    isArchived?: boolean;
  }>;

  return filterRepoSlugs(
    rows.filter((r) => !r.isArchived && !r.isFork).map((r) => r.nameWithOwner),
    options.includePatterns,
    options.excludePatterns,
  );
}

const PR_STATUS_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      state
      isDraft
      baseRefName
      baseRef {
        branchProtectionRule {
          requiresApprovingReviews
          requiredApprovingReviewCount
          requiresCommitSignatures
          requiresStatusChecks
          requiredStatusCheckContexts
        }
      }
      headRefOid
      mergeable
      mergeStateStatus
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                    databaseId
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`;

export interface PrLiveStatus {
  state: string;
  baseRef: string;
  isDraft: boolean;
  headSha: string;
  mergeable: string;
  mergeStateStatus: string;
  checks: NormalizedCheck[];
  renovateGates: NormalizedCheck[];
  branchProtection: BranchProtectionInfo;
}

export async function fetchPrLiveStatus(
  repo: string,
  prNumber: number,
  options: {
    baselineFailingChecks?: string[];
    runner?: CommandRunner;
  } = {},
): Promise<PrLiveStatus> {
  const runner = options.runner ?? defaultCommandRunner;
  const [owner, name] = repo.split("/");
  const res = await runGhWithRetry(runner, [
    "api",
    "graphql",
    "-f",
    `query=${PR_STATUS_QUERY}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
    "-F",
    `number=${prNumber}`,
  ]);
  const stdout = assertCommandOk("gh", ["api", "graphql"], res);
  const parsed = JSON.parse(stdout) as {
    data?: {
      repository?: {
        pullRequest?: {
          state: string;
          isDraft: boolean;
          baseRefName: string;
          baseRef?: { branchProtectionRule?: RawBranchProtection | null } | null;
          headRefOid: string;
          mergeable: string;
          mergeStateStatus: string;
          commits?: {
            nodes?: Array<{
              commit?: {
                oid?: string;
                statusCheckRollup?: {
                  contexts?: { nodes?: RawStatusRollupNode[] };
                } | null;
              };
            }>;
          };
        } | null;
      } | null;
    };
    errors?: Array<{ message: string }>;
  };

  // Partial GraphQL data can omit checks; never decide a merge on it.
  if (parsed.errors?.length) {
    throw new Error(
      `GitHub GraphQL error for ${repo}#${prNumber}: ${parsed.errors.map((e) => e.message).join("; ")}`,
    );
  }
  const pr = parsed.data?.repository?.pullRequest;
  if (!pr) {
    throw new Error(`Pull request ${repo}#${prNumber} not found`);
  }

  const rollupNodes =
    pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? [];
  const allChecks = normalizeStatusRollup(
    rollupNodes,
    options.baselineFailingChecks ?? [],
  );

  // Protection of the PR's target branch, not the repository default branch.
  const branchProtection = toBranchProtection(pr.baseRef?.branchProtectionRule);

  return {
    state: pr.state,
    baseRef: pr.baseRefName,
    isDraft: pr.isDraft,
    headSha: pr.headRefOid,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    checks: allChecks.filter((c) => !c.isRenovateGate),
    renovateGates: allChecks.filter((c) => c.isRenovateGate),
    branchProtection,
  };
}

export async function fetchFailingLogTails(
  repo: string,
  failingChecks: NormalizedCheck[],
  tailLines = 80,
  runner: CommandRunner = defaultCommandRunner,
): Promise<Array<{ name: string; jobId?: string; url?: string; tail: string }>> {
  const out: Array<{ name: string; jobId?: string; url?: string; tail: string }> = [];
  for (const check of failingChecks) {
    if (!check.jobId) {
      out.push({
        name: check.name,
        url: check.url,
        tail: "(no GitHub Actions job ID available; inspect check URL directly)",
      });
      continue;
    }
    const res = await runner("gh", [
      "api",
      `repos/${repo}/actions/jobs/${check.jobId}/logs`,
    ]);
    if (res.exitCode !== 0) {
      out.push({
        name: check.name,
        jobId: check.jobId,
        url: check.url,
        tail: `(failed to fetch logs: ${res.stderr.trim() || "exit " + res.exitCode})`,
      });
      continue;
    }
    const lines = res.stdout.split("\n");
    const tail = lines.slice(-tailLines).join("\n").trim();
    out.push({
      name: check.name,
      jobId: check.jobId,
      url: check.url,
      tail,
    });
  }
  return out;
}

export async function postPrComment(
  repo: string,
  prNumber: number,
  body: string,
  attachments: string[] = [],
  runner: CommandRunner = defaultCommandRunner,
): Promise<void> {
  const args = ["pr", "comment", String(prNumber), "--repo", repo, "--body", body];
  for (const file of attachments) {
    args.push("--attach", file);
  }
  const res = await runner("gh", args);
  assertCommandOk("gh", args, res);
}

export async function mergePrWithShaPin(
  repo: string,
  prNumber: number,
  expectedHeadSha: string,
  strategy: MergeStrategy,
  runner: CommandRunner = defaultCommandRunner,
): Promise<void> {
  const strategyFlag =
    strategy === "merge"
      ? "--merge"
      : strategy === "rebase"
        ? "--rebase"
        : "--squash"; // "auto" defaults to squash matching Renovate fleet preset
  const args = [
    "pr",
    "merge",
    String(prNumber),
    "--repo",
    repo,
    strategyFlag,
    "--match-head-commit",
    expectedHeadSha,
  ];
  const res = await runner("gh", args);
  assertCommandOk("gh", args, res);
}

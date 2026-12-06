/**
 * Generic GitHub GraphQL/REST transport: check-run normalization, paginated
 * status-rollup collection, failing job log tails, SHA-pinned merges, and PR
 * discovery delegated through `PrSource` adapters.
 */
import { verifyPinnedActionAges, type ResolvedActionTimestamp } from "./action-age.ts";
import { assertCommandOk, defaultCommandRunner, runGhWithRetry } from "./exec.ts";
import { matchGlob } from "./git.ts";
import { detectNodeFloor, typesNodeAheadNote } from "./node-floor.ts";
import { stripAnsi } from "./security.ts";
import {
  defaultPrSources,
  failingArtifactGates,
  findPendingCooldownGate,
  isAnyBotCommit,
  isAnyBotGateCheck,
  matchPrSource,
  queryAuthorsForSources,
  type PrMatchInput,
  type PrSource,
} from "./sources/index.ts";
import { getLocalHold, parseHoldMarker } from "./state.ts";
import type {
  ActionAgeFinding,
  BranchProtectionInfo,
  CheckState,
  CommandRunner,
  DiscoveredPr,
  DiscoveredRepoSummary,
  HoldMarkerInfo,
  MergeStrategy,
  NormalizedCheck,
  SkipReason,
  WorkflowCoverage,
} from "./types.ts";
import { fetchWorkflowCoverage, isWorkflowPath, workflowCoverageNote } from "./workflow-coverage.ts";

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

const CHECK_STATE_SEVERITY: Record<CheckState, number> = {
  pass: 0,
  neutral: 0,
  skipped: 0,
  pending: 1,
  fail: 2,
};

export function normalizeStatusRollup(
  nodes: RawStatusRollupNode[] | undefined | null,
  baselineFailingNames: Iterable<string> = [],
  sources: readonly PrSource[] = defaultPrSources(),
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

    const isGate = isAnyBotGateCheck(name, sources);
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

/** Required status contexts of the target branch that have not reported on the PR. */
export function missingRequiredChecks(
  branchProtection: BranchProtectionInfo,
  reported: NormalizedCheck[],
): string[] {
  if (!branchProtection.requiresStatusChecks) return [];
  const names = new Set(reported.map((c) => c.name));
  return branchProtection.requiredStatusCheckContexts.filter((ctx) => !names.has(ctx));
}

interface RawBranchProtection {
  requiresApprovingReviews?: boolean;
  requiredApprovingReviewCount?: number;
  requiresCommitSignatures?: boolean;
  requiresStatusChecks?: boolean;
  requiredStatusCheckContexts?: string[];
  requiresCodeOwnerReviews?: boolean;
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
    ...(bpRaw?.requiresCodeOwnerReviews ? { requiresCodeOwnerReviews: true } : {}),
    isProtected: Boolean(bpRaw),
  };
}

export interface RawStatusRollupPage {
  pageInfo?: {
    hasNextPage?: boolean;
    endCursor?: string | null;
  } | null;
  nodes?: RawStatusRollupNode[];
}

const MAX_CONTEXT_PAGES = 5;

const COMMIT_CONTEXTS_PAGE_QUERY = `
query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            pageInfo {
              hasNextPage
              endCursor
            }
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
`;

/**
 * Collects all status check rollup contexts for a commit, paginating past the
 * initial 100-item GraphQL page when `pageInfo.hasNextPage` is true. Fails
 * closed (throws) if contexts are truncated without a cursor or exceed the
 * safety page cap, so a merge or discovery never proceeds on partial checks.
 */
export async function collectAllRollupContexts(
  repo: string,
  commitOid: string | undefined,
  initialPage: RawStatusRollupPage | undefined | null,
  runner: CommandRunner = defaultCommandRunner,
): Promise<RawStatusRollupNode[]> {
  if (!initialPage) return [];
  const allNodes: RawStatusRollupNode[] = [...(initialPage.nodes ?? [])];

  // If pageInfo is omitted in a response that hit the 100-item page ceiling,
  // treat it as potentially truncated and fail closed.
  if (!initialPage.pageInfo) {
    if (allNodes.length >= 100) {
      throw new Error(
        `Status check rollup for ${repo}@${commitOid ?? "unknown"} returned ${allNodes.length} contexts without pageInfo; refusing to decide on potentially truncated checks.`,
      );
    }
    return allNodes;
  }

  let hasNextPage = Boolean(initialPage.pageInfo.hasNextPage);
  let cursor = initialPage.pageInfo.endCursor ?? null;
  let pages = 1;
  const [owner, name] = repo.split("/");

  while (hasNextPage) {
    if (!commitOid || !cursor) {
      throw new Error(
        `Status check rollup for ${repo}@${commitOid ?? "unknown"} is truncated (hasNextPage=true without cursor); refusing to decide on partial checks.`,
      );
    }
    if (pages >= MAX_CONTEXT_PAGES) {
      throw new Error(
        `Status check rollup for ${repo}@${commitOid} exceeded ${MAX_CONTEXT_PAGES} pages (${allNodes.length}+ contexts); refusing to decide on truncated checks.`,
      );
    }
    pages += 1;

    const res = await runGhWithRetry(runner, [
      "api",
      "graphql",
      "-f",
      `query=${COMMIT_CONTEXTS_PAGE_QUERY}`,
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${name}`,
      "-F",
      `oid=${commitOid}`,
      "-F",
      `after=${cursor}`,
    ]);
    const stdout = assertCommandOk("gh", ["api", "graphql"], res);
    const parsed = JSON.parse(stdout) as {
      data?: {
        repository?: {
          object?: {
            statusCheckRollup?: {
              contexts?: RawStatusRollupPage;
            } | null;
          } | null;
        } | null;
      };
      errors?: Array<{ message: string }>;
    };
    if (parsed.errors?.length) {
      throw new Error(
        `GitHub GraphQL error paginating checks for ${repo}@${commitOid}: ${parsed.errors.map((e) => e.message).join("; ")}`,
      );
    }
    const nextPage = parsed.data?.repository?.object?.statusCheckRollup?.contexts;
    if (!nextPage) {
      throw new Error(
        `Failed to load paginated status checks for ${repo}@${commitOid}; refusing to decide on partial checks.`,
      );
    }
    allNodes.push(...(nextPage.nodes ?? []));
    hasNextPage = Boolean(nextPage.pageInfo?.hasNextPage);
    cursor = nextPage.pageInfo?.endCursor ?? null;
  }

  return allNodes;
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
  sources?: readonly PrSource[];
}): SkipReason | null {
  if (input.respectStabilityDays) {
    const cooldownGate = findPendingCooldownGate(input.renovateGates, input.sources);
    if (cooldownGate) {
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
              pageInfo {
                hasNextPage
                endCursor
              }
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
    packageJson: object(expression: "HEAD:package.json") {
      ... on Blob { text }
    }
    nvmrc: object(expression: "HEAD:.nvmrc") {
      ... on Blob { text }
    }
    nodeVersionFile: object(expression: "HEAD:.node-version") {
      ... on Blob { text }
    }
    pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        url
        body
        isDraft
        isCrossRepository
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
        files(first: 100) {
          totalCount
          nodes {
            path
          }
        }
        commits(last: 20) {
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
                  pageInfo {
                    hasNextPage
                    endCursor
                  }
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
            contexts?: RawStatusRollupPage;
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
      packageJson?: { text?: string | null } | null;
      nvmrc?: { text?: string | null } | null;
      nodeVersionFile?: { text?: string | null } | null;
      pullRequests?: {
        nodes?: Array<{
          number: number;
          title: string;
          url: string;
          body: string;
          isDraft: boolean;
          isCrossRepository?: boolean;
          headRefName: string;
          baseRefName: string;
          baseRef?: { branchProtectionRule?: RawBranchProtection | null } | null;
          headRefOid: string;
          mergeable: string;
          mergeStateStatus: string;
          autoMergeRequest?: { mergeMethod?: string } | null;
          author?: { login?: string } | null;
          labels?: { nodes?: Array<{ name: string }> };
          files?: { totalCount?: number; nodes?: Array<{ path: string }> };
          commits?: {
            nodes?: Array<{
              commit?: {
                oid?: string;
                author?: { user?: { login?: string } | null; name?: string | null };
                statusCheckRollup?: {
                  contexts?: RawStatusRollupPage;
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

function hasNonBotCommit(
  commitNodes: Array<{
    commit?: {
      author?: { user?: { login?: string } | null; name?: string | null };
    };
  }>,
  sources: readonly PrSource[],
): boolean {
  return commitNodes.some((c) => {
    const login = c.commit?.author?.user?.login ?? null;
    const name = c.commit?.author?.name ?? null;
    return !isAnyBotCommit({ login, name }, sources);
  });
}

/**
 * How many commits at the tip of the PR are not authored by an active PR-source
 * bot: the PR's commits after the leading run of bot-authored ones, by
 * GitHub-verified login. Returns the count and the PR head GitHub reports.
 */
export async function countPriorNonBotCommits(
  repo: string,
  prNumber: number,
  options: {
    sources?: readonly PrSource[];
    pr?: PrMatchInput;
    runner?: CommandRunner;
  } = {},
): Promise<{ priorCommits: number; headSha: string }> {
  const runner = options.runner ?? defaultCommandRunner;
  const allSources = options.sources ?? defaultPrSources();
  const matched = options.pr ? matchPrSource(options.pr, allSources) : null;
  const sources: readonly PrSource[] = matched ? [matched] : allSources;
  const args = ["api", `repos/${repo}/pulls/${prNumber}/commits`, "--paginate", "--jq", '.[] | [.sha, (.author.login // "")] | @tsv'];
  const res = await runner("gh", args);
  assertCommandOk("gh", args, res);
  const commits = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [sha, login = ""] = l.split("\t");
      return { sha, login: login.toLowerCase() };
    });
  if (commits.length === 0) throw new Error(`No commits listed for ${repo}#${prNumber}`);
  let leading = 0;
  while (leading < commits.length && isAnyBotCommit({ login: commits[leading].login }, sources)) {
    leading += 1;
  }
  return { priorCommits: commits.length - leading, headSha: commits[commits.length - 1].sha };
}

export async function discoverRepoPrs(
  repo: string,
  options: {
    stateRoot: string;
    prioritizeOsv: boolean;
    respectStabilityDays: boolean;
    verifyPinnedActionAge: boolean;
    requireVerifiedActionTimestamp?: boolean;
    minActionAgeDays: number;
    recheck: boolean;
    sources?: readonly PrSource[];
    runner?: CommandRunner;
    now?: Date;
    commitDateCache?: Map<string, Promise<ResolvedActionTimestamp>>;
  },
): Promise<DiscoveredRepoSummary> {
  const runner = options.runner ?? defaultCommandRunner;
  const sources = options.sources ?? defaultPrSources();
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
  const baseNodes = await collectAllRollupContexts(
    repo,
    repository.defaultBranchRef?.target?.oid,
    repository.defaultBranchRef?.target?.statusCheckRollup?.contexts,
    runner,
  );
  const baseRollup = normalizeStatusRollup(baseNodes, [], sources);
  const baselineFailingChecks = baseRollup
    .filter((c) => !c.isRenovateGate && c.state === "fail")
    .map((c) => c.name);

  const branchProtection = toBranchProtection(
    repository.defaultBranchRef?.branchProtectionRule,
  );

  const nodeFloor = detectNodeFloor({
    packageJson: repository.packageJson?.text ?? undefined,
    nvmrc: repository.nvmrc?.text ?? undefined,
    nodeVersion: repository.nodeVersionFile?.text ?? undefined,
  });

  const prs: DiscoveredPr[] = [];
  for (const node of repository.pullRequests?.nodes ?? []) {
    if (node.isCrossRepository) {
      continue;
    }
    const author = node.author?.login ?? "";
    const source = matchPrSource({ author, headRefName: node.headRefName }, sources);
    if (!source) {
      continue;
    }
    const prSources: readonly PrSource[] = [source];

    const commitNodes = node.commits?.nodes ?? [];
    const lastCommit = commitNodes[commitNodes.length - 1]?.commit;
    const prContextNodes = await collectAllRollupContexts(
      repo,
      lastCommit?.oid ?? node.headRefOid,
      lastCommit?.statusCheckRollup?.contexts,
      runner,
    );
    const allChecks = normalizeStatusRollup(
      prContextNodes,
      baselineFailingChecks,
      prSources,
    );
    const botGates = allChecks.filter((c) => c.isRenovateGate);
    const ciChecks = allChecks.filter((c) => !c.isRenovateGate);
    // A failed artifact gate signals a broken lockfile/artifact update.
    const effectiveFailingChecks = [
      ...ciChecks.filter((c) => c.state === "fail" && !c.isBaselineFailure),
      ...failingArtifactGates(botGates, prSources),
    ];
    // Protection of the branch this PR targets (bots may target non-default branches).
    const prProtection =
      node.baseRefName && node.baseRefName !== defaultBranch
        ? toBranchProtection(node.baseRef?.branchProtectionRule)
        : branchProtection;
    const effectivePendingChecks = ciChecks.filter((c) => c.state === "pending");

    const hasExternalCommits = hasNonBotCommit(commitNodes, prSources);

    const labels = (node.labels?.nodes ?? []).map((l) => l.name);
    const autoMergeEnabled = Boolean(node.autoMergeRequest);

    const { botVersion, ...classified } = source.classifyPr({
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
          requireVerifiedTimestamp: options.requireVerifiedActionTimestamp,
          commitDateCache: options.commitDateCache,
        },
      );
    }

    // Changed workflow files that never ran on the PR (D5): a note, and for a
    // publishing workflow changed beyond a version bump, a human merge.
    // safe-merge recomputes this on the head it merges; an error here only
    // means no note yet.
    let workflowCoverage: WorkflowCoverage[] | undefined;
    let workflowCoverageError: string | undefined;
    const fileNodes = node.files?.nodes ?? [];
    const moreFiles = (node.files?.totalCount ?? 0) > fileNodes.length;
    if (fileNodes.some((f) => isWorkflowPath(f.path)) || moreFiles) {
      const outcome = await fetchWorkflowCoverage(repo, node.number, node.headRefOid, runner);
      if ("coverage" in outcome) workflowCoverage = outcome.coverage;
      else workflowCoverageError = outcome.error;
    }

    const skipReason = evaluateSkipReason({
      headSha: node.headRefOid,
      autoMergeEnabled,
      mergeable: node.mergeable ?? "UNKNOWN",
      renovateGates: botGates,
      effectiveFailingChecks,
      actionAgeFindings,
      holdMarker,
      respectStabilityDays: options.respectStabilityDays,
      verifyPinnedActionAge: options.verifyPinnedActionAge,
      recheck: options.recheck,
      sources: prSources,
    });

    const blockedByChecksOrGates =
      effectiveFailingChecks.length > 0 ||
      effectivePendingChecks.length > 0 ||
      botGates.some((g) => g.state === "fail" || g.state === "pending");

    const requiresHumanMerge =
      (prProtection.requiresApprovingReviews &&
        prProtection.requiredApprovingReviewCount > 0) ||
      prProtection.requiresCommitSignatures ||
      (node.mergeStateStatus === "BLOCKED" && !blockedByChecksOrGates);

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
      ...(botVersion ? { renovateVersion: botVersion } : {}),
      hasExternalCommits,
      checks: ciChecks,
      renovateGates: botGates,
      baselineFailingChecks,
      effectiveFailingChecks,
      effectivePendingChecks,
      actionAgeFindings,
      branchProtection: prProtection,
      skipReason,
      holdMarker,
      requiresHumanMerge,
      ...(workflowCoverage && workflowCoverage.length > 0 ? { workflowCoverage } : {}),
      ...(workflowCoverageError ? { workflowCoverageError } : {}),
      ...notesField(typesNodeAheadNote(classified.updates, nodeFloor), workflowCoverageNote(workflowCoverage)),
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

function notesField(...notes: Array<string | undefined>): { notes?: string[] } {
  const present = notes.filter((n): n is string => Boolean(n));
  return present.length > 0 ? { notes: present } : {};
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
    onlyWithOpenSourcePrs?: boolean;
    onlyWithOpenRenovatePrs?: boolean;
    sources?: readonly PrSource[];
    runner?: CommandRunner;
  } = {},
): Promise<string[]> {
  const runner = options.runner ?? defaultCommandRunner;
  const sources = options.sources ?? defaultPrSources();

  if (options.onlyWithOpenSourcePrs ?? options.onlyWithOpenRenovatePrs) {
    const authors = queryAuthorsForSources(sources);
    if (authors.length > 0) {
      const slugs: string[] = [];
      let allOk = true;
      for (const author of authors) {
        const searchRes = await runner("gh", [
          "search",
          "prs",
          "--owner",
          owner,
          "--state",
          "open",
          "--author",
          author,
          "--archived=false",
          "--limit",
          "200",
          "--json",
          "repository",
        ]);
        if (searchRes.exitCode !== 0) {
          allOk = false;
          break;
        }
        try {
          const items = JSON.parse(searchRes.stdout) as Array<{
            repository?: { nameWithOwner?: string };
          }>;
          for (const item of items) {
            const slug = item.repository?.nameWithOwner;
            if (typeof slug === "string" && slug.includes("/")) {
              slugs.push(slug);
            }
          }
        } catch {
          allOk = false;
          break;
        }
      }
      if (allOk) {
        return filterRepoSlugs(
          slugs,
          options.includePatterns,
          options.excludePatterns,
        );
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
      isCrossRepository
      headRefName
      baseRefName
      author {
        login
      }
      baseRef {
        target {
          ... on Commit {
            oid
            statusCheckRollup {
              contexts(first: 100) {
                pageInfo {
                  hasNextPage
                  endCursor
                }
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
          requiresCodeOwnerReviews
        }
      }
      headRefOid
      mergeable
      mergeStateStatus
      commits(last: 20) {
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
                pageInfo {
                  hasNextPage
                  endCursor
                }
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
  isCrossRepository: boolean;
  headSha: string;
  mergeable: string;
  mergeStateStatus: string;
  hasExternalCommits: boolean;
  /** The target branch's head commit the baseline checks were read from. */
  baseSha?: string;
  baselineFailingChecks: string[];
  checks: NormalizedCheck[];
  renovateGates: NormalizedCheck[];
  branchProtection: BranchProtectionInfo;
}

export async function fetchPrLiveStatus(
  repo: string,
  prNumber: number,
  options: {
    baselineFailingChecks?: string[];
    sources?: readonly PrSource[];
    runner?: CommandRunner;
  } = {},
): Promise<PrLiveStatus> {
  const runner = options.runner ?? defaultCommandRunner;
  const sources = options.sources ?? defaultPrSources();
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
          isCrossRepository?: boolean;
          headRefName?: string;
          baseRefName: string;
          author?: { login?: string } | null;
          baseRef?: {
            target?: {
              oid?: string;
              statusCheckRollup?: {
                contexts?: RawStatusRollupPage;
              } | null;
            } | null;
            branchProtectionRule?: RawBranchProtection | null;
          } | null;
          headRefOid: string;
          mergeable: string;
          mergeStateStatus: string;
          commits?: {
            nodes?: Array<{
              commit?: {
                oid?: string;
                author?: { user?: { login?: string } | null; name?: string | null };
                statusCheckRollup?: {
                  contexts?: RawStatusRollupPage;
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

  // Narrow commit-author and gate checks to the PR's matched PrSource when
  // author or headRefName is available (falling back to all sources for legacy mocks).
  const matched =
    pr.author?.login !== undefined || pr.headRefName !== undefined
      ? matchPrSource({ author: pr.author?.login, headRefName: pr.headRefName }, sources)
      : null;
  const prSources: readonly PrSource[] = matched ? [matched] : sources;

  // Prefer live target-branch baseline checks straight from GitHub; fall back to
  // caller/persisted baseline only when baseRef.target is absent (e.g. legacy mocks).
  let baselineFailingChecks: string[];
  if (pr.baseRef?.target) {
    const baseNodes = await collectAllRollupContexts(
      repo,
      pr.baseRef.target.oid,
      pr.baseRef.target.statusCheckRollup?.contexts,
      runner,
    );
    baselineFailingChecks = normalizeStatusRollup(baseNodes, [], prSources)
      .filter((c) => !c.isRenovateGate && c.state === "fail")
      .map((c) => c.name);
  } else {
    baselineFailingChecks = [...(options.baselineFailingChecks ?? [])];
  }

  const commitNodes = pr.commits?.nodes ?? [];
  const lastCommit = commitNodes[commitNodes.length - 1]?.commit;
  const rollupNodes = await collectAllRollupContexts(
    repo,
    lastCommit?.oid ?? pr.headRefOid,
    lastCommit?.statusCheckRollup?.contexts,
    runner,
  );
  const allChecks = normalizeStatusRollup(rollupNodes, baselineFailingChecks, prSources);

  // Protection of the PR's target branch, not the repository default branch.
  const branchProtection = toBranchProtection(pr.baseRef?.branchProtectionRule);
  const hasExternalCommits = hasNonBotCommit(commitNodes, prSources);

  return {
    state: pr.state,
    baseRef: pr.baseRefName,
    isDraft: pr.isDraft,
    isCrossRepository: Boolean(pr.isCrossRepository),
    headSha: pr.headRefOid,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    hasExternalCommits,
    ...(pr.baseRef?.target?.oid ? { baseSha: pr.baseRef.target.oid } : {}),
    baselineFailingChecks,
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
    const path = `repos/${repo}/actions/jobs/${check.jobId}/logs`;
    let res = await runner("gh", ["api", path]);
    // Coloured CI output (vitest, jest, cargo…) makes newer gh refuse to print
    // the log unless asked. Ask only then, so older gh without the flag works.
    if (res.exitCode !== 0 && /escape sequences/i.test(res.stderr)) {
      res = await runner("gh", ["api", "--allow-escape-sequences", path]);
    }
    if (res.exitCode !== 0) {
      out.push({
        name: check.name,
        jobId: check.jobId,
        url: check.url,
        tail: `(failed to fetch logs: ${res.stderr.trim() || "exit " + res.exitCode})`,
      });
      continue;
    }
    const lines = stripAnsi(res.stdout).split("\n");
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
        : "--squash"; // "auto" defaults to squash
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

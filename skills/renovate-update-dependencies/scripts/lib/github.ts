import { assertCommandOk, defaultCommandRunner } from "./exec.ts";
import { matchGlob } from "./git.ts";
import { detectNodeFloor, typesNodeAheadNote } from "./node-floor.ts";
import { fetchWorkflowCoverage, isWorkflowPath, workflowCoverageNote, type WorkflowCoverage } from "./workflow-coverage.ts";
import { stripAnsi } from "./security.ts";
import { getLocalHold, parseHoldMarker } from "./state.ts";
import type {
  ActionAgeFinding,
  ActionTimestampSource,
  BranchProtectionInfo,
  CheckState,
  CommandResult,
  CommandRunner,
  DiscoveredPr,
  DiscoveredRepoSummary,
  HoldMarkerInfo,
  MergeStrategy,
  NormalizedCheck,
  PrBodyFormat,
  PrPriority,
  RenovateUpdateRow,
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

/** Strips Markdown links/images and code ticks from a table cell. */
function plainCell(cell: string): string {
  return cell
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "")
    .trim();
}

/** Splits a table row on unescaped pipes: `^1.0.0 \|\| ^2.0.0` stays one cell. */
function splitRow(line: string): string[] | null {
  const t = line.trim();
  if (!t.startsWith("|")) return null;
  return t
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|\s*$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, "|"));
}

/** Where Renovate's release notes and other collapsed sections begin. */
const UPDATE_TABLE_END = /^\s*(?:#{1,6}\s*release notes\b|<details\b)/i;

/**
 * Parses Renovate's update table by column name, so column order, extra columns
 * (Age, Confidence, Type, Update) and the arrow style (`->` or `→`) do not
 * matter. Only the part before the release notes is searched, so a table quoted
 * in a changelog is never read as the update list. Returns null when that part
 * has no table with a `Change` column: the caller treats that as a format
 * Renovate changed, not as "no updates".
 */
export function parseRenovateUpdateTable(body: string): RenovateUpdateRow[] | null {
  const all = body.split(/\r?\n/);
  const end = all.findIndex((l) => UPDATE_TABLE_END.test(l));
  const lines = end < 0 ? all : all.slice(0, end);
  for (let i = 0; i + 1 < lines.length; i++) {
    const header = splitRow(lines[i]);
    if (!header || !/^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) || !lines[i + 1].includes("-")) continue;
    const names = header.map((h) => plainCell(h).toLowerCase());
    const changeCol = names.indexOf("change");
    if (changeCol < 0) continue;
    const packageCol = names.findIndex((n) =>
      ["package", "dependency", "action", "image", "update"].includes(n),
    );
    const updateCol = names.indexOf("update");
    const rows: RenovateUpdateRow[] = [];
    for (let j = i + 2; j < lines.length; j++) {
      const cells = splitRow(lines[j]);
      if (!cells) break;
      const change = cells[changeCol] ?? "";
      const ticks = [...change.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
      const unquote = (v: string | undefined): string | undefined =>
        v?.trim().replace(/^"([^"]+)"$|^'([^']+)'$/, "$1$2").trim();
      const [rawFrom, rawTo] =
        ticks.length >= 2
          ? ticks
          : plainCell(change).split(/\s*(?:->|→)\s*/).map((v) => v.trim());
      const from = unquote(rawFrom);
      const to = unquote(rawTo);
      const row: RenovateUpdateRow = {
        package: plainCell(cells[packageCol >= 0 ? packageCol : 0] ?? "").replace(
          /(?:\s*\((?:source|changelog|homepage)(?:,\s*(?:source|changelog|homepage))*\))+$/i,
          "",
        ),
      };
      if (from && to) Object.assign(row, { from, to });
      if (updateCol >= 0 && updateCol !== packageCol) {
        const type = plainCell(cells[updateCol] ?? "").toLowerCase();
        if (type) row.updateType = type;
      }
      rows.push(row);
    }
    return rows;
  }
  return null;
}

/**
 * `[major, minor]` of a version or range like `^0.186.1`, `~> 4.2`, `v5`,
 * `>=22.0.0`, `0.2.x`. For a widened range (`^1.0.0 || ^2.0.0`) the last
 * alternative counts, since that is the one the update adds.
 */
export function versionCore(raw: string | undefined): [number, number | undefined] | null {
  const trimmed = ((raw ?? "").split("||").at(-1) ?? "").trim();
  // Quoted Bundler constraints (`"~> 4.0"`, `"2.21.2"`, `"~> 4.0", ">= 4.0.1"`):
  // extract the first quoted segment so unquoted PEP 440 comma ranges like
  // `<3,>=2.28` are not misread as their upper bound.
  const quoted = /^"([^"]+)"(?:\s*,\s*".*")?$|^'([^']+)'(?:\s*,\s*'.*')?$/.exec(trimmed);
  const candidate = quoted ? (quoted[1] ?? quoted[2] ?? "") : trimmed;
  const m =
    /^[\s^~=<>!v]*(\d+)(?:\.(\d+|[x*]))?(?:\.(?:\d+|[x*]))*(?:[-+][\w.-]*)?(?:\s.*)?$/i.exec(
      candidate,
    );
  if (!m) return null;
  return [Number(m[1]), m[2] === undefined || !/^\d+$/.test(m[2]) ? undefined : Number(m[2])];
}

/** A commit digest (`abc1234`, or all digits like `8765432`), not a version. */
function isDigest(v: string | undefined): boolean {
  return /^[0-9a-f]{7,64}$/i.test(v ?? "");
}

/** Update types whose `Change` cell holds no comparable versions. */
const VERSIONLESS_UPDATE_TYPES = new Set(["digest", "pin", "pindigest", "lockfilemaintenance"]);

/** Renovate version recorded in the hidden `<!--renovate-debug:…-->` comment. */
export function renovateVersionFromBody(body: string): string | undefined {
  const m = /<!--renovate-debug:([A-Za-z0-9+/=]+)-->/.exec(body);
  if (!m) return undefined;
  try {
    const meta = JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as Record<string, unknown>;
    const v = meta.updatedInVer ?? meta.createdInVer;
    // Shown in terminal output and the Markdown report: accept only a plain version.
    return typeof v === "string" && /^\d[\w.+-]{0,39}$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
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
  bodyFormat: PrBodyFormat;
  updates?: RenovateUpdateRow[];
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

  const updates = input.body.trim() ? parseRenovateUpdateTable(input.body) : null;
  const rows = (updates ?? []).map((u) => {
    const versionless =
      VERSIONLESS_UPDATE_TYPES.has(u.updateType ?? "") || (isDigest(u.from) && isDigest(u.to));
    const from = versionless ? null : versionCore(u.from);
    const to = versionless ? null : versionCore(u.to);
    return {
      type: u.updateType,
      from,
      to,
      // Understood: an explicit type, a digest, two readable versions, or a
      // row with no version change at all (lock file maintenance).
      resolved: Boolean(u.updateType) || versionless || (from && to) || (!u.from && !u.to),
    };
  });
  // An empty table, or a row whose versions could not be read, is format drift
  // too: flag it rather than rank the PR from a table we did not understand.
  const bodyFormat: PrBodyFormat = !input.body.trim()
    ? "empty"
    : updates?.length && rows.every((r) => r.resolved)
      ? "table"
      : "unrecognized";
  // An explicit Update type wins over comparing versions.
  const tableMajor = rows.some((r) =>
    r.type ? r.type === "major" : Boolean(r.from && r.to && r.from[0] !== r.to[0]),
  );
  const tableZeroX = rows.some(
    (r) =>
      (!r.type || r.type === "minor") &&
      r.from &&
      r.to &&
      r.from[0] === 0 &&
      r.to[0] === 0 &&
      r.from[1] !== undefined &&
      r.from[1] !== r.to[1],
  );
  // Body-text patterns are only a fallback for bodies whose table we could not
  // read; with a table they would contradict it (a 0.x patch in `->` format).
  const bodyHints = bodyFormat !== "table";

  const isMajor =
    tableMajor ||
    /\(major\)/i.test(input.title) ||
    /\bto v?\d+(?:\s+\[security\])?\s*$/i.test(input.title.trim()) ||
    /major/i.test(lowerBranch) ||
    (bodyHints && /\|\s*`?major`?\s*\|/i.test(input.body));

  const isZeroX =
    tableZeroX ||
    /to v?0\.\d+/i.test(input.title) ||
    (bodyHints && /`0\.\d+\.\d+`\s*->\s*`0\.\d+/i.test(input.body));

  const runtimeNamePattern =
    "(?:(?:docker\\.io/)?library/)?(?:ruby|node\\.?js|node|python|golang|go|rust|typescript)";
  const runtimeEcosystemNounNeg =
    "(?!\\s+(?:crates?|modules?|packages?|gems?|plugins?|sdks?|clients?|drivers?|adapters?|dependencies|deps|libraries|libs)\\b)";
  const runtimeTokenRe = new RegExp(
    `(?<![@/._a-z0-9-])${runtimeNamePattern}(?![@/._a-z0-9-])${runtimeEcosystemNounNeg}`,
    "i",
  );
  const runtimeBranchRe =
    /(?:^|\/)(?:major-)?(?:(?:docker\.io-)?library-)?(?:ruby|node\.?js|node|python|golang|go|rust|typescript)(?:[-/.]|$)/i;
  const runtimeTitlePhraseRe = new RegExp(
    `\\b(?:update|bump|upgrade)\\s+(?:dependency\\s+)?${runtimeNamePattern}(?![@/._a-z0-9-])${runtimeEcosystemNounNeg}`,
    "i",
  );
  const runtimePackageRe =
    /(?:^|\/)(?:ruby|node\.?js|node|python|golang|go|rust|typescript)$/i;
  const hasRuntimeTablePackage =
    bodyFormat === "table" && updates
      ? updates.some((u) => runtimePackageRe.test(u.package.trim()))
      : true;
  const isRuntime =
    hasRuntimeTablePackage &&
    runtimeTokenRe.test(input.title) &&
    (runtimeBranchRe.test(lowerBranch) || runtimeTitlePhraseRe.test(input.title));

  const isGrouped =
    (updates?.length ?? 0) > 1 ||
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
    bodyFormat,
    ...(updates ? { updates } : {}),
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

export function extractPinnedActionsFromPatch(
  workflowPath: string,
  patch: string,
): Array<{
  workflowPath: string;
  uses: string;
  actionRepo: string;
  sha: string;
  tagHint?: string;
}> {
  const results: Array<{
    workflowPath: string;
    uses: string;
    actionRepo: string;
    sha: string;
    tagHint?: string;
  }> = [];
  const seen = new Set<string>();

  for (const line of patch.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const match = line.match(
      /uses:\s*["']?([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)(?:\/[^@\s"']+)?@([0-9a-fA-F]{40})["']?(?:\s*#\s*(?:tag=)?([a-zA-Z0-9._-]+))?/,
    );
    if (!match) continue;
    const actionRepo = match[1];
    const sha = match[2].toLowerCase();
    const tagHint = match[3];
    const key = `${workflowPath}:${actionRepo}@${sha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      workflowPath,
      uses: `${actionRepo}@${sha}`,
      actionRepo,
      sha,
      ...(tagHint ? { tagHint } : {}),
    });
  }

  return results;
}

export interface ResolvedActionTimestamp {
  committedAt?: string;
  observedAt?: string;
  timestampSource?: ActionTimestampSource;
  timestampVerified: boolean;
  error?: string;
}

const ACTION_COMMIT_AGE_QUERY = `
query($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        oid
        committedDate
        associatedPullRequests(first: 5) {
          nodes {
            mergedAt
          }
        }
        checkSuites(first: 5) {
          nodes {
            createdAt
          }
        }
      }
    }
    releases(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        tagName
        publishedAt
        createdAt
        tagCommit {
          oid
        }
      }
    }
  }
}
`;

const ACTION_COMMIT_AGE_WITH_TAG_QUERY = `
query($owner: String!, $name: String!, $oid: GitObjectID!, $tagName: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        oid
        committedDate
        associatedPullRequests(first: 5) {
          nodes {
            mergedAt
          }
        }
        checkSuites(first: 5) {
          nodes {
            createdAt
          }
        }
      }
    }
    release(tagName: $tagName) {
      tagName
      publishedAt
      createdAt
      tagCommit {
        oid
      }
    }
    releases(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        tagName
        publishedAt
        createdAt
        tagCommit {
          oid
        }
      }
    }
  }
}
`;

interface ActionAgeGraphQlResponse {
  data?: {
    repository?: {
      object?: {
        oid?: string;
        committedDate?: string | null;
        associatedPullRequests?: {
          nodes?: Array<{ mergedAt?: string | null }>;
        } | null;
        checkSuites?: {
          nodes?: Array<{ createdAt?: string | null }>;
        } | null;
      } | null;
      release?: {
        tagName?: string;
        publishedAt?: string | null;
        createdAt?: string | null;
        tagCommit?: { oid?: string | null } | null;
      } | null;
      releases?: {
        nodes?: Array<{
          tagName?: string;
          publishedAt?: string | null;
          createdAt?: string | null;
          tagCommit?: { oid?: string | null } | null;
        }>;
      } | null;
    } | null;
  };
  errors?: Array<{ message: string }>;
}

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Resolves the conservative age timestamp for an Action commit from GitHub.
 * Prefers server-side GitHub timestamps (release publication, PR merge, earliest
 * check suite) combined with `committedDate` via `max` (most recent) so neither
 * a backdated Git committer date nor a dormant commit freshly released can
 * bypass the cooldown window.
 */
export async function resolveActionCommitTimestamp(
  actionRepo: string,
  sha: string,
  options: {
    tagHint?: string;
    runner?: CommandRunner;
  } = {},
): Promise<ResolvedActionTimestamp> {
  const runner = options.runner ?? defaultCommandRunner;
  const [owner, name] = actionRepo.split("/");
  if (!owner || !name) {
    return {
      timestampVerified: false,
      error: `Invalid action repository slug "${actionRepo}"`,
    };
  }

  const args = [
    "api",
    "graphql",
    "-f",
    `query=${options.tagHint ? ACTION_COMMIT_AGE_WITH_TAG_QUERY : ACTION_COMMIT_AGE_QUERY}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${name}`,
    "-F",
    `oid=${sha}`,
    ...(options.tagHint ? ["-F", `tagName=${options.tagHint}`] : []),
  ];

  const res = await runGhWithRetry(runner, args);
  if (res.exitCode !== 0) {
    return {
      timestampVerified: false,
      error: `Unable to resolve Action commit timestamp for ${actionRepo}@${sha}: ${(res.stderr || `exit ${res.exitCode}`).trim()}`,
    };
  }

  let payload: ActionAgeGraphQlResponse;
  try {
    payload = JSON.parse(res.stdout) as ActionAgeGraphQlResponse;
  } catch (err) {
    return {
      timestampVerified: false,
      error: `Unable to parse Action commit timestamp for ${actionRepo}@${sha}: ${(err as Error).message}`,
    };
  }

  if (payload.errors?.length && !payload.data?.repository?.object) {
    return {
      timestampVerified: false,
      error: `GitHub GraphQL error for ${actionRepo}@${sha}: ${payload.errors.map((e) => e.message).join("; ")}`,
    };
  }

  const repoData = payload.data?.repository;
  const commitObj = repoData?.object;
  if (!commitObj) {
    return {
      timestampVerified: false,
      error: `Commit ${actionRepo}@${sha} not found`,
    };
  }

  const committedAt = commitObj.committedDate ?? undefined;
  const committedMs = parseTimestampMs(committedAt);

  // Collect server-verified timestamps for this exact commit SHA.
  const candidates: Array<{ source: ActionTimestampSource; iso: string; ms: number }> = [];

  const allReleases = [
    ...(repoData?.release ? [repoData.release] : []),
    ...(repoData?.releases?.nodes ?? []),
  ];
  const matchingReleases = allReleases.filter(
    (rel) => rel.tagCommit?.oid?.toLowerCase() === sha.toLowerCase(),
  );
  let newestRelease: { iso: string; ms: number } | null = null;
  for (const rel of matchingReleases) {
    const iso = rel.publishedAt ?? rel.createdAt;
    const ms = parseTimestampMs(iso);
    if (iso && ms !== null && (!newestRelease || ms > newestRelease.ms)) {
      newestRelease = { iso, ms };
    }
  }
  if (newestRelease) {
    candidates.push({
      source: "release-published",
      iso: newestRelease.iso,
      ms: newestRelease.ms,
    });
  }

  let newestMerge: { iso: string; ms: number } | null = null;
  for (const pr of commitObj.associatedPullRequests?.nodes ?? []) {
    const ms = parseTimestampMs(pr.mergedAt);
    if (pr.mergedAt && ms !== null && (!newestMerge || ms > newestMerge.ms)) {
      newestMerge = { iso: pr.mergedAt, ms };
    }
  }
  if (newestMerge) {
    candidates.push({
      source: "pr-merged",
      iso: newestMerge.iso,
      ms: newestMerge.ms,
    });
  }

  // Use the *earliest* check suite creation time (when GitHub first saw the commit pushed)
  // so later manual workflow re-runs do not falsely make an old commit look brand new.
  let earliestSuite: { iso: string; ms: number } | null = null;
  for (const suite of commitObj.checkSuites?.nodes ?? []) {
    const ms = parseTimestampMs(suite.createdAt);
    if (suite.createdAt && ms !== null && (!earliestSuite || ms < earliestSuite.ms)) {
      earliestSuite = { iso: suite.createdAt, ms };
    }
  }
  if (earliestSuite) {
    candidates.push({
      source: "check-suite",
      iso: earliestSuite.iso,
      ms: earliestSuite.ms,
    });
  }

  const hasServerTimestamp = candidates.length > 0;
  if (committedAt && committedMs !== null) {
    candidates.push({
      source: "committer-date",
      iso: committedAt,
      ms: committedMs,
    });
  }

  if (candidates.length === 0) {
    return {
      committedAt,
      timestampVerified: false,
      error: `No parseable timestamp found for ${actionRepo}@${sha}`,
    };
  }

  // Pick the most recent (conservative) timestamp across all sources.
  // If committedDate was backdated, the server-verified timestamp is newer and wins.
  // If a commit sat dormant and was freshly released, release.publishedAt is newer and wins.
  candidates.sort((a, b) => b.ms - a.ms);
  const chosen = candidates[0];

  return {
    committedAt,
    observedAt: chosen.iso,
    timestampSource: chosen.source,
    timestampVerified: hasServerTimestamp,
  };
}

export async function verifyPinnedActionAges(
  repo: string,
  prNumber: number,
  minAgeDays: number,
  options: {
    runner?: CommandRunner;
    now?: Date;
    requireVerifiedTimestamp?: boolean;
    commitDateCache?: Map<string, Promise<ResolvedActionTimestamp>>;
  } = {},
): Promise<ActionAgeFinding[]> {
  const runner = options.runner ?? defaultCommandRunner;
  const now = options.now ?? new Date();
  const requireVerifiedTimestamp = options.requireVerifiedTimestamp ?? false;
  const commitDateCache =
    options.commitDateCache ?? new Map<string, Promise<ResolvedActionTimestamp>>();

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
    "--slurp",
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
    // `--paginate --slurp` returns an array of per-page arrays (`[[...], [...]]`);
    // accept both slurped pages and flat arrays (used by unit mocks).
    files =
      parsed.length > 0 && parsed.every((page) => Array.isArray(page))
        ? (parsed as Array<Array<{ filename?: string; patch?: string }>>).flat()
        : (parsed as Array<{ filename?: string; patch?: string }>);
  } catch (err) {
    return unverified(`Unable to parse pull request files: ${(err as Error).message}`);
  }

  const workflowFiles = files.filter(
    (f) => typeof f.filename === "string" && f.filename.startsWith(".github/workflows/"),
  );
  const missingPatchWorkflows = workflowFiles.filter(
    (f) => typeof f.patch !== "string",
  );
  if (missingPatchWorkflows.length > 0) {
    return missingPatchWorkflows.map((f) => ({
      workflowPath: f.filename!,
      uses: "(workflow patch omitted by GitHub API)",
      actionRepo: "",
      sha: "",
      minAgeDays,
      meetsAge: false,
      error: `Workflow file ${f.filename} has no diff patch from GitHub API; cannot verify pinned Action ages.`,
    }));
  }

  const pinnedRefs = workflowFiles.flatMap((f) =>
    extractPinnedActionsFromPatch(f.filename!, f.patch!),
  );

  const fetchActionAge = (
    actionRepo: string,
    sha: string,
    tagHint?: string,
  ): Promise<ResolvedActionTimestamp> => {
    const key = `${actionRepo}@${sha}${tagHint ? `#${tagHint}` : ""}`;
    let pending = commitDateCache.get(key);
    if (!pending) {
      pending = resolveActionCommitTimestamp(actionRepo, sha, { tagHint, runner });
      commitDateCache.set(key, pending);
    }
    return pending;
  };

  const findings: ActionAgeFinding[] = [];
  for (const ref of pinnedRefs) {
    const resolved = await fetchActionAge(ref.actionRepo, ref.sha, ref.tagHint);
    if (resolved.error || !resolved.observedAt) {
      findings.push({
        workflowPath: ref.workflowPath,
        uses: ref.uses,
        actionRepo: ref.actionRepo,
        sha: ref.sha,
        committedAt: resolved.committedAt,
        timestampVerified: resolved.timestampVerified,
        minAgeDays,
        meetsAge: false,
        error: resolved.error ?? `Unable to resolve timestamp for ${ref.uses}`,
      });
      continue;
    }

    const observedMs = Date.parse(resolved.observedAt);
    if (!Number.isFinite(observedMs)) {
      findings.push({
        workflowPath: ref.workflowPath,
        uses: ref.uses,
        actionRepo: ref.actionRepo,
        sha: ref.sha,
        committedAt: resolved.committedAt,
        observedAt: resolved.observedAt,
        timestampSource: resolved.timestampSource,
        timestampVerified: resolved.timestampVerified,
        minAgeDays,
        meetsAge: false,
        error: `Unparseable Action timestamp "${resolved.observedAt}"`,
      });
      continue;
    }

    const ageDays = Math.max(0, (now.getTime() - observedMs) / (1000 * 60 * 60 * 24));
    const roundedAgeDays = Math.round(ageDays * 100) / 100;

    if (requireVerifiedTimestamp && !resolved.timestampVerified) {
      findings.push({
        workflowPath: ref.workflowPath,
        uses: ref.uses,
        actionRepo: ref.actionRepo,
        sha: ref.sha,
        committedAt: resolved.committedAt,
        observedAt: resolved.observedAt,
        timestampSource: resolved.timestampSource,
        timestampVerified: false,
        ageDays: roundedAgeDays,
        minAgeDays,
        meetsAge: false,
        error: `No GitHub server-verified timestamp (release, merged PR, or check suite) for ${ref.uses}; committer date alone is disallowed by policy.require_verified_action_timestamp.`,
      });
      continue;
    }

    findings.push({
      workflowPath: ref.workflowPath,
      uses: ref.uses,
      actionRepo: ref.actionRepo,
      sha: ref.sha,
      committedAt: resolved.committedAt,
      observedAt: resolved.observedAt,
      timestampSource: resolved.timestampSource,
      timestampVerified: resolved.timestampVerified,
      ageDays: roundedAgeDays,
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

function hasNonRenovateCommit(
  commitNodes: Array<{
    commit?: {
      author?: { user?: { login?: string } | null; name?: string | null };
    };
  }>,
): boolean {
  // Match strictly on GitHub-verified linked account logins; git author display
  // names are user-controlled and easily spoofed.
  return commitNodes.some((c) => {
    const login = (c.commit?.author?.user?.login ?? "").toLowerCase();
    return !(login && RENOVATE_AUTHORS.has(login));
  });
}

/**
 * How many commits at the tip of the PR are not Renovate's: the PR's commits
 * after the leading run of Renovate-authored ones, by GitHub-verified login.
 * Returns the count and the PR head GitHub reports.
 */
export async function countPriorNonRenovateCommits(
  repo: string,
  prNumber: number,
  runner: CommandRunner = defaultCommandRunner,
): Promise<{ priorCommits: number; headSha: string }> {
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
  while (leading < commits.length && RENOVATE_AUTHORS.has(commits[leading].login)) leading += 1;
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
    runner?: CommandRunner;
    now?: Date;
    commitDateCache?: Map<string, Promise<ResolvedActionTimestamp>>;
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
  const baseNodes = await collectAllRollupContexts(
    repo,
    repository.defaultBranchRef?.target?.oid,
    repository.defaultBranchRef?.target?.statusCheckRollup?.contexts,
    runner,
  );
  const baseRollup = normalizeStatusRollup(baseNodes);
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
    if (!isRenovatePr({ author, headRefName: node.headRefName })) {
      continue;
    }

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

    const hasExternalCommits = hasNonRenovateCommit(commitNodes);

    const labels = (node.labels?.nodes ?? []).map((l) => l.name);
    const autoMergeEnabled = Boolean(node.autoMergeRequest);

    const renovateVersion = renovateVersionFromBody(node.body ?? "");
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
      renovateGates,
      effectiveFailingChecks,
      actionAgeFindings,
      holdMarker,
      respectStabilityDays: options.respectStabilityDays,
      verifyPinnedActionAge: options.verifyPinnedActionAge,
      recheck: options.recheck,
    });

    const blockedByChecksOrGates =
      effectiveFailingChecks.length > 0 ||
      effectivePendingChecks.length > 0 ||
      renovateGates.some((g) => g.state === "fail" || g.state === "pending");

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
      ...(renovateVersion ? { renovateVersion } : {}),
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
      isCrossRepository
      baseRefName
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
          isCrossRepository?: boolean;
          baseRefName: string;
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
    baselineFailingChecks = normalizeStatusRollup(baseNodes)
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
  const allChecks = normalizeStatusRollup(rollupNodes, baselineFailingChecks);

  // Protection of the PR's target branch, not the repository default branch.
  const branchProtection = toBranchProtection(pr.baseRef?.branchProtectionRule);
  const hasExternalCommits = hasNonRenovateCommit(commitNodes);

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

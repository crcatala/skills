/**
 * Bot-agnostic verification of SHA-pinned GitHub Actions commit ages.
 *
 * Parses added `uses: owner/repo@<40-char-sha>` lines from workflow patches and
 * resolves a conservative commit timestamp from GitHub server-side metadata
 * (Release `publishedAt`, merged PR `mergedAt`, earliest `checkSuite.createdAt`,
 * combined with git `committedDate` via `max`) so backdated git committer dates
 * or dormant commits freshly released cannot bypass the cooldown window.
 */
import { defaultCommandRunner, runGhWithRetry } from "./exec.ts";
import type {
  ActionAgeFinding,
  ActionTimestampSource,
  CommandRunner,
} from "./types.ts";

export interface PinnedActionRef {
  workflowPath: string;
  uses: string;
  actionRepo: string;
  sha: string;
  tagHint?: string;
}

export function extractPinnedActionsFromPatch(
  workflowPath: string,
  patch: string,
): PinnedActionRef[] {
  const results: PinnedActionRef[] = [];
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

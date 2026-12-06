export type ExecutionMode = "plan-only" | "dry-run" | "pr-only" | "autonomous";

/**
 * Workflow file a PR changes that never ran on it.
 *
 * A PR that changes only a deploy, release or scheduled workflow is green
 * because of the *other* workflows; the changed file first runs after merge.
 * Owner policy (dogfood D5): merge it with a note saying so, except a
 * workflow that publishes or deploys and whose change is more than a version
 * bump, which autonomous mode hands to a human.
 */
export interface WorkflowCoverage {
  path: string;
  /** Ran on the PR head (directly, or as a reusable workflow a run called). */
  ran: boolean;
  /** Why it looks like it publishes or deploys (empty: it doesn't). */
  publishSignals: string[];
  /** Every changed line is an Action ref or a `*version*:` value. */
  versionOnly: boolean;
}

export type MergeStrategy = "squash" | "merge" | "rebase" | "auto";

export type CommentPolicy = "never" | "holds-only" | "migrated-and-holds" | "all";

export type MonitorAutoLaunch = "none" | "web";

export type PrPhase =
  | "queued"
  | "preflight"
  | "researching"
  | "planning"
  | "migrating"
  | "proving"
  | "verifying"
  | "ci-wait"
  | "dry-run-verified"
  | "merged-clean"
  | "migrated-merged"
  | "ready-for-human-merge"
  | "held"
  | "skipped"
  | "failed";

export const VALID_PR_PHASES: ReadonlySet<PrPhase> = new Set<PrPhase>([
  "queued",
  "preflight",
  "researching",
  "planning",
  "migrating",
  "proving",
  "verifying",
  "ci-wait",
  "dry-run-verified",
  "merged-clean",
  "migrated-merged",
  "ready-for-human-merge",
  "held",
  "skipped",
  "failed",
]);

/** Phases a PR ends in; a held or failed PR can still be resumed by a new emit. */
export const TERMINAL_PR_PHASES: ReadonlySet<PrPhase> = new Set<PrPhase>([
  "dry-run-verified",
  "merged-clean",
  "migrated-merged",
  "ready-for-human-merge",
  "held",
  "skipped",
  "failed",
]);

export type SkipReason =
  | "cooldown"
  | "action-age"
  | "already-held"
  | "automerge-green"
  /** Another live pr-only/autonomous run on this machine holds the repo's lease. */
  | "repo-busy";

/** One row of a dependency bot's update table (e.g. Renovate's "This PR contains the following updates"). */
export interface DependencyUpdateRow {
  package: string;
  /** Raw version text from the Change cell, range prefix kept (e.g. `^0.186.1`). */
  from?: string;
  to?: string;
  /** The `Update` column (major/minor/patch/digest/pin…) when the bot prints one. */
  updateType?: string;
}

/** Alias kept for backwards compatibility with existing callers. */
export type RenovateUpdateRow = DependencyUpdateRow;

/**
 * How discovery read the PR body: `table` (Renovate's update table parsed),
 * `unrecognized` (a body without a table discovery understands, usually a
 * Renovate format change), or `empty`.
 */
export type PrBodyFormat = "table" | "unrecognized" | "empty";

export type PrPriority =
  | "osv"
  | "stuck-automerge"
  | "runtime"
  | "major"
  | "minor-0x"
  | "grouped"
  | "other";

export type PrTrack = "fast-path" | "migrate" | "hold";

export type CheckState = "pass" | "fail" | "pending" | "neutral" | "skipped";

export type SpawnRole = "worker" | "verifier" | "triage";

export type HarnessName = "native" | "codex" | "claude" | "pi" | "antigravity";

export type ActionTimestampSource =
  | "release-published"
  | "pr-merged"
  | "check-suite"
  | "committer-date";

export type VerifierVerdict = "APPROVE" | "CHANGES_REQUESTED";

export interface AgentRoleConfig {
  harness: string;
  model?: string;
  effort?: string;
}

export interface VerifyConfig {
  commands?: string[];
  start?: string;
  url?: string;
  smoke_flows?: string[];
}

export type ExecutionBackend = "local" | "boat";

export type BoatSandboxType = "small" | "default" | "large" | "xlarge";
export type BoatInbound = "this-host" | "environment";

/**
 * Where a PR's project commands (install, tests, dev server, browser) run.
 * `local`: on this host. `boat`: in a throwaway boat.dev sandbox per PR, driven
 * by `cli.ts sandbox`; agents, worktrees and gates stay on this host.
 */
export interface ExecutionConfig {
  backend: ExecutionBackend;
  boat: {
    /** Saved snapshot every sandbox starts from (`scripts/boat/build-image.sh`; references/remote-execution.md). */
    snapshot: string;
    type: BoatSandboxType;
    /** Auto-stop deadline; with no snapshots a stop erases the sandbox. `sandbox exec` extends it. */
    ttl_minutes: number;
    /** boat environment that holds the network policy; "" uses the account default. */
    environment: string;
    /**
     * `this-host` (default): inbound `boat-only` except this host's public
     * address (`boat new --allow-from me`), which `boat scp` needs (it runs
     * over SSH). `environment`: whatever the environment says. `this-host`
     * needs an API key with `network.write`.
     */
    inbound: BoatInbound;
  };
}

export interface RepoOverride {
  merge_strategy?: MergeStrategy;
  github?: {
    post_comments?: CommentPolicy;
    attach_screenshots?: boolean;
    hold_label?: string;
  };
  policy?: {
    respect_stability_days?: boolean;
    verify_pinned_action_age?: boolean;
    require_verified_action_timestamp?: boolean;
    min_action_age_days?: number;
    ignore_scripts?: boolean;
    require_blind_verifier_on_edits?: boolean;
    forbid_paths?: string[];
    high_scrutiny_patterns?: string[];
  };
  runtime_constraints?: Record<string, string>;
  verify?: VerifyConfig;
  execution?: {
    /** A repo's own file may only choose `local`. */
    backend?: ExecutionBackend;
    /** Git pathspecs left out of the sandbox upload (large assets tests don't read). */
    sync_exclude?: string[];
  };
}

export type WorkerDispatch = "subagents" | "inline";

export interface SkillConfig {
  scope: {
    default_owner: string;
    include_repos: string[];
    exclude_repos: string[];
    prioritize_osv: boolean;
  };
  orchestration: {
    mode: ExecutionMode;
    max_parallel_repos: number;
    max_parallel_per_repo: number;
    ci_timeout_minutes: number;
    ci_grace_seconds: number;
    worker_timeout_minutes: number;
    max_ci_retries: number;
    max_review_rounds: number;
    /**
     * How a `native` Worker runs: `subagents` (one fresh subagent per PR, up to
     * `max_parallel_repos` at once, one per repo) or `inline` (the host agent
     * does the Worker's work itself, one repo after another).
     */
    worker_dispatch: WorkerDispatch;
  };
  agents: {
    default_harness: string;
    roles: {
      worker: AgentRoleConfig;
      verifier: AgentRoleConfig;
      triage: AgentRoleConfig;
    };
  };
  policy: {
    bias: "upgrade" | "conservative";
    auto_merge_source_migrations: boolean;
    require_blind_verifier_on_edits: boolean;
    respect_stability_days: boolean;
    verify_pinned_action_age: boolean;
    require_verified_action_timestamp: boolean;
    min_action_age_days: number;
    ignore_scripts: boolean;
    /**
     * `if-available`: run the Blind Verifier in the harness's OS sandbox when
     * it works (Codex read-only), else without one; either way under the
     * script's guards. `required`: refuse to verify without an OS sandbox.
     * See references/verifier-isolation.md.
     */
    verifier_sandbox: VerifierSandboxPolicy;
    merge_strategy: MergeStrategy;
    forbid_paths: string[];
    high_scrutiny_patterns: string[];
  };
  github: {
    post_comments: CommentPolicy;
    /** Attach image proof to the PR comment. Only for repos whose screenshots show no real sessions or data. */
    attach_screenshots: boolean;
    hold_label: string;
  };
  monitor: {
    auto_launch: MonitorAutoLaunch;
    web_port: number;
    keep_runs: number;
  };
  execution: ExecutionConfig;
  repos: Record<string, RepoOverride>;
}

export interface ResolvedRepoConfig extends SkillConfig {
  repo?: string;
  runtime_constraints: Record<string, string>;
  verify: VerifyConfig;
  /** Per-repo `execution.sync_exclude` pathspecs. */
  sync_exclude: string[];
  config_sources: string[];
}

export interface NormalizedCheck {
  name: string;
  state: CheckState;
  rawState: string;
  kind: "check-run" | "status";
  url?: string;
  jobId?: string;
  isRenovateGate: boolean;
  isBaselineFailure: boolean;
}

export interface ActionAgeFinding {
  workflowPath: string;
  uses: string;
  actionRepo: string;
  sha: string;
  committedAt?: string;
  /** Effective timestamp used for age calculation (most recent server-verified or committer date). */
  observedAt?: string;
  timestampSource?: ActionTimestampSource;
  /** True when observedAt comes from a GitHub server-side timestamp (release, merged PR, or check suite). */
  timestampVerified?: boolean;
  ageDays?: number;
  minAgeDays: number;
  meetsAge: boolean;
  error?: string;
}

export interface BranchProtectionInfo {
  requiresApprovingReviews: boolean;
  requiredApprovingReviewCount: number;
  requiresCommitSignatures: boolean;
  requiresStatusChecks: boolean;
  requiredStatusCheckContexts: string[];
  /** Classic protection's "Require review from Code Owners" (read by the live PR status query only). */
  requiresCodeOwnerReviews?: boolean;
  isProtected: boolean;
}

export interface HoldMarkerInfo {
  source: "local" | "github";
  headSha: string;
  reason?: string;
  heldAt?: string;
}

export interface DiscoveredPr {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  headRef: string;
  baseRef: string;
  headSha: string;
  isDraft: boolean;
  labels: string[];
  mergeable: string;
  mergeStateStatus: string;
  autoMergeEnabled: boolean;
  priority: PrPriority;
  priorityRank: number;
  isOsv: boolean;
  isMajor: boolean;
  isZeroX: boolean;
  isGrouped: boolean;
  isRuntime: boolean;
  /** Optional so older discovery.json files and fixtures still load. */
  bodyFormat?: PrBodyFormat;
  updates?: RenovateUpdateRow[];
  /** Renovate version that last wrote the body (from its hidden debug comment). */
  renovateVersion?: string;
  hasExternalCommits: boolean;
  checks: NormalizedCheck[];
  renovateGates: NormalizedCheck[];
  baselineFailingChecks: string[];
  effectiveFailingChecks: NormalizedCheck[];
  effectivePendingChecks: NormalizedCheck[];
  actionAgeFindings: ActionAgeFinding[];
  branchProtection: BranchProtectionInfo;
  skipReason: SkipReason | null;
  holdMarker: HoldMarkerInfo | null;
  requiresHumanMerge: boolean;
  /** Facts for the owner that don't block the PR (e.g. `@types/node` above the repo's oldest Node). */
  notes?: string[];
  /** Changed `.github/workflows/` files and whether each ran on the PR head (D5). */
  workflowCoverage?: WorkflowCoverage[];
  /** Why discovery couldn't tell which changed workflows ran (safe-merge checks again). */
  workflowCoverageError?: string;
}

export interface DiscoveredRepoSummary {
  repo: string;
  defaultBranch: string;
  baselineFailingChecks: string[];
  defaultBranchRed: boolean;
  branchProtection: BranchProtectionInfo;
  prs: DiscoveredPr[];
  error?: string;
  /** Set when another live pr-only/autonomous run holds this repo (its PRs are `repo-busy`). */
  busy?: { runId: string; mode: ExecutionMode; idleMinutes: number };
}

export interface DiscoverResult {
  generatedAt: string;
  scope: {
    mode: "current-repo" | "explicit-repos" | "owner";
    owner?: string;
    repos: string[];
  };
  totals: {
    reposScanned: number;
    reposWithRedBase: number;
    prsFound: number;
    actionable: number;
    skippedCooldown: number;
    skippedActionAge: number;
    skippedAlreadyHeld: number;
    skippedAutomergeGreen: number;
    /** PRs in repos another live writing run holds (absent on older results). */
    skippedRepoBusy?: number;
    osvCount: number;
    /** PR bodies without a Renovate update table (optional for older discovery.json). */
    unrecognizedBodies?: number;
  };
  repos: DiscoveredRepoSummary[];
  queue: DiscoveredPr[];
}

/** Resolved agent role settings captured at `init-run` for run provenance. */
export type VerifierSandboxPolicy = "if-available" | "required";

/**
 * How the Blind Verifier was isolated: `os-sandbox` (the harness's read-only
 * OS sandbox, plus the guards) or `guarded` (the guards only).
 */
export type VerifierIsolation = "os-sandbox" | "guarded";

export interface RunAgentRecord {
  harness: string;
  /** Configured model; absent means the harness CLI's own default. */
  model?: string;
  /** Configured reasoning effort; absent means the harness CLI's own default. */
  effort?: string;
  cliPath?: string;
  cliVersion?: string;
  /**
   * `live`: free checks and a live probe passed during this run's init.
   * `cached`: free checks passed and a live probe of the same settings and CLI
   * version passed within the cache window (see `probedAt`).
   * `offline`: only the free checks ran (`--skip-preflight`, plan-only).
   * `failed`: a check failed (recorded, not enforced, in plan-only).
   * `native`: host harness, nothing to check.
   */
  preflight: "live" | "cached" | "offline" | "failed" | "native";
  /** When the live probe this run relies on succeeded. */
  probedAt?: string;
  problem?: string;
  /** Models the CLI reported serving the probe, when it reports them (Claude). */
  resolvedModels?: string[];
  /** External verifier only: how it will be isolated (see `VerifierIsolation`). */
  isolation?: VerifierIsolation;
  /**
   * For `native` roles: the host agent running the skill. `model`/`effort`
   * above come from the role config, else from the host (see `modelSource`).
   */
  host?: RunHostRecord;
}

export interface RunHostRecord {
  /** `claude-code`, `codex`, `pi`, an `AI_AGENT` name, or `unknown`. */
  name: string;
  version?: string;
  sessionId?: string;
  sessionFile?: string;
  /** `env`/`session`: read from the host; `declared`: stated by the orchestrator; `config`: pinned in config. */
  modelSource?: "env" | "session" | "declared" | "config";
  effortSource?: "env" | "session" | "declared" | "config";
}

export interface RunMeta {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  mode: ExecutionMode;
  scope: {
    repos: string[];
    owner?: string;
  };
  stateDir: string;
  configSources: string[];
  /**
   * `init-run --set` overrides for this run only (nested like config.json).
   * Every command given `--run-dir` applies them on top of the run's config
   * snapshot (`<runDir>/config.json`), never the live global file.
   */
  configOverrides?: Record<string, unknown>;
  /** Which copy of the skill created the run (content hash + resolved path). */
  skill?: { id: string; path: string; files: number };
  /** Agent role settings in effect for this run (absent on runs created before this field existed). */
  agents?: Partial<Record<SpawnRole, RunAgentRecord>>;
  /** Session stats, written by `report --finalize`. */
  usage?: RunUsageRecord;
  /** Processes the run left running in its worktrees, stopped by `report --finalize`. */
  leftovers?: RunLeftoversRecord;
}

export interface RunLeftoverProcess {
  pid: number;
  args: string;
  cwd?: string;
}

export interface RunLeftoversRecord {
  checkedAt: string;
  stopped: RunLeftoverProcess[];
  /** Still running after SIGKILL (another user's, or unkillable). */
  survived: RunLeftoverProcess[];
}

export interface TokenTotals {
  /** Uncached input. */
  input: number;
  /** Output, including reasoning/thinking. */
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Reasoning/thinking tokens where the harness splits them out (part of `output`). */
  reasoning: number;
  /** input + output + cacheRead + cacheWrite. */
  total: number;
}

export interface AgentSessionStats {
  /** Which reader produced the numbers (`mixed` once different readers are summed). */
  source: "claude" | "claude-result" | "codex" | "codex-events" | "pi" | "antigravity" | "mixed";
  /** Sessions summed into these numbers. */
  sessions: number;
  /** Model responses (assistant messages). */
  assistantMessages: number;
  toolCalls: number;
  tokens: TokenTotals;
  models: string[];
  /** Subagent sessions with activity (Claude Code). */
  subagents?: number;
  /** Cost the harness itself reported (API-equivalent; subscription plans are not billed this). */
  costUsd?: number;
  /** First to last transcript timestamp (summed across sessions). */
  durationMs?: number;
  /** Why some numbers are missing (fallback reader). */
  partial?: string;
}

export interface AgentUsageRecord {
  /** Harness runs recorded. */
  spawns: number;
  /** Harnesses those runs used (a spawn can override the configured one). */
  harnesses?: string[];
  /** Runs whose session stats were found. */
  measured: number;
  stats?: AgentSessionStats;
  /** Why stats were missing for the other runs. */
  gaps?: string[];
}

export interface RunUsageRecord {
  computedAt: string;
  /** The host agent's session over the run window (native roles and their subagents). */
  host?: { name: string; stats?: AgentSessionStats; unavailable?: string };
  /** External harness spawns summed per role across all PRs. */
  spawns?: Partial<Record<SpawnRole, AgentUsageRecord>>;
  /**
   * Native Worker subagents credited to PRs by their launch description
   * (`Worker: owner/repo#123 …`), keyed `owner/repo#123`. Claude Code hosts only.
   */
  nativeWorkers?: Record<string, AgentUsageRecord>;
  /** Claude Code subagents in the run window that could be a Worker (unnamed, or a `Worker…` description) but no PR claimed. */
  uncreditedSubagents?: number;
}

export interface DiffScopeRecord {
  baseSha: string;
  headSha: string;
  changedFiles: string[];
  hasEdits: boolean;
  forbiddenTouches: string[];
  checkedAt: string;
}

export interface VerifierFinding {
  file?: string;
  line?: number;
  /** Last line of a range (`file.ts:11-19`). */
  endLine?: number;
  severity?: "blocking" | "warning" | "note";
  message: string;
}

export interface VerifierRecord {
  verdict: VerifierVerdict;
  headSha: string;
  harness: string;
  model?: string;
  effort?: string;
  /** Models the CLI reported actually serving the review, when it reports them (Claude). */
  resolvedModels?: string[];
  verifierFile: string;
  reviewedAt: string;
  summary?: string;
  findings: VerifierFinding[];
  /** How the verifier ran (absent for native/emitted verdicts). */
  isolation?: VerifierIsolation;
}

export interface PrStateRecord {
  repo: string;
  prNumber: number;
  title?: string;
  url?: string;
  headRef?: string;
  baseRef?: string;
  headSha?: string;
  discoveredHeadSha?: string;
  /** Recorded base SHA of the ephemeral worktree (from prepare or rebase) used to anchor diff-scope. */
  worktreeBaseSha?: string;
  /** The PR's ephemeral worktree (`workspace prepare`). */
  worktreeDir?: string;
  /** Where the PR's project commands run (`execution.backend`, resolved at prepare). */
  execution?: ExecutionBackend;
  /** Sandboxes this PR used before the current `sandbox` (expired, deleted, failed the health probe). */
  sandboxHistory?: SandboxRecord[];
  /**
   * Non-Renovate commits already on the PR when it was prepared (an earlier
   * run's migration, or a human's). The diff base sits below them, so
   * diff-scope, the forbidden-path check and the Verifier cover them.
   */
  priorCommits?: number;
  /** Last commit this skill pushed, and its git tree (what the proof tested). */
  pushedSha?: string;
  pushedTreeSha?: string;
  /** The branch head that push replaced, which GitHub may still report briefly after it. */
  pushReplacedSha?: string;
  /**
   * The PR branch's head on GitHub as this run last saw or set it (prepare,
   * push, refresh). `workspace refresh` compares the fetched head with it to
   * tell a Renovate re-push from the run's own unpushed rebase.
   */
  branchHeadSha?: string;
  phase: PrPhase;
  track?: PrTrack;
  priority?: PrPriority;
  skipReason?: SkipReason | null;
  edited?: boolean;
  hasExternalCommits?: boolean;
  requiresHumanMerge?: boolean;
  baselineFailingChecks?: string[];
  /** Why a verified, CI-green PR ends at `ready-for-human-merge` (mode, a workflow, or the branch's rules). */
  humanMergeReason?: string;
  /**
   * The target branch was red when `safe-merge` checked this PR (it can turn
   * red mid-run, after discovery): the commit and its failing checks.
   */
  baseRedSeen?: { baseRef?: string; sha: string; checks: string[]; at: string };
  actionAgeFindings?: ActionAgeFinding[];
  /** Changed workflow files and whether each ran on the PR head; safe-merge refreshes it. */
  workflowCoverage?: WorkflowCoverage[];
  /** Discovery couldn't read workflow coverage; a dry run reports it as unknown. */
  workflowCoverageError?: string | null;
  diffScope?: DiffScopeRecord;
  verifierVerdict?: VerifierVerdict | null;
  verifierApprovedSha?: string | null;
  verifierHarness?: string;
  verifierModel?: string;
  verifierEffort?: string;
  /** Session stats of external harness spawns for this PR, summed per role. */
  usage?: Partial<Record<SpawnRole, AgentUsageRecord>>;
  harness?: string;
  model?: string;
  effort?: string;
  ciState?: "pending" | "green" | "failed" | "timeout" | "unknown";
  /** Head SHA of the latest `ci-wait`; only that wait's result is recorded. */
  ciWaitSha?: string;
  message?: string;
  holdReason?: string;
  refactorSummary?: string;
  diffStats?: string;
  proofFiles: string[];
  /** URL of the review comment the skill posted on the PR (github.post_comments). */
  reviewCommentUrl?: string;
  /** Discovery notes for the owner (shown in the report and the PR comment). */
  notes?: string[];
  /** Remote sandbox this PR's commands run in (`execution.backend: boat`). */
  sandbox?: SandboxRecord;
  updatedAt: string;
}

export interface SandboxRecord {
  provider: string;
  id: string;
  name: string;
  snapshot: string;
  type: string;
  createdAt: string;
  /** Auto-stop deadline as last set (create or extend). */
  expiresAt: string;
  /** Host worktree the sandbox mirrors (recorded by `sandbox up`). */
  worktreeDir: string;
  /** Git tree the sandbox's ~/repo holds (after the last sync or sync-back). */
  syncedTree?: string;
  /**
   * The sandbox's HEAD: the worktree's real HEAD commit when the worktree is
   * clean, else a deterministic commit of `syncedTree` on top of it (the same
   * SHA exists on both sides).
   */
  syncedCommit?: string;
  /** The worktree's real HEAD commit shipped with the last sync. */
  syncedHead?: string;
  /** The `origin/<base>` commit shipped with the last sync. */
  syncedBase?: string;
  syncedAt?: string;
  deletedAt?: string;
  /** Why the sandbox could not be confirmed deleted. */
  deleteError?: string;
  /** The remote host it runs on (`uname -n`), from the health probe at creation. */
  host?: string;
  /** Set when another sandbox took this one's place (it then lives in `sandboxHistory`). */
  replacedAt?: string;
  replacedReason?: string;
  /** `sandbox exec` commands running now (the monitor shows them). */
  running?: SandboxCommand[];
  /** The last `sandbox exec` command that finished. */
  lastCommand?: SandboxCommand & { exitCode: number; durationMs: number };
  /** `sandbox exec --detach` processes not yet stopped with `sandbox kill`. */
  background?: Array<SandboxCommand & { processId: number }>;
}

export interface SandboxCommand {
  /** The command as given, for display (one line, shortened). */
  command: string;
  startedAt: string;
}

export interface RunEvent {
  ts: string;
  type: string;
  runId?: string;
  repo?: string;
  prNumber?: number;
  phase?: PrPhase;
  message?: string;
  /**
   * Notes derived from what the update changed (track, proof added, CI state,
   * verdict, diff scope…), so each step has a log even when no free-text
   * `message` was given. See `describePrChange` in state.ts.
   */
  details?: string[];
  data?: Record<string, unknown>;
}

export interface HoldRecord {
  repo: string;
  prNumber: number;
  headSha: string;
  reason: string;
  heldAt: string;
  runId?: string;
  assessmentPath?: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: CommandOptions,
) => Promise<CommandResult>;

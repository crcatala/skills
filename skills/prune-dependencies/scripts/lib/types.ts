/**
 * Shared types and constants for `prune-dependencies`.
 * Sits at the bottom of the script layering DAG: zero relative imports.
 */

export type PruneMode = "audit-only" | "dry-run" | "draft-pr";

export type HarnessName = "self" | "native" | "codex" | "claude" | "pi" | "antigravity";

export type SpawnRole = "worker" | "verifier";

export type PruneVerdict =
  | "remove"
  | "trim"
  | "replace-native"
  | "swap"
  | "regroup"
  | "inline"
  | "vendor"
  | "keep"
  | "keep-core";

export type RubricLevel = "low" | "medium" | "high";

export type ProofPath = "characterization" | "removal" | "differential";

/**
 * Repo phases in Phase A order. `auditing` is set by `workspace audit-prepare`;
 * the audit steps after it (`inventorying` → `triaging` → `scanning` →
 * `researching`) are emitted by the auditing agent as it works, so the monitor can
 * show where each repo's audit is.
 */
export type RepoAuditPhase =
  | "discovered"
  | "repo-busy"
  | "auditing"
  | "inventorying"
  | "triaging"
  | "researching"
  | "scanning"
  | "audited"
  | "skipped"
  | "failed";

export type CandidatePhase =
  | "shortlisted"
  | "queued"
  | "preparing"
  | "working"
  | "scoped"
  | "verifying"
  | "verified"
  | "draft-pr-opened"
  | "dry-run-verified"
  | "not-pursued"
  | "unverified"
  | "failed";

export const VALID_REPO_PHASES: ReadonlySet<RepoAuditPhase> = new Set([
  "discovered",
  "repo-busy",
  "auditing",
  "inventorying",
  "triaging",
  "researching",
  "scanning",
  "audited",
  "skipped",
  "failed",
]);

/** Repo phases while its audit is underway (worktree ready, not yet `audited`). */
export const ACTIVE_REPO_AUDIT_PHASES: ReadonlySet<RepoAuditPhase> = new Set([
  "auditing",
  "inventorying",
  "triaging",
  "researching",
  "scanning",
]);

export const VALID_CANDIDATE_PHASES: ReadonlySet<CandidatePhase> = new Set([
  "shortlisted",
  "queued",
  "preparing",
  "working",
  "scoped",
  "verifying",
  "verified",
  "draft-pr-opened",
  "dry-run-verified",
  "not-pursued",
  "unverified",
  "failed",
]);

export const TERMINAL_CANDIDATE_PHASES: ReadonlySet<CandidatePhase> = new Set([
  "draft-pr-opened",
  "dry-run-verified",
  "not-pursued",
  "unverified",
  "failed",
]);

/**
 * Where a candidate's `used-surface.md` can live, relative to its candidate
 * directory, in lookup order. Workers write it into `proof/` so the verifier
 * receives it with the rest of the proof; older runs kept it beside `state.json`.
 */
export const USED_SURFACE_PATHS: ReadonlyArray<readonly string[]> = [
  ["proof", "used-surface.md"],
  ["used-surface.md"],
];

const LEDGER_SLUG_RE = /^ledger-\d{4}-?\d{2}(?:-?\d{2})?$/;

/**
 * The optional wrap-up draft PR that records researched `keep` / `not-pursued`
 * decisions is emitted as candidate `ledger-<date>`. It is not a dependency
 * change, so counts of draft PRs and candidates leave it out.
 */
export function isLedgerSlug(slug: string | undefined): boolean {
  return typeof slug === "string" && LEDGER_SLUG_RE.test(slug);
}

export type MonitorAutoLaunch = "none" | "web";

export type VerifierVerdict = "APPROVE" | "REQUEST_CHANGES" | "REJECT";

export type VerifierIsolation = "guarded" | "none";

export interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: CommandOptions,
) => Promise<CommandResult>;

export interface SkillBuild {
  id: string;
  path: string;
  files: number;
}

export interface AgentRoleConfig {
  harness: HarnessName;
  model?: string;
  effort?: string;
}

export interface ScopeConfig {
  default_owner?: string;
  exclude_repos: string[];
  include_forks: boolean;
  include_archived: boolean;
}

export interface OrchestrationConfig {
  mode: PruneMode;
  max_parallel: number;
  max_parallel_repos: number;
  max_candidates: number;
  max_review_rounds: number;
  worker_timeout_minutes: number;
  verifier_timeout_minutes: number;
}

export interface PolicyConfig {
  ledger_dir: string;
  forbid_paths: string[];
  ignore_scripts: boolean;
}

export interface AgentsConfig {
  roles: {
    worker: AgentRoleConfig;
    verifier: AgentRoleConfig;
  };
}

export interface MonitorConfig {
  keep_runs: number;
  web_port: number;
  auto_launch: MonitorAutoLaunch;
}

export interface RepoOverrideConfig {
  ledger_dir?: string;
  forbid_paths?: string[];
  ignore_scripts?: boolean;
  max_candidates?: number;
  max_review_rounds?: number;
  exclude_packages?: string[];
}

export interface PruneConfig {
  scope: ScopeConfig;
  orchestration: OrchestrationConfig;
  policy: PolicyConfig;
  agents: AgentsConfig;
  monitor: MonitorConfig;
  repos: Record<string, RepoOverrideConfig>;
  config_sources: string[];
}

export interface RunHostRecord {
  name: string;
  version?: string;
  model?: string;
  effort?: string;
  sessionId?: string;
  sessionFile?: string;
  modelSource?: "env" | "session" | "declared";
  effortSource?: "env" | "session" | "declared";
}

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
}

export interface AgentSessionStats {
  source:
    | "claude"
    | "claude-result"
    | "codex"
    | "codex-events"
    | "pi"
    | "antigravity"
    | "mixed";
  sessions: number;
  assistantMessages: number;
  toolCalls: number;
  tokens: TokenTotals;
  models: string[];
  subagents?: number;
  costUsd?: number;
  durationMs?: number;
  partial?: string;
}

export interface AgentUsageRecord {
  spawns: number;
  measured: number;
  stats?: AgentSessionStats;
  gaps?: string[];
  harnesses?: string[];
}

export interface RunUsageRecord {
  computedAt: string;
  host?: {
    name: string;
    stats?: AgentSessionStats;
    unavailable?: string;
  };
  nativeWorkers?: Record<string, AgentUsageRecord>;
  uncreditedSubagents?: number;
  spawns?: Partial<Record<SpawnRole, AgentUsageRecord>>;
}

export interface RunAgentRecord {
  harness: HarnessName;
  model?: string;
  effort?: string;
  cliPath?: string;
  cliVersion?: string;
  resolvedModels?: string[];
  host?: RunHostRecord;
  preflight: "native" | "self" | "offline-only" | "probed" | "cached" | "failed";
  probedAt?: string;
  isolation?: VerifierIsolation;
}

export interface LeftoverProcessBrief {
  pid: number;
  args: string;
  cwd?: string;
}

export interface RunLeftoversRecord {
  checkedAt: string;
  stopped: LeftoverProcessBrief[];
  survived: LeftoverProcessBrief[];
}

export interface RunMeta {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  mode: PruneMode;
  fromAuditRunId?: string;
  repos: string[];
  owner?: string;
  here?: boolean;
  configSources: string[];
  configOverrides?: Record<string, string>;
  agents?: Partial<Record<SpawnRole, RunAgentRecord>>;
  skill?: SkillBuild;
  leftovers?: RunLeftoversRecord;
  usage?: RunUsageRecord;
}

export interface ExistingPrunePr {
  number: number;
  url: string;
  title: string;
  headRefName: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  updatedAt?: string;
}

export interface DiscoveredRepo {
  repo: string;
  defaultBranch: string;
  isPrivate?: boolean;
  isFork?: boolean;
  isArchived?: boolean;
  primaryLanguage?: string;
  busyReason?: string;
  existingPrunePrs: ExistingPrunePr[];
}

export interface DiscoverResult {
  runId: string;
  discoveredAt: string;
  scope: {
    owner?: string;
    repos?: string[];
    all?: boolean;
    here?: boolean;
  };
  repos: DiscoveredRepo[];
  skippedBusy: Array<{ repo: string; reason: string }>;
  excludedRepos: string[];
  truncated?: boolean;
  warnings?: string[];
}

export interface AuditCandidateSummary {
  slug: string;
  packageName: string;
  ecosystem: string;
  workspace?: string;
  role: string;
  verdict: PruneVerdict;
  payoff: RubricLevel;
  effort: RubricLevel;
  risk: RubricLevel;
  confidence: RubricLevel;
  reason: string;
  /** One plain-English line for the report's Decide section (defaults to the first sentence of `reason`). */
  summary?: string;
  /**
   * Why this verdict differs from the repo's previous audit (new evidence or a
   * changed commit), when it does. See `cli.ts previous-audit`.
   */
  changeReason?: string;
  /** Other shortlist items in the same repo this one affects, by slug or package name. */
  interactions?: Array<{ with: string; note: string }>;
  exclusivePackages?: number;
  runtimeClosureDelta?: number;
}

export interface OsvUpgradeAlert {
  packageName: string;
  version?: string;
  ecosystem?: string;
  advisories: string[];
  fixedVersion?: string;
  handoffTo?: string;
  summary?: string;
}

export interface LedgerRecheckItem {
  packageName: string;
  ecosystem?: string;
  verdict?: PruneVerdict;
  sourceVersion?: string;
  decidedAt?: string;
  advisories?: string[];
  ledgerPath?: string;
  note: string;
}

export interface PreviouslyDecidedItem {
  packageName: string;
  ecosystem?: string;
  verdict: string;
  decidedAt?: string;
  revisitTriggered?: boolean;
  note?: string;
}

export interface KeptDependencyItem {
  packageName: string;
  ecosystem?: string;
  verdict: "keep" | "keep-core";
  reason: string;
  /** Why it is kept now when the repo's last audit flagged it (see `cli.ts previous-audit`). */
  changeReason?: string;
}

export interface RepoStateRecord {
  repo: string;
  phase: RepoAuditPhase;
  defaultBranch?: string;
  auditHeadSha?: string;
  auditWorktree?: string;
  directDepsCount?: number;
  candidatesCount?: number;
  shortlist?: AuditCandidateSummary[];
  osvUpgradeAlerts?: number;
  osvUpgrades?: OsvUpgradeAlert[];
  ledgerRecheckHits?: number;
  ledgerRechecks?: LedgerRecheckItem[];
  previouslyDecided?: PreviouslyDecidedItem[];
  keptDeps?: KeptDependencyItem[];
  suggestedGuardrails?: string[];
  stacks?: string[];
  methodNotes?: string;
  existingPrunePrs?: ExistingPrunePr[];
  /** Candidates researched so far while `phase === "researching"`. */
  researchProgress?: { done: number; total: number };
  busyReason?: string;
  error?: string;
  updatedAt: string;
}

export interface DiffScopeRecord {
  baseSha: string;
  headSha: string;
  commits: string[];
  changedFiles: string[];
  forbiddenTouches: string[];
  lifecycleScriptAdditions: Array<{ file: string; script: string; command: string }>;
  ledgerOnly: boolean;
  statsSummary: string;
  recordedAt: string;
}

export interface VerifierFinding {
  file?: string;
  line?: number;
  endLine?: number;
  severity?: "blocking" | "warning" | "note";
  message: string;
}

export interface VerifierRoundRecord {
  round: number;
  verdict: VerifierVerdict | "ERROR";
  headSha: string;
  summary?: string;
  findings: VerifierFinding[];
  harness: string;
  model?: string;
  effort?: string;
  isolation?: VerifierIsolation;
  tampered?: string;
  recordedAt: string;
}

export interface VerifierRecord {
  verdict: VerifierVerdict;
  headSha: string;
  summary?: string;
  findings: VerifierFinding[];
  harness: string;
  model?: string;
  effort?: string;
  isolation?: VerifierIsolation;
  round: number;
  rounds: VerifierRoundRecord[];
  verifierFile?: string;
  recordedAt: string;
}

export interface CandidateStateRecord {
  repo: string;
  slug: string;
  packageName?: string;
  ecosystem?: string;
  verdict?: PruneVerdict;
  proofPath?: ProofPath;
  phase: CandidatePhase;
  branchName?: string;
  baseSha?: string;
  headSha?: string;
  worktreeDir?: string;
  verifyWorktreeDir?: string;
  diffScope?: DiffScopeRecord;
  verifier?: VerifierRecord;
  prUrl?: string;
  prNumber?: number;
  metricDelta?: string;
  proofPaths?: string[];
  reason?: string;
  message?: string;
  harness?: string;
  model?: string;
  effort?: string;
  usage?: Partial<Record<SpawnRole, AgentUsageRecord>>;
  reviewFixRounds?: number;
  updatedAt: string;
}

export interface RunEvent {
  ts: string;
  type:
    | "run-started"
    | "run-finished"
    | "discover"
    | "repo-phase"
    | "candidate-phase"
    | "diff-scope"
    | "verifier"
    | "push"
    | "error";
  repo?: string;
  slug?: string;
  phase?: string;
  message?: string;
  data?: Record<string, unknown>;
}

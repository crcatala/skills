import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  BoatSandboxType,
  CommentPolicy,
  ExecutionBackend,
  ExecutionMode,
  MergeStrategy,
  MonitorAutoLaunch,
  RepoOverride,
  ResolvedRepoConfig,
  SkillConfig,
  WorkerDispatch,
} from "./types.ts";

export const SKILL_SLUG = "renovate-update-dependencies";
export const REPO_CONFIG_FILENAME = ".renovate-update-dependencies.json";

const VALID_MODES = new Set<ExecutionMode>([
  "plan-only",
  "dry-run",
  "pr-only",
  "autonomous",
]);
const VALID_MERGE_STRATEGIES = new Set<MergeStrategy>([
  "squash",
  "merge",
  "rebase",
  "auto",
]);
const VALID_COMMENT_POLICIES = new Set<CommentPolicy>([
  "never",
  "holds-only",
  "migrated-and-holds",
  "all",
]);
/** Each policy posts for a superset of the outcomes of the one before it. */
const COMMENT_POLICY_RANK: Record<CommentPolicy, number> = {
  never: 0,
  "holds-only": 1,
  "migrated-and-holds": 2,
  all: 3,
};

const ATTACH_PROOF_RENAMED = (where: string): string =>
  `${where}.attach_proof was renamed to attach_screenshots (default false). Text proof is never attached; ` +
  "enable screenshots only for repos whose screenshots show no real sessions or data.";

const VALID_AUTO_LAUNCH = new Set<MonitorAutoLaunch>(["none", "web"]);
const VALID_BACKENDS = new Set<ExecutionBackend>(["local", "boat"]);
const VALID_BOAT_TYPES = new Set<BoatSandboxType>(["small", "default", "large", "xlarge"]);
/** Boat saved-snapshot and environment names: plain identifiers only (they reach `boat` argv). */
const BOAT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function createDefaultConfig(): SkillConfig {
  return {
    scope: {
      default_owner: "",
      include_repos: [],
      exclude_repos: [],
      prioritize_osv: true,
    },
    orchestration: {
      mode: "dry-run",
      max_parallel_repos: 3,
      max_parallel_per_repo: 1,
      ci_timeout_minutes: 30,
      ci_grace_seconds: 20,
      worker_timeout_minutes: 45,
      max_ci_retries: 3,
      max_review_rounds: 2,
      worker_dispatch: "subagents",
    },
    agents: {
      default_harness: "native",
      roles: {
        worker: { harness: "native" },
        verifier: { harness: "native" },
        triage: { harness: "native" },
      },
    },
    policy: {
      bias: "upgrade",
      auto_merge_source_migrations: true,
      require_blind_verifier_on_edits: true,
      respect_stability_days: true,
      verify_pinned_action_age: true,
      require_verified_action_timestamp: false,
      min_action_age_days: 7,
      ignore_scripts: true,
      verifier_sandbox: "if-available",
      merge_strategy: "squash",
      forbid_paths: [".github/workflows/**"],
      high_scrutiny_patterns: [
        "stripe*",
        "*auth*",
        "*crypto*",
        "prisma*",
        "drizzle*",
      ],
    },
    github: {
      post_comments: "never",
      attach_screenshots: false,
      hold_label: "",
    },
    monitor: {
      auto_launch: "none",
      web_port: 0,
      keep_runs: 20,
    },
    execution: {
      backend: "local",
      boat: {
        snapshot: "renovate-base",
        type: "default",
        ttl_minutes: 60,
        environment: "",
        inbound: "this-host",
      },
    },
    repos: {},
  };
}

export function getConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RENOVATE_UPDATE_DEPENDENCIES_CONFIG) {
    return env.RENOVATE_UPDATE_DEPENDENCIES_CONFIG;
  }
  const xdg = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(xdg, SKILL_SLUG, "config.json");
}

export function getStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR) {
    return env.RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR;
  }
  const xdg = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(xdg, SKILL_SLUG);
}

export function getCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.RENOVATE_UPDATE_DEPENDENCIES_CACHE_DIR) {
    return env.RENOVATE_UPDATE_DEPENDENCIES_CACHE_DIR;
  }
  const xdg = env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(xdg, SKILL_SLUG);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readJsonFile(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`Failed to read config file ${path}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in config file ${path}: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Config file ${path} must contain a JSON object`);
  }
  return parsed;
}

function assertPositiveInt(value: unknown, label: string, allowZero = false): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`Config field ${label} must be an integer`);
  }
  if (allowZero ? value < 0 : value <= 0) {
    throw new Error(
      `Config field ${label} must be ${allowZero ? ">= 0" : "> 0"}`,
    );
  }
  return value;
}

function assertBackend(value: unknown, label: string): ExecutionBackend {
  if (typeof value !== "string" || !VALID_BACKENDS.has(value as ExecutionBackend)) {
    throw new Error(`Invalid ${label}: ${String(value)} (local or boat)`);
  }
  return value as ExecutionBackend;
}

function assertBoatName(value: unknown, label: string): string {
  if (typeof value !== "string" || !BOAT_NAME_RE.test(value)) {
    throw new Error(`Config field ${label} must be a name of letters, digits, '.', '_' or '-'`);
  }
  return value;
}

function assertStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`Config field ${label} must be an array of strings`);
  }
  return [...value];
}

function mergeGlobalConfig(
  base: SkillConfig,
  raw: Record<string, unknown>,
): SkillConfig {
  const cfg = structuredClone(base);

  if (raw.scope !== undefined) {
    if (!isPlainObject(raw.scope)) throw new Error("Config field scope must be an object");
    if (raw.scope.default_owner !== undefined) {
      if (typeof raw.scope.default_owner !== "string") {
        throw new Error("Config field scope.default_owner must be a string");
      }
      cfg.scope.default_owner = raw.scope.default_owner;
    }
    if (raw.scope.include_repos !== undefined) {
      cfg.scope.include_repos = assertStringArray(raw.scope.include_repos, "scope.include_repos");
    }
    if (raw.scope.exclude_repos !== undefined) {
      cfg.scope.exclude_repos = assertStringArray(raw.scope.exclude_repos, "scope.exclude_repos");
    }
    if (raw.scope.prioritize_osv !== undefined) {
      if (typeof raw.scope.prioritize_osv !== "boolean") {
        throw new Error("Config field scope.prioritize_osv must be a boolean");
      }
      cfg.scope.prioritize_osv = raw.scope.prioritize_osv;
    }
  }

  if (raw.orchestration !== undefined) {
    if (!isPlainObject(raw.orchestration)) {
      throw new Error("Config field orchestration must be an object");
    }
    const o = raw.orchestration;
    if (o.mode !== undefined) {
      if (typeof o.mode !== "string" || !VALID_MODES.has(o.mode as ExecutionMode)) {
        throw new Error(`Invalid orchestration.mode: ${String(o.mode)}`);
      }
      cfg.orchestration.mode = o.mode as ExecutionMode;
    }
    if (o.max_parallel_repos !== undefined) {
      cfg.orchestration.max_parallel_repos = assertPositiveInt(o.max_parallel_repos, "orchestration.max_parallel_repos");
    }
    if (o.max_parallel_per_repo !== undefined) {
      cfg.orchestration.max_parallel_per_repo = assertPositiveInt(o.max_parallel_per_repo, "orchestration.max_parallel_per_repo");
    }
    if (o.ci_timeout_minutes !== undefined) {
      cfg.orchestration.ci_timeout_minutes = assertPositiveInt(o.ci_timeout_minutes, "orchestration.ci_timeout_minutes");
    }
    if (o.ci_grace_seconds !== undefined) {
      cfg.orchestration.ci_grace_seconds = assertPositiveInt(o.ci_grace_seconds, "orchestration.ci_grace_seconds", true);
    }
    if (o.worker_timeout_minutes !== undefined) {
      cfg.orchestration.worker_timeout_minutes = assertPositiveInt(o.worker_timeout_minutes, "orchestration.worker_timeout_minutes");
    }
    if (o.max_ci_retries !== undefined) {
      cfg.orchestration.max_ci_retries = assertPositiveInt(o.max_ci_retries, "orchestration.max_ci_retries", true);
    }
    if (o.max_review_rounds !== undefined) {
      cfg.orchestration.max_review_rounds = assertPositiveInt(o.max_review_rounds, "orchestration.max_review_rounds", true);
    }
    if (o.worker_dispatch !== undefined) {
      if (o.worker_dispatch !== "subagents" && o.worker_dispatch !== "inline") {
        throw new Error(
          `Invalid orchestration.worker_dispatch: ${String(o.worker_dispatch)} (expected "subagents" or "inline")`,
        );
      }
      cfg.orchestration.worker_dispatch = o.worker_dispatch as WorkerDispatch;
    }
  }

  if (raw.agents !== undefined) {
    if (!isPlainObject(raw.agents)) throw new Error("Config field agents must be an object");
    if (raw.agents.default_harness !== undefined) {
      if (typeof raw.agents.default_harness !== "string") {
        throw new Error("Config field agents.default_harness must be a string");
      }
      cfg.agents.default_harness = raw.agents.default_harness;
    }
    if (raw.agents.roles !== undefined) {
      if (!isPlainObject(raw.agents.roles)) {
        throw new Error("Config field agents.roles must be an object");
      }
      for (const role of ["worker", "verifier", "triage"] as const) {
        const entry = raw.agents.roles[role];
        if (entry === undefined) continue;
        if (!isPlainObject(entry) || typeof entry.harness !== "string") {
          throw new Error(`Config field agents.roles.${role} must be an object with string harness`);
        }
        cfg.agents.roles[role] = {
          harness: entry.harness,
          ...(typeof entry.model === "string" ? { model: entry.model } : {}),
          ...(typeof entry.effort === "string" ? { effort: entry.effort } : {}),
        };
      }
    }
  }

  if (raw.policy !== undefined) {
    if (!isPlainObject(raw.policy)) throw new Error("Config field policy must be an object");
    const p = raw.policy;
    if (p.bias !== undefined) {
      if (p.bias !== "upgrade" && p.bias !== "conservative") {
        throw new Error(`Invalid policy.bias: ${String(p.bias)}`);
      }
      cfg.policy.bias = p.bias;
    }
    for (const key of [
      "auto_merge_source_migrations",
      "require_blind_verifier_on_edits",
      "respect_stability_days",
      "verify_pinned_action_age",
      "require_verified_action_timestamp",
      "ignore_scripts",
    ] as const) {
      if (p[key] !== undefined) {
        if (typeof p[key] !== "boolean") {
          throw new Error(`Config field policy.${key} must be a boolean`);
        }
        cfg.policy[key] = p[key] as boolean;
      }
    }
    if (p.min_action_age_days !== undefined) {
      cfg.policy.min_action_age_days = assertPositiveInt(p.min_action_age_days, "policy.min_action_age_days", true);
    }
    if (p.verifier_sandbox !== undefined) {
      if (p.verifier_sandbox !== "if-available" && p.verifier_sandbox !== "required") {
        throw new Error(
          `Invalid policy.verifier_sandbox: ${String(p.verifier_sandbox)} (expected "if-available" or "required")`,
        );
      }
      cfg.policy.verifier_sandbox = p.verifier_sandbox;
    }
    if (p.merge_strategy !== undefined) {
      if (
        typeof p.merge_strategy !== "string" ||
        !VALID_MERGE_STRATEGIES.has(p.merge_strategy as MergeStrategy)
      ) {
        throw new Error(`Invalid policy.merge_strategy: ${String(p.merge_strategy)}`);
      }
      cfg.policy.merge_strategy = p.merge_strategy as MergeStrategy;
    }
    if (p.forbid_paths !== undefined) {
      cfg.policy.forbid_paths = assertStringArray(p.forbid_paths, "policy.forbid_paths");
    }
    if (p.high_scrutiny_patterns !== undefined) {
      cfg.policy.high_scrutiny_patterns = assertStringArray(
        p.high_scrutiny_patterns,
        "policy.high_scrutiny_patterns",
      );
    }
  }

  if (raw.github !== undefined) {
    if (!isPlainObject(raw.github)) throw new Error("Config field github must be an object");
    const g = raw.github;
    if (g.post_comments !== undefined) {
      if (
        typeof g.post_comments !== "string" ||
        !VALID_COMMENT_POLICIES.has(g.post_comments as CommentPolicy)
      ) {
        throw new Error(`Invalid github.post_comments: ${String(g.post_comments)}`);
      }
      cfg.github.post_comments = g.post_comments as CommentPolicy;
    }
    if (g.attach_proof !== undefined) {
      throw new Error(ATTACH_PROOF_RENAMED("github"));
    }
    if (g.attach_screenshots !== undefined) {
      if (typeof g.attach_screenshots !== "boolean") {
        throw new Error("Config field github.attach_screenshots must be a boolean");
      }
      cfg.github.attach_screenshots = g.attach_screenshots;
    }
    if (g.hold_label !== undefined) {
      if (typeof g.hold_label !== "string") {
        throw new Error("Config field github.hold_label must be a string");
      }
      cfg.github.hold_label = g.hold_label;
    }
  }

  if (raw.monitor !== undefined) {
    if (!isPlainObject(raw.monitor)) throw new Error("Config field monitor must be an object");
    const m = raw.monitor;
    if (m.auto_launch !== undefined) {
      if (
        typeof m.auto_launch !== "string" ||
        !VALID_AUTO_LAUNCH.has(m.auto_launch as MonitorAutoLaunch)
      ) {
        throw new Error(`Invalid monitor.auto_launch: ${String(m.auto_launch)}`);
      }
      cfg.monitor.auto_launch = m.auto_launch as MonitorAutoLaunch;
    }
    if (m.web_port !== undefined) {
      cfg.monitor.web_port = assertPositiveInt(m.web_port, "monitor.web_port", true);
    }
    if (m.keep_runs !== undefined) {
      cfg.monitor.keep_runs = assertPositiveInt(m.keep_runs, "monitor.keep_runs", true);
    }
  }

  if (raw.execution !== undefined) {
    if (!isPlainObject(raw.execution)) throw new Error("Config field execution must be an object");
    const e = raw.execution;
    if (e.backend !== undefined) cfg.execution.backend = assertBackend(e.backend, "execution.backend");
    if (e.boat !== undefined) {
      if (!isPlainObject(e.boat)) throw new Error("Config field execution.boat must be an object");
      const b = e.boat;
      if (b.snapshot !== undefined) cfg.execution.boat.snapshot = assertBoatName(b.snapshot, "execution.boat.snapshot");
      if (b.type !== undefined) {
        if (typeof b.type !== "string" || !VALID_BOAT_TYPES.has(b.type as BoatSandboxType)) {
          throw new Error(`Invalid execution.boat.type: ${String(b.type)} (small, default, large or xlarge)`);
        }
        cfg.execution.boat.type = b.type as BoatSandboxType;
      }
      if (b.ttl_minutes !== undefined) {
        const ttl = assertPositiveInt(b.ttl_minutes, "execution.boat.ttl_minutes");
        if (ttl < 10 || ttl > 720) throw new Error("Config field execution.boat.ttl_minutes must be between 10 and 720");
        cfg.execution.boat.ttl_minutes = ttl;
      }
      if (b.environment !== undefined) {
        cfg.execution.boat.environment =
          b.environment === "" ? "" : assertBoatName(b.environment, "execution.boat.environment");
      }
      if (b.inbound !== undefined) {
        if (b.inbound !== "this-host" && b.inbound !== "environment") {
          throw new Error(`Invalid execution.boat.inbound: ${String(b.inbound)} (this-host or environment)`);
        }
        cfg.execution.boat.inbound = b.inbound;
      }
    }
  }

  if (raw.repos !== undefined) {
    if (!isPlainObject(raw.repos)) throw new Error("Config field repos must be an object");
    for (const [repoName, override] of Object.entries(raw.repos)) {
      if (!isPlainObject(override)) {
        throw new Error(`Config field repos["${repoName}"] must be an object`);
      }
      cfg.repos[repoName] = validateRepoOverride(override, `repos["${repoName}"]`);
    }
  }

  return cfg;
}

function validateRepoOverride(
  raw: Record<string, unknown>,
  prefix: string,
): RepoOverride {
  const out: RepoOverride = {};
  if (raw.merge_strategy !== undefined) {
    if (
      typeof raw.merge_strategy !== "string" ||
      !VALID_MERGE_STRATEGIES.has(raw.merge_strategy as MergeStrategy)
    ) {
      throw new Error(`Invalid ${prefix}.merge_strategy: ${String(raw.merge_strategy)}`);
    }
    out.merge_strategy = raw.merge_strategy as MergeStrategy;
  }
  if (raw.github !== undefined) {
    if (!isPlainObject(raw.github)) throw new Error(`${prefix}.github must be an object`);
    out.github = {};
    if (raw.github.post_comments !== undefined) {
      if (
        typeof raw.github.post_comments !== "string" ||
        !VALID_COMMENT_POLICIES.has(raw.github.post_comments as CommentPolicy)
      ) {
        throw new Error(`Invalid ${prefix}.github.post_comments: ${String(raw.github.post_comments)}`);
      }
      out.github.post_comments = raw.github.post_comments as CommentPolicy;
    }
    if (raw.github.attach_proof !== undefined) {
      throw new Error(ATTACH_PROOF_RENAMED(`${prefix}.github`));
    }
    if (raw.github.attach_screenshots !== undefined) {
      if (typeof raw.github.attach_screenshots !== "boolean") {
        throw new Error(`${prefix}.github.attach_screenshots must be a boolean`);
      }
      out.github.attach_screenshots = raw.github.attach_screenshots;
    }
    if (raw.github.hold_label !== undefined) {
      if (typeof raw.github.hold_label !== "string") {
        throw new Error(`${prefix}.github.hold_label must be a string`);
      }
      out.github.hold_label = raw.github.hold_label;
    }
  }
  if (raw.policy !== undefined) {
    if (!isPlainObject(raw.policy)) throw new Error(`${prefix}.policy must be an object`);
    const p = raw.policy;
    out.policy = {};
    for (const key of [
      "respect_stability_days",
      "verify_pinned_action_age",
      "require_verified_action_timestamp",
      "ignore_scripts",
      "require_blind_verifier_on_edits",
    ] as const) {
      if (p[key] !== undefined) {
        if (typeof p[key] !== "boolean") {
          throw new Error(`${prefix}.policy.${key} must be a boolean`);
        }
        out.policy[key] = p[key] as boolean;
      }
    }
    if (p.min_action_age_days !== undefined) {
      out.policy.min_action_age_days = assertPositiveInt(
        p.min_action_age_days,
        `${prefix}.policy.min_action_age_days`,
        true,
      );
    }
    if (p.forbid_paths !== undefined) {
      out.policy.forbid_paths = assertStringArray(p.forbid_paths, `${prefix}.policy.forbid_paths`);
    }
    if (p.high_scrutiny_patterns !== undefined) {
      out.policy.high_scrutiny_patterns = assertStringArray(
        p.high_scrutiny_patterns,
        `${prefix}.policy.high_scrutiny_patterns`,
      );
    }
  }
  if (raw.runtime_constraints !== undefined) {
    if (!isPlainObject(raw.runtime_constraints)) {
      throw new Error(`${prefix}.runtime_constraints must be an object`);
    }
    const rc: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.runtime_constraints)) {
      if (typeof v !== "string") {
        throw new Error(`${prefix}.runtime_constraints.${k} must be a string`);
      }
      rc[k] = v;
    }
    out.runtime_constraints = rc;
  }
  if (raw.verify !== undefined) {
    if (!isPlainObject(raw.verify)) throw new Error(`${prefix}.verify must be an object`);
    out.verify = {};
    if (raw.verify.commands !== undefined) {
      out.verify.commands = assertStringArray(raw.verify.commands, `${prefix}.verify.commands`);
    }
    if (raw.verify.start !== undefined) {
      if (typeof raw.verify.start !== "string") throw new Error(`${prefix}.verify.start must be a string`);
      out.verify.start = raw.verify.start;
    }
    if (raw.verify.url !== undefined) {
      if (typeof raw.verify.url !== "string") throw new Error(`${prefix}.verify.url must be a string`);
      out.verify.url = raw.verify.url;
    }
    if (raw.verify.smoke_flows !== undefined) {
      out.verify.smoke_flows = assertStringArray(raw.verify.smoke_flows, `${prefix}.verify.smoke_flows`);
    }
  }
  if (raw.execution !== undefined) {
    if (!isPlainObject(raw.execution)) throw new Error(`${prefix}.execution must be an object`);
    out.execution = {};
    if (raw.execution.backend !== undefined) {
      out.execution.backend = assertBackend(raw.execution.backend, `${prefix}.execution.backend`);
    }
    if (raw.execution.sync_exclude !== undefined) {
      const globs = assertStringArray(raw.execution.sync_exclude, `${prefix}.execution.sync_exclude`);
      for (const g of globs) {
        // Pathspecs reach `git rm --cached`: no magic signatures, no options, no escapes.
        if (!g || g.startsWith("-") || g.startsWith(":") || g.split("/").includes("..")) {
          throw new Error(`${prefix}.execution.sync_exclude: invalid path "${g}"`);
        }
      }
      out.execution.sync_exclude = globs;
    }
  }
  return out;
}

function applyRepoOverride(
  resolved: ResolvedRepoConfig,
  override: RepoOverride,
  tightenOnly: boolean,
): void {
  if (override.merge_strategy) {
    resolved.policy.merge_strategy = override.merge_strategy;
  }
  if (override.github) {
    if (override.github.post_comments !== undefined) {
      // A repo's own config can post less than the operator allows, never more:
      // comments are GitHub writes under the operator's account.
      const next = override.github.post_comments;
      if (!tightenOnly || COMMENT_POLICY_RANK[next] < COMMENT_POLICY_RANK[resolved.github.post_comments]) {
        resolved.github.post_comments = next;
      }
    }
    if (override.github.attach_screenshots !== undefined) {
      // A repo's own config can turn screenshots off, never on: posting images
      // publicly is the operator's call (global config).
      if (!tightenOnly || !override.github.attach_screenshots) {
        resolved.github.attach_screenshots = override.github.attach_screenshots;
      }
    }
    if (override.github.hold_label !== undefined) {
      resolved.github.hold_label = override.github.hold_label;
    }
  }
  if (override.policy) {
    const p = override.policy;
    const applyBoolGuard = (
      key:
        | "respect_stability_days"
        | "verify_pinned_action_age"
        | "require_verified_action_timestamp"
        | "ignore_scripts"
        | "require_blind_verifier_on_edits",
    ): void => {
      if (p[key] === undefined) return;
      if (tightenOnly && resolved.policy[key] && !p[key]) {
        return; // Repo-local config cannot weaken a global security guard.
      }
      resolved.policy[key] = p[key] as boolean;
    };
    applyBoolGuard("respect_stability_days");
    applyBoolGuard("verify_pinned_action_age");
    applyBoolGuard("require_verified_action_timestamp");
    applyBoolGuard("ignore_scripts");
    applyBoolGuard("require_blind_verifier_on_edits");

    if (p.min_action_age_days !== undefined) {
      resolved.policy.min_action_age_days = tightenOnly
        ? Math.max(resolved.policy.min_action_age_days, p.min_action_age_days)
        : p.min_action_age_days;
    }
    if (p.forbid_paths !== undefined) {
      resolved.policy.forbid_paths = tightenOnly
        ? Array.from(new Set([...resolved.policy.forbid_paths, ...p.forbid_paths]))
        : [...p.forbid_paths];
    }
    if (p.high_scrutiny_patterns !== undefined) {
      resolved.policy.high_scrutiny_patterns = tightenOnly
        ? Array.from(
            new Set([
              ...resolved.policy.high_scrutiny_patterns,
              ...p.high_scrutiny_patterns,
            ]),
          )
        : [...p.high_scrutiny_patterns];
    }
  }
  if (override.runtime_constraints) {
    resolved.runtime_constraints = {
      ...resolved.runtime_constraints,
      ...override.runtime_constraints,
    };
  }
  if (override.verify) {
    resolved.verify = {
      ...resolved.verify,
      ...override.verify,
    };
  }
  if (override.execution) {
    const backend = override.execution.backend;
    // Uploading a repo's code to boat is the operator's call: a repo's own file
    // can keep its commands on this host, never send them out.
    if (backend !== undefined && (!tightenOnly || backend === "local")) {
      resolved.execution.backend = backend;
    }
    if (override.execution.sync_exclude) {
      resolved.sync_exclude = Array.from(new Set([...resolved.sync_exclude, ...override.execution.sync_exclude]));
    }
  }
}

// ---------------------------------------------------------------------------
// Per-run overrides (`init-run --set key=value`) and the run's config snapshot
// ---------------------------------------------------------------------------

/** `init-run` copies the global config here, so a run never sees later edits. */
export const RUN_CONFIG_SNAPSHOT = "config.json";

const ROLE_NAMES = ["worker", "verifier", "triage"] as const;
const ROLE_FIELDS = ["harness", "model", "effort"] as const;

/** Keys `--set` refuses, with the flag or file to use instead. */
const NOT_SETTABLE: Record<string, string> = {
  "orchestration.mode": "use --mode (or --plan-only / --dry-run)",
};

/** Every dotted key `--set` accepts: config leaves except per-repo sections. */
export function settableConfigKeys(): string[] {
  const keys: string[] = [];
  const walk = (value: unknown, path: string[]): void => {
    if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) walk(v, [...path, k]);
      return;
    }
    keys.push(path.join("."));
  };
  const defaults = createDefaultConfig() as unknown as Record<string, unknown>;
  for (const [section, value] of Object.entries(defaults)) {
    // monitor.* acts at init-run (pruning, auto-launch), not during a run;
    // a run-only keep_runs could prune another session's runs.
    if (section === "repos" || section === "agents" || section === "monitor") continue;
    walk(value, [section]);
  }
  keys.push("agents.default_harness");
  for (const role of ROLE_NAMES) {
    for (const field of ROLE_FIELDS) keys.push(`agents.roles.${role}.${field}`);
  }
  return keys.filter((k) => !(k in NOT_SETTABLE)).sort();
}

function parseOverrideValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw; // Bare words such as `all` or `codex` are strings.
  }
}

function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [k, v] of Object.entries(source)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k])
      ? deepMerge(out[k] as Record<string, unknown>, v)
      : v;
  }
  return out;
}

/**
 * Parses repeated `--set key=value` flags into a nested override object. Values
 * are JSON when they parse (`true`, `3`, `["a"]`), otherwise plain strings.
 * Throws on unknown keys and on values of the wrong type.
 */
export function parseConfigOverrides(sets: string[]): Record<string, unknown> {
  const allowed = new Set(settableConfigKeys());
  let out: Record<string, unknown> = {};
  for (const entry of sets) {
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      throw new Error(`--set expects key=value, got "${entry}"`);
    }
    const key = entry.slice(0, eq).trim();
    if (NOT_SETTABLE[key]) {
      throw new Error(`--set cannot change ${key}: ${NOT_SETTABLE[key]}`);
    }
    if (key.startsWith("repos.") || key === "repos") {
      throw new Error(
        "--set applies to every repo in the run; per-repo settings live in config.json (repos.<owner/repo>) or the repo's own file",
      );
    }
    if (!allowed.has(key)) {
      throw new Error(`--set: unknown config key "${key}" (run \`config keys\` for the list)`);
    }
    const nested = key
      .split(".")
      .reverse()
      .reduce<unknown>((acc, part) => ({ [part]: acc }), parseOverrideValue(entry.slice(eq + 1)));
    out = deepMerge(out, nested as Record<string, unknown>);
  }
  // Type-check the values the same way config.json is checked.
  applyConfigOverrides(createDefaultConfig(), out, { allowLoosening: true });
  return out;
}

const SAFETY_TRUE_IS_SAFE = [
  "require_blind_verifier_on_edits",
  "respect_stability_days",
  "verify_pinned_action_age",
  "require_verified_action_timestamp",
  "ignore_scripts",
] as const;

/**
 * Applies run overrides on top of a resolved config. Safety gates can only be
 * tightened: the guard switches in `policy` (`ignore_scripts`, cooldowns,
 * blind verifier, verified Action timestamps), `min_action_age_days`,
 * `verifier_sandbox`, `auto_merge_source_migrations`, `bias`, and the scope
 * lists. Lists such as `policy.forbid_paths` are added to, never replaced.
 * Preferences (merge strategy, which agent runs a role, comments) are free.
 * A run started from an agent's reading of untrusted text must not be able to
 * switch a guard off, so loosening throws; the operator changes config.json,
 * or passes `--ignore-cooldown`, for that.
 */
export function applyConfigOverrides<T extends SkillConfig>(
  cfg: T,
  overrides: Record<string, unknown>,
  options: { allowLoosening?: boolean } = {},
): T {
  const raw = structuredClone(overrides);
  const agents = raw.agents;
  if (isPlainObject(agents) && isPlainObject(agents.roles)) {
    for (const [role, entry] of Object.entries(agents.roles)) {
      const current = cfg.agents.roles[role as (typeof ROLE_NAMES)[number]];
      if (isPlainObject(entry) && current) agents.roles[role] = { ...current, ...entry };
    }
  }
  const policy = raw.policy;
  if (isPlainObject(policy)) {
    for (const key of ["forbid_paths", "high_scrutiny_patterns"] as const) {
      if (Array.isArray(policy[key])) {
        policy[key] = Array.from(new Set([...cfg.policy[key], ...(policy[key] as unknown[])]));
      }
    }
  }
  const scope = raw.scope;
  if (isPlainObject(scope) && Array.isArray(scope.exclude_repos)) {
    scope.exclude_repos = Array.from(new Set([...cfg.scope.exclude_repos, ...(scope.exclude_repos as unknown[])]));
  }
  const next = mergeGlobalConfig(cfg, raw) as T;
  if (!options.allowLoosening) {
    const loosened: string[] = [];
    for (const key of SAFETY_TRUE_IS_SAFE) {
      if (cfg.policy[key] && !next.policy[key]) loosened.push(`policy.${key}`);
    }
    if (next.policy.min_action_age_days < cfg.policy.min_action_age_days) {
      loosened.push("policy.min_action_age_days");
    }
    if (cfg.policy.verifier_sandbox === "required" && next.policy.verifier_sandbox !== "required") {
      loosened.push("policy.verifier_sandbox");
    }
    // Unattended merges of migrated code, and the upgrade-leaning bias, are
    // the operator's call: a run can switch them off, never on.
    if (!cfg.policy.auto_merge_source_migrations && next.policy.auto_merge_source_migrations) {
      loosened.push("policy.auto_merge_source_migrations");
    }
    if (cfg.policy.bias === "conservative" && next.policy.bias !== "conservative") {
      loosened.push("policy.bias");
    }
    // Scope lists: exclusions are added to; an include list can only shrink.
    const included = new Set(cfg.scope.include_repos);
    if (
      cfg.scope.include_repos.length > 0 &&
      (next.scope.include_repos.length === 0 || next.scope.include_repos.some((r) => !included.has(r)))
    ) {
      loosened.push("scope.include_repos");
    }
    if (loosened.length > 0) {
      throw new Error(
        `--set can only tighten safety settings; it would loosen ${loosened.join(", ")}. ` +
          "Use --ignore-cooldown for cooldowns, or change config.json if the operator wants this permanently.",
      );
    }
  }
  return next;
}

/**
 * Keys a `--set` replaces in a repo's own `repos.<owner/repo>` entry of the
 * operator's config, e.g. `["github.post_comments"]`. Shown in the summary so
 * overriding a deliberate per-repo `never`/`false` is never silent.
 */
export function overriddenRepoKeys(
  repoEntry: RepoOverride | undefined,
  overrides: Record<string, unknown>,
): string[] {
  if (!repoEntry) return [];
  const set = new Set<string>();
  const walk = (value: unknown, path: string[]): void => {
    if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) walk(v, [...path, k]);
    } else {
      set.add(path.join("."));
    }
  };
  walk(overrides, []);
  const entryKeys: string[] = [];
  if (repoEntry.merge_strategy !== undefined) entryKeys.push("policy.merge_strategy");
  for (const [k, v] of Object.entries(repoEntry.github ?? {})) if (v !== undefined) entryKeys.push(`github.${k}`);
  for (const [k, v] of Object.entries(repoEntry.policy ?? {})) if (v !== undefined) entryKeys.push(`policy.${k}`);
  return entryKeys.filter((k) => set.has(k));
}

/** The `--set` overrides recorded in a run's run.json, if any. */
export function readRunConfigOverrides(runDir: string): Record<string, unknown> | undefined {
  const metaPath = join(runDir, "run.json");
  if (!existsSync(metaPath)) return undefined;
  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { configOverrides?: unknown };
    return isPlainObject(meta.configOverrides) ? meta.configOverrides : undefined;
  } catch {
    return undefined;
  }
}

export interface LoadConfigOptions {
  configPath?: string;
  repo?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * The run directory, for commands acting inside a run: its config snapshot
   * replaces the live global file (unless `configPath` is given) and its
   * recorded `--set` overrides apply.
   */
  runDir?: string;
  /** `--set` overrides (nested), applied after the run's recorded ones. */
  overrides?: Record<string, unknown>;
  cliOverrides?: {
    mode?: ExecutionMode;
    mergeStrategy?: MergeStrategy;
    postComments?: CommentPolicy;
    ignoreCooldown?: boolean;
  };
}

export function loadConfig(options: LoadConfigOptions = {}): ResolvedRepoConfig {
  const env = options.env ?? process.env;
  const sources: string[] = ["built-in defaults"];
  let base = createDefaultConfig();

  let globalPath = options.configPath ?? getConfigPath(env);
  let overrides: Record<string, unknown> | undefined;
  if (options.runDir) {
    const snapshot = join(options.runDir, RUN_CONFIG_SNAPSHOT);
    if (!options.configPath && existsSync(snapshot)) globalPath = snapshot;
    overrides = readRunConfigOverrides(options.runDir);
  }
  if (options.overrides && Object.keys(options.overrides).length > 0) {
    overrides = deepMerge(overrides ?? {}, options.overrides);
  }
  if (existsSync(globalPath)) {
    base = mergeGlobalConfig(base, readJsonFile(globalPath));
    sources.push(globalPath);
  } else if (options.configPath) {
    throw new Error(`Explicit config file does not exist: ${options.configPath}`);
  }

  const resolved: ResolvedRepoConfig = {
    ...structuredClone(base),
    repo: options.repo,
    runtime_constraints: {},
    verify: {},
    sync_exclude: [],
    config_sources: sources,
  };

  if (options.repo && base.repos[options.repo]) {
    applyRepoOverride(resolved, base.repos[options.repo], false);
    sources.push(`global.repos["${options.repo}"]`);
  }

  // Run overrides beat the operator's per-repo entries (the operator asked for
  // them for this run); the repo's own file below can still only narrow.
  if (overrides && Object.keys(overrides).length > 0) {
    Object.assign(resolved, applyConfigOverrides(resolved, overrides), { config_sources: sources });
    sources.push("run overrides (--set)");
  }

  if (options.repoRoot) {
    const repoLocalPath = join(options.repoRoot, REPO_CONFIG_FILENAME);
    if (existsSync(repoLocalPath)) {
      const localOverride = validateRepoOverride(
        readJsonFile(repoLocalPath),
        REPO_CONFIG_FILENAME,
      );
      applyRepoOverride(resolved, localOverride, true);
      sources.push(repoLocalPath);
    }
  }

  const cli = options.cliOverrides;
  if (cli?.mode) {
    if (!VALID_MODES.has(cli.mode)) {
      throw new Error(`Invalid execution mode: ${cli.mode}`);
    }
    resolved.orchestration.mode = cli.mode;
  }
  if (cli?.mergeStrategy) {
    if (!VALID_MERGE_STRATEGIES.has(cli.mergeStrategy)) {
      throw new Error(`Invalid merge strategy: ${cli.mergeStrategy}`);
    }
    resolved.policy.merge_strategy = cli.mergeStrategy;
  }
  if (cli?.postComments) {
    if (!VALID_COMMENT_POLICIES.has(cli.postComments)) {
      throw new Error(`Invalid comment policy: ${cli.postComments}`);
    }
    resolved.github.post_comments = cli.postComments;
  }
  if (cli?.ignoreCooldown) {
    resolved.policy.respect_stability_days = false;
    resolved.policy.verify_pinned_action_age = false;
  }

  return resolved;
}

const MODE_RESTRICTIVENESS: Record<ExecutionMode, number> = {
  "plan-only": 0,
  "dry-run": 1,
  "pr-only": 2,
  autonomous: 3,
};

/** The more restrictive of two execution modes. */
export function mostRestrictiveMode(a: ExecutionMode, b: ExecutionMode): ExecutionMode {
  return MODE_RESTRICTIVENESS[a] <= MODE_RESTRICTIVENESS[b] ? a : b;
}

export function shouldPostCommentForOutcome(
  policy: CommentPolicy,
  outcome: "merged-clean" | "migrated-merged" | "ready-for-human-merge" | "held",
): boolean {
  switch (policy) {
    case "never":
      return false;
    case "holds-only":
      return outcome === "held";
    case "migrated-and-holds":
      return (
        outcome === "held" ||
        outcome === "migrated-merged" ||
        outcome === "ready-for-human-merge"
      );
    case "all":
      return true;
  }
}

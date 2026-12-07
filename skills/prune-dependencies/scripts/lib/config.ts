import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  AgentRoleConfig,
  HarnessName,
  MonitorAutoLaunch,
  PruneConfig,
  PruneMode,
  RepoOverrideConfig,
  SpawnRole,
} from "./types.ts";

const APP_DIR = "prune-dependencies";

const VALID_MODES: ReadonlySet<PruneMode> = new Set([
  "audit-only",
  "dry-run",
  "draft-pr",
]);

const VALID_HARNESSES: ReadonlySet<HarnessName> = new Set([
  "self",
  "native",
  "codex",
  "claude",
  "pi",
  "antigravity",
]);

export function getConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(xdg, APP_DIR, "config.json");
}

export function getStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  return join(xdg, APP_DIR);
}

export function getCacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CACHE_HOME || join(env.HOME || homedir(), ".cache");
  return join(xdg, APP_DIR);
}

export function defaultConfig(): PruneConfig {
  return {
    scope: {
      exclude_repos: [],
      include_forks: false,
      include_archived: false,
    },
    orchestration: {
      mode: "dry-run",
      max_parallel: 3,
      max_parallel_repos: 3,
      max_candidates: 15,
      max_review_rounds: 2,
      worker_timeout_minutes: 45,
      verifier_timeout_minutes: 25,
    },
    policy: {
      ledger_dir: "docs/dependency-decisions",
      forbid_paths: [".github/workflows/**"],
      ignore_scripts: true,
    },
    agents: {
      roles: {
        worker: { harness: "native" },
        verifier: { harness: "native" },
      },
    },
    monitor: {
      keep_runs: 50,
      web_port: 0,
      auto_launch: "none",
    },
    repos: {},
    config_sources: [],
  };
}

export function readJsonFile(filePath: string): Record<string, unknown> {
  const raw = readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

const SETTABLE_KEYS = [
  "scope.default_owner",
  "scope.include_forks",
  "scope.include_archived",
  "orchestration.mode",
  "orchestration.max_parallel",
  "orchestration.max_parallel_repos",
  "orchestration.max_candidates",
  "orchestration.max_review_rounds",
  "orchestration.worker_timeout_minutes",
  "orchestration.verifier_timeout_minutes",
  "policy.ledger_dir",
  "policy.ignore_scripts",
  "agents.roles.worker",
  "agents.roles.verifier",
  "monitor.keep_runs",
  "monitor.web_port",
  "monitor.auto_launch",
] as const;

export function settableConfigKeys(): string[] {
  return [...SETTABLE_KEYS];
}

export function parseConfigOverrides(items: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const allowed = new Set<string>(SETTABLE_KEYS);
  for (const item of items) {
    const eq = item.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid --set value "${item}" (expected key=value)`);
    }
    const key = item.slice(0, eq).trim();
    const value = item.slice(eq + 1).trim();
    if (!allowed.has(key)) {
      throw new Error(
        `Unknown --set key "${key}". Valid keys:\n  ${SETTABLE_KEYS.join("\n  ")}`,
      );
    }
    out[key] = value;
  }
  return out;
}

function asPositiveInt(val: unknown, label: string): number {
  const n = typeof val === "string" ? Number(val) : (val as number);
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
    throw new Error(`${label} must be a positive integer (got ${JSON.stringify(val)})`);
  }
  return n;
}

function asNonNegativeInt(val: unknown, label: string): number {
  const n = typeof val === "string" ? Number(val) : (val as number);
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
    throw new Error(`${label} must be a non-negative integer (got ${JSON.stringify(val)})`);
  }
  return n;
}

function asBool(val: unknown, label: string): boolean {
  if (typeof val === "boolean") return val;
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  throw new Error(`${label} must be boolean (got ${JSON.stringify(val)})`);
}

function parseRoleObjectOrSpec(val: unknown, role: SpawnRole): AgentRoleConfig {
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) throw new Error(`agents.roles.${role} must not be empty`);
    // Supports harness[:model][@effort] or harness[:model[:effort]].
    let base = trimmed;
    let effort: string | undefined;
    const atIdx = trimmed.lastIndexOf("@");
    if (atIdx > 0) {
      effort = trimmed.slice(atIdx + 1).trim() || undefined;
      base = trimmed.slice(0, atIdx);
    }
    const parts = base.split(":");
    if (parts.length > 3 || (effort && parts.length > 2)) {
      throw new Error(`Invalid agent spec for ${role}: "${val}"`);
    }
    const harness = parts[0].trim() as HarnessName;
    if (!VALID_HARNESSES.has(harness)) {
      throw new Error(`Unsupported harness "${harness}" for ${role}`);
    }
    if (role === "verifier" && harness === "self") {
      throw new Error(`verifier harness cannot be "self" (the session never verifies its own work)`);
    }
    const model = parts[1]?.trim() || undefined;
    if (!effort && parts[2]?.trim()) effort = parts[2].trim();
    return {
      harness,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    throw new Error(`agents.roles.${role} must be a string spec or object`);
  }
  const rec = val as Record<string, unknown>;
  const harness = String(rec.harness ?? "").trim() as HarnessName;
  if (!VALID_HARNESSES.has(harness)) {
    throw new Error(`Unsupported harness "${harness}" for ${role}`);
  }
  if (role === "verifier" && harness === "self") {
    throw new Error(`verifier harness cannot be "self"`);
  }
  const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : undefined;
  const effort = typeof rec.effort === "string" && rec.effort.trim() ? rec.effort.trim() : undefined;
  return {
    harness,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

function modeRank(mode: PruneMode): number {
  switch (mode) {
    case "audit-only":
      return 0;
    case "dry-run":
      return 1;
    case "draft-pr":
      return 2;
  }
}

export function moreRestrictiveMode(a: PruneMode, b: PruneMode): PruneMode {
  return modeRank(a) <= modeRank(b) ? a : b;
}

function applyGlobalObject(cfg: PruneConfig, obj: Record<string, unknown>): void {
  if (obj.scope && typeof obj.scope === "object" && !Array.isArray(obj.scope)) {
    const s = obj.scope as Record<string, unknown>;
    if (typeof s.default_owner === "string" && s.default_owner.trim()) {
      cfg.scope.default_owner = s.default_owner.trim();
    }
    if (Array.isArray(s.exclude_repos)) {
      cfg.scope.exclude_repos = s.exclude_repos
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim());
    }
    if (s.include_forks !== undefined) {
      cfg.scope.include_forks = asBool(s.include_forks, "scope.include_forks");
    }
    if (s.include_archived !== undefined) {
      cfg.scope.include_archived = asBool(s.include_archived, "scope.include_archived");
    }
  }

  if (obj.orchestration && typeof obj.orchestration === "object" && !Array.isArray(obj.orchestration)) {
    const o = obj.orchestration as Record<string, unknown>;
    if (o.mode !== undefined) {
      const m = String(o.mode).trim() as PruneMode;
      if (!VALID_MODES.has(m)) throw new Error(`Invalid orchestration.mode: "${m}"`);
      cfg.orchestration.mode = m;
    }
    if (o.max_parallel !== undefined) {
      cfg.orchestration.max_parallel = asPositiveInt(o.max_parallel, "orchestration.max_parallel");
    }
    if (o.max_parallel_repos !== undefined) {
      cfg.orchestration.max_parallel_repos = asPositiveInt(
        o.max_parallel_repos,
        "orchestration.max_parallel_repos",
      );
    }
    if (o.max_candidates !== undefined) {
      cfg.orchestration.max_candidates = asPositiveInt(o.max_candidates, "orchestration.max_candidates");
    }
    if (o.max_review_rounds !== undefined) {
      cfg.orchestration.max_review_rounds = asPositiveInt(
        o.max_review_rounds,
        "orchestration.max_review_rounds",
      );
    }
    if (o.worker_timeout_minutes !== undefined) {
      cfg.orchestration.worker_timeout_minutes = asPositiveInt(
        o.worker_timeout_minutes,
        "orchestration.worker_timeout_minutes",
      );
    }
    if (o.verifier_timeout_minutes !== undefined) {
      cfg.orchestration.verifier_timeout_minutes = asPositiveInt(
        o.verifier_timeout_minutes,
        "orchestration.verifier_timeout_minutes",
      );
    }
  }

  if (obj.policy && typeof obj.policy === "object" && !Array.isArray(obj.policy)) {
    const p = obj.policy as Record<string, unknown>;
    if (typeof p.ledger_dir === "string" && p.ledger_dir.trim()) {
      cfg.policy.ledger_dir = p.ledger_dir.trim();
    }
    if (Array.isArray(p.forbid_paths)) {
      cfg.policy.forbid_paths = p.forbid_paths
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .map((x) => x.trim());
    }
    if (p.ignore_scripts !== undefined) {
      cfg.policy.ignore_scripts = asBool(p.ignore_scripts, "policy.ignore_scripts");
    }
  }

  if (obj.agents && typeof obj.agents === "object" && !Array.isArray(obj.agents)) {
    const a = obj.agents as Record<string, unknown>;
    if (a.roles && typeof a.roles === "object" && !Array.isArray(a.roles)) {
      const roles = a.roles as Record<string, unknown>;
      if (roles.worker !== undefined) {
        cfg.agents.roles.worker = parseRoleObjectOrSpec(roles.worker, "worker");
      }
      if (roles.verifier !== undefined) {
        cfg.agents.roles.verifier = parseRoleObjectOrSpec(roles.verifier, "verifier");
      }
    }
  }

  if (obj.monitor && typeof obj.monitor === "object" && !Array.isArray(obj.monitor)) {
    const m = obj.monitor as Record<string, unknown>;
    if (m.keep_runs !== undefined) {
      cfg.monitor.keep_runs = asPositiveInt(m.keep_runs, "monitor.keep_runs");
    }
    if (m.web_port !== undefined) {
      cfg.monitor.web_port = asNonNegativeInt(m.web_port, "monitor.web_port");
    }
    if (m.auto_launch !== undefined) {
      const v = String(m.auto_launch).trim() as MonitorAutoLaunch;
      if (v !== "none" && v !== "web") {
        throw new Error(`Invalid monitor.auto_launch: "${v}" (expected none or web)`);
      }
      cfg.monitor.auto_launch = v;
    }
  }

  if (obj.repos && typeof obj.repos === "object" && !Array.isArray(obj.repos)) {
    for (const [repoSlug, rawOverride] of Object.entries(obj.repos as Record<string, unknown>)) {
      if (!rawOverride || typeof rawOverride !== "object" || Array.isArray(rawOverride)) continue;
      cfg.repos[repoSlug] = parseRepoOverride(rawOverride as Record<string, unknown>);
    }
  }
}

function parseRepoOverride(raw: Record<string, unknown>): RepoOverrideConfig {
  const out: RepoOverrideConfig = {};
  if (typeof raw.ledger_dir === "string" && raw.ledger_dir.trim()) {
    out.ledger_dir = raw.ledger_dir.trim();
  }
  if (Array.isArray(raw.forbid_paths)) {
    out.forbid_paths = raw.forbid_paths
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim());
  }
  if (raw.ignore_scripts !== undefined) {
    out.ignore_scripts = asBool(raw.ignore_scripts, "repo.ignore_scripts");
  }
  if (raw.max_candidates !== undefined) {
    out.max_candidates = asPositiveInt(raw.max_candidates, "repo.max_candidates");
  }
  if (raw.max_review_rounds !== undefined) {
    out.max_review_rounds = asPositiveInt(raw.max_review_rounds, "repo.max_review_rounds");
  }
  if (Array.isArray(raw.exclude_packages)) {
    out.exclude_packages = raw.exclude_packages
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .map((x) => x.trim());
  }
  return out;
}

/**
 * Repo-local `.prune-dependencies.json` can only tighten safety gates.
 * Note: `ledger_dir` is intentionally ignored here so a judged worktree cannot
 * redefine `ledger_dir` (e.g. to `src`) and bypass the Blind Verifier via
 * `--ledger-only`.
 */
function applyTightenOnlyRepoLocal(cfg: PruneConfig, local: RepoOverrideConfig): void {
  if (local.forbid_paths?.length) {
    cfg.policy.forbid_paths = Array.from(
      new Set([...cfg.policy.forbid_paths, ...local.forbid_paths]),
    );
  }
  if (local.ignore_scripts === true) cfg.policy.ignore_scripts = true;
  if (local.max_candidates !== undefined) {
    cfg.orchestration.max_candidates = Math.min(
      cfg.orchestration.max_candidates,
      local.max_candidates,
    );
  }
  if (local.max_review_rounds !== undefined) {
    cfg.orchestration.max_review_rounds = Math.min(
      cfg.orchestration.max_review_rounds,
      local.max_review_rounds,
    );
  }
}

/**
 * Per-run `--set` overrides apply to this run only. Safety invariants
 * (`policy.ignore_scripts` and `verifier=self`) cannot be loosened via `--set`;
 * mode, parallelism, and non-safety settings may be set freely per run.
 */
function applySetOverrides(cfg: PruneConfig, overrides: Record<string, string>): void {
  for (const [key, value] of Object.entries(overrides)) {
    switch (key) {
      case "scope.default_owner":
        cfg.scope.default_owner = value;
        break;
      case "scope.include_forks":
        cfg.scope.include_forks = asBool(value, key);
        break;
      case "scope.include_archived":
        cfg.scope.include_archived = asBool(value, key);
        break;
      case "orchestration.mode": {
        const m = value as PruneMode;
        if (!VALID_MODES.has(m)) throw new Error(`Invalid orchestration.mode: "${value}"`);
        cfg.orchestration.mode = m;
        break;
      }
      case "orchestration.max_parallel":
        cfg.orchestration.max_parallel = asPositiveInt(value, key);
        break;
      case "orchestration.max_parallel_repos":
        cfg.orchestration.max_parallel_repos = asPositiveInt(value, key);
        break;
      case "orchestration.max_candidates":
        cfg.orchestration.max_candidates = asPositiveInt(value, key);
        break;
      case "orchestration.max_review_rounds":
        cfg.orchestration.max_review_rounds = asPositiveInt(value, key);
        break;
      case "orchestration.worker_timeout_minutes":
        cfg.orchestration.worker_timeout_minutes = asPositiveInt(value, key);
        break;
      case "orchestration.verifier_timeout_minutes":
        cfg.orchestration.verifier_timeout_minutes = asPositiveInt(value, key);
        break;
      case "policy.ledger_dir":
        if (!value) throw new Error("policy.ledger_dir must not be empty");
        cfg.policy.ledger_dir = value;
        break;
      case "policy.ignore_scripts": {
        const next = asBool(value, key);
        if (cfg.policy.ignore_scripts && !next) {
          throw new Error(
            "--set policy.ignore_scripts=false cannot loosen safety (edit config.json directly if required)",
          );
        }
        cfg.policy.ignore_scripts = next;
        break;
      }
      case "agents.roles.worker":
        cfg.agents.roles.worker = parseRoleObjectOrSpec(value, "worker");
        break;
      case "agents.roles.verifier":
        cfg.agents.roles.verifier = parseRoleObjectOrSpec(value, "verifier");
        break;
      case "monitor.keep_runs":
        cfg.monitor.keep_runs = asPositiveInt(value, key);
        break;
      case "monitor.web_port":
        cfg.monitor.web_port = asNonNegativeInt(value, key);
        break;
      case "monitor.auto_launch": {
        if (value !== "none" && value !== "web") {
          throw new Error(`Invalid monitor.auto_launch: "${value}" (expected none or web)`);
        }
        cfg.monitor.auto_launch = value;
        break;
      }
      default:
        throw new Error(`Unknown --set key: ${key}`);
    }
  }
}

export interface LoadConfigOptions {
  configPath?: string;
  runDir?: string;
  repo?: string;
  repoRoot?: string;
  overrides?: Record<string, string>;
  cliOverrides?: {
    mode?: PruneMode;
    maxParallel?: number;
    maxCandidates?: number;
    ledgerDir?: string;
    worker?: string;
    verifier?: string;
  };
  env?: NodeJS.ProcessEnv;
}

export function loadConfig(options: LoadConfigOptions = {}): PruneConfig {
  const cfg = defaultConfig();
  const env = options.env ?? process.env;

  // 1. Run-snapshotted config.json takes precedence when --run-dir is passed.
  const runSnapshotPath = options.runDir ? join(options.runDir, "config.json") : undefined;
  const runMetaPath = options.runDir ? join(options.runDir, "run.json") : undefined;
  let runOverrides: Record<string, string> | undefined;

  if (runSnapshotPath && existsSync(runSnapshotPath)) {
    applyGlobalObject(cfg, readJsonFile(runSnapshotPath));
    cfg.config_sources.push(runSnapshotPath);
    if (runMetaPath && existsSync(runMetaPath)) {
      const meta = readJsonFile(runMetaPath);
      if (meta.configOverrides && typeof meta.configOverrides === "object") {
        runOverrides = meta.configOverrides as Record<string, string>;
      }
    }
  } else {
    const globalPath = options.configPath ?? getConfigPath(env);
    if (existsSync(globalPath)) {
      applyGlobalObject(cfg, readJsonFile(globalPath));
      cfg.config_sources.push(globalPath);
    }
  }

  // 2. Per-repo entry from global config (can set ledger_dir, forbid_paths, etc.).
  if (options.repo) {
    const key = Object.keys(cfg.repos).find(
      (k) => k.toLowerCase() === options.repo!.toLowerCase(),
    );
    if (key) {
      const r = cfg.repos[key];
      if (r.ledger_dir) cfg.policy.ledger_dir = r.ledger_dir;
      if (r.forbid_paths) cfg.policy.forbid_paths = [...r.forbid_paths];
      if (r.ignore_scripts !== undefined) cfg.policy.ignore_scripts = r.ignore_scripts;
      if (r.max_candidates !== undefined) cfg.orchestration.max_candidates = r.max_candidates;
      if (r.max_review_rounds !== undefined) {
        cfg.orchestration.max_review_rounds = r.max_review_rounds;
      }
    }
  }

  // 3. Repo-local `.prune-dependencies.json` (tighten-only).
  if (options.repoRoot) {
    const localPath = join(options.repoRoot, ".prune-dependencies.json");
    if (existsSync(localPath)) {
      applyTightenOnlyRepoLocal(cfg, parseRepoOverride(readJsonFile(localPath)));
      cfg.config_sources.push(localPath);
    }
  }

  // 4. Run-recorded `--set` overrides + live `--set` overrides (tighten-only for safety).
  if (runOverrides && Object.keys(runOverrides).length > 0) {
    applySetOverrides(cfg, runOverrides);
  }
  if (options.overrides && Object.keys(options.overrides).length > 0) {
    applySetOverrides(cfg, options.overrides);
  }

  // 5. Direct CLI flag overrides.
  const cli = options.cliOverrides;
  if (cli?.mode) {
    if (!VALID_MODES.has(cli.mode)) throw new Error(`Invalid mode: "${cli.mode}"`);
    cfg.orchestration.mode = cli.mode;
  }
  if (cli?.maxParallel !== undefined) {
    cfg.orchestration.max_parallel = asPositiveInt(cli.maxParallel, "--parallel");
  }
  if (cli?.maxCandidates !== undefined) {
    cfg.orchestration.max_candidates = asPositiveInt(cli.maxCandidates, "--max-candidates");
  }
  if (cli?.ledgerDir) {
    cfg.policy.ledger_dir = cli.ledgerDir;
  }
  if (cli?.worker) {
    cfg.agents.roles.worker = parseRoleObjectOrSpec(cli.worker, "worker");
  }
  if (cli?.verifier) {
    cfg.agents.roles.verifier = parseRoleObjectOrSpec(cli.verifier, "verifier");
  }

  return cfg;
}

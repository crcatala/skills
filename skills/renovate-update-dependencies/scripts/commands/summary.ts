/**
 * `cli.ts config summary`: one screen describing what a run would do with the
 * current settings (mode and where it came from, scope, agents, verifier
 * isolation, PR comments). The skill shows it when invoked without arguments,
 * before asking how to proceed. It changes nothing and only reads from GitHub
 * (the open Renovate PR count).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { getConfigPath, loadConfig, overriddenRepoKeys } from "../lib/config.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
import {
  defaultPrSources,
  queryAuthorsForSources,
  type PrSource,
} from "../lib/sources/index.ts";
import type { AgentRoleConfig, CommandRunner, ExecutionMode, ResolvedRepoConfig } from "../lib/types.ts";

export interface SummaryScopeInput {
  repos: string[];
  owner?: string;
  all?: boolean;
  /** Repo detected from the current directory, if any. */
  detectedRepo?: string;
}

export interface RunSummary {
  mode: ExecutionMode;
  modeSource: string;
  scope: { kind: "repos" | "owner" | "none"; label: string; repos: string[]; owner?: string };
  openRenovatePrs: Record<string, number | null>;
  agents: Record<"worker" | "verifier" | "triage", string>;
  verifierIsolation: string;
  comments: string;
  merge: string;
  configPath: string;
  configFound: boolean;
  /** `--set` overrides as `key=value`, for this run only. */
  runOverrides: string[];
  /** Repos whose own config entry a `--set` replaces, with the keys. */
  overriddenRepoSettings: Record<string, string[]>;
}

function tilde(path: string): string {
  const home = homedir();
  return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function describeRole(role: AgentRoleConfig | undefined): string {
  if (!role || role.harness === "native") return "native (this agent)";
  return [role.harness, role.model ?? "harness default model", role.effort].filter(Boolean).join(" / ");
}

function describeWorker(cfg: ResolvedRepoConfig): string {
  const n = cfg.orchestration.max_parallel_repos;
  const role = cfg.agents.roles.worker;
  if (role && role.harness !== "native") {
    return `${describeRole(role)}; up to ${n} repo${n === 1 ? "" : "s"} at a time, one PR per repo`;
  }
  return cfg.orchestration.worker_dispatch === "inline"
    ? "native, inline: this agent does the work itself, one repo at a time"
    : `native subagents: one per PR, up to ${n} at a time (one per repo)`;
}

/** `{github:{post_comments:"all"}}` → `["github.post_comments=all"]`. */
export function flattenOverrides(obj: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? flattenOverrides(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}=${typeof v === "string" ? v : JSON.stringify(v)}`],
  );
}

function describeIsolation(cfg: ResolvedRepoConfig): string {
  const harness = cfg.agents.roles.verifier?.harness ?? "native";
  const required = cfg.policy.verifier_sandbox === "required";
  // plan-only records preflight problems but still runs (and never runs the Verifier).
  const blocked =
    cfg.orchestration.mode === "plan-only" ? "preflight reports it, but plan-only runs no Verifier" : "preflight will fail";
  if (harness === "native") {
    return required
      ? `native verifier cannot be sandboxed; policy.verifier_sandbox is "required", so ${blocked}`
      : "runs as a subagent of this agent, under its permissions";
  }
  if (harness === "codex") {
    return required
      ? `Codex OS sandbox required (if it cannot start, ${blocked})`
      : "Codex OS sandbox where it can start, otherwise guarded (no write credentials, tamper check)";
  }
  return required
    ? `${harness} has no OS sandbox; policy.verifier_sandbox is "required", so ${blocked}`
    : "guarded: no GitHub write credentials, tamper check on code and proof";
}

function modeSource(cliMode: ExecutionMode | undefined, configPath: string): string {
  if (cliMode) return "from this invocation";
  try {
    if (existsSync(configPath)) {
      const raw = JSON.parse(readFileSync(configPath, "utf8")) as { orchestration?: { mode?: unknown } };
      if (raw.orchestration?.mode !== undefined) return "from your config";
    }
  } catch {
    // An invalid file fails loadConfig first.
  }
  return "built-in default";
}

async function countOpenSourcePrs(
  repo: string,
  runner: CommandRunner,
  sources: readonly PrSource[],
): Promise<number | null> {
  const authors = queryAuthorsForSources(sources);
  if (authors.length === 0) return 0;
  if (authors.length === 1) {
    const res = await runner("gh", [
      "pr", "list", "--repo", repo, "--author", authors[0], "--state", "open", "--limit", "500", "--json", "number", "--jq", "length",
    ]);
    const n = Number.parseInt(res.stdout.trim(), 10);
    return res.exitCode === 0 && Number.isFinite(n) ? n : null;
  }
  const seen = new Set<number>();
  for (const author of authors) {
    const res = await runner("gh", [
      "pr", "list", "--repo", repo, "--author", author, "--state", "open", "--limit", "500", "--json", "number",
    ]);
    if (res.exitCode !== 0) return null;
    try {
      const items = JSON.parse(res.stdout) as Array<{ number?: number }>;
      for (const item of items) {
        if (typeof item.number === "number") seen.add(item.number);
      }
    } catch {
      return null;
    }
  }
  return seen.size;
}

export async function buildRunSummary(options: {
  scope: SummaryScopeInput;
  mode?: ExecutionMode;
  configPath?: string;
  /** `--set` overrides (nested), as init-run would apply them. */
  overrides?: Record<string, unknown>;
  /** The checkout's repo-local config root for a target repo (only the cwd's own repo has one). */
  repoRootFor?: (repo: string) => string | undefined;
  sources?: readonly PrSource[];
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
}): Promise<RunSummary> {
  const runner = options.runner ?? defaultCommandRunner;
  const sources = options.sources ?? defaultPrSources();
  const configPath = options.configPath ?? getConfigPath(options.env);
  const { scope } = options;
  const explicitRepos = scope.repos.filter(Boolean);
  const singleRepo = explicitRepos.length === 1 ? explicitRepos[0] : !scope.owner && !scope.all && explicitRepos.length === 0 ? scope.detectedRepo : undefined;
  // Each target repo resolves its own settings, as a run would: global
  // config, its repos.<owner/repo> override, and the checkout's repo-local
  // file when the target is the current checkout.
  const cfgFor = (repo: string | undefined) =>
    loadConfig({
      configPath: options.configPath,
      overrides: options.overrides,
      env: options.env,
      repo,
      repoRoot: repo ? options.repoRootFor?.(repo) : undefined,
      cliOverrides: options.mode ? { mode: options.mode } : undefined,
    });
  const cfg = cfgFor(singleRepo);

  let kind: RunSummary["scope"]["kind"];
  let label: string;
  let repos: string[] = [];
  let owner: string | undefined;
  if (explicitRepos.length > 0) {
    kind = "repos";
    repos = explicitRepos;
    label = repos.join(", ");
  } else if (scope.owner || scope.all) {
    owner = scope.owner ?? (cfg.scope.default_owner || undefined);
    kind = owner ? "owner" : "none";
    const filters = [
      cfg.scope.include_repos.length ? `only ${cfg.scope.include_repos.join(", ")}` : "",
      cfg.scope.exclude_repos.length ? `excluding ${cfg.scope.exclude_repos.join(", ")}` : "",
    ].filter(Boolean);
    label = owner
      ? `every repo of ${owner} with open Renovate PRs${filters.length ? ` (${filters.join("; ")})` : ""}`
      : "none: --all needs scope.default_owner in your config";
  } else if (scope.detectedRepo) {
    kind = "repos";
    repos = [scope.detectedRepo];
    label = `${scope.detectedRepo} (current repo)`;
  } else {
    kind = "none";
    label = "none: not inside a GitHub repo. Pass --repo, --repos, --owner or --all.";
  }

  const openRenovatePrs: Record<string, number | null> = {};
  for (const repo of repos.slice(0, 5)) openRenovatePrs[repo] = await countOpenSourcePrs(repo, runner, sources);

  const describeComments = (c: ResolvedRepoConfig) =>
    c.github.post_comments === "never"
      ? "never"
      : `${c.github.post_comments}, ${c.github.attach_screenshots ? "screenshots attached" : "no screenshots"}`;
  const describeMerge = (c: ResolvedRepoConfig) =>
    `${c.policy.merge_strategy}; agent never edits ${c.policy.forbid_paths.join(", ")}`;
  // Settings that are often per repo: one line when every target agrees.
  const perRepo = (describe: (c: ResolvedRepoConfig) => string): string => {
    if (repos.length <= 1) return describe(cfg);
    const shown = repos.slice(0, 5).map((repo) => [repo, describe(cfgFor(repo))] as const);
    const distinct = new Set(shown.map(([, d]) => d));
    return distinct.size === 1 ? shown[0][1] : shown.map(([repo, d]) => `${repo}: ${d}`).join("; ");
  };
  const ownerNote = kind === "owner" ? " by default; per-repo settings may differ" : "";
  const commentSetting = `${perRepo(describeComments)}${ownerNote}`;
  const writesGitHub = cfg.orchestration.mode === "pr-only" || cfg.orchestration.mode === "autonomous";
  const comments = writesGitHub
    ? commentSetting
    : `none: ${cfg.orchestration.mode} never posts (post_comments: ${commentSetting})`;
  return {
    mode: cfg.orchestration.mode,
    modeSource: modeSource(options.mode, configPath),
    scope: { kind, label, repos, ...(owner ? { owner } : {}) },
    openRenovatePrs,
    agents: {
      worker: describeWorker(cfg),
      verifier: describeRole(cfg.agents.roles.verifier),
      triage: describeRole(cfg.agents.roles.triage),
    },
    verifierIsolation: describeIsolation(cfg),
    comments,
    merge: `${perRepo(describeMerge)}${ownerNote}`,
    configPath: tilde(configPath),
    configFound: existsSync(configPath),
    runOverrides: flattenOverrides(options.overrides ?? {}),
    overriddenRepoSettings: Object.fromEntries(
      repos
        .map((repo) => [repo, overriddenRepoKeys(cfg.repos[repo], options.overrides ?? {})] as const)
        .filter(([, keys]) => keys.length > 0),
    ),
  };
}

const MODE_EFFECT: Record<ExecutionMode, string> = {
  "plan-only": "research and verdicts only; no edits, tests or GitHub writes",
  "dry-run": "full local review (fixes, tests, proof, verifier); no GitHub writes",
  "pr-only": "pushes verified fixes, waits for CI, stops at ready-for-human-merge",
  autonomous: "merges once every check passes",
};

export function formatRunSummary(s: RunSummary): string {
  const counts = Object.entries(s.openRenovatePrs)
    .map(([repo, n]) => `${repo}: ${n === null ? "unknown" : n} open Renovate PR${n === 1 ? "" : "s"}`)
    .join("; ");
  return [
    "What a run would do with these settings",
    `  Mode:      ${s.mode} (${s.modeSource}): ${MODE_EFFECT[s.mode]}`,
    `  Scope:     ${s.scope.label}`,
    ...(counts ? [`             ${counts}`] : []),
    `  Worker:    ${s.agents.worker}`,
    `  Verifier:  ${s.agents.verifier}; ${s.verifierIsolation}`,
    `  Triage:    ${s.agents.triage}`,
    `  Comments:  ${s.comments}`,
    `  Merge:     ${s.merge}`,
    `  Config:    ${s.configPath}${s.configFound ? "" : " (not found; built-in defaults)"}`,
    ...(s.runOverrides.length > 0
      ? [`  This run:  ${s.runOverrides.join(", ")} (--set; config file unchanged)`]
      : []),
    ...Object.entries(s.overriddenRepoSettings).map(
      ([repo, keys]) => `             replaces ${repo}'s own setting for ${keys.join(", ")} in your config`,
    ),
  ].join("\n");
}

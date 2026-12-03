/**
 * `cli.ts config summary`: one screen describing what a run would do with the
 * current settings (mode and where it came from, scope, agents, verifier
 * isolation, PR comments). The skill shows it when invoked without arguments,
 * before asking how to proceed. It changes nothing and only reads from GitHub
 * (the open Renovate PR count).
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { getConfigPath, loadConfig } from "../lib/config.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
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
}

function tilde(path: string): string {
  const home = homedir();
  return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function describeRole(role: AgentRoleConfig | undefined): string {
  if (!role || role.harness === "native") return "native (this agent)";
  return [role.harness, role.model ?? "harness default model", role.effort].filter(Boolean).join(" / ");
}

function describeIsolation(cfg: ResolvedRepoConfig): string {
  const harness = cfg.agents.roles.verifier?.harness ?? "native";
  const required = cfg.policy.verifier_sandbox === "required";
  if (harness === "native") {
    return required
      ? "native verifier cannot be sandboxed; policy.verifier_sandbox is \"required\", so preflight will fail"
      : "runs as a subagent of this agent, under its permissions";
  }
  if (harness === "codex") {
    return required
      ? "Codex OS sandbox required (preflight fails if it cannot start)"
      : "Codex OS sandbox where it can start, otherwise guarded (no write credentials, tamper check)";
  }
  return required
    ? `${harness} has no OS sandbox; policy.verifier_sandbox is "required", so preflight will fail`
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

async function countOpenRenovatePrs(repo: string, runner: CommandRunner): Promise<number | null> {
  const res = await runner("gh", [
    "pr", "list", "--repo", repo, "--author", "app/renovate", "--state", "open", "--json", "number", "--jq", "length",
  ]);
  const n = Number.parseInt(res.stdout.trim(), 10);
  return res.exitCode === 0 && Number.isFinite(n) ? n : null;
}

export async function buildRunSummary(options: {
  scope: SummaryScopeInput;
  mode?: ExecutionMode;
  configPath?: string;
  repoRoot?: string;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
}): Promise<RunSummary> {
  const runner = options.runner ?? defaultCommandRunner;
  const configPath = options.configPath ?? getConfigPath(options.env);
  const { scope } = options;
  const explicitRepos = scope.repos.filter(Boolean);
  const singleRepo = explicitRepos.length === 1 ? explicitRepos[0] : !scope.owner && !scope.all && explicitRepos.length === 0 ? scope.detectedRepo : undefined;
  const cfg = loadConfig({
    configPath: options.configPath,
    env: options.env,
    repo: singleRepo,
    repoRoot: options.repoRoot,
    cliOverrides: options.mode ? { mode: options.mode } : undefined,
  });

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
    label = owner
      ? `every repo of ${owner} with open Renovate PRs${cfg.scope.exclude_repos.length ? ` (excluding ${cfg.scope.exclude_repos.join(", ")})` : ""}`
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
  for (const repo of repos.slice(0, 5)) openRenovatePrs[repo] = await countOpenRenovatePrs(repo, runner);

  const describeComments = (c: ResolvedRepoConfig) =>
    c.github.post_comments === "never"
      ? "none (github.post_comments: never)"
      : `${c.github.post_comments}, ${c.github.attach_screenshots ? "screenshots attached" : "no screenshots"}`;
  let comments = describeComments(cfg);
  if (repos.length > 1) {
    // Comment settings are often per repo.
    comments = repos
      .slice(0, 5)
      .map((repo) => `${repo}: ${describeComments(loadConfig({ configPath: options.configPath, env: options.env, repo }))}`)
      .join("; ");
  } else if (kind === "owner") {
    comments = `${comments} by default; per-repo settings may differ`;
  }
  return {
    mode: cfg.orchestration.mode,
    modeSource: modeSource(options.mode, configPath),
    scope: { kind, label, repos, ...(owner ? { owner } : {}) },
    openRenovatePrs,
    agents: {
      worker: describeRole(cfg.agents.roles.worker),
      verifier: describeRole(cfg.agents.roles.verifier),
      triage: describeRole(cfg.agents.roles.triage),
    },
    verifierIsolation: describeIsolation(cfg),
    comments,
    merge: `${cfg.policy.merge_strategy}; agent never edits ${cfg.policy.forbid_paths.join(", ")}`,
    configPath: tilde(configPath),
    configFound: existsSync(configPath),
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
  ].join("\n");
}

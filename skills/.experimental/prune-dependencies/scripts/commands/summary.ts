import { loadConfig } from "../lib/config.ts";
import { formatAgentLabel } from "../lib/harnesses.ts";
import { detectHostAgent } from "../lib/host.ts";
import type { PruneMode } from "../lib/types.ts";

export interface RunSummary {
  mode: PruneMode;
  modeEffect: string;
  scopeKind: "current-repo" | "repos" | "owner" | "all" | "here" | "none";
  scopeLabel: string;
  repos: string[];
  owner?: string;
  excludeRepos: string[];
  worker: string;
  verifier: string;
  maxParallel: number;
  maxParallelRepos: number;
  maxCandidates: number;
  ledgerDir: string;
  forbidPaths: string[];
  ignoreScripts: boolean;
  configSources: string[];
}

export function modeEffectDescription(mode: PruneMode): string {
  switch (mode) {
    case "audit-only":
      return "Read-only Phase A audit and ranked report. No edits, branches, or GitHub writes.";
    case "dry-run":
      return "Full local Phase A + Phase B (proof + Blind Verifier) in ephemeral worktrees. Blocks all GitHub pushes/PRs.";
    case "draft-pr":
      return "Full Phase A + Phase B through pushing verified branches and opening draft PRs. Never merges.";
  }
}

export function buildRunSummary(options: {
  scope: {
    repos: string[];
    owner?: string;
    all?: boolean;
    here?: boolean;
    detectedRepo?: string;
  };
  mode?: PruneMode;
  worker?: string;
  verifier?: string;
  configPath?: string;
  overrides?: Record<string, string>;
  repoRootFor?: (repo: string | undefined) => string | undefined;
  env?: NodeJS.ProcessEnv;
}): RunSummary {
  const targetRepo =
    options.scope.repos.length === 1
      ? options.scope.repos[0]
      : options.scope.repos.length === 0 && !options.scope.owner && !options.scope.all
        ? options.scope.detectedRepo
        : undefined;

  const cfg = loadConfig({
    configPath: options.configPath,
    overrides: options.overrides,
    repo: targetRepo,
    repoRoot: options.repoRootFor ? options.repoRootFor(targetRepo) : undefined,
    cliOverrides: {
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.worker ? { worker: options.worker } : {}),
      ...(options.verifier ? { verifier: options.verifier } : {}),
    },
    env: options.env,
  });

  let scopeKind: RunSummary["scopeKind"] = "none";
  let scopeLabel = "none (pass --repo, --owner, --all, or run inside a git repo)";
  let repos: string[] = [];
  let owner: string | undefined;

  if (options.scope.here) {
    scopeKind = "here";
    scopeLabel = options.scope.detectedRepo
      ? `${options.scope.detectedRepo} (current checkout, --here)`
      : "current local checkout (--here)";
    if (options.scope.detectedRepo) repos = [options.scope.detectedRepo];
  } else if (options.scope.repos.length > 0) {
    scopeKind = "repos";
    repos = [...options.scope.repos];
    scopeLabel = repos.join(", ");
  } else if (options.scope.owner) {
    scopeKind = "owner";
    owner = options.scope.owner;
    scopeLabel = `all repos of ${owner}`;
  } else if (options.scope.all) {
    owner = cfg.scope.default_owner;
    if (owner) {
      scopeKind = "all";
      scopeLabel = `all repos of ${owner} (from scope.default_owner)`;
    }
  } else if (options.scope.detectedRepo) {
    scopeKind = "current-repo";
    repos = [options.scope.detectedRepo];
    scopeLabel = `${options.scope.detectedRepo} (current repo)`;
  }

  const host = detectHostAgent({ env: options.env });
  const workerRole = cfg.agents.roles.worker;
  const verifierRole = cfg.agents.roles.verifier;
  const worker = formatAgentLabel({
    ...workerRole,
    ...(workerRole.harness === "native" || workerRole.harness === "self" ? { host } : {}),
  });
  const verifier = formatAgentLabel({
    ...verifierRole,
    ...(verifierRole.harness === "native" ? { host } : {}),
  });

  return {
    mode: cfg.orchestration.mode,
    modeEffect: modeEffectDescription(cfg.orchestration.mode),
    scopeKind,
    scopeLabel,
    repos,
    ...(owner ? { owner } : {}),
    excludeRepos: cfg.scope.exclude_repos,
    worker,
    verifier,
    maxParallel: cfg.orchestration.max_parallel,
    maxParallelRepos: cfg.orchestration.max_parallel_repos,
    maxCandidates: cfg.orchestration.max_candidates,
    ledgerDir: cfg.policy.ledger_dir,
    forbidPaths: cfg.policy.forbid_paths,
    ignoreScripts: cfg.policy.ignore_scripts,
    configSources: cfg.config_sources,
  };
}

export function formatRunSummary(s: RunSummary): string {
  const lines = [
    `Mode:        ${s.mode} — ${s.modeEffect}`,
    `Scope:       ${s.scopeLabel}`,
    ...(s.excludeRepos.length > 0 ? [`Excluded:    ${s.excludeRepos.join(", ")}`] : []),
    `Agents:      worker=${s.worker} | verifier=${s.verifier}`,
    `Limits:      parallel=${s.maxParallel} candidates, ${s.maxParallelRepos} repos | research cap=${s.maxCandidates}/repo`,
    `Policy:      ledger=${s.ledgerDir} | ignore_scripts=${s.ignoreScripts} | forbid=${s.forbidPaths.join(", ") || "(none)"}`,
    `Config:      ${s.configSources.length > 0 ? s.configSources.join(", ") : "(defaults)"}`,
  ];
  return lines.join("\n");
}

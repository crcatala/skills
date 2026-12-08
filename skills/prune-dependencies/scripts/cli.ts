#!/usr/bin/env node
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  getBoolFlag,
  getListFlag,
  getMultiFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "./lib/args.ts";
import {
  getConfigPath,
  getStateRoot,
  loadConfig,
  parseConfigOverrides,
  readJsonFile,
  settableConfigKeys,
} from "./lib/config.ts";
import { detectRepoFromCwd, repoRootForTarget } from "./lib/git.ts";
import { detectHostAgent } from "./lib/host.ts";
import { launchDetachedWebMonitor } from "./lib/monitor/web.ts";
import { preflightRunAgents } from "./lib/preflight.ts";
import { formatSkillBuild, tryComputeSkillBuild } from "./lib/skill-build.ts";
import { initRun, loadAuditCandidates, upsertCandidateState, upsertRepoState } from "./lib/state.ts";
import type { PruneMode } from "./lib/types.ts";
import { cliDiscover } from "./commands/discover.ts";
import { cliEmit } from "./commands/emit.ts";
import { cliFinalize } from "./commands/finalize.ts";
import { cliMonitor } from "./commands/monitor.ts";
import { cliPreviousAudit } from "./commands/previous-audit.ts";
import { cliReport } from "./commands/report.ts";
import { cliSpawn } from "./commands/spawn.ts";
import { buildRunSummary, formatRunSummary } from "./commands/summary.ts";
import { cliWorkspace } from "./commands/workspace.ts";

const CLI_SCRIPT_PATH = fileURLToPath(import.meta.url);

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:@=-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

function printRootHelp(): void {
  console.log(
    [
      "prune-dependencies helper CLI (Node 22.18+ native TypeScript)",
      "",
      "Usage: node scripts/cli.ts <command> [options]",
      "",
      "Commands:",
      "  config      Inspect or validate effective configuration; `config summary` previews a run",
      "  init-run    Initialize an XDG run directory, snapshot config, preflight external agents",
      "  discover    Resolve single repo or owner fleet, check leases, list existing prune-deps/* PRs",
      "  workspace   Manage bare-mirror cache, audit/worker/verifier worktrees, diff-scope, push gate, cleanup",
      "  spawn       Preflight (`--check [--probe]`) or run worker/verifier with guarded isolation",
      "  emit        Update per-repo/per-candidate state.json, events.ndjson, and native verifier verdicts",
      "  report      Render inverted-pyramid report.md and self-contained offline report.html (optional --finalize)",
      "  monitor     Watch a live run or browse past runs in ANSI TUI or localhost SSE web dashboard (--web, --demo)",
      "  finalize    Release per-repo leases, sweep leftover worktree processes, mark run finished",
      "  previous-audit",
      "              Print a repo's latest earlier audit (verdicts, kept deps, same commit?) as JSON",
      "  version     Print this copy's build id (content hash) to detect stale installs",
      "",
      "Note: Lockfile weights use the bundled stdlib Python helper: `python3 -I scripts/lockweight.py ...`",
      "Run `node scripts/cli.ts <command> --help` for command-specific options.",
    ].join("\n"),
  );
}

async function cliConfig(argv: string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv, {
    booleanFlags: ["help", "all", "here", "json", "audit-only", "dry-run"],
    multiFlags: ["repos", "set"],
    valueFlags: ["repo", "owner", "mode", "worker", "verifier", "config"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts config [show|path|validate] [--repo <o/r>] [--config <path>] [--set <key=value> ...]",
        "       cli.ts config summary [--repo <o/r> | --repos <a,b> | --owner <owner> | --all | --here]",
        "                             [--mode <audit-only|dry-run|draft-pr> | --audit-only | --dry-run]",
        "                             [--worker <spec>] [--verifier <spec>] [--set <key=value> ...] [--json]",
        "       cli.ts config keys",
      ].join("\n"),
    );
    return;
  }
  const sub = positionals[0] ?? "show";
  if (sub === "keys") {
    console.log(settableConfigKeys().join("\n"));
    return;
  }
  const overrides = parseConfigOverrides(getMultiFlag(flags, "set"));
  if (sub === "path") {
    console.log(getStringFlag(flags, "config") ?? getConfigPath());
    return;
  }
  const detected = await detectRepoFromCwd(process.cwd());
  if (sub === "summary") {
    const repoSingle = getStringFlag(flags, "repo");
    const repos = Array.from(
      new Set([...(repoSingle ? [repoSingle] : []), ...getListFlag(flags, "repos")]),
    );
    const mode = getBoolFlag(flags, "audit-only")
      ? "audit-only"
      : getBoolFlag(flags, "dry-run")
        ? "dry-run"
        : (getStringFlag(flags, "mode") as PruneMode | undefined);
    const summary = buildRunSummary({
      scope: {
        repos,
        owner: getStringFlag(flags, "owner"),
        all: getBoolFlag(flags, "all") ?? false,
        here: getBoolFlag(flags, "here") ?? false,
        detectedRepo: detected?.repo,
      },
      mode,
      worker: getStringFlag(flags, "worker"),
      verifier: getStringFlag(flags, "verifier"),
      configPath: getStringFlag(flags, "config"),
      overrides,
      repoRootFor: (repo) => repoRootForTarget(detected, repo),
    });
    console.log(
      getBoolFlag(flags, "json") ? JSON.stringify(summary, null, 2) : formatRunSummary(summary),
    );
    return;
  }

  const repo = getStringFlag(flags, "repo") ?? detected?.repo;
  const resolved = loadConfig({
    configPath: getStringFlag(flags, "config"),
    overrides,
    repo,
    repoRoot: repoRootForTarget(detected, repo),
  });
  if (sub === "validate") {
    console.log(JSON.stringify({ valid: true, sources: resolved.config_sources }, null, 2));
    return;
  }
  console.log(JSON.stringify(resolved, null, 2));
}

async function cliInitRun(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: [
      "audit-only",
      "dry-run",
      "all",
      "here",
      "auto-launch",
      "skip-preflight",
      "fresh-preflight",
      "help",
    ],
    multiFlags: ["repos", "set"],
    valueFlags: [
      "repo",
      "owner",
      "mode",
      "from-audit",
      "worker",
      "verifier",
      "parallel",
      "max-candidates",
      "ledger-dir",
      "config",
      "state-root",
      "host-model",
      "host-effort",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts init-run [--audit-only | --dry-run | --mode <audit-only|dry-run|draft-pr>]",
        "                       [--repo <o/r> | --repos <a,b> | --owner <owner> | --all | --here]",
        "                       [--from-audit <auditRunId>] [--worker <spec>] [--verifier <spec>]",
        "                       [--parallel N] [--max-candidates N] [--ledger-dir PATH]",
        "                       [--set <key=value> ...] [--config <path>] [--state-root <path>] [--no-auto-launch]",
        "                       [--skip-preflight | --fresh-preflight] [--host-model <id>] [--host-effort <lvl>]",
      ].join("\n"),
    );
    return;
  }

  const detected = await detectRepoFromCwd(process.cwd());
  const modeFlag: PruneMode | undefined = getBoolFlag(flags, "audit-only")
    ? "audit-only"
    : getBoolFlag(flags, "dry-run")
      ? "dry-run"
      : (getStringFlag(flags, "mode") as PruneMode | undefined);

  const configPath = getStringFlag(flags, "config");
  const configOverrides = parseConfigOverrides(getMultiFlag(flags, "set"));
  const workerFlag = getStringFlag(flags, "worker");
  const verifierFlag = getStringFlag(flags, "verifier");
  const parallelFlag = getNumberFlag(flags, "parallel");
  const maxCandidatesFlag = getNumberFlag(flags, "max-candidates");
  const ledgerDirFlag = getStringFlag(flags, "ledger-dir");
  if (workerFlag) configOverrides["agents.roles.worker"] = workerFlag;
  if (verifierFlag) configOverrides["agents.roles.verifier"] = verifierFlag;
  if (parallelFlag !== undefined) configOverrides["orchestration.max_parallel"] = String(parallelFlag);
  if (maxCandidatesFlag !== undefined) {
    configOverrides["orchestration.max_candidates"] = String(maxCandidatesFlag);
  }
  if (ledgerDirFlag) configOverrides["policy.ledger_dir"] = ledgerDirFlag;

  const cfg = loadConfig({
    configPath,
    overrides: configOverrides,
    repo: getStringFlag(flags, "repo") ?? detected?.repo,
    repoRoot: detected?.repoRoot,
    cliOverrides: modeFlag ? { mode: modeFlag } : undefined,
  });

  const globalPath = configPath ?? getConfigPath();
  const configSnapshot = existsSync(globalPath) ? readJsonFile(globalPath) : {};

  const explicitStateRoot = getStringFlag(flags, "state-root");
  const stateRoot = explicitStateRoot ?? getStateRoot();
  const fromAuditRunId = getStringFlag(flags, "from-audit");
  let auditCandidates: ReturnType<typeof loadAuditCandidates>["candidates"] | undefined;
  let auditRepoStates: ReturnType<typeof loadAuditCandidates>["repoStates"] | undefined;
  let excludedFromAudit: string[] = [];
  let unfinishedInAudit: string[] = [];
  if (fromAuditRunId) {
    const loaded = loadAuditCandidates(stateRoot, fromAuditRunId);
    unfinishedInAudit = loaded.unfinishedRepos;
    const excludeSet = new Set(cfg.scope.exclude_repos.map((r) => r.toLowerCase()));
    const excludedRepos = new Set<string>();
    auditCandidates = loaded.candidates.filter((entry) => {
      if (excludeSet.has(entry.repo.toLowerCase())) {
        excludedRepos.add(entry.repo);
        return false;
      }
      return true;
    });
    auditRepoStates = loaded.repoStates.filter((rs) => {
      if (excludeSet.has(rs.repo.toLowerCase())) {
        excludedRepos.add(rs.repo);
        return false;
      }
      return true;
    });
    excludedFromAudit = Array.from(excludedRepos).sort();
  }

  const explicitOwner = getStringFlag(flags, "owner");
  const effectiveOwner =
    explicitOwner ?? (getBoolFlag(flags, "all") ? cfg.scope.default_owner : undefined);
  if (getBoolFlag(flags, "all") && !effectiveOwner) {
    throw new UsageError("--all requires scope.default_owner in config or an explicit --owner");
  }

  const repoSingle = getStringFlag(flags, "repo");
  const repos = Array.from(
    new Set([
      ...(repoSingle ? [repoSingle] : []),
      ...getListFlag(flags, "repos"),
      ...(auditCandidates ? auditCandidates.map((c) => c.repo) : []),
    ]),
  );
  const effectiveRepos =
    repos.length > 0 ? repos : effectiveOwner ? [] : detected ? [detected.repo] : [];

  const auditOnly = cfg.orchestration.mode === "audit-only";
  const skipLive = getBoolFlag(flags, "skip-preflight") === true;
  const freshLive = getBoolFlag(flags, "fresh-preflight") === true;
  if (skipLive && freshLive) {
    throw new UsageError("--skip-preflight and --fresh-preflight are mutually exclusive");
  }

  const preflight = await preflightRunAgents({
    agents: cfg.agents,
    live: auditOnly || skipLive ? "never" : freshLive ? "always" : "cached",
    enforce: !auditOnly,
    host: detectHostAgent({
      declared: {
        model: getStringFlag(flags, "host-model"),
        effort: getStringFlag(flags, "host-effort"),
      },
    }),
  });

  if (!preflight.ok) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          error:
            "Agent preflight failed; no run was created. Fix the agent settings below (or CLI sign-in) and retry.",
          preflight: preflight.results,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
    return;
  }

  const { runDir, meta } = initRun({
    stateRoot,
    mode: cfg.orchestration.mode,
    repos: effectiveRepos,
    owner: effectiveOwner,
    here: getBoolFlag(flags, "here") === true,
    fromAuditRunId,
    configSources: cfg.config_sources,
    keepRuns: cfg.monitor.keep_runs,
    agents: preflight.agents,
    configSnapshot,
    configOverrides,
    skill: tryComputeSkillBuild(),
  });

  if (auditRepoStates && auditRepoStates.length > 0) {
    for (const rs of auditRepoStates) {
      upsertRepoState(runDir, rs.repo, rs);
      for (const item of rs.shortlist ?? []) {
        if (!item?.slug && !item?.packageName) continue;
        try {
          upsertCandidateState(runDir, rs.repo, item.slug || item.packageName, {
            packageName: item.packageName,
            ecosystem: item.ecosystem,
            verdict: item.verdict,
            phase: "shortlisted",
            reason: item.reason,
          });
        } catch {
          // Skip invalid slug from legacy audit state.
        }
      }
    }
  }

  const stateRootArg = explicitStateRoot
    ? ` --state-root ${shellQuote(explicitStateRoot)}`
    : "";
  const tuiCommand = `node ${shellQuote(CLI_SCRIPT_PATH)} monitor --run ${shellQuote(meta.runId)}${stateRootArg}`;
  const webCommand = `node ${shellQuote(CLI_SCRIPT_PATH)} monitor --web --run ${shellQuote(meta.runId)}${stateRootArg}`;
  const stopCommand = `node ${shellQuote(CLI_SCRIPT_PATH)} monitor --stop${stateRootArg}`;

  const monitorInfo: {
    autoLaunch: string;
    tuiCommand: string;
    webCommand: string;
    stopCommand?: string;
    launched?: {
      url: string;
      baseUrl: string;
      port: number;
      pid: number;
      readyFile: string;
      reused?: boolean;
    };
    launchError?: string;
  } = {
    autoLaunch: cfg.monitor.auto_launch,
    tuiCommand,
    webCommand,
  };

  if (cfg.monitor.auto_launch === "web" && getBoolFlag(flags, "auto-launch") !== false) {
    const launchRes = await launchDetachedWebMonitor({
      runId: meta.runId,
      runDir,
      stateRoot,
      port: cfg.monitor.web_port,
      configPath,
    });
    if (launchRes.launched) {
      monitorInfo.launched = launchRes.launched;
      monitorInfo.stopCommand = stopCommand;
    }
    if (launchRes.launchError) monitorInfo.launchError = launchRes.launchError;
  }

  const showUser = [
    `Run ${meta.runId} (${meta.mode}) started. Results: ${runDir}`,
    ...(meta.skill ? [`Skill ${formatSkillBuild(meta.skill)}`] : []),
    ...(fromAuditRunId
      ? [
          `Loaded ${auditCandidates?.length ?? 0} shortlisted candidate(s) from audit ${fromAuditRunId}` +
            (excludedFromAudit.length > 0
              ? ` (excluded by current config: ${excludedFromAudit.join(", ")})`
              : "") +
            (unfinishedInAudit.length > 0
              ? `. Not loaded, audit unfinished: ${unfinishedInAudit.join(", ")}`
              : ""),
        ]
      : []),
    ...(monitorInfo.launched
      ? [
          `Monitor (Web): ${monitorInfo.launched.url} (stop: ${stopCommand})`,
          `Monitor (TUI): ${tuiCommand}`,
        ]
      : [
          `Monitor (TUI): ${tuiCommand}`,
          `Monitor (Web): ${webCommand}`,
        ]),
    ...(monitorInfo.launchError ? [`Monitor auto-launch warning: ${monitorInfo.launchError}`] : []),
  ].join("\n");

  console.log(
    JSON.stringify(
      {
        runId: meta.runId,
        runDir,
        showUser,
        monitor: monitorInfo,
        ...(auditCandidates ? { auditCandidates } : {}),
        ...(excludedFromAudit.length > 0 ? { excludedFromAudit } : {}),
        ...(unfinishedInAudit.length > 0 ? { unfinishedInAudit } : {}),
        meta,
      },
      null,
      2,
    ),
  );
}

function cliVersion(argv: string[]): void {
  const { flags } = parseArgs(argv, { booleanFlags: ["help", "json"] });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts version [--json]",
        "",
        "Prints the build id: a content hash of SKILL.md, references/, and scripts/ in this copy.",
      ].join("\n"),
    );
    return;
  }
  const build = tryComputeSkillBuild();
  if (!build) {
    console.error("error: could not compute skill build id");
    process.exitCode = 1;
    return;
  }
  if (getBoolFlag(flags, "json")) {
    console.log(JSON.stringify(build, null, 2));
  } else {
    console.log(`prune-dependencies ${formatSkillBuild(build)} · ${build.files} files`);
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    printRootHelp();
    return;
  }

  switch (command) {
    case "config":
      await cliConfig(rest);
      return;
    case "init-run":
      await cliInitRun(rest);
      return;
    case "discover":
      await cliDiscover(rest);
      return;
    case "workspace":
      await cliWorkspace(rest);
      return;
    case "spawn":
      await cliSpawn(rest);
      return;
    case "emit":
      await cliEmit(rest);
      return;
    case "report":
      await cliReport(rest);
      return;
    case "monitor":
      await cliMonitor(rest);
      return;
    case "finalize":
      await cliFinalize(rest);
      return;
    case "previous-audit":
      await cliPreviousAudit(rest);
      return;
    case "version":
      cliVersion(rest);
      return;
    default:
      console.error(`Unknown command: ${command}`);
      printRootHelp();
      process.exitCode = 2;
  }
}

main().catch((err: unknown) => {
  console.error(`error: ${(err as Error).message}`);
  process.exitCode = err instanceof UsageError ? 2 : 1;
});

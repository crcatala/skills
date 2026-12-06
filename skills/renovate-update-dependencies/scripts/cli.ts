#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getBoolFlag,
  getListFlag,
  getMultiFlag,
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
import { initRun } from "./lib/state.ts";
import { cliCiWait } from "./commands/ci-wait.ts";
import { cliComment } from "./commands/comment.ts";
import { cliDiscover } from "./commands/discover.ts";
import { cliEmit } from "./commands/emit.ts";
import { cliMonitor } from "./commands/monitor.ts";
import { cliReport } from "./commands/report.ts";
import { cliSafeMerge } from "./commands/safe-merge.ts";
import { cliSandbox } from "./commands/sandbox.ts";
import { cliSpawn } from "./commands/spawn.ts";
import { buildRunSummary, formatRunSummary } from "./commands/summary.ts";
import { detectHostAgent } from "./lib/host.ts";
import { remoteExecutionBackends, requireSandboxProvider } from "./lib/executors/index.ts";
import { LEASE_IDLE_MS } from "./lib/leases.ts";
import { reapSandboxes, type ReapEntry } from "./lib/sandbox.ts";
import { preflightRunAgents } from "./lib/preflight.ts";
import { cliWorkspace } from "./commands/workspace.ts";
import { formatSkillBuild, tryComputeSkillBuild } from "./lib/skill-build.ts";
import type { ExecutionMode } from "./lib/types.ts";

const CLI_SCRIPT_PATH = fileURLToPath(import.meta.url);

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9._/@:=-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

async function probeExistingWebMonitor(
  stateRoot: string,
  requestedPort: number,
  runId: string,
): Promise<{
  url: string;
  baseUrl: string;
  port: number;
  pid: number;
  readyFile: string;
  reused: true;
} | null> {
  const stateReadyPath = join(stateRoot, "monitor-web.json");
  if (!existsSync(stateReadyPath)) return null;
  let parsed: { baseUrl?: string; port?: number; pid?: number };
  try {
    parsed = JSON.parse(readFileSync(stateReadyPath, "utf8")) as {
      baseUrl?: string;
      port?: number;
      pid?: number;
    };
  } catch {
    return null;
  }
  if (
    typeof parsed.baseUrl !== "string" ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(parsed.baseUrl) ||
    typeof parsed.port !== "number" ||
    typeof parsed.pid !== "number"
  ) {
    return null;
  }
  if (requestedPort > 0 && parsed.port !== requestedPort) {
    return null;
  }
  try {
    const resp = await fetch(`${parsed.baseUrl}/api/runs`, {
      signal: AbortSignal.timeout(500),
    });
    if (!resp.ok) return null;
    return {
      url: `${parsed.baseUrl}/#run=${encodeURIComponent(runId)}`,
      baseUrl: parsed.baseUrl,
      port: parsed.port,
      pid: parsed.pid,
      readyFile: stateReadyPath,
      reused: true,
    };
  } catch {
    return null;
  }
}

async function launchDetachedWebMonitor(options: {
  runId: string;
  runDir: string;
  stateRoot: string;
  port: number;
  configPath?: string;
  timeoutMs?: number;
}): Promise<{
  launched?: {
    url: string;
    baseUrl: string;
    port: number;
    pid: number;
    readyFile: string;
    reused?: boolean;
  };
  launchError?: string;
}> {
  const existing = await probeExistingWebMonitor(
    options.stateRoot,
    options.port,
    options.runId,
  );
  if (existing) {
    return { launched: existing };
  }

  const readyFile = join(options.runDir, "monitor-web.json");
  const logFile = join(options.runDir, "monitor-web.log");
  const args = [
    CLI_SCRIPT_PATH,
    "monitor",
    "--web",
    "--run",
    options.runId,
    "--port",
    String(options.port),
    "--state-root",
    options.stateRoot,
    "--ready-file",
    readyFile,
    ...(options.configPath ? ["--config", options.configPath] : []),
  ];

  const logFd = openSync(logFile, "a", 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
    });
  } finally {
    closeSync(logFd);
  }

  let exited = false;
  let exitCode: number | null = null;
  let spawnErr: string | null = null;
  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
  });
  child.once("error", (err) => {
    exited = true;
    spawnErr = err.message;
  });

  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      try {
        const parsed = JSON.parse(readFileSync(readyFile, "utf8")) as {
          url: string;
          baseUrl: string;
          port: number;
          pid: number;
        };
        child.unref();
        return {
          launched: {
            url: parsed.url,
            baseUrl: parsed.baseUrl,
            port: parsed.port,
            pid: parsed.pid,
            readyFile,
          },
        };
      } catch {
        // Ready file still finalizing; retry briefly.
      }
    }
    if (exited) {
      return {
        launchError:
          spawnErr ??
          `monitor --web exited early with code ${String(exitCode)} (see ${logFile})`,
      };
    }
    await new Promise((r) => setTimeout(r, 40));
  }

  // Readiness timed out: terminate the unresponsive child so it never leaks.
  try {
    child.kill("SIGTERM");
  } catch {
    // Already exited.
  }
  child.unref();
  return {
    launchError: `Timed out waiting for monitor --web readiness file (${readyFile})`,
  };
}

function printRootHelp(): void {
  console.log(
    [
      "renovate-update-dependencies helper CLI (Node 22.18+ native TypeScript)",
      "",
      "Usage: node scripts/cli.ts <command> [options]",
      "",
      "Commands:",
      "  config       Inspect or validate effective configuration; `config summary` previews a run",
      "  init-run     Initialize a new XDG run directory and events.ndjson log",
      "  discover     Discover & prioritize Renovate PRs with preflight gates",
      "  workspace    Manage bare-repo mirrors, ephemeral worktrees, diff-scope & push",
      "  sandbox      Run a PR's project commands in a throwaway boat.dev sandbox (execution.backend: boat)",
      "  spawn        Run worker/verifier on codex/claude/pi/antigravity or check readiness",
      "  emit         Update per-PR state.json, persist verifier verdicts, record holds",
      "  ci-wait      Deterministically poll SHA-pinned CI checks with log tails",
      "  safe-merge   Verify state-backed invariants (SHA, verifier, Action age, CI) and merge",
      "  comment      Post or preview the scrubbed review comment for a held/merged PR",
      "  report       Render executive report.md and offline self-contained report.html",
      "  monitor      Live ANSI TUI or localhost (--web) SSE dashboard for runs",
      "  version      Print this copy's build id (content hash) to compare installs",
      "",
      "Run `node scripts/cli.ts <command> --help` for command-specific options.",
    ].join("\n"),
  );
}

async function cliConfig(argv: string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv, {
    booleanFlags: ["help", "all", "json", "plan-only", "dry-run"],
    multiFlags: ["repos", "set"],
    valueFlags: ["repo", "owner", "mode", "config"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts config [show|path|validate] [--repo <owner/repo>] [--config <path>] [--set <key=value> ...]",
        "       cli.ts config summary [--repo <o/r> | --repos <a,b> | --owner <owner> | --all]",
        "                             [--mode <mode> | --plan-only | --dry-run] [--set <key=value> ...] [--json] [--config <path>]",
        "       cli.ts config keys",
        "",
        "summary: one screen describing what a run would do with these settings (mode and where it",
        "comes from, scope, open Renovate PRs, agents, verifier isolation, PR comments). Read-only.",
        "--set: the same per-run overrides init-run takes, so the preview matches the run.",
        "keys: every key --set accepts.",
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
    // Parsed like init-run: repeatable, comma-separated.
    const repos = Array.from(
      new Set([...(getStringFlag(flags, "repo") ? [getStringFlag(flags, "repo") as string] : []), ...getListFlag(flags, "repos")]),
    );
    const mode = getBoolFlag(flags, "plan-only")
      ? "plan-only"
      : getBoolFlag(flags, "dry-run")
        ? "dry-run"
        : (getStringFlag(flags, "mode") as ExecutionMode | undefined);
    const summary = await buildRunSummary({
      scope: {
        repos,
        owner: getStringFlag(flags, "owner"),
        all: getBoolFlag(flags, "all") ?? false,
        detectedRepo: detected?.repo,
      },
      mode,
      configPath: getStringFlag(flags, "config"),
      overrides,
      repoRootFor: (repo) => repoRootForTarget(detected, repo),
    });
    console.log(getBoolFlag(flags, "json") ? JSON.stringify(summary, null, 2) : formatRunSummary(summary));
    return;
  }
  const repo = getStringFlag(flags, "repo") ?? detected?.repo;
  const resolved = loadConfig({
    configPath: getStringFlag(flags, "config"),
    overrides,
    repo,
    // The cwd's repo-local file applies only when it belongs to the target repo.
    repoRoot: repoRootForTarget(detected, repo),
  });
  if (sub === "validate") {
    console.log(
      JSON.stringify({ valid: true, sources: resolved.config_sources }, null, 2),
    );
    return;
  }
  console.log(JSON.stringify(resolved, null, 2));
}

async function cliInitRun(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: [
      "dry-run",
      "plan-only",
      "auto-launch",
      "skip-preflight",
      "fresh-preflight",
      "help",
    ],
    multiFlags: ["repos", "set"],
    valueFlags: ["owner", "mode", "config", "state-root", "host-model", "host-effort"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts init-run [--repos <a,b>] [--owner <owner>] [--mode <plan-only|dry-run|pr-only|autonomous>] [--set <key=value> ...] [--config <path>] [--state-root <path>] [--no-auto-launch] [--skip-preflight | --fresh-preflight] [--host-model <id>] [--host-effort <level>]",
        "",
        "Config: the global config is copied to <runDir>/config.json, and every later",
        "command given --run-dir reads that copy, so edits to config.json (or another",
        "session's) never change a run in progress. --set key=value (repeatable, e.g.",
        "--set github.post_comments=all) applies to this run only and is recorded in",
        "run.json; it can tighten safety settings but never loosen them. `config keys`",
        "lists the keys. Never edit config.json to apply options for one run.",
        "",
        "Agent preflight (external harnesses only): free checks every run (CLI installed,",
        "signed in, model/effort valid where the CLI can list them), plus one tiny live",
        "request per distinct harness/model/effort unless the same settings and CLI",
        "version passed a live request in the last 7 days. Outside plan-only, no run is",
        "created if any check fails. --fresh-preflight ignores the cache;",
        "--skip-preflight runs only the free checks. Settings go to run.json `agents`.",
        "",
        "Native roles record the host agent (Claude Code, Codex, pi, ...) with its",
        "version, model and effort, read from its environment and session file.",
        "--host-model / --host-effort state your own model and effort; they fill",
        "only what detection could not find.",
      ].join("\n"),
    );
    return;
  }

  const detected = await detectRepoFromCwd(process.cwd());
  const modeFlag = getBoolFlag(flags, "plan-only")
    ? "plan-only"
    : getBoolFlag(flags, "dry-run")
      ? "dry-run"
      : (getStringFlag(flags, "mode") as ExecutionMode | undefined);

  const configPath = getStringFlag(flags, "config");
  const configOverrides = parseConfigOverrides(getMultiFlag(flags, "set"));
  const cfg = loadConfig({
    configPath,
    overrides: configOverrides,
    repo: detected?.repo,
    repoRoot: detected?.repoRoot,
    cliOverrides: modeFlag ? { mode: modeFlag } : undefined,
  });
  const globalPath = configPath ?? getConfigPath();
  const configSnapshot = existsSync(globalPath) ? readJsonFile(globalPath) : {};

  const repos = getListFlag(flags, "repos");
  const effectiveRepos =
    repos.length > 0 ? repos : detected ? [detected.repo] : [];

  // --set is checked per repo (a repo's own entry can be stricter than the
  // global settings). Check every repo the run could touch now, so a run that
  // starts never fails mid-flight on "can only tighten".
  if (Object.keys(configOverrides).length > 0) {
    for (const repo of new Set([...effectiveRepos, ...Object.keys(cfg.repos)])) {
      try {
        loadConfig({ configPath, overrides: configOverrides, repo });
      } catch (err) {
        throw new Error(`${repo}: ${(err as Error).message}`);
      }
    }
  }

  const planOnly = cfg.orchestration.mode === "plan-only";
  const skipLive = getBoolFlag(flags, "skip-preflight") === true;
  const freshLive = getBoolFlag(flags, "fresh-preflight") === true;
  if (skipLive && freshLive) {
    throw new UsageError("--skip-preflight and --fresh-preflight are mutually exclusive");
  }
  const preflight = await preflightRunAgents({
    agents: cfg.agents,
    verifierSandbox: cfg.policy.verifier_sandbox,
    live: planOnly || skipLive ? "never" : freshLive ? "always" : "cached",
    enforce: !planOnly,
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
            "Agent preflight failed; no run was created. Fix the agent settings below (or the CLI sign-in) and retry.",
          preflight: preflight.results,
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
    return;
  }

  // Remote execution: every configured remote provider must be ready, or
  // the first `sandbox up` would fail mid-run.
  const remoteBackends = !planOnly ? remoteExecutionBackends(cfg, effectiveRepos) : [];
  const remoteProviders = remoteBackends.map((backend) => ({
    backend,
    provider: requireSandboxProvider(backend),
  }));
  for (const { backend, provider } of remoteProviders) {
    const ready = await provider.checkReadiness(cfg.execution);
    if (!ready.ok) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            error: `Remote execution (execution.backend: ${backend}) is not ready; no run was created. ${ready.error}`,
            checks: ready.checks,
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      return;
    }
  }

  const explicitStateRoot = getStringFlag(flags, "state-root");
  const stateRoot = explicitStateRoot ?? getStateRoot();
  const { runDir, meta } = initRun({
    stateRoot,
    mode: cfg.orchestration.mode,
    repos: effectiveRepos,
    owner: getStringFlag(flags, "owner"),
    configSources: cfg.config_sources,
    keepRuns: cfg.monitor.keep_runs,
    agents: preflight.agents,
    configSnapshot,
    configOverrides,
    skill: tryComputeSkillBuild(),
  });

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

  if (
    cfg.monitor.auto_launch === "web" &&
    getBoolFlag(flags, "auto-launch") !== false
  ) {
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

  // Sandboxes earlier runs on this host left behind (crash, no finalize).
  let reaped: ReapEntry[] | { error: string } | undefined;
  if (remoteProviders.length > 0) {
    try {
      const entries: ReapEntry[] = [];
      for (const { provider } of remoteProviders) {
        entries.push(...(await reapSandboxes(provider, { stateRoot, idleMs: LEASE_IDLE_MS })));
      }
      reaped = entries;
    } catch (err) {
      reaped = { error: (err as Error).message };
    }
  }

  // Lead with what the agent must pass on: long JSON gets truncated
  // (`| tail`), and the monitor commands were lost that way in a dogfood run.
  const showUser = [
    `Run ${meta.runId} (${meta.mode}) started. Results: ${runDir}`,
    ...(meta.skill ? [`Skill ${formatSkillBuild(meta.skill)}`] : []),
    ...(monitorInfo.launched ? [`Web dashboard: ${monitorInfo.launched.url}`] : []),
    "Watch it live (optional):",
    `  ${tuiCommand}`,
    `  ${webCommand}`,
  ].join("\n");
  console.log(
    JSON.stringify(
      {
        runId: meta.runId,
        runDir,
        showUser,
        instruction:
          "Send `showUser` to the user verbatim now, before any other step.",
        monitor: monitorInfo,
        ...(reaped ? { sandboxes: { reaped } } : {}),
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
        "Prints the build id: a hash of SKILL.md, references/ and scripts/ in this copy of the",
        "skill. Run it from the installed copy and from the source checkout; different ids mean",
        "the install is stale (reinstall it). Every run records the id in run.json and its report.",
      ].join("\n"),
    );
    return;
  }
  const build = tryComputeSkillBuild();
  if (!build) {
    console.error("error: could not read the skill's files to compute a build id");
    process.exitCode = 1;
    return;
  }
  if (getBoolFlag(flags, "json")) {
    console.log(JSON.stringify(build, null, 2));
  } else {
    console.log(`renovate-update-dependencies ${formatSkillBuild(build)} · ${build.files} files`);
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
    case "sandbox":
      await cliSandbox(rest);
      return;
    case "emit":
      await cliEmit(rest);
      return;
    case "ci-wait":
      await cliCiWait(rest);
      return;
    case "safe-merge":
      await cliSafeMerge(rest);
      return;
    case "comment":
      await cliComment(rest);
      return;
    case "report":
      await cliReport(rest);
      return;
    case "monitor":
      await cliMonitor(rest);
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

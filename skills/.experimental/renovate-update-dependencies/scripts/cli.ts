#!/usr/bin/env node
import {
  getBoolFlag,
  getListFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "./lib/args.ts";
import { getConfigPath, getStateRoot, loadConfig } from "./lib/config.ts";
import { detectRepoFromCwd, repoRootForTarget } from "./lib/git.ts";
import { initRun } from "./lib/state.ts";
import { cliCiWait } from "./commands/ci-wait.ts";
import { cliDiscover } from "./commands/discover.ts";
import { cliEmit } from "./commands/emit.ts";
import { cliReport } from "./commands/report.ts";
import { cliSafeMerge } from "./commands/safe-merge.ts";
import { cliSpawn } from "./commands/spawn.ts";
import { cliWorkspace } from "./commands/workspace.ts";
import type { ExecutionMode } from "./lib/types.ts";

function printRootHelp(): void {
  console.log(
    [
      "renovate-update-dependencies helper CLI (Node 22.18+ native TypeScript)",
      "",
      "Usage: node scripts/cli.ts <command> [options]",
      "",
      "Commands:",
      "  config       Inspect or validate effective configuration",
      "  init-run     Initialize a new XDG run directory and events.ndjson log",
      "  discover     Discover & prioritize Renovate PRs with preflight gates",
      "  workspace    Manage bare-repo mirrors, ephemeral worktrees, diff-scope & push",
      "  spawn        Run worker/verifier on codex/claude/pi/antigravity or check readiness",
      "  emit         Update per-PR state.json, persist verifier verdicts, record holds",
      "  ci-wait      Deterministically poll SHA-pinned CI checks with log tails",
      "  safe-merge   Verify state-backed invariants (SHA, verifier, Action age, CI) and merge",
      "  report       Render executive report.md and offline self-contained report.html",
      "",
      "Run `node scripts/cli.ts <command> --help` for command-specific options.",
    ].join("\n"),
  );
}

async function cliConfig(argv: string[]): Promise<void> {
  const { positionals, flags } = parseArgs(argv, {
    booleanFlags: ["help"],
    valueFlags: ["repo", "config"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts config [show|path|validate] [--repo <owner/repo>] [--config <path>]",
      ].join("\n"),
    );
    return;
  }
  const sub = positionals[0] ?? "show";
  if (sub === "path") {
    console.log(getStringFlag(flags, "config") ?? getConfigPath());
    return;
  }
  const detected = await detectRepoFromCwd(process.cwd());
  const repo = getStringFlag(flags, "repo") ?? detected?.repo;
  const resolved = loadConfig({
    configPath: getStringFlag(flags, "config"),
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
    booleanFlags: ["dry-run", "plan-only", "help"],
    multiFlags: ["repos"],
    valueFlags: ["owner", "mode", "config", "state-root"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts init-run [--repos <a,b>] [--owner <owner>] [--mode <plan-only|dry-run|pr-only|autonomous>] [--config <path>]",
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

  const cfg = loadConfig({
    configPath: getStringFlag(flags, "config"),
    repo: detected?.repo,
    repoRoot: detected?.repoRoot,
    cliOverrides: modeFlag ? { mode: modeFlag } : undefined,
  });

  const repos = getListFlag(flags, "repos");
  const effectiveRepos =
    repos.length > 0 ? repos : detected ? [detected.repo] : [];

  const stateRoot = getStringFlag(flags, "state-root") ?? getStateRoot();
  const { runDir, meta } = initRun({
    stateRoot,
    mode: cfg.orchestration.mode,
    repos: effectiveRepos,
    owner: getStringFlag(flags, "owner"),
    configSources: cfg.config_sources,
    keepRuns: cfg.monitor.keep_runs,
  });

  console.log(JSON.stringify({ runDir, meta }, null, 2));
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
    case "ci-wait":
      await cliCiWait(rest);
      return;
    case "safe-merge":
      await cliSafeMerge(rest);
      return;
    case "report":
      await cliReport(rest);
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

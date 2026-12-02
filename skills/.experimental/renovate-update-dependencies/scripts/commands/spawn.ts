import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getBoolFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { loadConfig } from "../lib/config.ts";
import { detectRepoFromCwd, repoRootForTarget } from "../lib/git.ts";
import {
  checkHarnessReadiness,
  harnessSpecFromRoleConfig,
  invokeHarness,
  parseHarnessSpec,
  type HarnessReadiness,
  type HarnessSpec,
} from "../lib/harnesses.ts";
import { parseVerifierOutput } from "../lib/security.ts";
import {
  prDirPath,
  readPrState,
  upsertPrState,
  verifierMdPath,
  writeVerifierRecord,
} from "../lib/state.ts";
import type { SpawnRole, VerifierRecord } from "../lib/types.ts";

const VALID_ROLES: ReadonlySet<SpawnRole> = new Set([
  "worker",
  "verifier",
  "triage",
]);

function isValidRole(value: string): value is SpawnRole {
  return VALID_ROLES.has(value as SpawnRole);
}

export interface RunSpawnCheckOptions {
  role?: SpawnRole;
  spec?: string;
  configPath?: string;
  repo?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  checkTimeoutMs?: number;
}

export async function runSpawnCheck(
  options: RunSpawnCheckOptions = {},
): Promise<{ ok: boolean; results: Record<string, HarnessReadiness> }> {
  const env = options.env ?? process.env;
  const results: Record<string, HarnessReadiness> = {};

  if (options.spec) {
    const parsed = parseHarnessSpec(options.spec);
    const key = options.role ?? options.spec;
    results[key] = await checkHarnessReadiness(parsed, {
      env,
      checkTimeoutMs: options.checkTimeoutMs,
    });
  } else {
    const cfg = loadConfig({
      configPath: options.configPath,
      repo: options.repo,
      repoRoot: options.repoRoot,
      env,
    });
    const roles: SpawnRole[] = options.role
      ? [options.role]
      : ["worker", "verifier", "triage"];
    for (const role of roles) {
      const roleCfg = cfg.agents.roles[role] ?? {
        harness: cfg.agents.default_harness,
      };
      const spec = harnessSpecFromRoleConfig(roleCfg);
      results[role] = await checkHarnessReadiness(spec, {
        env,
        checkTimeoutMs: options.checkTimeoutMs,
      });
    }
  }

  const ok = Object.values(results).every((r) => r.ready);
  return { ok, results };
}

export interface RunSpawnOptions {
  role: SpawnRole;
  worktreeDir: string;
  prompt: string;
  spec?: HarnessSpec;
  runDir?: string;
  repo?: string;
  prNumber?: number;
  headSha?: string;
  logFile?: string;
  outputFile?: string;
  timeoutMinutes?: number;
  ignoreScripts?: boolean;
  configPath?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  checkTimeoutMs?: number;
}

export async function runSpawn(options: RunSpawnOptions): Promise<{
  ok: boolean;
  role: SpawnRole;
  harness: string;
  model?: string;
  effort?: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  sessionId?: string;
  logFile: string;
  outputFile?: string;
  verifier?: VerifierRecord;
  error?: string;
}> {
  const env = options.env ?? process.env;
  const cfg = loadConfig({
    configPath: options.configPath,
    repo: options.repo,
    repoRoot: options.repoRoot,
    env,
  });

  const spec =
    options.spec ??
    harnessSpecFromRoleConfig(
      cfg.agents.roles[options.role] ?? { harness: cfg.agents.default_harness },
    );

  const prDir =
    options.runDir && options.repo && options.prNumber !== undefined
      ? prDirPath(options.runDir, options.repo, options.prNumber)
      : undefined;
  if (prDir) {
    mkdirSync(prDir, { recursive: true });
  }

  const defaultLogName =
    options.role === "verifier" ? "verifier.log" : "worker.log";
  const logFile =
    options.logFile ??
    (prDir ? join(prDir, defaultLogName) : join(options.worktreeDir, `.${defaultLogName}`));

  const outputFile =
    options.outputFile ??
    (prDir
      ? options.role === "verifier"
        ? verifierMdPath(options.runDir!, options.repo!, options.prNumber!)
        : join(prDir, `${options.role}-output.md`)
      : undefined);

  const timeoutMinutes =
    options.timeoutMinutes ?? cfg.orchestration.worker_timeout_minutes;
  const timeoutMs = Math.max(1, timeoutMinutes * 60 * 1000);

  if (options.runDir && options.repo && options.prNumber !== undefined) {
    if (options.role === "verifier") {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        phase: "verifying",
        verifierHarness: spec.harness,
        ...(spec.model ? { verifierModel: spec.model } : {}),
        message: `Running blind verifier (${spec.harness}${spec.model ? `:${spec.model}` : ""})`,
      });
    } else {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        harness: spec.harness,
        ...(spec.model ? { model: spec.model } : {}),
        message: `Running ${options.role} (${spec.harness}${spec.model ? `:${spec.model}` : ""})`,
      });
    }
  }

  const res = await invokeHarness({
    spec,
    prompt: options.prompt,
    cwd: options.worktreeDir,
    logFile,
    outputFile,
    timeoutMs,
    ignoreScripts: options.ignoreScripts ?? cfg.policy.ignore_scripts,
    env,
    checkTimeoutMs: options.checkTimeoutMs,
  });

  if (!res.ok) {
    return {
      ok: false,
      role: options.role,
      harness: res.harness,
      model: res.model,
      effort: res.effort,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      sessionId: res.sessionId,
      logFile: res.logFile,
      outputFile: res.outputFile,
      error: res.error,
    };
  }

  let verifier: VerifierRecord | undefined;
  if (options.role === "verifier") {
    const parsed = parseVerifierOutput(res.outputText);
    const existingState =
      options.runDir && options.repo && options.prNumber !== undefined
        ? readPrState(options.runDir, options.repo, options.prNumber)
        : null;
    const targetSha = options.headSha ?? existingState?.headSha ?? parsed.headSha;

    if (!parsed.verdict) {
      return {
        ok: false,
        role: options.role,
        harness: res.harness,
        model: res.model,
        effort: res.effort,
        exitCode: 1,
        timedOut: false,
        durationMs: res.durationMs,
        sessionId: res.sessionId,
        logFile: res.logFile,
        outputFile: res.outputFile,
        error: `Blind Verifier output failed validation: ${parsed.error ?? "missing VERDICT line"}`,
      };
    }

    if (
      targetSha &&
      parsed.headSha &&
      !targetSha.toLowerCase().startsWith(parsed.headSha.toLowerCase()) &&
      !parsed.headSha.toLowerCase().startsWith(targetSha.toLowerCase())
    ) {
      return {
        ok: false,
        role: options.role,
        harness: res.harness,
        model: res.model,
        effort: res.effort,
        exitCode: 1,
        timedOut: false,
        durationMs: res.durationMs,
        sessionId: res.sessionId,
        logFile: res.logFile,
        outputFile: res.outputFile,
        error: `Blind Verifier HEAD_SHA mismatch: expected ${targetSha}, output reviewed ${parsed.headSha}`,
      };
    }

    if (options.runDir && options.repo && options.prNumber !== undefined) {
      if (!targetSha) {
        return {
          ok: false,
          role: options.role,
          harness: res.harness,
          model: res.model,
          effort: res.effort,
          exitCode: 1,
          timedOut: false,
          durationMs: res.durationMs,
          sessionId: res.sessionId,
          logFile: res.logFile,
          outputFile: res.outputFile,
          error:
            "Blind Verifier persistence requires --head-sha (or headSha already recorded in state.json).",
        };
      }

      const mdPath =
        outputFile ?? verifierMdPath(options.runDir, options.repo, options.prNumber);
      if (!existsSync(mdPath)) {
        writeFileSync(mdPath, res.outputText, "utf8");
      }

      verifier = {
        verdict: parsed.verdict,
        headSha: targetSha,
        harness: res.harness,
        ...(res.model ? { model: res.model } : {}),
        ...(res.effort ? { effort: res.effort } : {}),
        verifierFile: mdPath,
        reviewedAt: new Date().toISOString(),
        ...(parsed.summary ? { summary: parsed.summary } : {}),
        findings: parsed.findings,
      };
      writeVerifierRecord(options.runDir, options.repo, options.prNumber, verifier);
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        verifierVerdict: verifier.verdict,
        verifierApprovedSha: verifier.verdict === "APPROVE" ? targetSha : null,
        verifierHarness: res.harness,
        ...(res.model ? { verifierModel: res.model } : {}),
        message: `Blind verifier: ${verifier.verdict}${parsed.summary ? ` — ${parsed.summary}` : ""}`,
      });
    }
  }

  return {
    ok: true,
    role: options.role,
    harness: res.harness,
    model: res.model,
    effort: res.effort,
    exitCode: res.exitCode,
    timedOut: false,
    durationMs: res.durationMs,
    sessionId: res.sessionId,
    logFile: res.logFile,
    outputFile: res.outputFile,
    ...(verifier ? { verifier } : {}),
  };
}

export async function cliSpawn(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["check", "help"],
    valueFlags: [
      "role",
      "spec",
      "worktree",
      "prompt-file",
      "prompt",
      "run-dir",
      "repo",
      "pr",
      "head-sha",
      "log-file",
      "output-file",
      "timeout-minutes",
      "config",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage:",
        "  cli.ts spawn --check [--role <worker|verifier|triage>] [--spec <harness[:model[:effort]]>]",
        "  cli.ts spawn --role <worker|verifier|triage> --worktree <path> --prompt-file <path> [options]",
        "",
        "Options:",
        "  --check                         Verify harness CLI availability & authentication",
        "  --role <worker|verifier|triage> Agent role (default config lookup)",
        "  --spec <harness[:model[:effort]]> Override configured harness (codex, claude, pi, antigravity)",
        "  --worktree <path>               Isolated worktree working directory",
        "  --prompt-file <path>            File containing the prompt text",
        "  --prompt <text>                 Inline prompt text (alternative to --prompt-file)",
        "  --run-dir <path>                Run directory (writes worker.log / verifier.log / verifier.json)",
        "  --repo <owner/repo>             Target repository slug",
        "  --pr <number>                   Target PR number",
        "  --head-sha <sha>                Exact head SHA being verified (for --role verifier)",
        "  --log-file <path>               Explicit log stream output path",
        "  --output-file <path>            Explicit final markdown output path",
        "  --timeout-minutes <n>           Wall-clock timeout in minutes",
        "  --config <path>                 Explicit config JSON path",
      ].join("\n"),
    );
    return;
  }

  const roleRaw = getStringFlag(flags, "role");
  if (roleRaw && !isValidRole(roleRaw)) {
    throw new UsageError(
      `Invalid --role "${roleRaw}" (expected worker, verifier, or triage)`,
    );
  }
  const role = roleRaw as SpawnRole | undefined;
  const repo = getStringFlag(flags, "repo");
  const detected = await detectRepoFromCwd(process.cwd());
  const repoRoot = repo ? repoRootForTarget(detected, repo) : detected?.repoRoot;

  if (getBoolFlag(flags, "check")) {
    const check = await runSpawnCheck({
      role,
      spec: getStringFlag(flags, "spec"),
      configPath: getStringFlag(flags, "config"),
      repo,
      repoRoot,
    });
    console.log(JSON.stringify(check, null, 2));
    if (!check.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (!role) {
    throw new UsageError("spawn requires --role <worker|verifier|triage> (or --check)");
  }
  const worktreeDir = getStringFlag(flags, "worktree");
  if (!worktreeDir) {
    throw new UsageError("spawn requires --worktree <path>");
  }
  const promptFile = getStringFlag(flags, "prompt-file");
  const inlinePrompt = getStringFlag(flags, "prompt");
  let prompt: string;
  if (promptFile) {
    if (!existsSync(promptFile)) {
      throw new Error(`Prompt file does not exist: ${promptFile}`);
    }
    prompt = readFileSync(promptFile, "utf8");
  } else if (inlinePrompt) {
    prompt = inlinePrompt;
  } else {
    throw new UsageError("spawn requires --prompt-file <path> or --prompt <text>");
  }

  const specStr = getStringFlag(flags, "spec");
  const spec = specStr ? parseHarnessSpec(specStr) : undefined;

  const result = await runSpawn({
    role,
    worktreeDir,
    prompt,
    spec,
    runDir: getStringFlag(flags, "run-dir"),
    repo,
    prNumber: getNumberFlag(flags, "pr"),
    headSha: getStringFlag(flags, "head-sha"),
    logFile: getStringFlag(flags, "log-file"),
    outputFile: getStringFlag(flags, "output-file"),
    timeoutMinutes: getNumberFlag(flags, "timeout-minutes"),
    configPath: getStringFlag(flags, "config"),
    repoRoot,
  });

  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
}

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
import { defaultCommandRunner } from "../lib/exec.ts";
import { isRemoteExecutionBackend } from "../lib/executors/index.ts";
import { detectRepoFromCwd, repoRootForTarget } from "../lib/git.ts";
import {
  formatAgentLabel,
  harnessSpecFromRoleConfig,
  invokeHarness,
  parseHarnessSpec,
  type HarnessSpec,
} from "../lib/harnesses.ts";
import { checkAgentSpec, type AgentCheckResult } from "../lib/preflight.ts";
import { isFullCommitSha, parseVerifierOutput } from "../lib/security.ts";
import { addSpawnUsage, collectSpawnStats, type StatsOutcome } from "../lib/session-stats.ts";
import {
  prDirPath,
  readPrState,
  upsertPrState,
  verifierMdPath,
  writeVerifierRecord,
} from "../lib/state.ts";
import type { SpawnRole, VerifierIsolation, VerifierRecord } from "../lib/types.ts";
import {
  describeTampering,
  resolveVerifierIsolation,
  snapshotVerifierInputs,
  type VerifierInputsSnapshot,
} from "../lib/verifier-guard.ts";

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
  /**
   * Also send one tiny live request per external role (always, ignoring the
   * probe cache; a pass refreshes it). Without it only free checks run.
   */
  probe?: boolean;
  probeTimeoutMs?: number;
  configPath?: string;
  repo?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  checkTimeoutMs?: number;
}

export async function runSpawnCheck(
  options: RunSpawnCheckOptions = {},
): Promise<{ ok: boolean; results: Record<string, AgentCheckResult> }> {
  const env = options.env ?? process.env;
  const results: Record<string, AgentCheckResult> = {};
  const cfg = loadConfig({
    configPath: options.configPath,
    repo: options.repo,
    repoRoot: options.repoRoot,
    env,
  });
  const check = (spec: HarnessSpec, role?: string) =>
    checkAgentSpec(spec, {
      live: options.probe ? "always" : "never",
      env,
      probeTimeoutMs: options.probeTimeoutMs,
      checkTimeoutMs: options.checkTimeoutMs,
      ...(role === "verifier" ? { verifierSandbox: cfg.policy.verifier_sandbox } : {}),
    });

  if (options.spec) {
    const parsed = parseHarnessSpec(options.spec);
    const key = options.role ?? options.spec;
    results[key] = await check(parsed, options.role);
  } else {
    const roles: SpawnRole[] = options.role
      ? [options.role]
      : ["worker", "verifier", "triage"];
    const checked = await Promise.all(
      roles.map((role) => {
        const roleCfg = cfg.agents.roles[role] ?? {
          harness: cfg.agents.default_harness,
        };
        return check(harnessSpecFromRoleConfig(roleCfg), role);
      }),
    );
    roles.forEach((role, i) => {
      results[role] = checked[i];
    });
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

/**
 * Reads the spawn's session stats and adds them to the PR's `usage[role]`.
 * Never throws: stats are informational.
 */
function recordSpawnUsage(
  options: RunSpawnOptions,
  harness: string,
  sessionId: string | undefined,
  stdout: string | undefined,
  env: NodeJS.ProcessEnv,
): StatsOutcome {
  const outcome = collectSpawnStats(harness, sessionId, stdout, { env });
  if (options.runDir && options.repo && options.prNumber !== undefined) {
    try {
      const prev = readPrState(options.runDir, options.repo, options.prNumber)?.usage ?? {};
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        usage: { ...prev, [options.role]: addSpawnUsage(prev[options.role], outcome, harness) },
      });
    } catch {
      // A state write failure here must not fail the spawn.
    }
  }
  return outcome;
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
  resolvedModels?: string[];
  warnings?: string[];
  /** This run's session stats, or why they are missing. */
  usage?: StatsOutcome;
  logFile: string;
  outputFile?: string;
  verifier?: VerifierRecord;
  /** Verifier only: how it was isolated (see references/verifier-isolation.md). */
  isolation?: VerifierIsolation;
  error?: string;
}> {
  const env = options.env ?? process.env;
  const cfg = loadConfig({
    configPath: options.configPath,
    runDir: options.runDir,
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
    // Model and effort are written even when unset (undefined drops the key on
    // save), so a re-spawn on CLI defaults clears the previous attempt's values.
    if (options.role === "verifier") {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        phase: "verifying",
        verifierHarness: spec.harness,
        verifierModel: spec.model,
        verifierEffort: spec.effort,
        message: `Running blind verifier (${formatAgentLabel(spec)})`,
      });
    } else {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        harness: spec.harness,
        model: spec.model,
        effort: spec.effort,
        message: `Running ${options.role} (${formatAgentLabel(spec)})`,
      });
    }
  }

  // The Blind Verifier judges code it must not change, with untrusted release
  // notes in its prompt. Every harness runs it without GitHub write credentials
  // and with its inputs snapshotted; Codex also gets its read-only OS sandbox
  // when that works here (references/verifier-isolation.md).
  let isolation: VerifierIsolation | undefined;
  let inputsBefore: VerifierInputsSnapshot | undefined;
  const proofDir = prDir ? join(prDir, "proof") : undefined;
  const ownFiles = [logFile, `${logFile}.last.md`, ...(outputFile ? [outputFile] : [])];
  const verifierSetupFailure = (error: string) => ({
    ok: false,
    role: options.role,
    harness: spec.harness,
    model: spec.model,
    effort: spec.effort,
    exitCode: 2,
    timedOut: false,
    durationMs: 0,
    logFile,
    outputFile,
    error,
  });
  if (options.role === "verifier") {
    const remoteExecution =
      options.runDir && options.repo && options.prNumber !== undefined
        ? isRemoteExecutionBackend(readPrState(options.runDir, options.repo, options.prNumber)?.execution)
        : false;
    const resolved = await resolveVerifierIsolation(spec, cfg.policy.verifier_sandbox, env, { remoteExecution });
    if ("error" in resolved) return verifierSetupFailure(resolved.error);
    isolation = resolved.isolation;
    try {
      inputsBefore = await snapshotVerifierInputs(options.worktreeDir, proofDir, ownFiles);
    } catch (err) {
      return verifierSetupFailure(`Could not snapshot the verifier's inputs: ${(err as Error).message}`);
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
    readOnly: isolation === "os-sandbox",
    lockWrites: options.role === "verifier",
    env,
    checkTimeoutMs: options.checkTimeoutMs,
  });

  // Session stats count even when the run failed or timed out: the tokens were
  // spent. A run that never started a process spent none and is not counted.
  const usage = res.launched
    ? recordSpawnUsage(options, spec.harness, res.sessionId, res.stdout, env)
    : undefined;

  // Checked on every exit, failed runs included: a verifier that changes its
  // inputs and then crashes must not leave the change as the retry's baseline.
  let tampering: string | null = null;
  if (options.role === "verifier" && inputsBefore) {
    try {
      tampering = describeTampering(
        inputsBefore,
        await snapshotVerifierInputs(options.worktreeDir, proofDir, ownFiles),
      );
    } catch (err) {
      tampering = `could not re-check its inputs (${(err as Error).message})`;
    }
  }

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
      ...(res.resolvedModels ? { resolvedModels: res.resolvedModels } : {}),
      ...(res.warnings ? { warnings: res.warnings } : {}),
      usage,
      logFile: res.logFile,
      outputFile: res.outputFile,
      error: tampering
        ? `Blind Verifier changed what it was reviewing (${tampering}) and then failed: ${res.error ?? "no error reported"}. ` +
          "Restore the worktree and proof files, then re-run the verifier."
        : res.error,
    };
  }

  let verifier: VerifierRecord | undefined;
  if (options.role === "verifier") {
    const parsed = parseVerifierOutput(res.outputText);
    const existingState =
      options.runDir && options.repo && options.prNumber !== undefined
        ? readPrState(options.runDir, options.repo, options.prNumber)
        : null;
    const targetSha = options.headSha ?? existingState?.headSha;

    const failVerifier = (error: string) => ({
      ok: false,
      role: options.role,
      harness: res.harness,
      model: res.model,
      effort: res.effort,
      exitCode: 1,
      timedOut: false,
      durationMs: res.durationMs,
      sessionId: res.sessionId,
      usage,
      logFile: res.logFile,
      outputFile: res.outputFile,
      ...(isolation ? { isolation } : {}),
      error,
    });

    if (tampering) {
      return failVerifier(
        `Blind Verifier changed what it was reviewing (${tampering}); verdict discarded. ` +
          "Restore the worktree and proof files, then re-run the verifier.",
      );
    }

    if (!parsed.verdict) {
      return failVerifier(
        `Blind Verifier output failed validation: ${parsed.error ?? "missing VERDICT line"}`,
      );
    }

    if (!parsed.headSha || !isFullCommitSha(parsed.headSha)) {
      return failVerifier(
        "Blind Verifier output must include a full 40-character HEAD_SHA: line matching the reviewed commit.",
      );
    }

    if (targetSha) {
      if (!isFullCommitSha(targetSha)) {
        return failVerifier(
          `Invalid expected head SHA "${targetSha}" (expected full 40-character hex commit SHA).`,
        );
      }
      if (parsed.headSha.toLowerCase() !== targetSha.toLowerCase()) {
        return failVerifier(
          `Blind Verifier HEAD_SHA mismatch: expected ${targetSha}, output reviewed ${parsed.headSha}`,
        );
      }

      // Verify the worktree HEAD actually points to the exact SHA being approved.
      const headRes = await defaultCommandRunner("git", ["rev-parse", "HEAD"], {
        cwd: options.worktreeDir,
      });
      const worktreeHead = headRes.stdout.trim().toLowerCase();
      if (headRes.exitCode !== 0 || !isFullCommitSha(worktreeHead)) {
        return failVerifier(
          `Unable to verify worktree HEAD in ${options.worktreeDir}: ${(headRes.stderr || `exit ${headRes.exitCode}`).trim()}`,
        );
      }
      if (worktreeHead !== targetSha.toLowerCase()) {
        return failVerifier(
          `Worktree HEAD mismatch during verification: worktree is at ${worktreeHead}, expected ${targetSha}.`,
        );
      }
    }

    if (options.runDir && options.repo && options.prNumber !== undefined) {
      if (!targetSha) {
        return failVerifier(
          "Blind Verifier persistence requires --head-sha <40-char-sha> (or headSha already recorded in state.json).",
        );
      }

      const normalizedSha = targetSha.toLowerCase();
      const mdPath =
        outputFile ?? verifierMdPath(options.runDir, options.repo, options.prNumber);
      if (!existsSync(mdPath)) {
        writeFileSync(mdPath, res.outputText, "utf8");
      }

      verifier = {
        verdict: parsed.verdict,
        headSha: normalizedSha,
        harness: res.harness,
        ...(res.model ? { model: res.model } : {}),
        ...(res.effort ? { effort: res.effort } : {}),
        ...(res.resolvedModels ? { resolvedModels: res.resolvedModels } : {}),
        verifierFile: mdPath,
        reviewedAt: new Date().toISOString(),
        ...(parsed.summary ? { summary: parsed.summary } : {}),
        findings: parsed.findings,
        ...(isolation ? { isolation } : {}),
      };
      writeVerifierRecord(options.runDir, options.repo, options.prNumber, verifier);
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        verifierVerdict: verifier.verdict,
        verifierApprovedSha: verifier.verdict === "APPROVE" ? normalizedSha : null,
        verifierHarness: res.harness,
        verifierModel: res.model,
        verifierEffort: res.effort,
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
    ...(res.resolvedModels ? { resolvedModels: res.resolvedModels } : {}),
    ...(res.warnings ? { warnings: res.warnings } : {}),
    usage,
    logFile: res.logFile,
    outputFile: res.outputFile,
    ...(verifier ? { verifier } : {}),
    ...(isolation ? { isolation } : {}),
  };
}

export async function cliSpawn(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["check", "probe", "help"],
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
        "  cli.ts spawn --check [--probe] [--role <worker|verifier|triage>] [--spec <harness[:model[:effort]]>]",
        "  cli.ts spawn --role <worker|verifier|triage> --worktree <path> --prompt-file <path> [options]",
        "",
        "Options:",
        "  --check                         Free checks per role: CLI installed, signed in, and model/effort",
        "                                  valid where the CLI can list them (codex, pi; claude effort only)",
        "  --probe                         With --check: also send one tiny live request per external role",
        "                                  (uses a little plan quota; refreshes init-run's probe cache)",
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

  if (getBoolFlag(flags, "probe") && !getBoolFlag(flags, "check")) {
    throw new UsageError("--probe is only valid with --check");
  }

  if (getBoolFlag(flags, "check")) {
    const check = await runSpawnCheck({
      role,
      spec: getStringFlag(flags, "spec"),
      probe: getBoolFlag(flags, "probe") === true,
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

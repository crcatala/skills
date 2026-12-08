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
import { addSpawnUsage, collectSpawnStats } from "../lib/session-stats.ts";
import {
  appendEvent,
  candidateDirPath,
  candidateProofDir,
  candidateSlug,
  phaseAfterVerdict,
  readVerifierRecord,
  recordCandidateUsage,
  upsertCandidateState,
  verifierMdPath,
  writeVerifierRecord,
} from "../lib/state.ts";
import type { SpawnRole, VerifierRecord, VerifierRoundRecord } from "../lib/types.ts";
import {
  describeTampering,
  snapshotVerifierInputs,
  type VerifierInputsSnapshot,
} from "../lib/verifier-guard.ts";

const VALID_ROLES: ReadonlySet<SpawnRole> = new Set(["worker", "verifier"]);

function isValidRole(value: string): value is SpawnRole {
  return VALID_ROLES.has(value as SpawnRole);
}

export async function runSpawnCheck(options: {
  role?: SpawnRole;
  spec?: string;
  probe?: boolean;
  probeTimeoutMs?: number;
  configPath?: string;
  repo?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  checkTimeoutMs?: number;
} = {}): Promise<{ ok: boolean; results: Record<string, AgentCheckResult> }> {
  const env = options.env ?? process.env;
  const results: Record<string, AgentCheckResult> = {};
  const cfg = loadConfig({
    configPath: options.configPath,
    repo: options.repo,
    repoRoot: options.repoRoot,
    env,
  });

  const check = (spec: HarnessSpec) =>
    checkAgentSpec(spec, {
      live: options.probe ? "always" : "never",
      env,
      probeTimeoutMs: options.probeTimeoutMs,
      checkTimeoutMs: options.checkTimeoutMs,
    });

  if (options.spec) {
    const parsed = parseHarnessSpec(options.spec, options.role);
    const key = options.role ?? options.spec;
    results[key] = await check(parsed);
  } else {
    const roles: SpawnRole[] = options.role ? [options.role] : ["worker", "verifier"];
    const checked = await Promise.all(
      roles.map((role) => check(harnessSpecFromRoleConfig(cfg.agents.roles[role], role))),
    );
    roles.forEach((role, i) => {
      results[role] = checked[i];
    });
  }

  return { ok: Object.values(results).every((r) => r.ready), results };
}

export interface RunSpawnOptions {
  role: SpawnRole;
  /** Worker worktree (for verifier, this is the worktree being judged & tamper-checked). */
  worktreeDir: string;
  /** Separate detached verify worktree where the verifier executes (defaults to worktreeDir). */
  verifyWorktreeDir?: string;
  prompt: string;
  spec?: HarnessSpec;
  runDir?: string;
  repo?: string;
  slug?: string;
  headSha?: string;
  logFile?: string;
  outputFile?: string;
  timeoutMinutes?: number;
  ignoreScripts?: boolean;
  configPath?: string;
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
  resolvedModels?: string[];
  warnings?: string[];
  logFile: string;
  outputFile?: string;
  verifier?: VerifierRecord;
  tampered?: string;
  error?: string;
}> {
  const env = options.env ?? process.env;
  const cfg = loadConfig({
    configPath: options.configPath,
    runDir: options.runDir,
    repo: options.repo,
    env,
  });

  const spec =
    options.spec ?? harnessSpecFromRoleConfig(cfg.agents.roles[options.role], options.role);

  const candDir =
    options.runDir && options.repo && options.slug
      ? candidateDirPath(options.runDir, options.repo, options.slug)
      : undefined;
  if (candDir) mkdirSync(candDir, { recursive: true });

  const logFile =
    options.logFile ??
    (candDir
      ? join(candDir, options.role === "verifier" ? "verifier.log" : "worker.log")
      : join(options.worktreeDir, `.prune-${options.role}.log`));

  const outputFile =
    options.outputFile ??
    (options.role === "verifier" && options.runDir && options.repo && options.slug
      ? verifierMdPath(options.runDir, options.repo, options.slug)
      : candDir
        ? join(candDir, `${options.role}-output.md`)
        : undefined);

  const timeoutMinutes =
    options.timeoutMinutes ??
    (options.role === "verifier"
      ? cfg.orchestration.verifier_timeout_minutes
      : cfg.orchestration.worker_timeout_minutes);

  const proofDir =
    options.runDir && options.repo && options.slug
      ? candidateProofDir(options.runDir, options.repo, options.slug)
      : undefined;

  let beforeSnapshot: VerifierInputsSnapshot | undefined;
  if (options.role === "verifier") {
    if (!isFullCommitSha(options.headSha)) {
      return {
        ok: false,
        role: "verifier",
        harness: spec.harness,
        model: spec.model,
        effort: spec.effort,
        exitCode: 2,
        timedOut: false,
        durationMs: 0,
        logFile,
        outputFile,
        error: "Verifier spawn requires a valid 40-char --head-sha.",
      };
    }
    beforeSnapshot = await snapshotVerifierInputs(options.worktreeDir, proofDir, [
      logFile,
      ...(outputFile ? [outputFile] : []),
    ]);
    if (beforeSnapshot.head.toLowerCase() !== options.headSha.toLowerCase()) {
      return {
        ok: false,
        role: "verifier",
        harness: spec.harness,
        model: spec.model,
        effort: spec.effort,
        exitCode: 1,
        timedOut: false,
        durationMs: 0,
        logFile,
        outputFile,
        error: `Worker worktree HEAD (${beforeSnapshot.head}) does not match --head-sha (${options.headSha})`,
      };
    }
    if (options.verifyWorktreeDir) {
      const verifyHeadRes = await defaultCommandRunner("git", ["rev-parse", "HEAD"], {
        cwd: options.verifyWorktreeDir,
      });
      const verifyHead = verifyHeadRes.exitCode === 0 ? verifyHeadRes.stdout.trim() : "";
      if (verifyHead.toLowerCase() !== options.headSha.toLowerCase()) {
        return {
          ok: false,
          role: "verifier",
          harness: spec.harness,
          model: spec.model,
          effort: spec.effort,
          exitCode: 1,
          timedOut: false,
          durationMs: 0,
          logFile,
          outputFile,
          error: `Verify worktree HEAD (${verifyHead || "unknown"}) does not match --head-sha (${options.headSha})`,
        };
      }
    }
  }

  const execCwd =
    options.role === "verifier" && options.verifyWorktreeDir
      ? options.verifyWorktreeDir
      : options.worktreeDir;

  // Workers and verifiers never push or create PRs directly (the orchestrator
  // owns all GitHub writes), and CLI flags may tighten ignoreScripts but never
  // loosen `policy.ignore_scripts: true`.
  const effectiveIgnoreScripts = cfg.policy.ignore_scripts || (options.ignoreScripts ?? true);

  const prevRecord =
    options.role === "verifier" && options.runDir && options.repo && options.slug
      ? readVerifierRecord(options.runDir, options.repo, options.slug)
      : null;
  const roundNumber = (prevRecord?.round ?? 0) + 1;

  const trackState = Boolean(options.runDir && options.repo && options.slug);
  const recordFailure = (failPhase: "failed" | "unverified", errorMsg: string): void => {
    if (!trackState || !options.runDir || !options.repo || !options.slug) return;
    upsertCandidateState(options.runDir, options.repo, options.slug, {
      phase: failPhase,
      message: errorMsg,
    });
    appendEvent(options.runDir, {
      ts: new Date().toISOString(),
      type: "candidate-phase",
      repo: options.repo,
      slug: candidateSlug(options.slug),
      phase: failPhase,
      message: errorMsg,
    });
  };

  if (trackState && options.runDir && options.repo && options.slug) {
    const startPhase = options.role === "verifier" ? "verifying" : "working";
    const startMessage =
      options.role === "verifier"
        ? `Running blind verifier round ${roundNumber} (${formatAgentLabel(spec)})`
        : `Running worker (${formatAgentLabel(spec)})`;
    upsertCandidateState(options.runDir, options.repo, options.slug, {
      phase: startPhase,
      ...(options.role === "verifier" && options.headSha
        ? { headSha: options.headSha.toLowerCase() }
        : {}),
      message: undefined,
    });
    appendEvent(options.runDir, {
      ts: new Date().toISOString(),
      type: "candidate-phase",
      repo: options.repo,
      slug: candidateSlug(options.slug),
      phase: startPhase,
      message: startMessage,
    });
  }

  const res = await invokeHarness({
    spec,
    prompt: options.prompt,
    cwd: execCwd,
    logFile,
    outputFile,
    timeoutMs: timeoutMinutes * 60 * 1000,
    ignoreScripts: effectiveIgnoreScripts,
    lockWrites: true,
    env,
    checkTimeoutMs: options.checkTimeoutMs,
  });

  if (res.launched && options.runDir && options.repo && options.slug) {
    try {
      const statsOutcome = collectSpawnStats(res.harness, res.sessionId, res.stdout, { env });
      const workerMeta =
        options.role === "worker"
          ? {
              harness: res.harness,
              ...(res.model ? { model: res.model } : {}),
              ...(res.effort ? { effort: res.effort } : {}),
            }
          : undefined;
      recordCandidateUsage(
        options.runDir,
        options.repo,
        options.slug,
        options.role,
        (prev) => addSpawnUsage(prev, statsOutcome, res.harness),
        workerMeta,
      );
    } catch {
      // Usage stats are best-effort and must never fail a spawn.
    }
  }

  let tampered: string | undefined;
  if (options.role === "verifier" && beforeSnapshot) {
    const afterSnapshot = await snapshotVerifierInputs(options.worktreeDir, proofDir, [
      logFile,
      ...(outputFile ? [outputFile] : []),
    ]);
    tampered = describeTampering(beforeSnapshot, afterSnapshot) ?? undefined;
  }

  if (options.role !== "verifier") {
    if (!res.ok) {
      recordFailure(
        "failed",
        res.error ??
          (res.timedOut
            ? `Worker timed out after ${timeoutMinutes}m`
            : `Worker exited with code ${res.exitCode}`),
      );
    }
    return {
      ok: res.ok,
      role: options.role,
      harness: res.harness,
      model: res.model,
      effort: res.effort,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      sessionId: res.sessionId,
      resolvedModels: res.resolvedModels,
      warnings: res.warnings,
      logFile: res.logFile,
      outputFile: res.outputFile,
      error: res.error,
    };
  }

  // Verifier post-processing: tamper check + strict VERDICT/HEAD_SHA parsing.
  const nowIso = new Date().toISOString();

  if (tampered) {
    const err = `Blind Verifier tampered with judged inputs: ${tampered}. Verdict discarded.`;
    recordFailure("failed", err);
    return {
      ok: false,
      role: "verifier",
      harness: res.harness,
      model: res.model,
      effort: res.effort,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      sessionId: res.sessionId,
      logFile: res.logFile,
      outputFile: res.outputFile,
      tampered,
      error: err,
    };
  }

  if (!res.ok) {
    const err =
      res.error ??
      (res.timedOut
        ? `Verifier timed out after ${timeoutMinutes}m`
        : `Verifier exited with code ${res.exitCode}`);
    recordFailure(res.launched ? "failed" : "unverified", err);
    return {
      ok: false,
      role: "verifier",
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

  const parsed = parseVerifierOutput(res.outputText);
  if (parsed.error || !parsed.verdict) {
    const err = parsed.error ?? "Unparseable verifier output (treated as REJECT)";
    recordFailure("failed", err);
    return {
      ok: false,
      role: "verifier",
      harness: res.harness,
      model: res.model,
      effort: res.effort,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      sessionId: res.sessionId,
      logFile: res.logFile,
      outputFile: res.outputFile,
      error: err,
    };
  }

  if (!isFullCommitSha(parsed.headSha)) {
    const err = "Verifier output is missing a valid 40-char HEAD_SHA line (treated as REJECT).";
    recordFailure("failed", err);
    return {
      ok: false,
      role: "verifier",
      harness: res.harness,
      model: res.model,
      effort: res.effort,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      sessionId: res.sessionId,
      logFile: res.logFile,
      outputFile: res.outputFile,
      error: err,
    };
  }
  if (options.headSha && parsed.headSha.toLowerCase() !== options.headSha.toLowerCase()) {
    const err = `Verifier HEAD_SHA (${parsed.headSha}) does not match expected HEAD (${options.headSha})`;
    recordFailure("failed", err);
    return {
      ok: false,
      role: "verifier",
      harness: res.harness,
      model: res.model,
      effort: res.effort,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      sessionId: res.sessionId,
      logFile: res.logFile,
      outputFile: res.outputFile,
      error: err,
    };
  }
  const effectiveSha = parsed.headSha.toLowerCase();

  if (outputFile && !existsSync(outputFile)) {
    writeFileSync(outputFile, res.outputText, "utf8");
  }

  const roundEntry: VerifierRoundRecord = {
    round: roundNumber,
    verdict: parsed.verdict,
    headSha: effectiveSha.toLowerCase(),
    ...(parsed.summary ? { summary: parsed.summary } : {}),
    findings: parsed.findings,
    harness: res.harness,
    ...(res.model ? { model: res.model } : {}),
    ...(res.effort ? { effort: res.effort } : {}),
    isolation: "guarded",
    recordedAt: nowIso,
  };

  const record: VerifierRecord = {
    verdict: parsed.verdict,
    headSha: effectiveSha.toLowerCase(),
    ...(parsed.summary ? { summary: parsed.summary } : {}),
    findings: parsed.findings,
    harness: res.harness,
    ...(res.model ? { model: res.model } : {}),
    ...(res.effort ? { effort: res.effort } : {}),
    isolation: "guarded",
    round: roundNumber,
    rounds: [...(prevRecord?.rounds ?? []), roundEntry],
    ...(outputFile ? { verifierFile: outputFile } : {}),
    recordedAt: nowIso,
  };

  if (options.runDir && options.repo && options.slug) {
    writeVerifierRecord(options.runDir, options.repo, options.slug, record);
    const nextPhase = phaseAfterVerdict(parsed.verdict) ?? "verifying";
    upsertCandidateState(options.runDir, options.repo, options.slug, {
      phase: nextPhase,
      headSha: record.headSha,
      message: undefined,
    });
    appendEvent(options.runDir, {
      ts: nowIso,
      type: "verifier",
      repo: options.repo,
      slug: candidateSlug(options.slug),
      phase: parsed.verdict,
      message: `Round ${roundNumber}: ${parsed.verdict} at ${record.headSha.slice(0, 8)}${parsed.summary ? ` — ${parsed.summary}` : ""}`,
    });
    if (nextPhase !== "verifying") {
      // Log the step change too, so the monitor's timeline sees the verify step end.
      appendEvent(options.runDir, {
        ts: nowIso,
        type: "candidate-phase",
        repo: options.repo,
        slug: candidateSlug(options.slug),
        phase: nextPhase,
        ...(nextPhase === "working"
          ? { message: `Changes requested in round ${roundNumber}; back to the worker` }
          : {}),
      });
    }
  }

  return {
    ok: true,
    role: "verifier",
    harness: res.harness,
    model: res.model,
    effort: res.effort,
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    durationMs: res.durationMs,
    sessionId: res.sessionId,
    resolvedModels: res.resolvedModels,
    warnings: res.warnings,
    logFile: res.logFile,
    outputFile: res.outputFile,
    verifier: record,
  };
}

export async function cliSpawn(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["check", "probe", "ignore-scripts", "help"],
    valueFlags: [
      "role",
      "spec",
      "worktree",
      "verify-worktree",
      "prompt-file",
      "run-dir",
      "repo",
      "slug",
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
        "  cli.ts spawn --check [--probe] [--role <worker|verifier>] [--spec <harness[:model][@effort]>] [--config <path>]",
        "  cli.ts spawn --role <worker|verifier> --worktree <dir> --prompt-file <file>",
        "               [--verify-worktree <dir>] [--spec <spec>] [--run-dir <dir> --repo <o/r> --slug <slug>]",
        "               [--head-sha <40-hex>] [--timeout-minutes N] [--config <path>]",
      ].join("\n"),
    );
    return;
  }

  const roleRaw = getStringFlag(flags, "role");
  let role: SpawnRole | undefined;
  if (roleRaw) {
    if (!isValidRole(roleRaw)) throw new UsageError(`Invalid --role "${roleRaw}" (worker | verifier)`);
    role = roleRaw;
  }

  if (getBoolFlag(flags, "check")) {
    const detected = await detectRepoFromCwd(process.cwd());
    const repo = getStringFlag(flags, "repo") ?? detected?.repo;
    const res = await runSpawnCheck({
      role,
      spec: getStringFlag(flags, "spec"),
      probe: getBoolFlag(flags, "probe") === true,
      configPath: getStringFlag(flags, "config"),
      repo,
      repoRoot: repoRootForTarget(detected, repo),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (!role) throw new UsageError("--role <worker|verifier> is required");
  const worktreeDir = getStringFlag(flags, "worktree");
  const promptFile = getStringFlag(flags, "prompt-file");
  if (!worktreeDir || !promptFile) {
    throw new UsageError("--worktree and --prompt-file are required");
  }
  const prompt = readFileSync(promptFile, "utf8");
  const specRaw = getStringFlag(flags, "spec");

  const res = await runSpawn({
    role,
    worktreeDir,
    verifyWorktreeDir: getStringFlag(flags, "verify-worktree"),
    prompt,
    spec: specRaw ? parseHarnessSpec(specRaw, role) : undefined,
    runDir: getStringFlag(flags, "run-dir"),
    repo: getStringFlag(flags, "repo"),
    slug: getStringFlag(flags, "slug"),
    headSha: getStringFlag(flags, "head-sha"),
    logFile: getStringFlag(flags, "log-file"),
    outputFile: getStringFlag(flags, "output-file"),
    timeoutMinutes: getNumberFlag(flags, "timeout-minutes"),
    ignoreScripts: getBoolFlag(flags, "ignore-scripts"),
    configPath: getStringFlag(flags, "config"),
  });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}

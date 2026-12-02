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
  checkHarnessReadiness,
  formatAgentLabel,
  getCliVersion,
  harnessSpecFromRoleConfig,
  invokeHarness,
  parseHarnessSpec,
  probeHarness,
  type HarnessReadiness,
  type HarnessSpec,
} from "../lib/harnesses.ts";
import { isFullCommitSha, parseVerifierOutput } from "../lib/security.ts";
import {
  prDirPath,
  readPrState,
  upsertPrState,
  verifierMdPath,
  writeVerifierRecord,
} from "../lib/state.ts";
import type {
  AgentRoleConfig,
  RunAgentRecord,
  SpawnRole,
  VerifierRecord,
} from "../lib/types.ts";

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
  /** Run a live probe request per external role (model, effort, sign-in). */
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
): Promise<{ ok: boolean; results: Record<string, HarnessReadiness> }> {
  const env = options.env ?? process.env;
  const results: Record<string, HarnessReadiness> = {};
  const check = (spec: HarnessSpec) =>
    options.probe
      ? probeHarness(spec, {
          env,
          timeoutMs: options.probeTimeoutMs,
          checkTimeoutMs: options.checkTimeoutMs,
        })
      : checkHarnessReadiness(spec, {
          env,
          checkTimeoutMs: options.checkTimeoutMs,
        });

  if (options.spec) {
    const parsed = parseHarnessSpec(options.spec);
    const key = options.role ?? options.spec;
    results[key] = await check(parsed);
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
    const checked = await Promise.all(
      roles.map((role) => {
        const roleCfg = cfg.agents.roles[role] ?? {
          harness: cfg.agents.default_harness,
        };
        return check(harnessSpecFromRoleConfig(roleCfg));
      }),
    );
    roles.forEach((role, i) => {
      results[role] = checked[i];
    });
  }

  const ok = Object.values(results).every((r) => r.ready);
  return { ok, results };
}

const ALL_ROLES: SpawnRole[] = ["worker", "verifier", "triage"];

/**
 * Resolves every agent role for a new run and, when `probe` is set, sends one
 * live request per distinct external harness/model/effort to prove it works.
 * Returns the provenance records `init-run` stores in `run.json`.
 *
 * - `probe: true` (default for dry-run, pr-only, autonomous): any failing role
 *   makes `ok` false.
 * - `probe: false, enforce: true` (`--skip-preflight`): only checks the CLI exists.
 * - `enforce: false` (plan-only, which never spawns workers or verifiers):
 *   records the settings without failing.
 */
export async function preflightRunAgents(options: {
  agents: { default_harness: string; roles: Partial<Record<SpawnRole, AgentRoleConfig>> };
  probe: boolean;
  enforce: boolean;
  env?: NodeJS.ProcessEnv;
  probeTimeoutMs?: number;
  checkTimeoutMs?: number;
}): Promise<{
  ok: boolean;
  agents: Partial<Record<SpawnRole, RunAgentRecord>>;
  results: Partial<Record<SpawnRole, HarnessReadiness>>;
}> {
  const env = options.env ?? process.env;
  const specs = ALL_ROLES.map((role) => ({
    role,
    spec: harnessSpecFromRoleConfig(
      options.agents.roles[role] ?? { harness: options.agents.default_harness },
    ),
  }));

  // Identical specs (e.g. worker and triage on the same model) share one probe.
  const pending = new Map<string, Promise<HarnessReadiness>>();
  const checkOnce = (spec: HarnessSpec): Promise<HarnessReadiness> => {
    const key = `${spec.harness}\u0000${spec.model ?? ""}\u0000${spec.effort ?? ""}`;
    let p = pending.get(key);
    if (!p) {
      p = (async () => {
        if (options.probe) {
          return probeHarness(spec, {
            env,
            timeoutMs: options.probeTimeoutMs,
            checkTimeoutMs: options.checkTimeoutMs,
          });
        }
        const r = await checkHarnessReadiness(spec, {
          env,
          checkTimeoutMs: options.checkTimeoutMs,
        });
        if (r.ready && r.cliPath) {
          const cliVersion = await getCliVersion(spec.harness, r.cliPath, env);
          if (cliVersion) return { ...r, cliVersion };
        }
        return r;
      })();
      pending.set(key, p);
    }
    return p;
  };

  const checked = await Promise.all(specs.map(({ spec }) => checkOnce(spec)));
  const agents: Partial<Record<SpawnRole, RunAgentRecord>> = {};
  const results: Partial<Record<SpawnRole, HarnessReadiness>> = {};
  let ok = true;
  specs.forEach(({ role, spec }, i) => {
    const r = checked[i];
    results[role] = r;
    if (options.enforce && !r.ready) ok = false;
    agents[role] = {
      harness: spec.harness,
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.effort ? { effort: spec.effort } : {}),
      ...(r.cliPath ? { cliPath: r.cliPath } : {}),
      ...(r.cliVersion ? { cliVersion: r.cliVersion } : {}),
      preflight:
        spec.harness === "native"
          ? "native"
          : r.probe?.ok
            ? "passed"
            : "skipped",
      ...(r.probe?.resolvedModels ? { resolvedModels: r.probe.resolvedModels } : {}),
    };
  });
  return { ok, agents, results };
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
  resolvedModels?: string[];
  warnings?: string[];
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
        ...(spec.effort ? { verifierEffort: spec.effort } : {}),
        message: `Running blind verifier (${formatAgentLabel(spec)})`,
      });
    } else {
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        harness: spec.harness,
        ...(spec.model ? { model: spec.model } : {}),
        ...(spec.effort ? { effort: spec.effort } : {}),
        message: `Running ${options.role} (${formatAgentLabel(spec)})`,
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
    // The Blind Verifier only reads the diff and evidence; deny it write access
    // where the harness supports a sandbox (untrusted release notes are in its prompt).
    readOnly: options.role === "verifier",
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
      ...(res.resolvedModels ? { resolvedModels: res.resolvedModels } : {}),
      ...(res.warnings ? { warnings: res.warnings } : {}),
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
      logFile: res.logFile,
      outputFile: res.outputFile,
      error,
    });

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
      };
      writeVerifierRecord(options.runDir, options.repo, options.prNumber, verifier);
      upsertPrState(options.runDir, options.repo, options.prNumber, {
        verifierVerdict: verifier.verdict,
        verifierApprovedSha: verifier.verdict === "APPROVE" ? normalizedSha : null,
        verifierHarness: res.harness,
        ...(res.model ? { verifierModel: res.model } : {}),
        ...(res.effort ? { verifierEffort: res.effort } : {}),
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
    logFile: res.logFile,
    outputFile: res.outputFile,
    ...(verifier ? { verifier } : {}),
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
        "  --check                         Verify harness CLI availability (and Antigravity CLI sign-in)",
        "  --probe                         With --check: send one tiny live request per external role to",
        "                                  confirm sign-in, model, and effort actually work (costs one call each)",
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

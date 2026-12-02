import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { buildScrubbedEnv } from "./security.ts";
import type { AgentRoleConfig, HarnessName } from "./types.ts";

export const SUPPORTED_HARNESSES: ReadonlySet<HarnessName> = new Set([
  "native",
  "codex",
  "claude",
  "pi",
  "antigravity",
]);

export interface HarnessSpec {
  harness: HarnessName;
  model?: string;
  effort?: string;
}

export interface HarnessReadiness {
  harness: HarnessName;
  model?: string;
  effort?: string;
  ready: boolean;
  cliPath?: string;
  problem?: string;
  note?: string;
}

export interface SpawnHarnessOptions {
  spec: HarnessSpec;
  prompt: string;
  cwd: string;
  logFile: string;
  outputFile?: string;
  timeoutMs?: number;
  ignoreScripts?: boolean;
  env?: NodeJS.ProcessEnv;
  checkTimeoutMs?: number;
}

export interface SpawnHarnessResult {
  ok: boolean;
  harness: HarnessName;
  model?: string;
  effort?: string;
  cliPath?: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  sessionId?: string;
  outputText: string;
  logFile: string;
  outputFile?: string;
  error?: string;
}

export function isSupportedHarness(name: string): name is HarnessName {
  return SUPPORTED_HARNESSES.has(name as HarnessName);
}

/**
 * Parses `harness[:model[:effort]]` (e.g. `codex:gpt-6.2-sol:high`, `claude:opus`,
 * `pi:anthropic/claude-sonnet-5-5:medium`, `antigravity:gemini-4-neon:high`).
 */
export function parseHarnessSpec(raw: string): HarnessSpec {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Harness spec must not be empty");
  }
  const parts = trimmed.split(":");
  if (parts.length > 3) {
    throw new Error(
      `Invalid harness spec "${raw}" (expected harness[:model[:effort]])`,
    );
  }
  const [harnessRaw, modelRaw, effortRaw] = parts;
  const harness = harnessRaw.trim();
  if (!isSupportedHarness(harness)) {
    throw new Error(
      `Unsupported harness "${harness}" (supported: ${Array.from(SUPPORTED_HARNESSES).join(", ")})`,
    );
  }
  const model = modelRaw?.trim() || undefined;
  const effort = effortRaw?.trim() || undefined;
  return {
    harness,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function harnessSpecFromRoleConfig(config: AgentRoleConfig): HarnessSpec {
  const harness = config.harness.trim();
  if (!isSupportedHarness(harness)) {
    throw new Error(
      `Unsupported harness "${harness}" in config (supported: ${Array.from(SUPPORTED_HARNESSES).join(", ")})`,
    );
  }
  return {
    harness,
    ...(config.model ? { model: config.model } : {}),
    ...(config.effort ? { effort: config.effort } : {}),
  };
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const pathVal = env.PATH ?? "";
  for (const dir of pathVal.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function getT3Homes(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || homedir();
  const xdgData = env.XDG_DATA_HOME || join(home, ".local", "share");
  const candidates = [env.T3CODE_HOME, join(home, ".t3"), join(xdgData, "t3")];
  return Array.from(
    new Set(candidates.filter((c): c is string => Boolean(c && c.trim()))),
  );
}

function detectPlatformArch(): { os: string; arch: string; exe: string } | null {
  let os: string;
  switch (process.platform) {
    case "linux":
      os = "linux";
      break;
    case "darwin":
      os = "darwin";
      break;
    case "win32":
      os = "win32";
      break;
    default:
      return null;
  }
  let arch: string;
  switch (process.arch) {
    case "x64":
      arch = "x64";
      break;
    case "arm64":
      arch = "arm64";
      break;
    default:
      return null;
  }
  return { os, arch, exe: os === "win32" ? "agy.exe" : "antigravity" };
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child signal if process group already exited.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

function runProcessCapture(
  cmd: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessGroup(child.pid, "SIGTERM");
            killTimer = setTimeout(() => {
              killProcessGroup(child.pid, "SIGKILL");
            }, 1000);
            killTimer.unref();
          }, options.timeoutMs)
        : undefined;
    timer?.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        stdout,
        stderr: stderr || err.message,
        exitCode: 127,
        timedOut,
      });
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        stdout,
        stderr,
        exitCode: timedOut ? 124 : (code ?? 1),
        timedOut,
      });
    });
  });
}

function t3AntigravitySignedIn(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const t3Home of getT3Homes(env)) {
    const base = join(t3Home, "userdata", "providers", "antigravity");
    if (!existsSync(base)) continue;
    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const tokenFile of ["antigravity-oauth-token", "acp_token.json"]) {
          const p = join(base, entry.name, "antigravity-acp", tokenFile);
          if (existsSync(p) && statSync(p).size > 0) return true;
        }
      }
    } catch {
      // Ignore unreadable profile directories.
    }
  }
  return false;
}

/**
 * Locates the Antigravity CLI following the same discovery order as
 * `independent-pr-review`: `$ANTIGRAVITY_CLI`, `agy` or `antigravity` on PATH
 * (verifying `--help` mentions `--print`), then T3 Code's managed copy under
 * `<T3 home>/tools/antigravity-acp/<os>-<arch>/active.json`.
 */
export async function findAntigravityCli(
  env: NodeJS.ProcessEnv = process.env,
  checkTimeoutMs = 60_000,
): Promise<string | null> {
  if (env.ANTIGRAVITY_CLI) {
    return isExecutableFile(env.ANTIGRAVITY_CLI) ? env.ANTIGRAVITY_CLI : null;
  }

  for (const name of ["agy", "antigravity"]) {
    const cand = findExecutableOnPath(name, env);
    if (!cand) continue;
    const help = await runProcessCapture(cand, ["--help"], {
      env,
      timeoutMs: checkTimeoutMs,
    });
    if (`${help.stdout}\n${help.stderr}`.includes("--print")) {
      return cand;
    }
  }

  const plat = detectPlatformArch();
  if (!plat) return null;

  for (const t3Home of getT3Homes(env)) {
    const dir = join(t3Home, "tools", "antigravity-acp", `${plat.os}-${plat.arch}`);
    const activePath = join(dir, "active.json");
    if (!existsSync(activePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(activePath, "utf8")) as {
        releaseId?: string;
      };
      if (parsed.releaseId) {
        const exePath = join(dir, "versions", parsed.releaseId, plat.exe);
        if (isExecutableFile(exePath)) return exePath;
      }
    } catch {
      // Ignore malformed active.json.
    }
  }

  return null;
}

async function checkAntigravityProblem(
  cliPath: string | null,
  env: NodeJS.ProcessEnv,
  checkTimeoutMs: number,
): Promise<string | null> {
  if (!cliPath) {
    return "Antigravity CLI not found. Set up Antigravity in T3 Code, install Google's standalone agy CLI, or set ANTIGRAVITY_CLI to the CLI's path.";
  }
  const probe = await runProcessCapture(cliPath, ["models"], {
    env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
    timeoutMs: checkTimeoutMs,
  });
  const combined = `${probe.stdout}\n${probe.stderr}`;
  if (!combined.includes("Please sign in")) {
    if (probe.exitCode === 0) return null;
    if (probe.timedOut) {
      const secs = Math.max(1, Math.round(checkTimeoutMs / 1000));
      return `Could not check the Antigravity CLI: ${cliPath} models timed out after ${secs}s. Check the network connection and try again.`;
    }
    const firstLine =
      combined
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith("Fetching")) ?? "";
    return `Could not check the Antigravity CLI: ${cliPath} models exited ${probe.exitCode}${firstLine ? `: ${firstLine}` : ""}`;
  }
  if (t3AntigravitySignedIn(env)) {
    return `Antigravity CLI is not signed in. Being signed in to Antigravity in T3 Code does not count: run ${cliPath} in a terminal, open the Google link it shows, and sign in once per machine.`;
  }
  return `Antigravity CLI is not signed in. Run ${cliPath} in a terminal, open the Google link it shows, and sign in once per machine.`;
}

export async function checkHarnessReadiness(
  spec: HarnessSpec,
  options: {
    env?: NodeJS.ProcessEnv;
    checkTimeoutMs?: number;
  } = {},
): Promise<HarnessReadiness> {
  const env = options.env ?? process.env;
  const envTimeout = Number(env.RENOVATE_UPDATE_DEPENDENCIES_CHECK_TIMEOUT);
  const checkTimeoutMs =
    options.checkTimeoutMs ??
    (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout * 1000 : 60_000);

  if (spec.harness === "native") {
    return {
      ...spec,
      ready: true,
      note: "Uses the host harness's built-in subagent/delegation tool.",
    };
  }

  if (spec.harness === "antigravity") {
    const cliPath = await findAntigravityCli(env, checkTimeoutMs);
    const problem = await checkAntigravityProblem(cliPath, env, checkTimeoutMs);
    return {
      ...spec,
      ready: problem === null,
      ...(cliPath ? { cliPath } : {}),
      ...(problem ? { problem } : {}),
    };
  }

  const cliPath = findExecutableOnPath(spec.harness, env);
  if (!cliPath) {
    return {
      ...spec,
      ready: false,
      problem: `${spec.harness} CLI not found on PATH`,
    };
  }
  return {
    ...spec,
    ready: true,
    cliPath,
  };
}

/**
 * Invokes an external headless CLI harness (`codex`, `claude`, `pi`, `antigravity`),
 * streaming stdout/stderr live into `logFile`, enforcing `timeoutMs`, scrubbing
 * repo/registry credentials and Claude nested-session markers, and extracting
 * the final markdown response.
 */
export async function invokeHarness(
  options: SpawnHarnessOptions,
): Promise<SpawnHarnessResult> {
  const startedAt = Date.now();
  const baseEnv = options.env ?? process.env;
  const { spec } = options;

  if (spec.harness === "native") {
    return {
      ok: false,
      harness: "native",
      model: spec.model,
      effort: spec.effort,
      exitCode: 2,
      timedOut: false,
      durationMs: 0,
      outputText: "",
      logFile: options.logFile,
      outputFile: options.outputFile,
      error:
        "Harness is configured as 'native'. Dispatch via the host agent's native subagent/delegation tool instead of `cli.ts spawn`.",
    };
  }

  const readiness = await checkHarnessReadiness(spec, {
    env: baseEnv,
    checkTimeoutMs: options.checkTimeoutMs,
  });
  if (!readiness.ready || !readiness.cliPath) {
    return {
      ok: false,
      harness: spec.harness,
      model: spec.model,
      effort: spec.effort,
      cliPath: readiness.cliPath,
      exitCode: 1,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      outputText: "",
      logFile: options.logFile,
      outputFile: options.outputFile,
      error: `setup needed: ${readiness.problem ?? `${spec.harness} CLI unavailable`}`,
    };
  }

  const cliPath = readiness.cliPath;
  mkdirSync(dirname(options.logFile), { recursive: true });
  if (options.outputFile) {
    mkdirSync(dirname(options.outputFile), { recursive: true });
  }

  const scrubbedEnv = buildScrubbedEnv(baseEnv, {
    mode: "harness",
    ignoreScripts: options.ignoreScripts ?? true,
    overrides:
      spec.harness === "antigravity"
        ? { AGY_CLI_DISABLE_AUTO_UPDATE: "1" }
        : undefined,
  });

  const sessionId = randomUUID();
  const codexOutPath =
    spec.harness === "codex"
      ? options.outputFile ?? `${options.logFile}.last.md`
      : undefined;

  let args: string[];
  let stdinPrompt: string | null = null;
  switch (spec.harness) {
    case "codex":
      // Pass prompt on stdin via `-` to avoid Linux's 128 KiB single-argv E2BIG limit.
      args = [
        "exec",
        "--dangerously-bypass-approvals-and-sandbox",
        "--json",
        ...(spec.model ? ["-m", spec.model] : []),
        ...(spec.effort ? ["-c", `model_reasoning_effort="${spec.effort}"`] : []),
        "-o",
        codexOutPath!,
        "-",
      ];
      stdinPrompt = options.prompt;
      break;
    case "claude":
      // `claude -p` reads the prompt from stdin when no positional prompt is given.
      args = [
        "-p",
        "--dangerously-skip-permissions",
        "--output-format",
        "json",
        "--session-id",
        sessionId,
        ...(spec.model ? ["--model", spec.model] : []),
        ...(spec.effort ? ["--effort", spec.effort] : []),
      ];
      stdinPrompt = options.prompt;
      break;
    case "pi":
      // `pi -p` reads piped stdin when no positional message is passed.
      args = [
        "-p",
        "--session-id",
        `renovate-deps-${sessionId}`,
        ...(spec.model ? ["--model", spec.model] : []),
        ...(spec.effort ? ["--thinking", spec.effort] : []),
      ];
      stdinPrompt = options.prompt;
      break;
    case "antigravity":
      args = [
        "--dangerously-skip-permissions",
        "--output-format",
        "json",
        ...(spec.model ? ["--model", spec.model] : []),
        ...(spec.effort ? ["--effort", spec.effort] : []),
        `--print=${options.prompt}`,
      ];
      break;
  }

  const logStream = createWriteStream(options.logFile, { flags: "a" });
  logStream.write(
    `\n=== spawn ${spec.harness}${spec.model ? `:${spec.model}` : ""}${spec.effort ? `:${spec.effort}` : ""} at ${new Date().toISOString()} ===\n`,
  );

  const timeoutMs = options.timeoutMs ?? 45 * 60 * 1000;

  const execRes = await new Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
    timedOut: boolean;
    spawnError?: string;
  }>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cliPath, args, {
        cwd: options.cwd,
        env: scrubbedEnv,
        detached: process.platform !== "win32",
        stdio: [stdinPrompt !== null ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const msg = (err as Error).message || String(err);
      logStream.write(`\n[spawn error] ${msg}\n`);
      logStream.end(() => {
        resolve({
          stdout: "",
          stderr: msg,
          exitCode: 1,
          timedOut: false,
          spawnError: msg,
        });
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: {
      stdout: string;
      stderr: string;
      exitCode: number;
      timedOut: boolean;
      spawnError?: string;
    }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      logStream.end(() => resolve(result));
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            logStream.write(
              `\n[timeout] exceeded ${timeoutMs}ms; sending SIGTERM...\n`,
            );
            killProcessGroup(child.pid, "SIGTERM");
            killTimer = setTimeout(() => {
              logStream.write("[timeout] still alive; sending SIGKILL...\n");
              killProcessGroup(child.pid, "SIGKILL");
            }, 1000);
            killTimer.unref();
          }, timeoutMs)
        : undefined;
    timer?.unref();

    if (stdinPrompt !== null && child.stdin) {
      child.stdin.on("error", () => {
        // Child may exit before consuming all of stdin (EPIPE).
      });
      child.stdin.end(stdinPrompt, "utf8");
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      logStream.write(text);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderr += text;
      logStream.write(text);
    });

    child.on("error", (err) => {
      logStream.write(`\n[spawn error] ${err.message}\n`);
      finish({
        stdout,
        stderr: stderr || err.message,
        exitCode: 127,
        timedOut,
        spawnError: err.message,
      });
    });

    child.on("close", (code) => {
      logStream.write(
        `\n=== exited ${timedOut ? 124 : (code ?? 1)} at ${new Date().toISOString()} ===\n`,
      );
      finish({
        stdout,
        stderr,
        exitCode: timedOut ? 124 : (code ?? 1),
        timedOut,
      });
    });
  });

  const durationMs = Date.now() - startedAt;

  if (execRes.spawnError) {
    return {
      ok: false,
      harness: spec.harness,
      model: spec.model,
      effort: spec.effort,
      cliPath,
      exitCode: execRes.exitCode,
      timedOut: false,
      durationMs,
      outputText: "",
      logFile: options.logFile,
      outputFile: options.outputFile,
      error: `Failed to spawn ${spec.harness}: ${execRes.spawnError} (see ${options.logFile})`,
    };
  }

  if (execRes.timedOut) {
    return {
      ok: false,
      harness: spec.harness,
      model: spec.model,
      effort: spec.effort,
      cliPath,
      exitCode: 124,
      timedOut: true,
      durationMs,
      outputText: "",
      logFile: options.logFile,
      outputFile: options.outputFile,
      error: `${spec.harness} timed out after ${Math.round(timeoutMs / 1000)}s (see ${options.logFile})`,
    };
  }

  let outputText = "";
  let resolvedSessionId: string | undefined;
  let error: string | undefined;

  if (spec.harness === "codex") {
    for (const line of execRes.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const evt = JSON.parse(trimmed) as { type?: string; thread_id?: string };
        if (evt.type === "thread.started" && evt.thread_id) {
          resolvedSessionId = evt.thread_id;
          break;
        }
      } catch {
        // Ignore non-JSON log lines.
      }
    }
    if (codexOutPath && existsSync(codexOutPath)) {
      outputText = readFileSync(codexOutPath, "utf8");
    }
    if (execRes.exitCode !== 0) {
      error = `codex exited ${execRes.exitCode} (see ${options.logFile})`;
    }
  } else if (spec.harness === "claude") {
    resolvedSessionId = sessionId;
    if (execRes.exitCode !== 0) {
      error = `claude exited ${execRes.exitCode} (see ${options.logFile})`;
    } else {
      try {
        const parsed = JSON.parse(execRes.stdout.trim()) as {
          is_error?: boolean;
          result?: string;
          error?: string;
        };
        if (parsed.is_error) {
          error = `claude returned error: ${parsed.result || parsed.error || "unknown"}`;
        } else {
          outputText = parsed.result ?? "";
        }
      } catch {
        error = `Failed to parse claude JSON output (see ${options.logFile})`;
      }
    }
  } else if (spec.harness === "pi") {
    resolvedSessionId = `renovate-deps-${sessionId}`;
    outputText = execRes.stdout;
    if (execRes.exitCode !== 0) {
      error = `pi exited ${execRes.exitCode} (see ${options.logFile})`;
    }
  } else if (spec.harness === "antigravity") {
    const combined = `${execRes.stdout}\n${execRes.stderr}`;
    if (/^Authentication required/m.test(combined)) {
      error = `setup needed: Antigravity CLI is not signed in. Run ${cliPath} in a terminal and sign in.`;
    } else if (execRes.exitCode !== 0) {
      let detail = "";
      try {
        const parsed = JSON.parse(execRes.stdout.trim()) as { error?: string };
        if (parsed.error) detail = `: ${parsed.error}`;
      } catch {
        // Not JSON.
      }
      error = `antigravity exited ${execRes.exitCode}${detail} (see ${options.logFile})`;
    } else {
      try {
        const parsed = JSON.parse(execRes.stdout.trim()) as {
          status?: string;
          response?: string;
          conversation_id?: string;
          error?: string;
        };
        if (parsed.status !== "SUCCESS") {
          error = `antigravity failed: ${parsed.error || parsed.status || "unknown"} (see ${options.logFile})`;
        } else {
          outputText = parsed.response ?? "";
          resolvedSessionId = parsed.conversation_id;
        }
      } catch {
        error = `Failed to parse antigravity JSON output (see ${options.logFile})`;
      }
    }
  }

  if (!error && options.outputFile && spec.harness !== "codex") {
    writeFileSync(options.outputFile, outputText, "utf8");
  }

  return {
    ok: !error,
    harness: spec.harness,
    model: spec.model,
    effort: spec.effort,
    cliPath,
    exitCode: execRes.exitCode,
    timedOut: false,
    durationMs,
    ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
    outputText,
    logFile: options.logFile,
    ...(options.outputFile ? { outputFile: options.outputFile } : {}),
    ...(error ? { error } : {}),
  };
}

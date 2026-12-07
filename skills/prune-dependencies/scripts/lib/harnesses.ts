import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { buildScrubbedEnv, stripAnsi } from "./security.ts";
import type { AgentRoleConfig, HarnessName, SpawnRole } from "./types.ts";

export const SUPPORTED_HARNESSES: ReadonlySet<HarnessName> = new Set([
  "self",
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

export interface HarnessProbeResult {
  ok: boolean;
  durationMs: number;
  reply?: string;
  resolvedModels?: string[];
  logFile?: string;
}

export interface HarnessReadiness {
  harness: HarnessName;
  model?: string;
  effort?: string;
  ready: boolean;
  cliPath?: string;
  cliVersion?: string;
  problem?: string;
  note?: string;
  probe?: HarnessProbeResult;
}

export interface SpawnHarnessOptions {
  spec: HarnessSpec;
  prompt: string;
  cwd: string;
  logFile: string;
  outputFile?: string;
  timeoutMs?: number;
  ignoreScripts?: boolean;
  readOnly?: boolean;
  lockWrites?: boolean;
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
  launched: boolean;
  resolvedModels?: string[];
  warnings?: string[];
  outputText: string;
  stdout?: string;
  logFile: string;
  outputFile?: string;
  error?: string;
}

function truncate(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function lastMeaningfulLine(text: string): string | undefined {
  const lines = stripAnsi(text)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("{") && !l.startsWith("==="));
  const last = lines.at(-1);
  return last ? truncate(last) : undefined;
}

export function codexFailureDetail(stdout: string): string | undefined {
  let detail: string | undefined;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed) as {
        type?: string;
        message?: string;
        error?: { message?: string };
      };
      if (evt.type === "turn.failed" && evt.error?.message) detail = evt.error.message;
      else if (evt.type === "error" && evt.message) detail = evt.message;
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return detail ? truncate(detail.trim()) : undefined;
}

export function detectIgnoredSettings(harness: HarnessName, output: string): string[] {
  const text = stripAnsi(output);
  const patterns: RegExp[] =
    harness === "claude"
      ? [/Unknown --effort value[^\n]*/]
      : harness === "pi"
        ? [/Invalid thinking level[^\n]*/]
        : [];
  const warnings: string[] = [];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) warnings.push(truncate(m[0].trim()));
  }
  return warnings;
}

export function formatAgentLabel(agent: {
  harness?: string;
  model?: string;
  effort?: string;
  host?: { name?: string; model?: string; effort?: string };
}): string {
  const harness = agent.harness || "native";
  const isHost = harness === "native" || harness === "self";
  const model = agent.model ?? (isHost ? agent.host?.model : "cli default");
  const effort = agent.effort ?? (isHost ? agent.host?.effort : undefined);
  const hostName = agent.host?.name;
  const shown =
    isHost && hostName && hostName !== "unknown"
      ? `${hostName} (${harness})`
      : harness;
  const base = model ? `${shown}/${model}` : shown;
  return effort ? `${base} · ${effort}` : base;
}

export function isSupportedHarness(name: string): name is HarnessName {
  return SUPPORTED_HARNESSES.has(name as HarnessName);
}

/**
 * Parses `harness[:model][@effort]` (primary `prune-dependencies` form) and
 * also accepts `harness[:model[:effort]]` (matching `renovate-update-dependencies`).
 */
export function parseHarnessSpec(raw: string, role?: SpawnRole): HarnessSpec {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Harness spec must not be empty");

  let base = trimmed;
  let effort: string | undefined;
  const atIdx = trimmed.lastIndexOf("@");
  if (atIdx > 0) {
    effort = trimmed.slice(atIdx + 1).trim() || undefined;
    base = trimmed.slice(0, atIdx);
  }

  const parts = base.split(":");
  if (parts.length > 3 || (effort && parts.length > 2)) {
    throw new Error(
      `Invalid harness spec "${raw}" (expected harness[:model][@effort] or harness[:model[:effort]])`,
    );
  }
  const harness = parts[0].trim();
  if (!isSupportedHarness(harness)) {
    throw new Error(
      `Unsupported harness "${harness}" (supported: ${Array.from(SUPPORTED_HARNESSES).join(", ")})`,
    );
  }
  if (role === "verifier" && harness === "self") {
    throw new Error(
      `Verifier harness cannot be "self" (the session never verifies its own work)`,
    );
  }
  const model = parts[1]?.trim() || undefined;
  if (!effort && parts[2]?.trim()) effort = parts[2].trim();
  return {
    harness,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function harnessSpecFromRoleConfig(config: AgentRoleConfig, role?: SpawnRole): HarnessSpec {
  const harness = config.harness.trim();
  if (!isSupportedHarness(harness)) {
    throw new Error(
      `Unsupported harness "${harness}" in config (supported: ${Array.from(SUPPORTED_HARNESSES).join(", ")})`,
    );
  }
  if (role === "verifier" && harness === "self") {
    throw new Error(`Verifier harness cannot be "self"`);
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
  return Array.from(
    new Set(
      [env.T3CODE_HOME, join(home, ".t3"), join(xdgData, "t3")].filter(
        (c): c is string => Boolean(c && c.trim()),
      ),
    ),
  );
}

function detectPlatformArch(): { os: string; arch: string; exe: string } | null {
  const os =
    process.platform === "linux" || process.platform === "darwin" || process.platform === "win32"
      ? process.platform
      : null;
  const arch = process.arch === "x64" || process.arch === "arm64" ? process.arch : null;
  if (!os || !arch) return null;
  return { os, arch, exe: os === "win32" ? "agy.exe" : "antigravity" };
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fallback below.
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

export function runProcessCapture(
  cmd: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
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
            killTimer = setTimeout(() => killProcessGroup(child.pid, "SIGKILL"), 1000);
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
      resolve({ stdout, stderr: stderr || err.message, exitCode: 127, timedOut });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ stdout, stderr, exitCode: timedOut ? 124 : (code ?? 1), timedOut });
    });
  });
}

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
    const help = await runProcessCapture(cand, ["--help"], { env, timeoutMs: checkTimeoutMs });
    if (`${help.stdout}\n${help.stderr}`.includes("--print")) return cand;
  }
  const plat = detectPlatformArch();
  if (!plat) return null;
  for (const t3Home of getT3Homes(env)) {
    const dir = join(t3Home, "tools", "antigravity-acp", `${plat.os}-${plat.arch}`);
    const activePath = join(dir, "active.json");
    if (!existsSync(activePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(activePath, "utf8")) as { releaseId?: string };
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

export async function checkHarnessReadiness(
  spec: HarnessSpec,
  options: { env?: NodeJS.ProcessEnv; checkTimeoutMs?: number } = {},
): Promise<HarnessReadiness> {
  const env = options.env ?? process.env;
  const checkTimeoutMs = options.checkTimeoutMs ?? 60_000;

  if (spec.harness === "native" || spec.harness === "self") {
    return {
      ...spec,
      ready: true,
      note:
        spec.harness === "self"
          ? "Runs directly in the invoking session."
          : "Uses the host harness's built-in subagent/delegation tool.",
    };
  }

  if (spec.harness === "antigravity") {
    const cliPath = await findAntigravityCli(env, checkTimeoutMs);
    if (!cliPath) {
      return {
        ...spec,
        ready: false,
        problem: "Antigravity CLI not found (install agy or set ANTIGRAVITY_CLI).",
      };
    }
    const probe = await runProcessCapture(cliPath, ["models"], {
      env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" },
      timeoutMs: checkTimeoutMs,
    });
    const combined = `${probe.stdout}\n${probe.stderr}`;
    if (combined.includes("Please sign in")) {
      return {
        ...spec,
        cliPath,
        ready: false,
        problem: `Antigravity CLI is not signed in. Run ${cliPath} in a terminal and sign in.`,
      };
    }
    if (probe.exitCode !== 0) {
      return {
        ...spec,
        cliPath,
        ready: false,
        problem: `Antigravity CLI check failed (${probe.exitCode}).`,
      };
    }
    return { ...spec, ready: true, cliPath };
  }

  const cliPath = findExecutableOnPath(spec.harness, env);
  if (!cliPath) {
    return { ...spec, ready: false, problem: `${spec.harness} CLI not found on PATH` };
  }
  return { ...spec, ready: true, cliPath };
}

export async function getCliVersion(
  harness: HarnessName,
  cliPath: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 15_000,
): Promise<string | undefined> {
  const res = await runProcessCapture(cliPath, ["--version"], {
    env:
      harness === "antigravity"
        ? { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "1" }
        : buildScrubbedEnv(env, { mode: "harness" }),
    timeoutMs,
  });
  if (res.exitCode !== 0) return undefined;
  const first = stripAnsi(`${res.stdout}\n${res.stderr}`)
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return first ? truncate(first, 100) : undefined;
}

/** Env overrides that strip all GitHub write credentials from verifier subprocesses. */
export function createWriteLock(): { env: Record<string, string>; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "prune-deps-nocreds-"));
  const ghDir = join(dir, "gh");
  mkdirSync(ghDir);
  const gitConfig = join(dir, "gitconfig");
  writeFileSync(gitConfig, "");
  return {
    env: {
      GH_CONFIG_DIR: ghDir,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_SSH_COMMAND: "false",
      GIT_TERMINAL_PROMPT: "0",
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export const PROBE_PROMPT =
  "This is an automated connectivity check. Reply with exactly the word OK and nothing else. Do not run any tools or commands.";

export async function probeHarness(
  spec: HarnessSpec,
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; checkTimeoutMs?: number } = {},
): Promise<HarnessReadiness> {
  const env = options.env ?? process.env;
  const readiness = await checkHarnessReadiness(spec, {
    env,
    checkTimeoutMs: options.checkTimeoutMs,
  });
  if (
    spec.harness === "native" ||
    spec.harness === "self" ||
    !readiness.ready ||
    !readiness.cliPath
  ) {
    return readiness;
  }

  const cliVersion = await getCliVersion(spec.harness, readiness.cliPath, env);
  const dir = mkdtempSync(join(tmpdir(), "prune-deps-probe-"));
  const logFile = join(dir, "probe.log");
  const res = await invokeHarness({
    spec,
    prompt: PROBE_PROMPT,
    cwd: dir,
    logFile,
    outputFile: join(dir, "probe-output.md"),
    timeoutMs: options.timeoutMs ?? 180_000,
    ignoreScripts: true,
    readOnly: true,
    env,
    checkTimeoutMs: options.checkTimeoutMs,
  });

  const reply = res.outputText.trim();
  let problem: string | undefined;
  if (!res.ok) problem = `probe failed: ${res.error ?? "unknown error"}`;
  else if (res.warnings && res.warnings.length > 0) {
    problem = `${spec.harness} ignored a configured setting: ${res.warnings.join("; ")}`;
  } else if (!reply) {
    problem = `probe returned an empty reply (see ${logFile})`;
  }

  if (!problem) rmSync(dir, { recursive: true, force: true });

  return {
    ...readiness,
    ...(cliVersion ? { cliVersion } : {}),
    ready: !problem,
    ...(problem ? { problem } : {}),
    probe: {
      ok: !problem,
      durationMs: res.durationMs,
      ...(reply ? { reply: truncate(reply, 80) } : {}),
      ...(res.resolvedModels?.length ? { resolvedModels: res.resolvedModels } : {}),
      ...(problem ? { logFile } : {}),
    },
  };
}

function knownSessionId(harness: HarnessName, launchId: string, stdout: string): string | undefined {
  if (harness === "claude") return launchId;
  if (harness === "pi") return `prune-deps-${launchId}`;
  if (harness !== "codex") return undefined;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const evt = JSON.parse(trimmed) as { type?: string; thread_id?: string };
      if (evt.type === "thread.started" && evt.thread_id) return evt.thread_id;
    } catch {
      // Ignore.
    }
  }
  return undefined;
}

export async function invokeHarness(options: SpawnHarnessOptions): Promise<SpawnHarnessResult> {
  const startedAt = Date.now();
  const baseEnv = options.env ?? process.env;
  const { spec } = options;

  if (spec.harness === "native" || spec.harness === "self") {
    return {
      ok: false,
      harness: spec.harness,
      model: spec.model,
      effort: spec.effort,
      exitCode: 2,
      timedOut: false,
      durationMs: 0,
      outputText: "",
      logFile: options.logFile,
      outputFile: options.outputFile,
      launched: false,
      error: `Harness is "${spec.harness}". Dispatch via the host agent instead of \`cli.ts spawn\`.`,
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
      launched: false,
      error: `setup needed: ${readiness.problem ?? `${spec.harness} CLI unavailable`}`,
    };
  }

  const cliPath = readiness.cliPath;
  mkdirSync(dirname(options.logFile), { recursive: true });
  if (options.outputFile) mkdirSync(dirname(options.outputFile), { recursive: true });

  const scrubbedEnv = buildScrubbedEnv(baseEnv, {
    mode: "harness",
    ignoreScripts: options.ignoreScripts ?? true,
    overrides: spec.harness === "antigravity" ? { AGY_CLI_DISABLE_AUTO_UPDATE: "1" } : undefined,
  });

  const writeLock = options.lockWrites ? createWriteLock() : null;
  if (writeLock) Object.assign(scrubbedEnv, writeLock.env);

  const sessionId = randomUUID();
  const codexOutPath =
    spec.harness === "codex" ? (options.outputFile ?? `${options.logFile}.last.md`) : undefined;
  if (codexOutPath && existsSync(codexOutPath)) {
    // Never reuse a previous round's output file if Codex exits without writing a new one.
    rmSync(codexOutPath, { force: true });
  }

  let args: string[];
  let stdinPrompt: string | null = null;
  switch (spec.harness) {
    case "codex":
      args = [
        "exec",
        ...(options.readOnly
          ? ["--sandbox", "read-only"]
          : ["--dangerously-bypass-approvals-and-sandbox"]),
        "--skip-git-repo-check",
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
      args = [
        "-p",
        "--session-id",
        `prune-deps-${sessionId}`,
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
    `\n=== spawn ${spec.harness}${spec.model ? `:${spec.model}` : ""}${spec.effort ? `@${spec.effort}` : ""} at ${new Date().toISOString()} ===\n`,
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
      logStream.end(() => resolve({ stdout: "", stderr: msg, exitCode: 1, timedOut: false, spawnError: msg }));
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (r: { stdout: string; stderr: string; exitCode: number; timedOut: boolean; spawnError?: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      logStream.end(() => resolve(r));
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            logStream.write(`\n[timeout] exceeded ${timeoutMs}ms\n`);
            killProcessGroup(child.pid, "SIGTERM");
            killTimer = setTimeout(() => killProcessGroup(child.pid, "SIGKILL"), 1000);
            killTimer.unref();
          }, timeoutMs)
        : undefined;
    timer?.unref();

    if (stdinPrompt !== null && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdinPrompt, "utf8");
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      const t = chunk.toString("utf8");
      stdout += t;
      logStream.write(t);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const t = chunk.toString("utf8");
      stderr += t;
      logStream.write(t);
    });
    child.on("error", (err) => {
      logStream.write(`\n[spawn error] ${err.message}\n`);
      finish({ stdout, stderr: stderr || err.message, exitCode: 127, timedOut, spawnError: err.message });
    });
    child.on("close", (code) => {
      logStream.write(`\n=== exited ${timedOut ? 124 : (code ?? 1)} at ${new Date().toISOString()} ===\n`);
      finish({ stdout, stderr, exitCode: timedOut ? 124 : (code ?? 1), timedOut });
    });
  });
  writeLock?.cleanup();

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
      launched: false,
      error: `Failed to spawn ${spec.harness}: ${execRes.spawnError}`,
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
      sessionId: knownSessionId(spec.harness, sessionId, execRes.stdout),
      launched: true,
      outputText: "",
      stdout: execRes.stdout,
      logFile: options.logFile,
      outputFile: options.outputFile,
      error: `${spec.harness} timed out after ${Math.round(timeoutMs / 1000)}s (see ${options.logFile})`,
    };
  }

  let outputText = "";
  let resolvedSessionId: string | undefined;
  let resolvedModels: string[] | undefined;
  let error: string | undefined;
  const warnings = detectIgnoredSettings(spec.harness, execRes.stderr);

  if (spec.harness === "codex") {
    resolvedSessionId = knownSessionId("codex", sessionId, execRes.stdout);
    if (codexOutPath && existsSync(codexOutPath)) outputText = readFileSync(codexOutPath, "utf8");
    if (execRes.exitCode !== 0) {
      const detail = codexFailureDetail(execRes.stdout) ?? lastMeaningfulLine(execRes.stderr);
      error = `codex exited ${execRes.exitCode}${detail ? `: ${detail}` : ""} (see ${options.logFile})`;
    }
  } else if (spec.harness === "claude") {
    resolvedSessionId = knownSessionId("claude", sessionId, execRes.stdout);
    let parsed: { is_error?: boolean; result?: string; error?: string; modelUsage?: Record<string, unknown> } | undefined;
    try {
      parsed = JSON.parse(execRes.stdout.trim());
    } catch {
      parsed = undefined;
    }
    if (parsed?.modelUsage && typeof parsed.modelUsage === "object") {
      const models = Object.keys(parsed.modelUsage);
      if (models.length > 0) resolvedModels = models;
    }
    const detail = (parsed?.result || parsed?.error || lastMeaningfulLine(execRes.stderr)) ?? "";
    if (execRes.exitCode !== 0) {
      error = `claude exited ${execRes.exitCode}${detail ? `: ${truncate(detail)}` : ""} (see ${options.logFile})`;
    } else if (!parsed) {
      error = `Failed to parse claude JSON output (see ${options.logFile})`;
    } else if (parsed.is_error) {
      error = `claude returned error: ${truncate(detail || "unknown")}`;
    } else {
      outputText = parsed.result ?? "";
    }
  } else if (spec.harness === "pi") {
    resolvedSessionId = knownSessionId("pi", sessionId, execRes.stdout);
    outputText = execRes.stdout;
    if (execRes.exitCode !== 0) {
      const detail = lastMeaningfulLine(execRes.stderr) ?? lastMeaningfulLine(execRes.stdout);
      error = `pi exited ${execRes.exitCode}${detail ? `: ${detail}` : ""} (see ${options.logFile})`;
    }
  } else if (spec.harness === "antigravity") {
    const combined = `${execRes.stdout}\n${execRes.stderr}`;
    if (/^Authentication required/m.test(combined)) {
      error = `setup needed: Antigravity CLI is not signed in. Run ${cliPath} in a terminal and sign in.`;
    } else if (execRes.exitCode !== 0) {
      error = `antigravity exited ${execRes.exitCode} (see ${options.logFile})`;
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
    launched: true,
    ...(resolvedModels ? { resolvedModels } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    outputText,
    stdout: execRes.stdout,
    logFile: options.logFile,
    ...(options.outputFile ? { outputFile: options.outputFile } : {}),
    ...(error ? { error } : {}),
  };
}

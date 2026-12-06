import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getCacheRoot } from "./config.ts";
import {
  checkHarnessReadiness,
  getCliVersion,
  harnessSpecFromRoleConfig,
  probeHarness,
  runProcessCapture,
  type HarnessReadiness,
  type HarnessSpec,
} from "./harnesses.ts";
import { buildScrubbedEnv } from "./security.ts";
import { withFileLock, writeJsonAtomic } from "./state.ts";
import type {
  AgentsConfig,
  RunAgentRecord,
  RunHostRecord,
  SpawnRole,
} from "./types.ts";

export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const PI_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const PROBE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type LiveProbePolicy = "always" | "cached" | "never";

export interface AgentCheckResult extends HarnessReadiness {
  preflight: RunAgentRecord["preflight"];
  probedAt?: string;
  notes?: string[];
  resolvedModels?: string[];
}

interface ProbeCacheEntry {
  probedAt: string;
  resolvedModels?: string[];
}

type ProbeCache = Record<string, ProbeCacheEntry>;

function fingerprint(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

function secretTag(value: string | undefined): string {
  return value ? createHash("sha256").update(value).digest("hex").slice(0, 12) : "";
}

function cachePath(env: NodeJS.ProcessEnv): string {
  return join(getCacheRoot(env), "preflight-cache.json");
}

function readProbeCache(path: string): ProbeCache {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as ProbeCache)
      : {};
  } catch {
    return {};
  }
}

function updateProbeCache(path: string, key: string, entry: ProbeCacheEntry | null): void {
  withFileLock(`${path}.lock`, () => {
    const cur = readProbeCache(path);
    if (entry) cur[key] = entry;
    else delete cur[key];
    writeJsonAtomic(path, cur);
  });
}

async function runOfflineChecks(
  spec: HarnessSpec,
  cliPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ problems: string[]; suspects: string[]; notes: string[]; authFingerprint: string }> {
  const problems: string[] = [];
  const suspects: string[] = [];
  const notes: string[] = [];
  const scrubbed = buildScrubbedEnv(env, { mode: "harness" });

  if (spec.harness === "claude") {
    if (spec.effort && !(CLAUDE_EFFORTS as readonly string[]).includes(spec.effort)) {
      problems.push(
        `Invalid Claude effort "${spec.effort}" (supported: ${CLAUDE_EFFORTS.join(", ")})`,
      );
    }
    const authFingerprint = fingerprint([
      secretTag(env.ANTHROPIC_API_KEY),
      secretTag(env.CLAUDE_CODE_OAUTH_TOKEN),
      env.ANTHROPIC_BASE_URL ?? "",
    ]);
    return { problems, suspects, notes, authFingerprint };
  }

  if (spec.harness === "pi") {
    if (spec.effort && !(PI_THINKING_LEVELS as readonly string[]).includes(spec.effort)) {
      problems.push(
        `Invalid pi thinking level "${spec.effort}" (supported: ${PI_THINKING_LEVELS.join(", ")})`,
      );
    }
    const authFingerprint = fingerprint([
      secretTag(env.PI_API_KEY),
      secretTag(env.ANTHROPIC_API_KEY),
      secretTag(env.OPENAI_API_KEY),
    ]);
    return { problems, suspects, notes, authFingerprint };
  }

  if (spec.harness === "codex") {
    const login = await runProcessCapture(cliPath, ["login", "status"], {
      env: scrubbed,
      timeoutMs,
    });
    const combined = `${login.stdout}\n${login.stderr}`.toLowerCase();
    if (login.exitCode !== 0 && !login.timedOut && /not logged in|signed out/i.test(combined)) {
      problems.push("codex CLI is not signed in. Run `codex login` in a terminal.");
    } else if (login.timedOut) {
      notes.push("`codex login status` timed out; sign-in deferred to live probe.");
    }
    const authFingerprint = fingerprint([
      secretTag(env.OPENAI_API_KEY),
      secretTag(env.CODEX_API_KEY),
      combined.slice(0, 120),
    ]);
    return { problems, suspects, notes, authFingerprint };
  }

  return {
    problems,
    suspects,
    notes,
    authFingerprint: fingerprint([spec.harness, secretTag(env.GEMINI_API_KEY)]),
  };
}

export async function checkAgentSpec(
  spec: HarnessSpec,
  options: {
    live?: LiveProbePolicy;
    env?: NodeJS.ProcessEnv;
    probeTimeoutMs?: number;
    checkTimeoutMs?: number;
    now?: number;
  } = {},
): Promise<AgentCheckResult> {
  const env = options.env ?? process.env;
  const live = options.live ?? "never";
  const now = options.now ?? Date.now();

  if (spec.harness === "native" || spec.harness === "self") {
    const r = await checkHarnessReadiness(spec, { env });
    return { ...r, preflight: spec.harness };
  }

  const readiness = await checkHarnessReadiness(spec, {
    env,
    checkTimeoutMs: options.checkTimeoutMs,
  });
  if (!readiness.ready || !readiness.cliPath) {
    return { ...readiness, preflight: "failed" };
  }

  const cliVersion = await getCliVersion(spec.harness, readiness.cliPath, env);
  const offline = await runOfflineChecks(
    spec,
    readiness.cliPath,
    env,
    options.checkTimeoutMs ?? 15_000,
  );
  if (offline.problems.length > 0) {
    return {
      ...readiness,
      ...(cliVersion ? { cliVersion } : {}),
      ready: false,
      problem: offline.problems.join("; "),
      notes: offline.notes.length > 0 ? offline.notes : undefined,
      preflight: "failed",
    };
  }

  if (live === "never") {
    return {
      ...readiness,
      ...(cliVersion ? { cliVersion } : {}),
      ready: true,
      notes: offline.notes.length > 0 ? offline.notes : undefined,
      preflight: "offline-only",
    };
  }

  const cPath = cachePath(env);
  const key = fingerprint([
    spec.harness,
    spec.model ?? "",
    spec.effort ?? "",
    readiness.cliPath,
    cliVersion ?? "",
    offline.authFingerprint,
  ]);

  if (live === "cached" && offline.suspects.length === 0) {
    const cached = readProbeCache(cPath)[key];
    if (cached && now - Date.parse(cached.probedAt) < PROBE_CACHE_TTL_MS) {
      return {
        ...readiness,
        ...(cliVersion ? { cliVersion } : {}),
        ready: true,
        probedAt: cached.probedAt,
        resolvedModels: cached.resolvedModels,
        notes: offline.notes.length > 0 ? offline.notes : undefined,
        preflight: "cached",
      };
    }
  }

  const probed = await probeHarness(spec, {
    env,
    timeoutMs: options.probeTimeoutMs,
    checkTimeoutMs: options.checkTimeoutMs,
  });
  if (probed.ready) {
    const probedAt = new Date(now).toISOString();
    updateProbeCache(cPath, key, {
      probedAt,
      ...(probed.probe?.resolvedModels ? { resolvedModels: probed.probe.resolvedModels } : {}),
    });
    return {
      ...probed,
      ...(cliVersion && !probed.cliVersion ? { cliVersion } : {}),
      probedAt,
      resolvedModels: probed.probe?.resolvedModels,
      notes: offline.notes.length > 0 ? offline.notes : undefined,
      preflight: "probed",
    };
  }

  updateProbeCache(cPath, key, null);
  return {
    ...probed,
    ...(cliVersion && !probed.cliVersion ? { cliVersion } : {}),
    notes: offline.notes.length > 0 ? offline.notes : undefined,
    preflight: "failed",
  };
}

export async function preflightRunAgents(options: {
  agents: AgentsConfig;
  live: LiveProbePolicy;
  enforce: boolean;
  host?: RunHostRecord;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  ok: boolean;
  results: Record<SpawnRole, AgentCheckResult>;
  agents: Record<SpawnRole, RunAgentRecord>;
}> {
  const roles: SpawnRole[] = ["worker", "verifier"];
  const checked = await Promise.all(
    roles.map((role) =>
      checkAgentSpec(harnessSpecFromRoleConfig(options.agents.roles[role], role), {
        live: options.live,
        env: options.env,
      }),
    ),
  );

  const results = {} as Record<SpawnRole, AgentCheckResult>;
  const agents = {} as Record<SpawnRole, RunAgentRecord>;

  roles.forEach((role, i) => {
    const res = checked[i];
    results[role] = res;
    const isNative = res.harness === "native" || res.harness === "self";
    agents[role] = {
      harness: res.harness,
      ...(res.model ? { model: res.model } : {}),
      ...(res.effort ? { effort: res.effort } : {}),
      ...(res.cliPath ? { cliPath: res.cliPath } : {}),
      ...(res.cliVersion ? { cliVersion: res.cliVersion } : {}),
      ...(res.resolvedModels ? { resolvedModels: res.resolvedModels } : {}),
      ...(isNative && options.host ? { host: options.host } : {}),
      preflight: res.preflight,
      ...(res.probedAt ? { probedAt: res.probedAt } : {}),
      ...(role === "verifier" && !isNative ? { isolation: "guarded" } : {}),
    };
  });

  const ok = !options.enforce || roles.every((r) => results[r].ready);
  return { ok, results, agents };
}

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
import type { AgentRoleConfig, RunAgentRecord, SpawnRole } from "./types.ts";

/**
 * Agent preflight in two layers:
 *
 * 1. Free checks (no inference): CLI present, signed in, and — where the CLI
 *    can tell us — model and effort valid. Run on every check.
 * 2. A live probe (one tiny real request) proves what the free checks cannot:
 *    plan entitlement, quota, and Claude models. Its success is cached per
 *    harness/model/effort/CLI path+version for PROBE_CACHE_TTL_MS, so it only
 *    repeats after a settings change, a CLI update, or expiry.
 */

/** Effort values Claude Code accepts (it silently ignores anything else). */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
/** Thinking levels pi accepts (it silently ignores anything else). */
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
  /** When the live probe that this result relies on succeeded. */
  probedAt?: string;
  /** Informational limits of the free checks (e.g. Claude has no model list). */
  notes?: string[];
  /** Models the CLI reported serving the live probe (Claude), from this or a cached probe. */
  resolvedModels?: string[];
}

interface OfflineCheck {
  problems: string[];
  notes: string[];
}

function firstLine(text: string): string {
  return (
    text
      .replace(/\x1b\[[0-9;]*m/g, "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ""
  );
}

interface CodexCatalogModel {
  slug: string;
  visibility?: string;
  supportedEfforts: string[];
}

async function readCodexCatalog(
  cliPath: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<CodexCatalogModel[] | null> {
  const res = await runProcessCapture(cliPath, ["debug", "models"], { env, timeoutMs });
  if (res.exitCode !== 0) return null;
  try {
    const parsed = JSON.parse(res.stdout) as {
      models?: Array<{
        slug?: string;
        visibility?: string;
        supported_reasoning_levels?: Array<{ effort?: string }>;
      }>;
    };
    if (!Array.isArray(parsed.models)) return null;
    return parsed.models
      .filter((m): m is typeof m & { slug: string } => typeof m.slug === "string")
      .map((m) => ({
        slug: m.slug,
        visibility: m.visibility,
        supportedEfforts: (m.supported_reasoning_levels ?? [])
          .map((l) => l.effort)
          .filter((e): e is string => typeof e === "string"),
      }));
  } catch {
    return null;
  }
}

async function offlineCheckCodex(
  spec: HarnessSpec,
  cliPath: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<OfflineCheck> {
  const problems: string[] = [];
  const notes: string[] = [];

  const login = await runProcessCapture(cliPath, ["login", "status"], { env, timeoutMs });
  if (login.exitCode !== 0) {
    const detail = firstLine(`${login.stderr}\n${login.stdout}`);
    problems.push(
      `codex is not signed in${detail ? ` (${detail})` : ""}. Run \`codex login\`.`,
    );
  }

  if (!spec.model && !spec.effort) return { problems, notes };

  const catalog = await readCodexCatalog(cliPath, env, timeoutMs);
  if (!catalog) {
    notes.push(
      "Could not read `codex debug models`; model and effort are left to the live probe.",
    );
    return { problems, notes };
  }

  const model = spec.model ? catalog.find((m) => m.slug === spec.model) : undefined;
  if (spec.model && !model) {
    const listed = catalog
      .filter((m) => m.visibility !== "hide")
      .map((m) => m.slug)
      .join(", ");
    problems.push(
      `model "${spec.model}" is not in codex's model catalog${listed ? ` (listed: ${listed})` : ""}.`,
    );
  }

  if (spec.effort) {
    const allowed = model
      ? model.supportedEfforts
      : Array.from(new Set(catalog.flatMap((m) => m.supportedEfforts)));
    if (allowed.length > 0 && !allowed.includes(spec.effort)) {
      problems.push(
        `effort "${spec.effort}" is not supported${model ? ` by ${model.slug}` : " by any codex model"} (supported: ${allowed.join(", ")}).`,
      );
    }
  }

  return { problems, notes };
}

async function offlineCheckClaude(
  spec: HarnessSpec,
  cliPath: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<OfflineCheck> {
  const problems: string[] = [];
  const notes: string[] = [];

  const hasKey = Boolean(env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN);
  if (!hasKey) {
    const status = await runProcessCapture(cliPath, ["auth", "status"], { env, timeoutMs });
    let loggedIn: boolean | undefined;
    try {
      loggedIn = (JSON.parse(status.stdout) as { loggedIn?: boolean }).loggedIn;
    } catch {
      loggedIn = undefined;
    }
    if (loggedIn === false || (loggedIn === undefined && status.exitCode !== 0)) {
      problems.push("claude is not signed in. Run `claude auth login`.");
    } else if (loggedIn === undefined) {
      notes.push("Could not read `claude auth status`; sign-in is left to the live probe.");
    }
  }

  if (spec.effort && !(CLAUDE_EFFORTS as readonly string[]).includes(spec.effort)) {
    problems.push(
      `effort "${spec.effort}" is not a Claude Code effort level (supported: ${CLAUDE_EFFORTS.join(", ")}).`,
    );
  }
  if (spec.model) {
    notes.push("Claude Code has no model list; the live probe checks the model.");
  }
  return { problems, notes };
}

/** Splits pi's `provider/id:thinking` model shorthand. */
function splitPiModel(model: string): { id: string; thinking?: string } {
  const idx = model.lastIndexOf(":");
  if (idx > 0) {
    const suffix = model.slice(idx + 1);
    if ((PI_THINKING_LEVELS as readonly string[]).includes(suffix)) {
      return { id: model.slice(0, idx), thinking: suffix };
    }
  }
  return { id: model };
}

async function offlineCheckPi(
  spec: HarnessSpec,
  cliPath: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<OfflineCheck> {
  const problems: string[] = [];
  const notes: string[] = [];
  const { id, thinking } = spec.model ? splitPiModel(spec.model) : { id: undefined, thinking: undefined };

  for (const level of [spec.effort, thinking]) {
    if (level && !(PI_THINKING_LEVELS as readonly string[]).includes(level)) {
      problems.push(
        `thinking level "${level}" is not valid for pi (supported: ${PI_THINKING_LEVELS.join(", ")}).`,
      );
    }
  }

  if (id) {
    const search = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
    const res = await runProcessCapture(cliPath, ["--list-models", search], {
      env,
      timeoutMs,
    });
    if (res.exitCode !== 0) {
      notes.push("Could not run `pi --list-models`; the model is left to the live probe.");
    } else {
      const found = res.stdout
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        .filter((cols) => cols.length >= 2 && cols[0] !== "provider")
        .some(([provider, model]) => id === model || id === `${provider}/${model}`);
      if (!found) {
        problems.push(
          `model "${id}" is not listed by \`pi --list-models\` (unknown, or its provider is not configured).`,
        );
      }
    }
  }
  return { problems, notes };
}

/** Free (no-inference) validation of sign-in, model, and effort for one spec. */
export async function offlineCheckHarness(
  spec: HarnessSpec,
  cliPath: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 30_000,
): Promise<OfflineCheck> {
  const scrubbed = buildScrubbedEnv(env, { mode: "harness" });
  switch (spec.harness) {
    case "codex":
      return offlineCheckCodex(spec, cliPath, scrubbed, timeoutMs);
    case "claude":
      return offlineCheckClaude(spec, cliPath, scrubbed, timeoutMs);
    case "pi":
      return offlineCheckPi(spec, cliPath, scrubbed, timeoutMs);
    default:
      // Antigravity sign-in is already checked by checkHarnessReadiness (`models`).
      return { problems: [], notes: [] };
  }
}

// ---------------------------------------------------------------------------
// Live probe cache
// ---------------------------------------------------------------------------

interface ProbeCacheEntry {
  passedAt: string;
  resolvedModels?: string[];
}

export function probeCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getCacheRoot(env), "preflight-probes.json");
}

function probeCacheKey(spec: HarnessSpec, cliPath: string, cliVersion: string): string {
  return JSON.stringify([spec.harness, spec.model ?? "", spec.effort ?? "", cliPath, cliVersion]);
}

function readProbeCache(path: string): Record<string, ProbeCacheEntry> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, ProbeCacheEntry>)
      : {};
  } catch {
    return {};
  }
}

function lookupProbeCache(
  env: NodeJS.ProcessEnv,
  key: string,
  now: Date,
): ProbeCacheEntry | null {
  const entry = readProbeCache(probeCachePath(env))[key];
  if (!entry?.passedAt) return null;
  const age = now.getTime() - Date.parse(entry.passedAt);
  return Number.isFinite(age) && age >= 0 && age < PROBE_CACHE_TTL_MS ? entry : null;
}

function storeProbeCache(
  env: NodeJS.ProcessEnv,
  key: string,
  entry: ProbeCacheEntry,
  now: Date,
): void {
  const path = probeCachePath(env);
  try {
    withFileLock(`${path}.lock`, () => {
      const cache = readProbeCache(path);
      for (const [k, v] of Object.entries(cache)) {
        const age = now.getTime() - Date.parse(v?.passedAt ?? "");
        if (!Number.isFinite(age) || age >= PROBE_CACHE_TTL_MS) delete cache[k];
      }
      cache[key] = entry;
      writeJsonAtomic(path, cache);
    });
  } catch {
    // A cache write failure only costs a repeat probe next time.
  }
}

// ---------------------------------------------------------------------------
// Per-spec check and per-run orchestration
// ---------------------------------------------------------------------------

/**
 * Checks one agent spec. `live`:
 * - `always`: free checks, then a live probe (refreshes the cache on success).
 * - `cached`: free checks, then a live probe only without a fresh cached pass.
 * - `never`: free checks only.
 */
export async function checkAgentSpec(
  spec: HarnessSpec,
  options: {
    live: LiveProbePolicy;
    env?: NodeJS.ProcessEnv;
    now?: Date;
    probeTimeoutMs?: number;
    checkTimeoutMs?: number;
  },
): Promise<AgentCheckResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();

  const readiness = await checkHarnessReadiness(spec, {
    env,
    checkTimeoutMs: options.checkTimeoutMs,
  });
  if (spec.harness === "native") {
    return { ...readiness, preflight: "native" };
  }
  if (!readiness.ready || !readiness.cliPath) {
    return { ...readiness, preflight: "failed" };
  }

  const cliVersion = await getCliVersion(spec.harness, readiness.cliPath, env);
  const base = { ...readiness, ...(cliVersion ? { cliVersion } : {}) };

  const offline = await offlineCheckHarness(spec, readiness.cliPath, env);
  const notes = offline.notes.length > 0 ? { notes: offline.notes } : {};
  if (offline.problems.length > 0) {
    return {
      ...base,
      ...notes,
      ready: false,
      problem: offline.problems.join(" "),
      preflight: "failed",
    };
  }
  if (options.live === "never") {
    return { ...base, ...notes, preflight: "offline" };
  }

  // Without a version we cannot tell when the CLI changes, so never trust a cached pass.
  const key = cliVersion ? probeCacheKey(spec, readiness.cliPath, cliVersion) : null;
  if (options.live === "cached" && key) {
    const hit = lookupProbeCache(env, key, now);
    if (hit) {
      return {
        ...base,
        ...notes,
        preflight: "cached",
        probedAt: hit.passedAt,
        ...(hit.resolvedModels ? { resolvedModels: hit.resolvedModels } : {}),
      };
    }
  }

  const probed = await probeHarness(spec, {
    env,
    timeoutMs: options.probeTimeoutMs,
    checkTimeoutMs: options.checkTimeoutMs,
  });
  if (!probed.ready) {
    return { ...base, ...probed, ...notes, preflight: "failed" };
  }
  const probedAt = now.toISOString();
  if (key) {
    storeProbeCache(
      env,
      key,
      {
        passedAt: probedAt,
        ...(probed.probe?.resolvedModels ? { resolvedModels: probed.probe.resolvedModels } : {}),
      },
      now,
    );
  }
  return {
    ...base,
    ...probed,
    ...notes,
    preflight: "live",
    probedAt,
    ...(probed.probe?.resolvedModels ? { resolvedModels: probed.probe.resolvedModels } : {}),
  };
}

const ALL_ROLES: SpawnRole[] = ["worker", "verifier", "triage"];

/**
 * Resolves every agent role for a new run and returns the provenance records
 * `init-run` stores in `run.json`. Roles with identical specs share one check.
 * With `enforce`, any failing role makes `ok` false; without it (plan-only,
 * which never spawns workers or verifiers) problems are recorded only.
 */
export async function preflightRunAgents(options: {
  agents: { default_harness: string; roles: Partial<Record<SpawnRole, AgentRoleConfig>> };
  live: LiveProbePolicy;
  enforce: boolean;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  probeTimeoutMs?: number;
  checkTimeoutMs?: number;
}): Promise<{
  ok: boolean;
  agents: Partial<Record<SpawnRole, RunAgentRecord>>;
  results: Partial<Record<SpawnRole, AgentCheckResult>>;
}> {
  const specs = ALL_ROLES.map((role) => ({
    role,
    spec: harnessSpecFromRoleConfig(
      options.agents.roles[role] ?? { harness: options.agents.default_harness },
    ),
  }));

  const pending = new Map<string, Promise<AgentCheckResult>>();
  const checkOnce = (spec: HarnessSpec): Promise<AgentCheckResult> => {
    const key = JSON.stringify([spec.harness, spec.model ?? "", spec.effort ?? ""]);
    let p = pending.get(key);
    if (!p) {
      p = checkAgentSpec(spec, options);
      pending.set(key, p);
    }
    return p;
  };

  const checked = await Promise.all(specs.map(({ spec }) => checkOnce(spec)));
  const agents: Partial<Record<SpawnRole, RunAgentRecord>> = {};
  const results: Partial<Record<SpawnRole, AgentCheckResult>> = {};
  let ok = true;
  specs.forEach(({ role, spec }, i) => {
    const r = checked[i];
    results[role] = r;
    if (options.enforce && !r.ready) ok = false;
    const resolvedModels = r.resolvedModels;
    agents[role] = {
      harness: spec.harness,
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.effort ? { effort: spec.effort } : {}),
      ...(r.cliPath ? { cliPath: r.cliPath } : {}),
      ...(r.cliVersion ? { cliVersion: r.cliVersion } : {}),
      preflight: r.preflight,
      ...(r.probedAt ? { probedAt: r.probedAt } : {}),
      ...(r.problem && !r.ready ? { problem: r.problem } : {}),
      ...(resolvedModels ? { resolvedModels } : {}),
    };
  });
  return { ok, agents, results };
}

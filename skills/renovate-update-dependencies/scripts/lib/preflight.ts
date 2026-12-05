import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getCacheRoot } from "./config.ts";
import {
  checkCodexSandbox,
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
import type { HostAgentInfo } from "./host.ts";
import type {
  AgentRoleConfig,
  HarnessName,
  RunAgentRecord,
  RunHostRecord,
  SpawnRole,
  VerifierIsolation,
  VerifierSandboxPolicy,
} from "./types.ts";

/**
 * Agent preflight in two layers:
 *
 * 1. Free checks (no inference), every time: CLI present and signed in
 *    (a definite "signed out" blocks), and model/effort compared against
 *    whatever list the CLI exposes. The lists can be stale or incomplete
 *    (custom providers, fuzzy selectors), so a mismatch never blocks on its
 *    own: it is a *suspect* that forces an uncached live probe to decide.
 * 2. A live probe (one tiny real request) proves what the free checks cannot:
 *    plan entitlement, quota, and Claude models. A pass is cached per
 *    harness/model/effort/CLI path+version/sign-in fingerprint for
 *    PROBE_CACHE_TTL_MS, so it only repeats after a settings change, a CLI
 *    update, a different sign-in, a suspect, or expiry. A failed probe evicts
 *    any cached pass for the same key.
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
  /** Limits or unconfirmed findings of the free checks. */
  notes?: string[];
  /** Models the CLI reported serving the live probe (Claude), from this or a cached probe. */
  resolvedModels?: string[];
  /** Verifier only: how `spawn` will isolate it (see references/verifier-isolation.md). */
  isolation?: VerifierIsolation;
}

export interface OfflineCheck {
  /** Definite failures (e.g. signed out); block without a probe. */
  problems: string[];
  /** List mismatches the CLI may still accept; a live probe decides. */
  suspects: string[];
  /** Informational: what the free checks could not determine. */
  notes: string[];
  /** Hashed sign-in identity, part of the probe cache key. */
  authFingerprint: string;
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

function fingerprint(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

/** Hash of a secret's value, so switching keys changes the fingerprint without storing the key. */
function secretTag(value: string | undefined): string {
  return value ? createHash("sha256").update(value).digest("hex").slice(0, 12) : "";
}

function couldNotRun(res: { exitCode: number; timedOut: boolean }): boolean {
  return res.timedOut || res.exitCode === 124 || res.exitCode === 127;
}

function checkFailureNote(command: string, res: { timedOut: boolean; exitCode: number }, timeoutMs: number): string {
  return res.timedOut || res.exitCode === 124
    ? `\`${command}\` timed out after ${Math.round(timeoutMs / 1000)}s; sign-in is left to the live probe.`
    : `\`${command}\` could not run (exit ${res.exitCode}); sign-in is left to the live probe.`;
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
  const suspects: string[] = [];
  const notes: string[] = [];

  const login = await runProcessCapture(cliPath, ["login", "status"], { env, timeoutMs });
  if (couldNotRun(login)) {
    notes.push(checkFailureNote("codex login status", login, timeoutMs));
  } else if (login.exitCode !== 0) {
    const detail = firstLine(`${login.stderr}\n${login.stdout}`);
    problems.push(
      `codex is not signed in${detail ? ` (${detail})` : ""}. Run \`codex login\`.`,
    );
  }
  const authFingerprint = fingerprint([
    "codex",
    login.exitCode === 0 ? firstLine(`${login.stdout}\n${login.stderr}`) : "",
    secretTag(env.OPENAI_API_KEY),
    secretTag(env.CODEX_API_KEY),
  ]);

  if (!spec.model && !spec.effort) return { problems, suspects, notes, authFingerprint };

  const catalog = await readCodexCatalog(cliPath, env, timeoutMs);
  if (!catalog) {
    notes.push(
      "Could not read `codex debug models`; model and effort are left to the live probe.",
    );
    return { problems, suspects, notes, authFingerprint };
  }

  const model = spec.model ? catalog.find((m) => m.slug === spec.model) : undefined;
  if (spec.model && !model) {
    const listed = catalog
      .filter((m) => m.visibility !== "hide")
      .map((m) => m.slug)
      .join(", ");
    suspects.push(
      `model "${spec.model}" is not in codex's model catalog${listed ? ` (listed: ${listed})` : ""}.`,
    );
  }

  if (spec.effort) {
    const allowed = model
      ? model.supportedEfforts
      : Array.from(new Set(catalog.flatMap((m) => m.supportedEfforts)));
    if (allowed.length > 0 && !allowed.includes(spec.effort)) {
      suspects.push(
        `effort "${spec.effort}" is not listed${model ? ` for ${model.slug}` : " for any codex model"} (listed: ${allowed.join(", ")}).`,
      );
    }
  }

  return { problems, suspects, notes, authFingerprint };
}

async function offlineCheckClaude(
  spec: HarnessSpec,
  cliPath: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<OfflineCheck> {
  const problems: string[] = [];
  const suspects: string[] = [];
  const notes: string[] = [];
  const keyParts = [secretTag(env.ANTHROPIC_API_KEY), secretTag(env.CLAUDE_CODE_OAUTH_TOKEN)];
  let identity: unknown[] = [];

  if (env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN) {
    identity = ["env-credential"];
  } else {
    const status = await runProcessCapture(cliPath, ["auth", "status"], { env, timeoutMs });
    let parsed: { loggedIn?: boolean; authMethod?: string; apiProvider?: string; orgId?: string } | undefined;
    try {
      parsed = JSON.parse(status.stdout);
    } catch {
      parsed = undefined;
    }
    if (couldNotRun(status)) {
      notes.push(checkFailureNote("claude auth status", status, timeoutMs));
    } else if (parsed?.loggedIn === false || (!parsed && status.exitCode !== 0)) {
      problems.push("claude is not signed in. Run `claude auth login`.");
    } else if (!parsed) {
      notes.push("Could not read `claude auth status`; sign-in is left to the live probe.");
    }
    identity = [parsed?.authMethod ?? "", parsed?.apiProvider ?? "", parsed?.orgId ?? ""];
  }

  if (spec.effort && !(CLAUDE_EFFORTS as readonly string[]).includes(spec.effort)) {
    suspects.push(
      `effort "${spec.effort}" is not a known Claude Code effort level (known: ${CLAUDE_EFFORTS.join(", ")}).`,
    );
  }
  if (spec.model) {
    notes.push("Claude Code has no model list; the live probe checks the model.");
  }
  return {
    problems,
    suspects,
    notes,
    authFingerprint: fingerprint(["claude", ...identity, ...keyParts]),
  };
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
  const suspects: string[] = [];
  const notes: string[] = [];
  const { id, thinking } = spec.model ? splitPiModel(spec.model) : { id: undefined, thinking: undefined };

  for (const level of [spec.effort, thinking]) {
    if (level && !(PI_THINKING_LEVELS as readonly string[]).includes(level)) {
      suspects.push(
        `thinking level "${level}" is not a known pi level (known: ${PI_THINKING_LEVELS.join(", ")}).`,
      );
    }
  }

  if (id) {
    // pi's --model takes a pattern or an ID; its own search is fuzzy, so any
    // row it returns for the pattern counts. No rows is only a suspect.
    const search = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
    const res = await runProcessCapture(cliPath, ["--list-models", search], {
      env,
      timeoutMs,
    });
    if (res.exitCode !== 0) {
      notes.push("Could not run `pi --list-models`; the model is left to the live probe.");
    } else {
      const rows = res.stdout
        .split("\n")
        .map((l) => l.trim().split(/\s+/))
        .filter((cols) => cols.length >= 2 && cols[0] !== "provider" && !/^no$/i.test(cols[0]));
      const providerPrefix = id.includes("/") ? id.slice(0, id.indexOf("/")) : undefined;
      const found = rows.some(([provider]) => !providerPrefix || provider === providerPrefix);
      if (!found) {
        suspects.push(
          `\`pi --list-models ${search}\` lists no${providerPrefix ? ` ${providerPrefix}` : ""} model matching "${id}". It may be unknown, or its provider's API key may be missing — note that the skill removes most secret environment variables before running harnesses.`,
        );
      }
    }
  }
  // pi has no sign-in status command; provider auth is left to the live probe.
  return { problems: [], suspects, notes, authFingerprint: fingerprint(["pi"]) };
}

/** Free (no-inference) checks of sign-in, model, and effort for one spec. */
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
      return { problems: [], suspects: [], notes: [], authFingerprint: fingerprint([spec.harness]) };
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

function probeCacheKey(
  spec: HarnessSpec,
  cliPath: string,
  cliVersion: string,
  authFingerprint: string,
): string {
  return JSON.stringify([
    spec.harness,
    spec.model ?? "",
    spec.effort ?? "",
    cliPath,
    cliVersion,
    authFingerprint,
  ]);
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

/** Stores a passing probe (`entry`), or evicts the key after a failed one (`null`). */
function updateProbeCache(
  env: NodeJS.ProcessEnv,
  key: string,
  entry: ProbeCacheEntry | null,
  now: Date,
): void {
  const path = probeCachePath(env);
  if (!entry && !existsSync(path)) return;
  try {
    withFileLock(`${path}.lock`, () => {
      const cache = readProbeCache(path);
      for (const [k, v] of Object.entries(cache)) {
        const age = now.getTime() - Date.parse(v?.passedAt ?? "");
        if (!Number.isFinite(age) || age >= PROBE_CACHE_TTL_MS) delete cache[k];
      }
      if (entry) cache[key] = entry;
      else delete cache[key];
      writeJsonAtomic(path, cache);
    });
  } catch {
    // A cache write failure only costs a repeat probe next time.
  }
}

// ---------------------------------------------------------------------------
// Per-spec check and per-run orchestration
// ---------------------------------------------------------------------------

function resolveCheckTimeoutMs(env: NodeJS.ProcessEnv, override?: number): number {
  if (override !== undefined) return override;
  const fromEnv = Number(env.RENOVATE_UPDATE_DEPENDENCIES_CHECK_TIMEOUT);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv * 1000 : 30_000;
}

/**
 * Checks one agent spec. `live`:
 * - `always`: free checks, then a live probe (refreshes the cache on success).
 * - `cached`: free checks, then a live probe unless a fresh cached pass exists
 *   and the free checks raised no suspects.
 * - `never`: free checks only; suspects are reported as unconfirmed notes.
 *
 * `verifierSandbox` (set only for the Blind Verifier) also decides how the
 * verifier will be isolated: Codex's read-only OS sandbox when it starts here,
 * else guards only, or a failure under `required`. The sandbox check costs no
 * model call and is never cached: the host can change under a cached probe pass.
 */
export async function checkAgentSpec(
  spec: HarnessSpec,
  options: {
    live: LiveProbePolicy;
    env?: NodeJS.ProcessEnv;
    now?: Date;
    probeTimeoutMs?: number;
    checkTimeoutMs?: number;
    verifierSandbox?: VerifierSandboxPolicy;
  },
): Promise<AgentCheckResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const checkTimeoutMs = resolveCheckTimeoutMs(env, options.checkTimeoutMs);

  const readiness = await checkHarnessReadiness(spec, { env, checkTimeoutMs });
  if (spec.harness === "native") {
    // A native verifier runs under the host agent's own permissions; the
    // script cannot sandbox it, so "required" cannot be met.
    if (options.verifierSandbox === "required") {
      return {
        ...readiness,
        ready: false,
        preflight: "failed",
        problem:
          `setup needed: policy.verifier_sandbox is "required", but a native Blind Verifier cannot run in an OS sandbox ` +
          `(it runs under the host agent's own permissions). Use a codex verifier, or "if-available". ` +
          `See references/verifier-isolation.md.`,
      };
    }
    return { ...readiness, preflight: "native" };
  }
  if (!readiness.ready || !readiness.cliPath) {
    return { ...readiness, preflight: "failed" };
  }

  const cliVersion = await getCliVersion(spec.harness, readiness.cliPath, env, checkTimeoutMs);
  const base = { ...readiness, ...(cliVersion ? { cliVersion } : {}) };

  let isolation: VerifierIsolation | undefined;
  const isolationNotes: string[] = [];
  if (options.verifierSandbox) {
    const unavailable =
      spec.harness === "codex"
        ? await checkCodexSandbox(readiness.cliPath, env, checkTimeoutMs)
        : `${spec.harness} has no OS sandbox this skill can drive`;
    if (unavailable && options.verifierSandbox === "required") {
      return {
        ...base,
        ready: false,
        preflight: "failed",
        problem:
          `setup needed: policy.verifier_sandbox is "required", but the Blind Verifier cannot run in an OS sandbox ` +
          `(${unavailable}). See references/verifier-isolation.md.`,
      };
    }
    isolation = unavailable ? "guarded" : "os-sandbox";
    if (unavailable && spec.harness === "codex") {
      isolationNotes.push(
        `Codex's OS sandbox cannot start here (${unavailable}); the verifier runs guarded, without it.`,
      );
    }
  }
  const withIsolation = <T extends AgentCheckResult>(r: T): T =>
    isolation
      ? {
          ...r,
          isolation,
          ...(isolationNotes.length > 0 ? { notes: [...isolationNotes, ...(r.notes ?? [])] } : {}),
        }
      : r;

  const offline = await offlineCheckHarness(spec, readiness.cliPath, env, checkTimeoutMs);
  if (offline.problems.length > 0) {
    return {
      ...base,
      ...(offline.notes.length > 0 ? { notes: offline.notes } : {}),
      ready: false,
      problem: [...offline.problems, ...offline.suspects].join(" "),
      preflight: "failed",
    };
  }

  if (options.live === "never") {
    const notes = [
      ...offline.suspects.map((s) => `Unconfirmed (live probe skipped): ${s}`),
      ...offline.notes,
    ];
    return withIsolation({ ...base, ...(notes.length > 0 ? { notes } : {}), preflight: "offline" });
  }

  // Without a version we cannot tell when the CLI changes, so never trust a cached pass.
  const key = cliVersion
    ? probeCacheKey(spec, readiness.cliPath, cliVersion, offline.authFingerprint)
    : null;
  if (options.live === "cached" && key && offline.suspects.length === 0) {
    const hit = lookupProbeCache(env, key, now);
    if (hit) {
      return withIsolation({
        ...base,
        ...(offline.notes.length > 0 ? { notes: offline.notes } : {}),
        preflight: "cached",
        probedAt: hit.passedAt,
        ...(hit.resolvedModels ? { resolvedModels: hit.resolvedModels } : {}),
      });
    }
  }

  const probed = await probeHarness(spec, {
    env,
    timeoutMs: options.probeTimeoutMs,
    checkTimeoutMs,
  });
  if (!probed.ready) {
    if (key) updateProbeCache(env, key, null, now);
    return {
      ...base,
      ...probed,
      ...(offline.notes.length > 0 ? { notes: offline.notes } : {}),
      problem: [probed.problem, ...offline.suspects].filter(Boolean).join(" "),
      preflight: "failed",
    };
  }

  const probedAt = now.toISOString();
  if (key) {
    updateProbeCache(
      env,
      key,
      {
        passedAt: probedAt,
        ...(probed.probe?.resolvedModels ? { resolvedModels: probed.probe.resolvedModels } : {}),
      },
      now,
    );
  }
  const notes = [
    ...offline.suspects.map((s) => `Free check flagged this, but the live probe passed: ${s}`),
    ...offline.notes,
  ];
  return withIsolation({
    ...base,
    ...probed,
    ...(notes.length > 0 ? { notes } : {}),
    preflight: "live",
    probedAt,
    ...(probed.probe?.resolvedModels ? { resolvedModels: probed.probe.resolvedModels } : {}),
  });
}

const ALL_ROLES: SpawnRole[] = ["worker", "verifier", "triage"];

/** The `host` provenance recorded on a native role in run.json. */
function hostRecord(
  host: HostAgentInfo,
  configModel: string | undefined,
  configEffort: string | undefined,
): RunHostRecord {
  const modelSource = configModel ? "config" : host.model ? host.modelSource : undefined;
  const effortSource = configEffort ? "config" : host.effort ? host.effortSource : undefined;
  return {
    name: host.name,
    ...(host.version ? { version: host.version } : {}),
    ...(host.sessionId ? { sessionId: host.sessionId } : {}),
    ...(host.sessionFile ? { sessionFile: host.sessionFile } : {}),
    ...(modelSource ? { modelSource } : {}),
    ...(effortSource ? { effortSource } : {}),
  };
}

/**
 * Resolves every agent role for a new run and returns the provenance records
 * `init-run` stores in `run.json`. Roles with identical specs share one check.
 * With `enforce`, any failing role makes `ok` false; without it (plan-only,
 * which never spawns workers or verifiers) problems are recorded only.
 */
export async function preflightRunAgents(options: {
  agents: { default_harness: string; roles: Partial<Record<SpawnRole, AgentRoleConfig>> };
  /** `policy.verifier_sandbox` (default `if-available`). */
  verifierSandbox?: VerifierSandboxPolicy;
  live: LiveProbePolicy;
  enforce: boolean;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  probeTimeoutMs?: number;
  checkTimeoutMs?: number;
  /** The host agent, recorded on `native` roles (see `scripts/lib/host.ts`). */
  host?: HostAgentInfo;
}): Promise<{
  ok: boolean;
  agents: Partial<Record<SpawnRole, RunAgentRecord>>;
  results: Partial<Record<SpawnRole, AgentCheckResult>>;
}> {
  const pending = new Map<string, Promise<AgentCheckResult>>();
  const checkOnce = (spec: HarnessSpec, isVerifier: boolean): Promise<AgentCheckResult> => {
    const key = JSON.stringify([spec.harness, spec.model ?? "", spec.effort ?? "", isVerifier]);
    let p = pending.get(key);
    if (!p) {
      const { verifierSandbox, ...common } = options;
      p = checkAgentSpec(spec, {
        ...common,
        ...(isVerifier ? { verifierSandbox: verifierSandbox ?? "if-available" } : {}),
      });
      pending.set(key, p);
    }
    return p;
  };

  const agents: Partial<Record<SpawnRole, RunAgentRecord>> = {};
  const results: Partial<Record<SpawnRole, AgentCheckResult>> = {};
  let ok = true;

  const resolved = await Promise.all(
    ALL_ROLES.map(async (role) => {
      const roleCfg = options.agents.roles[role] ?? { harness: options.agents.default_harness };
      try {
        const spec = harnessSpecFromRoleConfig(roleCfg);
        return { role, roleCfg, spec, result: await checkOnce(spec, role === "verifier") };
      } catch (err) {
        // An unknown harness name is a failed role, not a crash (plan-only must still run).
        const result: AgentCheckResult = {
          harness: roleCfg.harness as HarnessName,
          ready: false,
          problem: (err as Error).message,
          preflight: "failed",
        };
        return { role, roleCfg, spec: undefined, result };
      }
    }),
  );

  for (const { role, roleCfg, spec, result: r } of resolved) {
    results[role] = r;
    if (options.enforce && !r.ready) ok = false;
    const configModel = spec?.model ?? roleCfg.model;
    const configEffort = spec?.effort ?? roleCfg.effort;
    const harness = spec?.harness ?? roleCfg.harness;
    const host = harness === "native" ? options.host : undefined;
    const model = configModel ?? host?.model;
    const effort = configEffort ?? host?.effort;
    agents[role] = {
      harness,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(r.cliPath ? { cliPath: r.cliPath } : {}),
      ...(r.cliVersion ? { cliVersion: r.cliVersion } : {}),
      preflight: r.preflight,
      ...(r.probedAt ? { probedAt: r.probedAt } : {}),
      ...(r.problem && !r.ready ? { problem: r.problem } : {}),
      ...(r.resolvedModels ? { resolvedModels: r.resolvedModels } : {}),
      ...(r.isolation ? { isolation: r.isolation } : {}),
      ...(host ? { host: hostRecord(host, configModel, configEffort) } : {}),
    };
  }
  return { ok, agents, results };
}

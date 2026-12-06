/**
 * boat.dev remote executor (`execution.backend: "boat"`), implementing
 * `SandboxProvider` over the `boat` CLI. Every call passes `--json` and runs
 * with `BOAT_NO_UPDATE=1`, so a CLI self-update never changes a command
 * mid-run. The binary is `$RUD_BOAT_BIN` or `boat` on PATH (tests point it at
 * a fake).
 *
 * Output shapes (boat CLI 1.0.x, checked December 2026):
 * - `new`: JSON Lines; `{"event":"created","id":…}`, `{"event":"state",…}`,
 *   `{"event":"ready","id":…,"archiveAfter":…}`, or `{"event":"error",…}`.
 * - `exec` (bounded `--timeout`): one object `{exitCode, stdout, stderr, timedOut, …}`.
 * - `exec --timeout 0`: JSON Lines frames `attached` / `stdout` / `stderr` / `exit`.
 * - `exec --detach`: `{processId, logPath, …}`; `--status <pid>`, `--kill <pid>`.
 * - `info`: `{sandbox:{…}}`, or `{"event":"error","code":"not_found"}` (exit 0).
 * - `list --all`: `{sandboxes:[{id, name, state, createdAt, archiveAfter, …}]}`.
 * - `delete --yes`: `{operation:{status:"pending"|…}}`; repeat deletes are fine.
 */
import { spawn } from "node:child_process";
import { defaultCommandRunner } from "../exec.ts";
import type { BoatSandboxType, CommandRunner, ExecutionConfig } from "../types.ts";
import type {
  CreateSandboxSpec,
  CreatedSandboxInfo,
  DeleteSandboxResult,
  ReadinessResult,
  RemoteExecDetachResult,
  RemoteExecOptions,
  RemoteExecResult,
  RemoteExecStreamOptions,
  RemoteExecStreamResult,
  RemoteSandboxInfo,
  SandboxProvider,
} from "./provider.ts";

export interface BoatClient {
  bin: string;
  run: CommandRunner;
}

export function defaultBoatClient(env: NodeJS.ProcessEnv = process.env): BoatClient {
  return { bin: env.RUD_BOAT_BIN || "boat", run: defaultCommandRunner };
}

const BOAT_ENV = { BOAT_NO_UPDATE: "1", NO_COLOR: "1" };

/** boat.dev list prices per running hour (December 2026); the report labels the result an estimate. */
export const BOAT_HOURLY_USD: Record<BoatSandboxType, number> = {
  small: 0.018,
  default: 0.036,
  large: 0.072,
  xlarge: 0.2,
};

export function estimateBoatCostUsd(type: string, minutes: number): number {
  const rate = (BOAT_HOURLY_USD as Record<string, number>)[type] ?? BOAT_HOURLY_USD.default;
  return (minutes / 60) * rate;
}

export interface BoatError {
  code?: string;
  error: string;
  status?: number;
}

export class BoatCommandError extends Error {
  readonly code?: string;
  readonly status?: number;
  /** Everything the command printed before failing (e.g. a `created` event). */
  readonly events: Record<string, unknown>[];
  constructor(action: string, err: BoatError, events: Record<string, unknown>[] = []) {
    super(`boat ${action} failed${err.code ? ` (${err.code})` : ""}: ${err.error}`);
    this.code = err.code;
    this.status = err.status;
    this.events = events;
  }
}

export function parseJsonLines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out.push(parsed as Record<string, unknown>);
    } catch {
      // A partial or non-JSON line (a CLI notice) is skipped.
    }
  }
  return out;
}

function errorOf(objs: Record<string, unknown>[]): BoatError | null {
  const e = objs.find((o) => o.event === "error");
  if (!e) return null;
  return {
    error: typeof e.error === "string" ? e.error : JSON.stringify(e),
    ...(typeof e.code === "string" ? { code: e.code } : {}),
    ...(typeof e.status === "number" ? { status: e.status } : {}),
  };
}

async function boatJson(
  client: BoatClient,
  action: string,
  args: string[],
  timeoutMs = 120_000,
  options: { resultCarriesExit?: boolean } = {},
): Promise<Record<string, unknown>[]> {
  const res = await client.run(client.bin, [...args, "--json"], { env: BOAT_ENV, timeoutMs });
  const objs = parseJsonLines(res.stdout);
  const err = errorOf(objs) ?? errorOf(parseJsonLines(res.stderr));
  if (err) throw new BoatCommandError(action, err, objs);
  // `exec` exits with the remote command's code; its JSON result says so.
  if (options.resultCarriesExit && objs.some((o) => typeof o.exitCode === "number")) return objs;
  if (res.exitCode !== 0) {
    throw new BoatCommandError(action, { error: (res.stderr || res.stdout || `exit ${res.exitCode}`).trim() });
  }
  return objs;
}

function toInfo(o: Record<string, unknown>): RemoteSandboxInfo | null {
  if (typeof o.id !== "string") return null;
  return {
    id: o.id,
    name: typeof o.name === "string" ? o.name : "",
    state: typeof o.state === "string" ? o.state : "unknown",
    ...(typeof o.createdAt === "string" ? { createdAt: o.createdAt } : {}),
    ...(typeof o.archiveAfter === "string" ? { archiveAfter: o.archiveAfter } : {}),
    ...(typeof o.type === "string" ? { type: o.type } : {}),
  };
}

export async function boatSignedIn(client: BoatClient): Promise<{ ok: boolean; detail: string }> {
  try {
    const objs = await boatJson(client, "status", ["status"], 30_000);
    const account = objs[0]?.account as { signedIn?: boolean; plan?: string } | undefined;
    if (account?.signedIn) return { ok: true, detail: `signed in (${account.plan ?? "plan unknown"})` };
    return { ok: false, detail: "boat CLI is not signed in (boat login --key-stdin < key)" };
  } catch (err) {
    const msg = (err as Error).message;
    return { ok: false, detail: /ENOENT|not found/i.test(msg) ? `boat CLI not found (${client.bin})` : msg };
  }
}

export interface BoatEnvironmentInfo {
  name: string;
  isDefault: boolean;
  /** Nothing of the owner's (GitHub access, secrets, agent logins) goes into its sandboxes. */
  safeForThirdParties: boolean;
}

/** The environments this API key can see (a key limited to one sees only that one). */
export async function boatEnvironments(client: BoatClient): Promise<BoatEnvironmentInfo[]> {
  const objs = await boatJson(client, "env list", ["env", "list"], 30_000);
  const list = (objs[0]?.environments ?? []) as Array<Record<string, unknown>>;
  return list
    .filter((e) => typeof e.name === "string")
    .map((e) => ({ name: e.name as string, isDefault: e.isDefault === true, safeForThirdParties: e.safeForThirdParties === true }));
}

export async function boatSavedSnapshotExists(client: BoatClient, name: string): Promise<boolean> {
  const objs = await boatJson(client, "snapshots", ["snapshots"], 30_000);
  const named = (objs[0]?.named ?? []) as Array<{ name?: string; status?: string }>;
  return named.some((s) => s.name === name && (s.status === undefined || s.status === "ready"));
}

/**
 * What `init-run` (and `sandbox check`) verify before a run uses boat: the CLI
 * is signed in, the environment exists, this key can see it and it injects
 * nothing of the owner's, and the image is saved where this key can see it.
 * A key's actions (network.write) cannot be read; a sandbox start that lacks
 * one fails with a message saying which.
 */
export async function boatReadiness(client: BoatClient, execution: ExecutionConfig): Promise<ReadinessResult> {
  const checks: ReadinessResult["checks"] = [];
  const done = (error?: string): ReadinessResult => ({ ok: !error, checks, ...(error ? { error } : {}) });

  const signedIn = await boatSignedIn(client);
  checks.push({ check: "signed in", ok: signedIn.ok, detail: signedIn.detail });
  if (!signedIn.ok) return done(signedIn.detail);

  const wanted = execution.boat.environment;
  let envs: BoatEnvironmentInfo[];
  try {
    envs = await boatEnvironments(client);
  } catch (err) {
    const detail = `could not list boat environments: ${(err as Error).message}`;
    checks.push({ check: "environment", ok: false, detail });
    return done(detail);
  }
  const visible = envs.map((e) => e.name).join(", ") || "none";
  const env = wanted ? envs.find((e) => e.name === wanted) : envs.find((e) => e.isDefault);
  if (!env) {
    const detail = wanted
      ? `boat environment "${wanted}" does not exist or this API key cannot use it (it can use: ${visible})`
      : `execution.boat.environment is not set and this API key cannot use the account's default environment; set it to one of: ${visible}`;
    checks.push({ check: "environment", ok: false, detail });
    return done(detail);
  }
  if (wanted && !env.safeForThirdParties) {
    const detail =
      `boat environment "${env.name}" is not marked safe for third parties, so it may put the owner's GitHub ` +
      "access, secrets or agent logins into sandboxes; use one that is (boat env set <name> --safe-for-third-parties true)";
    checks.push({ check: "environment", ok: false, detail });
    return done(detail);
  }
  checks.push({
    check: "environment",
    ok: true,
    detail: `${env.name}${env.safeForThirdParties ? " (safe for third parties)" : " (account default; sandboxes start with --no-env)"}`,
  });

  const snapshot = execution.boat.snapshot;
  const ready = await boatSavedSnapshotExists(client, snapshot).catch(() => false);
  const snapDetail = ready
    ? `"${snapshot}" ready`
    : `saved snapshot "${snapshot}" not found where this API key can see it (a key limited to an environment sees only snapshots taken there); build it or set execution.boat.snapshot`;
  checks.push({ check: "snapshot", ok: ready, detail: snapDetail });
  return done(ready ? undefined : snapDetail);
}

export async function boatCreate(
  client: BoatClient,
  opts: { name: string; snapshot: string; type: BoatSandboxType; ttlSeconds: number; environment?: string; allowFromHost?: boolean },
): Promise<{ id: string; archiveAfter?: string }> {
  // --no-env: none of the owner's secrets, tokens or agent logins reach the VM.
  // --no-snapshots: boat never snapshots it, so any stop (auto-stop included) erases it.
  const args = [
    "new", "--from", opts.snapshot, "--type", opts.type, "--name", opts.name,
    "--no-env", "--no-snapshots", "--ttl", String(opts.ttlSeconds),
    ...(opts.environment ? ["--environment", opts.environment] : []),
    // Inbound boat-only, except this host (boat scp runs over SSH). Needs network.write.
    ...(opts.allowFromHost ? ["--allow-from", "me"] : []),
  ];
  let objs: Record<string, unknown>[];
  try {
    objs = await boatJson(client, "new", args, 300_000);
  } catch (err) {
    // Created, then failed (e.g. never became ready): delete it rather than leave it billing unrecorded.
    const leaked = err instanceof BoatCommandError ? err.events.find((o) => typeof o.id === "string")?.id : undefined;
    if (typeof leaked === "string") await boatDelete(client, leaked).catch(() => undefined);
    // Only a real start shows this; preflight cannot read a key's actions.
    if (err instanceof BoatCommandError && err.code === "api_key_action_forbidden" && /network/i.test(err.message)) {
      throw new Error(
        `${err.message} The boat API key needs network.write for execution.boat.inbound "this-host" and for an ` +
          "environment with a network policy; create one as references/remote-execution.md (Requirements) shows.",
      );
    }
    throw err;
  }
  const ready = objs.find((o) => o.event === "ready" && typeof o.id === "string");
  const id = (ready?.id ?? objs.find((o) => typeof o.id === "string")?.id) as string | undefined;
  if (!id) throw new BoatCommandError("new", { error: "no sandbox id in output" });
  if (!ready) {
    // Created but never ready: do not leave it running.
    await boatDelete(client, id).catch(() => undefined);
    throw new BoatCommandError("new", { error: `sandbox ${id} did not become ready; deleted` });
  }
  return { id, ...(typeof ready.archiveAfter === "string" ? { archiveAfter: ready.archiveAfter } : {}) };
}

export async function boatInfo(client: BoatClient, id: string): Promise<RemoteSandboxInfo | null> {
  try {
    const objs = await boatJson(client, "info", ["info", id], 30_000);
    const sb = objs[0]?.sandbox as Record<string, unknown> | undefined;
    return sb ? toInfo(sb) : null;
  } catch (err) {
    if (err instanceof BoatCommandError && (err.code === "not_found" || err.status === 404)) return null;
    throw err;
  }
}

export async function boatList(client: BoatClient): Promise<RemoteSandboxInfo[]> {
  const objs = await boatJson(client, "list", ["list", "--all"], 60_000);
  const list = (objs[0]?.sandboxes ?? []) as Record<string, unknown>[];
  return list.map(toInfo).filter((x): x is RemoteSandboxInfo => x !== null);
}

export async function boatExtend(client: BoatClient, id: string, ttlSeconds: number): Promise<string | undefined> {
  const objs = await boatJson(client, "extend", ["extend", id, "--ttl", String(ttlSeconds)], 30_000);
  const sb = objs[0]?.sandbox as Record<string, unknown> | undefined;
  return typeof sb?.archiveAfter === "string" ? sb.archiveAfter : undefined;
}

/**
 * Deletes and confirms: `info` must answer not_found (or a deleting state)
 * within ~30 s. Returns false when the sandbox still looks alive.
 */
export async function boatDelete(
  client: BoatClient,
  id: string,
  options: { sleep?: (ms: number) => Promise<void>; attempts?: number } = {},
): Promise<DeleteSandboxResult> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // RUD_BOAT_POLL_MS shortens the wait in tests.
  const pollMs = Number(process.env.RUD_BOAT_POLL_MS) || 2000;
  await boatJson(client, "delete", ["delete", id, "--yes"], 60_000);
  let state: string | undefined;
  for (let i = 0; i < (options.attempts ?? 15); i += 1) {
    const info = await boatInfo(client, id);
    if (!info) return { deleted: true };
    state = info.state;
    if (/^(deleted|deleting|removing|removed|purged)$/.test(state)) return { deleted: true, state };
    await sleep(pollMs);
  }
  return { deleted: false, ...(state ? { state } : {}) };
}

/** Bounded command (≤ 600 s), output captured. For the skill's own short steps. */
export async function boatExecCapture(
  client: BoatClient,
  id: string,
  script: string,
  options: RemoteExecOptions = {},
): Promise<RemoteExecResult> {
  const timeout = Math.min(Math.max(options.timeoutSeconds ?? 300, 1), 600);
  const objs = await boatJson(
    client,
    "exec",
    ["exec", id, "--timeout", String(timeout), ...(options.cwd ? ["--cwd", options.cwd] : []), "--", "bash", "-lc", script],
    (timeout + 60) * 1000,
    { resultCarriesExit: true },
  );
  const r = objs.find((o) => "exitCode" in o) ?? {};
  return {
    exitCode: typeof r.exitCode === "number" ? r.exitCode : 1,
    stdout: typeof r.stdout === "string" ? r.stdout : "",
    stderr: typeof r.stderr === "string" ? r.stderr : "",
    timedOut: r.timedOut === true,
  };
}

/**
 * Unbounded command with live output: decodes boat's JSON Lines frames into
 * the given sinks and resolves with the remote exit code (1 when the stream
 * ended without an exit frame, e.g. a network failure the CLI gave up on).
 */
export function boatExecStream(
  client: BoatClient,
  id: string,
  script: string,
  options: RemoteExecStreamOptions = {},
): Promise<RemoteExecStreamResult> {
  return new Promise((resolve, reject) => {
    const args = [
      "exec", id, "--timeout", "0", "--json",
      ...(options.cwd ? ["--cwd", options.cwd] : []),
      "--", "bash", "-lc", script,
    ];
    const child = spawn(client.bin, args, { env: { ...process.env, ...BOAT_ENV }, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    let exitCode: number | undefined;
    let signal: string | null | undefined;
    let error: BoatError | null = null;
    const onLine = (line: string): void => {
      const [o] = parseJsonLines(line);
      if (!o) {
        if (line.trim()) options.onStderr?.(`${line}\n`);
        return;
      }
      if (o.type === "stdout" && typeof o.data === "string") options.onStdout?.(o.data);
      else if (o.type === "stderr" && typeof o.data === "string") options.onStderr?.(o.data);
      else if (o.type === "exit") {
        exitCode = typeof o.exitCode === "number" ? o.exitCode : 1;
        signal = typeof o.signal === "string" ? o.signal : null;
      } else if (o.event === "error") error = errorOf([o]);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (buf.trim()) onLine(buf);
      if (exitCode !== undefined) return resolve({ exitCode, signal });
      const err = error ?? errorOf(parseJsonLines(stderr));
      if (err) return reject(new BoatCommandError("exec", err));
      reject(new BoatCommandError("exec", { error: `stream ended without an exit frame (boat exit ${code}): ${stderr.trim()}` }));
    });
  });
}

export async function boatExecDetach(
  client: BoatClient,
  id: string,
  script: string,
  options: { cwd?: string } = {},
): Promise<RemoteExecDetachResult> {
  const objs = await boatJson(
    client,
    "exec",
    ["exec", id, "--detach", ...(options.cwd ? ["--cwd", options.cwd] : []), "--", "bash", "-lc", script],
    60_000,
  );
  const o = objs.find((x) => typeof x.processId === "number");
  if (!o) throw new BoatCommandError("exec --detach", { error: "no processId in output" });
  return {
    processId: o.processId as number,
    ...(typeof o.logPath === "string" ? { logPath: o.logPath } : {}),
    ...(typeof o.errLogPath === "string" ? { errLogPath: o.errLogPath } : {}),
  };
}

export async function boatProcessStatus(client: BoatClient, id: string, pid: number): Promise<Record<string, unknown>> {
  const objs = await boatJson(client, "exec --status", ["exec", id, "--status", String(pid)], 30_000);
  return objs[0] ?? {};
}

export async function boatProcessKill(client: BoatClient, id: string, pid: number): Promise<Record<string, unknown>> {
  const objs = await boatJson(client, "exec --kill", ["exec", id, "--kill", String(pid)], 30_000);
  return objs[0] ?? {};
}

/** `remote` is a path on the sandbox, relative to its user's home (or absolute). */
export async function boatUpload(client: BoatClient, id: string, local: string, remote: string): Promise<void> {
  await boatJson(client, "scp", ["scp", local, `${id}:${remote}`], 15 * 60_000);
}

export async function boatDownload(client: BoatClient, id: string, remote: string, local: string): Promise<void> {
  await boatJson(client, "scp", ["scp", `${id}:${remote}`, local], 15 * 60_000);
}

export function createBoatProvider(
  options: { client?: BoatClient; env?: NodeJS.ProcessEnv } = {},
): SandboxProvider {
  const client = options.client ?? defaultBoatClient(options.env);
  return {
    id: "boat",
    displayName: "boat.dev",
    checkReadiness: (execution) => boatReadiness(client, execution),
    create: async (spec: CreateSandboxSpec): Promise<CreatedSandboxInfo> => {
      const b = spec.execution.boat;
      const created = await boatCreate(client, {
        name: spec.name,
        snapshot: b.snapshot,
        type: b.type,
        ttlSeconds: b.ttl_minutes * 60,
        environment: b.environment || undefined,
        allowFromHost: b.inbound === "this-host",
      });
      return {
        id: created.id,
        snapshot: b.snapshot,
        type: b.type,
        ttlMinutes: b.ttl_minutes,
        ...(created.archiveAfter ? { archiveAfter: created.archiveAfter } : {}),
      };
    },
    exec: (id, script, opts) => boatExecCapture(client, id, script, opts),
    execStream: (id, script, opts) => boatExecStream(client, id, script, opts),
    execDetach: (id, script, opts) => boatExecDetach(client, id, script, opts),
    processStatus: (id, pid) => boatProcessStatus(client, id, pid),
    processKill: (id, pid) => boatProcessKill(client, id, pid),
    upload: (id, localPath, remotePath) => boatUpload(client, id, localPath, remotePath),
    download: (id, remotePath, localPath) => boatDownload(client, id, remotePath, localPath),
    extend: (id, ttlSeconds) => boatExtend(client, id, ttlSeconds),
    delete: (id) => boatDelete(client, id),
    list: () => boatList(client),
    info: (id) => boatInfo(client, id),
    ttlMinutes: (execution) => execution.boat.ttl_minutes,
    estimateCostUsd: (type, minutes) => estimateBoatCostUsd(type, minutes),
  };
}

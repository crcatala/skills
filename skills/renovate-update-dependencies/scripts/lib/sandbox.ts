/**
 * Remote execution of a PR's project commands in a throwaway boat.dev sandbox
 * (`execution.backend: "boat"`). The host keeps the worktree, every agent and
 * every gate; the sandbox only runs commands.
 *
 * Sync model: the host worktree is the source of truth. Its working state
 * (tracked files plus untracked, non-ignored ones, minus `sync_exclude`) is
 * written as a git tree through a temporary index, wrapped in a commit with
 * fixed author, committer, date and message, and shipped as a git bundle
 * (only the objects the sandbox lacks after the first sync). Because the
 * commit metadata is fixed, the same tree and parent give the same commit SHA
 * on both sides, so the sandbox's `HEAD^{tree}` proves what it holds.
 * Sync-back reverses it: changes a command made in the sandbox (a lockfile, a
 * codemod) come back as a binary patch applied to the host worktree's files.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  type BoatClient,
  boatCreate,
  boatDelete,
  boatDownload,
  boatExecCapture,
  boatExtend,
  boatInfo,
  boatList,
  boatUpload,
  type BoatSandboxInfo,
} from "./boat.ts";
import { assertCommandOk } from "./exec.ts";
import { listPrStates, readRunMeta, runDirPath, upsertPrState } from "./state.ts";
import type { CommandRunner, ExecutionConfig, SandboxRecord } from "./types.ts";

export const SANDBOX_PREFIX = "rud-";
const RUN_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
/** Remote paths, relative to the sandbox user's home (where `scp` and `exec` start). */
export const REMOTE_REPO = "repo";
const REMOTE_BUNDLE = ".rud/sync.bundle";
const REMOTE_PATCH = ".rud/syncback.patch";
/** Extend the auto-stop deadline when less than this is left before a command. */
const EXTEND_BELOW_MS = 20 * 60_000;
/** A sandbox older than this is reaped whatever its run says. */
const MAX_SANDBOX_AGE_MS = 24 * 60 * 60_000;

const SYNC_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: "rud",
  GIT_AUTHOR_EMAIL: "rud@localhost",
  GIT_AUTHOR_DATE: "1970-01-01T00:00:00+0000",
  GIT_COMMITTER_NAME: "rud",
  GIT_COMMITTER_EMAIL: "rud@localhost",
  GIT_COMMITTER_DATE: "1970-01-01T00:00:00+0000",
};
const SYNC_MESSAGE = "rud sync";

/** Six hex chars naming this host+user, so a reap never touches another machine's sandboxes. */
export function hostTag(): string {
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    // No passwd entry (some containers).
  }
  return createHash("sha256").update(`${hostname()}\0${user}`).digest("hex").slice(0, 6);
}

export function sandboxName(runId: string, repo: string, prNumber: number, tag = hostTag()): string {
  const slug = repo.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
  return `${SANDBOX_PREFIX}${runId}-${tag}-${slug}-${prNumber}`;
}

export function parseSandboxName(name: string): { runId: string; tag: string } | null {
  if (!name.startsWith(SANDBOX_PREFIX)) return null;
  const parts = name.slice(SANDBOX_PREFIX.length).split("-");
  if (parts.length < 5) return null;
  const runId = parts.slice(0, 3).join("-");
  const tag = parts[3];
  if (!RUN_ID_RE.test(runId) || !/^[0-9a-f]{6}$/.test(tag)) return null;
  return { runId, tag };
}

// ---------------------------------------------------------------------------
// Local git side
// ---------------------------------------------------------------------------

async function git(run: CommandRunner, cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const res = await run("git", args, { cwd, env, timeoutMs: 10 * 60_000 });
  return assertCommandOk("git", args, res).trim();
}

/**
 * The worktree's working state as a git tree, without touching its index:
 * HEAD's files, every change and untracked non-ignored file, minus the
 * `sync_exclude` pathspecs.
 */
export async function worktreeTree(run: CommandRunner, worktreeDir: string, excludes: string[] = []): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "rud-index-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    await git(run, worktreeDir, ["read-tree", "HEAD"], env);
    await git(run, worktreeDir, ["add", "-A"], env);
    if (excludes.length > 0) {
      await git(run, worktreeDir, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...excludes], env);
    }
    return await git(run, worktreeDir, ["write-tree"], env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function syncCommit(run: CommandRunner, worktreeDir: string, tree: string, parent?: string): Promise<string> {
  return git(
    run,
    worktreeDir,
    ["commit-tree", "--no-gpg-sign", tree, ...(parent ? ["-p", parent] : []), "-m", SYNC_MESSAGE],
    SYNC_IDENTITY,
  );
}

/** A bundle of `commit`, thin against `parent` when given. Uses a throwaway ref (bundles need one). */
async function writeBundle(
  run: CommandRunner,
  worktreeDir: string,
  commit: string,
  parent: string | undefined,
  file: string,
): Promise<string> {
  const ref = `refs/rud-sync/${randomBytes(6).toString("hex")}`;
  await git(run, worktreeDir, ["update-ref", ref, commit]);
  try {
    await git(run, worktreeDir, ["bundle", "create", "-q", file, ref, ...(parent ? [`^${parent}`] : [])]);
  } finally {
    await git(run, worktreeDir, ["update-ref", "-d", ref]).catch(() => undefined);
  }
  return ref;
}

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const SYNC_ENV_SH = Object.entries(SYNC_IDENTITY)
  .map(([k, v]) => `${k}=${shq(v)}`)
  .join(" ");

// ---------------------------------------------------------------------------
// Sandbox lifecycle
// ---------------------------------------------------------------------------

export interface SandboxContext {
  client: BoatClient;
  run: CommandRunner;
  runDir: string;
  repo: string;
  prNumber: number;
  now?: () => Date;
}

function nowOf(ctx: SandboxContext): Date {
  return ctx.now ? ctx.now() : new Date();
}

function expiresAt(from: Date, ttlMinutes: number, archiveAfter?: string): string {
  return archiveAfter ?? new Date(from.getTime() + ttlMinutes * 60_000).toISOString();
}

/** Creates the PR's sandbox, or returns the live one already recorded. */
export async function sandboxUp(
  ctx: SandboxContext,
  opts: { runId: string; worktreeDir: string; execution: ExecutionConfig; existing?: SandboxRecord },
): Promise<{ record: SandboxRecord; created: boolean }> {
  const existing = opts.existing;
  if (existing && !existing.deletedAt) {
    const info = await boatInfo(ctx.client, existing.id);
    if (info && /^(ready|running|idle)$/.test(info.state)) {
      if (existing.worktreeDir !== opts.worktreeDir) {
        const record = { ...existing, worktreeDir: opts.worktreeDir, syncedTree: undefined, syncedCommit: undefined };
        upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: record });
        return { record, created: false };
      }
      return { record: existing, created: false };
    }
    // Gone (auto-stopped, which erases it) or broken: make sure, then start over.
    if (info) await boatDelete(ctx.client, existing.id).catch(() => undefined);
  }
  const b = opts.execution.boat;
  const name = sandboxName(opts.runId, ctx.repo, ctx.prNumber);
  const created = await boatCreate(ctx.client, {
    name,
    snapshot: b.snapshot,
    type: b.type,
    ttlSeconds: b.ttl_minutes * 60,
    environment: b.environment || undefined,
  });
  const at = nowOf(ctx);
  const record: SandboxRecord = {
    provider: "boat",
    id: created.id,
    name,
    snapshot: b.snapshot,
    type: b.type,
    worktreeDir: opts.worktreeDir,
    createdAt: at.toISOString(),
    expiresAt: expiresAt(at, b.ttl_minutes, created.archiveAfter),
  };
  // Write-ahead: recorded before anything else uses the sandbox, so cleanup finds it.
  upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: record });
  const prep = await boatExecCapture(ctx.client, created.id, "mkdir -p ~/.rud && git --version", { timeoutSeconds: 60 });
  if (prep.exitCode !== 0) throw new Error(`sandbox ${created.id} is not usable: ${prep.stderr || prep.stdout}`);
  return { record, created: true };
}

/** Pushes the auto-stop deadline out when a command is about to run close to it. */
export async function ensureTtl(ctx: SandboxContext, record: SandboxRecord, ttlMinutes: number): Promise<SandboxRecord> {
  const left = Date.parse(record.expiresAt) - nowOf(ctx).getTime();
  if (Number.isFinite(left) && left > EXTEND_BELOW_MS) return record;
  const at = nowOf(ctx);
  const archiveAfter = await boatExtend(ctx.client, record.id, ttlMinutes * 60);
  const next = { ...record, expiresAt: expiresAt(at, ttlMinutes, archiveAfter) };
  upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: next });
  return next;
}

export interface SyncResult {
  changed: boolean;
  full: boolean;
  tree: string;
  commit: string;
  bundleBytes?: number;
  /** Milliseconds per phase: tree (local index), bundle, upload, apply (in the sandbox). */
  ms?: { tree: number; bundle: number; upload: number; apply: number };
}

/** Makes the sandbox's ~/repo hold exactly the worktree's current state. */
export async function syncToSandbox(
  ctx: SandboxContext,
  record: SandboxRecord,
  excludes: string[],
): Promise<{ record: SandboxRecord; result: SyncResult }> {
  const wt = record.worktreeDir;
  if (!existsSync(wt)) throw new Error(`worktree ${wt} no longer exists`);
  const t0 = Date.now();
  const tree = await worktreeTree(ctx.run, wt, excludes);
  const treeMs = Date.now() - t0;
  if (record.syncedTree === tree && record.syncedCommit) {
    return { record, result: { changed: false, full: false, tree, commit: record.syncedCommit } };
  }
  const format = await git(ctx.run, wt, ["rev-parse", "--show-object-format"]);
  const attempt = async (parent: string | undefined): Promise<SyncResult & { ok: boolean; detail: string }> => {
    const tb = Date.now();
    const commit = await syncCommit(ctx.run, wt, tree, parent);
    const dir = mkdtempSync(join(tmpdir(), "rud-bundle-"));
    try {
      const file = join(dir, "sync.bundle");
      const ref = await writeBundle(ctx.run, wt, commit, parent, file);
      const bytes = statSync(file).size;
      const tu = Date.now();
      await boatUpload(ctx.client, record.id, file, REMOTE_BUNDLE);
      const ta = Date.now();
      const script = [
        "set -euo pipefail",
        `B="$HOME"/${shq(REMOTE_BUNDLE)}`,
        `if [ ! -d ~/${REMOTE_REPO}/.git ]; then rm -rf ~/${REMOTE_REPO}; git init -q --object-format=${shq(format)} ~/${REMOTE_REPO}; fi`,
        `cd ~/${REMOTE_REPO}`,
        `git fetch -q "$B" ${shq(`+${ref}:refs/rud/synced`)}`,
        `git reset -q --hard ${shq(commit)}`,
        "git clean -fdq",
        'rm -f "$B"',
        "git rev-parse 'HEAD^{tree}'",
      ].join("\n");
      const res = await boatExecCapture(ctx.client, record.id, script, { timeoutSeconds: 600 });
      const done = Date.now();
      const remoteTree = res.stdout.trim().split("\n").pop() ?? "";
      return {
        ok: res.exitCode === 0 && remoteTree === tree,
        detail: res.exitCode === 0 ? `sandbox holds tree ${remoteTree}, expected ${tree}` : (res.stderr || res.stdout).trim(),
        changed: true,
        full: !parent,
        tree,
        commit,
        bundleBytes: bytes,
        ms: { tree: treeMs, bundle: tu - tb, upload: ta - tu, apply: done - ta },
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  let res = await attempt(record.syncedCommit);
  // The sandbox lacks the parent (recreated, or a sync-back went half way): send everything.
  if (!res.ok && record.syncedCommit) res = await attempt(undefined);
  if (!res.ok) throw new Error(`sync to sandbox ${record.id} failed: ${res.detail}`);
  const next: SandboxRecord = {
    ...record,
    syncedTree: res.tree,
    syncedCommit: res.commit,
    syncedAt: nowOf(ctx).toISOString(),
  };
  upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: next });
  const { ok: _ok, detail: _detail, ...result } = res;
  return { record: next, result };
}

export interface RemoteChange {
  status: string;
  path: string;
}

function parseNameStatus(text: string): RemoteChange[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [status, ...rest] = l.split("\t");
      return { status, path: rest[rest.length - 1] ?? "" };
    })
    .filter((c) => c.path);
}

/** Files a command changed in the sandbox since the last sync (ignored files excluded). */
export async function remoteChanges(ctx: SandboxContext, record: SandboxRecord): Promise<RemoteChange[]> {
  const res = await boatExecCapture(
    ctx.client,
    record.id,
    `cd ~/${REMOTE_REPO} && git add -A && git diff --cached --name-status --no-renames HEAD`,
    { timeoutSeconds: 120 },
  );
  if (res.exitCode !== 0) throw new Error(`could not read sandbox changes: ${(res.stderr || res.stdout).trim()}`);
  return parseNameStatus(res.stdout);
}

/**
 * Brings changes made in the sandbox back into the host worktree's files (not
 * its index), then records the sandbox's new state. Fails, leaving the patch
 * on disk, when it no longer applies (the worktree changed meanwhile).
 */
export async function syncBackFromSandbox(
  ctx: SandboxContext,
  record: SandboxRecord,
  excludes: string[],
  patchDir: string,
): Promise<{ record: SandboxRecord; changes: RemoteChange[]; applied: boolean; patchFile?: string; note?: string }> {
  if (!record.syncedCommit) throw new Error("sandbox has never been synced; nothing to bring back");
  const script = [
    "set -euo pipefail",
    `cd ~/${REMOTE_REPO}`,
    "git add -A",
    "T=$(git write-tree)",
    "if [ \"$T\" = \"$(git rev-parse 'HEAD^{tree}')\" ]; then echo RUD_NOCHANGE; exit 0; fi",
    `C=$(${SYNC_ENV_SH} git commit-tree --no-gpg-sign "$T" -p HEAD -m ${shq(SYNC_MESSAGE)})`,
    `git diff --binary --no-renames HEAD "$C" > "$HOME"/${shq(REMOTE_PATCH)}`,
    "git diff --name-status --no-renames HEAD \"$C\"",
    "git reset -q \"$C\"",
    "echo \"RUD_SYNCED $T $C\"",
  ].join("\n");
  const res = await boatExecCapture(ctx.client, record.id, script, { timeoutSeconds: 300 });
  if (res.exitCode !== 0) throw new Error(`sync-back failed in sandbox: ${(res.stderr || res.stdout).trim()}`);
  if (res.stdout.includes("RUD_NOCHANGE")) return { record, changes: [], applied: true };
  const marker = res.stdout.split("\n").find((l) => l.startsWith("RUD_SYNCED "));
  if (!marker) throw new Error(`sync-back: unexpected sandbox output: ${res.stdout.slice(-400)}`);
  const [, tree, commit] = marker.split(" ");
  const changes = parseNameStatus(res.stdout.split("\n").filter((l) => !l.startsWith("RUD_")).join("\n"));

  const patchFile = join(patchDir, `syncback-${Date.now()}.patch`);
  await boatDownload(ctx.client, record.id, REMOTE_PATCH, patchFile);
  // The sandbox now holds (tree, commit) whatever happens locally.
  let next: SandboxRecord = { ...record, syncedTree: tree, syncedCommit: commit, syncedAt: nowOf(ctx).toISOString() };
  upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: next });

  const apply = await ctx.run("git", ["apply", "--binary", "--whitespace=nowarn", patchFile], { cwd: record.worktreeDir });
  if (apply.exitCode !== 0) {
    return {
      record: next,
      changes,
      applied: false,
      patchFile,
      note: `patch did not apply to the worktree (it changed since the last sync): ${apply.stderr.trim()}. The next sync sends the worktree's state over the sandbox's.`,
    };
  }
  rmSync(patchFile, { force: true });
  const localTree = await worktreeTree(ctx.run, record.worktreeDir, excludes);
  let note: string | undefined;
  if (localTree !== tree) {
    // E.g. the command wrote a path that sync_exclude leaves out. Force a full resync next time.
    next = { ...next, syncedTree: undefined };
    upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: next });
    note = "worktree and sandbox differ after applying (an excluded path changed?); the next sync re-sends the worktree";
  }
  return { record: next, changes, applied: true, ...(note ? { note } : {}) };
}

export async function sandboxDown(ctx: SandboxContext, record: SandboxRecord): Promise<SandboxRecord> {
  let next: SandboxRecord;
  try {
    const res = await boatDelete(ctx.client, record.id);
    next = res.deleted
      ? { ...record, deletedAt: nowOf(ctx).toISOString(), deleteError: undefined }
      : { ...record, deleteError: `still ${res.state ?? "present"} after delete` };
  } catch (err) {
    next = { ...record, deleteError: (err as Error).message };
  }
  upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: next });
  return next;
}

// ---------------------------------------------------------------------------
// Reaping
// ---------------------------------------------------------------------------

export interface ReapEntry {
  id: string;
  name: string;
  runId: string;
  reason: string;
  deleted?: boolean;
  error?: string;
}

function lastActivityMs(runDir: string): number | null {
  try {
    return statSync(join(runDir, "events.ndjson")).mtimeMs;
  } catch {
    try {
      return statSync(join(runDir, "run.json")).mtimeMs;
    } catch {
      return null;
    }
  }
}

/**
 * Which of this host's skill sandboxes to delete: those of `runId` when given;
 * otherwise those whose run is finished, missing from this machine, idle past
 * `idleMs`, or older than a day. Other hosts' and non-skill sandboxes are never
 * candidates.
 */
export function reapCandidates(
  sandboxes: BoatSandboxInfo[],
  opts: { stateRoot: string; runId?: string; now: Date; idleMs: number; tag?: string },
): ReapEntry[] {
  const tag = opts.tag ?? hostTag();
  const out: ReapEntry[] = [];
  for (const sb of sandboxes) {
    const parsed = parseSandboxName(sb.name);
    if (!parsed || parsed.tag !== tag) continue;
    const base = { id: sb.id, name: sb.name, runId: parsed.runId };
    if (opts.runId) {
      if (parsed.runId === opts.runId) out.push({ ...base, reason: "run finalized" });
      continue;
    }
    const created = sb.createdAt ? Date.parse(sb.createdAt) : NaN;
    if (Number.isFinite(created) && opts.now.getTime() - created > MAX_SANDBOX_AGE_MS) {
      out.push({ ...base, reason: "older than 24h" });
      continue;
    }
    const runDir = runDirPath(opts.stateRoot, parsed.runId);
    const meta = readRunMeta(runDir);
    if (!meta) {
      out.push({ ...base, reason: "run not found on this host" });
      continue;
    }
    if (meta.finishedAt) {
      out.push({ ...base, reason: "run finished" });
      continue;
    }
    const last = lastActivityMs(runDir);
    if (last !== null && opts.now.getTime() - last > opts.idleMs) {
      out.push({ ...base, reason: `run idle ${Math.floor((opts.now.getTime() - last) / 60_000)} min` });
    }
  }
  return out;
}

export async function reapSandboxes(
  client: BoatClient,
  opts: { stateRoot: string; runId?: string; now?: Date; idleMs: number; dryRun?: boolean },
): Promise<ReapEntry[]> {
  const list = await boatList(client);
  const entries = reapCandidates(list, { ...opts, now: opts.now ?? new Date() });
  if (opts.dryRun) return entries;
  for (const e of entries) {
    try {
      e.deleted = (await boatDelete(client, e.id)).deleted;
    } catch (err) {
      e.deleted = false;
      e.error = (err as Error).message;
    }
  }
  return entries;
}

/**
 * End of run: delete every sandbox this run recorded, plus any listed under its
 * run id (one created just before a crash, before it was recorded).
 */
export async function reapRunSandboxes(
  client: BoatClient,
  runDir: string,
  stateRoot: string,
): Promise<{ deleted: string[]; failed: Array<{ id: string; error: string }> }> {
  const meta = readRunMeta(runDir);
  const deleted: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  const seen = new Set<string>();
  for (const st of listPrStates(runDir)) {
    const sb = st.sandbox;
    if (!sb || sb.deletedAt) continue;
    seen.add(sb.id);
    const next = await sandboxDown({ client, run: async () => ({ stdout: "", stderr: "", exitCode: 0 }), runDir, repo: st.repo, prNumber: st.prNumber }, sb);
    if (next.deletedAt) deleted.push(sb.id);
    else failed.push({ id: sb.id, error: next.deleteError ?? "unknown" });
  }
  if (meta) {
    const named = reapCandidates(await boatList(client), { stateRoot, runId: meta.runId, now: new Date(), idleMs: 0 });
    for (const e of named) {
      if (seen.has(e.id)) continue;
      try {
        if ((await boatDelete(client, e.id)).deleted) deleted.push(e.id);
        else failed.push({ id: e.id, error: "still present after delete" });
      } catch (err) {
        failed.push({ id: e.id, error: (err as Error).message });
      }
    }
  }
  return { deleted, failed };
}

/** Whether a run (or a config) can put work on boat: the default backend, or any per-repo entry. */
export function configUsesBoat(cfg: { execution: ExecutionConfig; repos: Record<string, { execution?: { backend?: string } }> }): boolean {
  return cfg.execution.backend === "boat" || Object.values(cfg.repos).some((r) => r.execution?.backend === "boat");
}

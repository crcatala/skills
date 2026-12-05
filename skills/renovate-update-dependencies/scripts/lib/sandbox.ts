/**
 * Remote execution of a PR's project commands in a throwaway boat.dev sandbox
 * (`execution.backend: "boat"`). The host keeps the worktree, every agent and
 * every gate; the sandbox only runs commands.
 *
 * Sync model: the host worktree is the source of truth. Its working state
 * (tracked files plus untracked, non-ignored ones, minus `sync_exclude`) is
 * written as a git tree through a temporary index. A clean worktree ships its
 * real HEAD commit; uncommitted changes go as a commit on top of HEAD with
 * fixed author, committer, date and message, so the same tree and parent give
 * the same SHA on both sides; the sandbox's `HEAD^{tree}` after a sync shows
 * its tracked, non-ignored files match (ignored files such as node_modules
 * persist there). The first sync sends a shallow seed bundle: real history of HEAD and
 * `origin/<base>` back to their merge base, so `git merge-base`, `git diff
 * origin/<base>...HEAD` and "changed since" tooling behave as on the host.
 * Later syncs send thin bundles with only the objects the sandbox lacks.
 * Sync-back reverses it: changes a command made in the sandbox (a lockfile, a
 * codemod) come back as a binary patch applied to the host worktree's files.
 */
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type BoatClient,
  boatCreate,
  boatDelete,
  boatDownload,
  type BoatEnvironmentInfo,
  boatEnvironments,
  boatExecCapture,
  boatExtend,
  boatInfo,
  boatList,
  boatSavedSnapshotExists,
  boatSignedIn,
  boatUpload,
  type BoatSandboxInfo,
} from "./boat.ts";
import { assertCommandOk } from "./exec.ts";
import { listPrStates, readPrState, readRunMeta, runDirPath, upsertPrState } from "./state.ts";
import type { BoatSandboxType, CommandRunner, ExecutionConfig, SandboxRecord } from "./types.ts";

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
/** A git object id (SHA-1 or SHA-256). */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Six hex chars naming this host+user, so a reap never touches another machine's sandboxes. */
export function hostTag(stateRoot?: string): string {
  let user = "";
  try {
    user = userInfo().username;
  } catch {
    // No passwd entry (some containers).
  }
  // The state root too: a run under another root (a test, a scratch setup) is
  // invisible to this one, so its sandboxes must never look reapable here.
  return createHash("sha256")
    .update(`${hostname()}\0${user}\0${stateRoot ? resolve(stateRoot) : ""}`)
    .digest("hex")
    .slice(0, 6);
}

/** The state root a run dir lives under (`<stateRoot>/runs/<runId>`). */
export function stateRootOf(runDir: string): string {
  return dirname(dirname(resolve(runDir)));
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

/**
 * Writes the sandbox record, keeping the command bookkeeping (`running`,
 * `lastCommand`, `background`) another `sandbox exec` wrote meanwhile: the
 * record a sync or TTL extension started from may be older than that.
 */
function saveSandbox(ctx: SandboxContext, next: SandboxRecord): void {
  const current = readPrState(ctx.runDir, ctx.repo, ctx.prNumber)?.sandbox;
  const live =
    current?.id === next.id
      ? { running: current.running, lastCommand: current.lastCommand, background: current.background }
      : {};
  upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: { ...next, ...live } });
}

/** Size of the health probe file; `RUD_BOAT_PROBE_MB` overrides it (tests use 1). */
function probeMb(): number {
  const n = Number(process.env.RUD_BOAT_PROBE_MB);
  return Number.isInteger(n) && n > 0 && n <= 4096 ? n : 256;
}

/**
 * Health probe for a new sandbox: writes a random file and hashes it twice.
 * A boat host with bad memory once returned a different hash on every read
 * of the same file, which showed up as segfaults and garbled source files
 * that looked like project failures. Also prepares `~/.rud` and checks git.
 */
async function probeSandbox(ctx: SandboxContext, id: string): Promise<{ ok: boolean; host?: string; detail: string }> {
  const script = [
    "set -euo pipefail",
    "mkdir -p ~/.rud",
    "git --version >/dev/null",
    'f=$(mktemp /tmp/rud-probe.XXXXXX)',
    `head -c ${probeMb() * 1024 * 1024} /dev/urandom > "$f"`,
    'a=$(sha256sum "$f" | cut -d" " -f1); b=$(sha256sum "$f" | cut -d" " -f1)',
    'rm -f "$f"',
    'echo "RUD_HOST $(uname -n)"',
    'echo "RUD_PROBE $a $b"',
  ].join("\n");
  const res = await boatExecCapture(ctx.client, id, script, { timeoutSeconds: 120 });
  const host = res.stdout.match(/^RUD_HOST (\S+)$/m)?.[1];
  const probe = res.stdout.match(/^RUD_PROBE (\S+) (\S+)$/m);
  if (res.exitCode !== 0 || !probe) {
    return { ok: false, host, detail: `sandbox ${id} is not usable: ${(res.stderr || res.stdout).trim()}` };
  }
  if (probe[1] !== probe[2]) {
    return {
      ok: false,
      host,
      detail: `sandbox ${id} failed its integrity check on host ${host ?? "unknown"}: the same ${probeMb()} MB file hashed differently twice (bad memory or disk on that host)`,
    };
  }
  return { ok: true, host, detail: "ok" };
}

/**
 * Creates the PR's sandbox, or returns the live one already recorded. A
 * sandbox that gets replaced (gone after its auto-stop, broken, deleted, or
 * failing the health probe) moves to `sandboxHistory`, so the report still
 * counts its time and cleanup still finds it. A sandbox failing the probe is
 * deleted and one replacement is tried.
 */
export async function sandboxUp(
  ctx: SandboxContext,
  opts: { runId: string; worktreeDir: string; execution: ExecutionConfig; existing?: SandboxRecord },
): Promise<{ record: SandboxRecord; created: boolean }> {
  const existing = opts.existing;
  let retired: SandboxRecord | undefined;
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
    retired = { ...existing, replacedReason: info ? `not usable (${info.state})` : "gone (auto-stop deadline passed)" };
  } else if (existing) {
    retired = { ...existing, replacedReason: "deleted" };
  }
  if (retired) retireSandbox(ctx, { ...retired, replacedAt: nowOf(ctx).toISOString(), running: [], background: [] });

  const b = opts.execution.boat;
  const name = sandboxName(opts.runId, ctx.repo, ctx.prNumber, hostTag(stateRootOf(ctx.runDir)));
  for (let attempt = 1; ; attempt += 1) {
    const created = await boatCreate(ctx.client, {
      name,
      snapshot: b.snapshot,
      type: b.type,
      ttlSeconds: b.ttl_minutes * 60,
      environment: b.environment || undefined,
      allowFromHost: b.inbound === "this-host",
    });
    const at = nowOf(ctx);
    let record: SandboxRecord = {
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
    const probe = await probeSandbox(ctx, created.id);
    if (probe.host) {
      record = { ...record, host: probe.host };
      upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandbox: record });
    }
    if (probe.ok) return { record, created: true };
    // Never use it: delete it, keep it in the history, and try once more (boat places it on another host).
    const down = await boatDelete(ctx.client, created.id).catch((err: Error) => ({ deleted: false, error: err.message }));
    const deleted = "deleted" in down && down.deleted;
    retireSandbox(ctx, {
      ...record,
      replacedAt: nowOf(ctx).toISOString(),
      replacedReason: probe.detail,
      ...(deleted ? { deletedAt: nowOf(ctx).toISOString() } : { deleteError: "error" in down ? String(down.error) : "still present after delete" }),
    });
    if (attempt >= 2) throw new Error(`${probe.detail}; a second sandbox failed too, so none is in use`);
  }
}

/** Moves a sandbox record into the PR's `sandboxHistory` and clears the current one. */
function retireSandbox(ctx: SandboxContext, record: SandboxRecord): void {
  const state = readPrState(ctx.runDir, ctx.repo, ctx.prNumber);
  const history = (state?.sandboxHistory ?? []).filter((h) => h.id !== record.id);
  upsertPrState(ctx.runDir, ctx.repo, ctx.prNumber, { sandboxHistory: [...history, record], sandbox: undefined });
}

/** Pushes the auto-stop deadline out when a command is about to run close to it. */
export async function ensureTtl(ctx: SandboxContext, record: SandboxRecord, ttlMinutes: number): Promise<SandboxRecord> {
  const left = Date.parse(record.expiresAt) - nowOf(ctx).getTime();
  if (Number.isFinite(left) && left > EXTEND_BELOW_MS) return record;
  const at = nowOf(ctx);
  const archiveAfter = await boatExtend(ctx.client, record.id, ttlMinutes * 60);
  const next = { ...record, expiresAt: expiresAt(at, ttlMinutes, archiveAfter) };
  saveSandbox(ctx, next);
  return next;
}

export interface SyncResult {
  changed: boolean;
  /** True when this sync sent a shallow seed of the history instead of a thin bundle. */
  full: boolean;
  tree: string;
  commit: string;
  /** The worktree's real HEAD and the `origin/<base>` commit the sandbox now has. */
  head?: string;
  base?: string;
  /** Commits where the seed's history stops (the sandbox repo is shallow there). */
  shallow?: string[];
  /** The worktree was unchanged, but changes made in the sandbox were discarded. */
  reset?: boolean;
  bundleBytes?: number;
  /** Milliseconds per phase: tree (local index), bundle, upload, apply (in the sandbox). */
  ms?: { tree: number; bundle: number; upload: number; apply: number };
}

/** stdout of a git command, or undefined when it fails (a missing ref, no merge base). */
async function gitMaybe(run: CommandRunner, cwd: string, args: string[]): Promise<string | undefined> {
  const res = await run("git", args, { cwd, timeoutMs: 60_000 });
  const out = res.stdout.trim();
  return res.exitCode === 0 && out ? out : undefined;
}

async function validRef(run: CommandRunner, cwd: string, ref: string, branch = false): Promise<boolean> {
  const res = await run("git", ["check-ref-format", ...(branch ? ["--branch", ref] : [ref])], { cwd, timeoutMs: 60_000 });
  return res.exitCode === 0;
}

interface SyncSource {
  tree: string;
  head: string;
  commit: string;
  /** The worktree's branch (the sandbox checks out the same name), absent when detached. */
  branch?: string;
  baseRef?: string;
  base?: string;
  /** The shared repository (the bare mirror) the seed is fetched from. */
  gitDir: string;
  format: string;
}

/**
 * Writes the shallow seed: the history of the sync commit and `origin/<base>`
 * back to (and including) their merge base, fetched into a throwaway bare repo
 * over `file://` so git computes the shallow boundary, then bundled whole.
 * Without a base (or a merge base), only the tips go, as a depth-1 copy.
 */
async function writeSeedBundle(
  run: CommandRunner,
  src: SyncSource,
  ns: string,
  dir: string,
  file: string,
): Promise<string[]> {
  const deepen: string[] = [];
  const mergeBase = src.base ? await gitMaybe(run, src.gitDir, ["merge-base", src.commit, src.base]) : undefined;
  if (mergeBase) {
    const parents = (await git(run, src.gitDir, ["rev-list", "--parents", "-n", "1", mergeBase])).split(" ").slice(1);
    for (const [i, p] of parents.entries()) {
      await git(run, src.gitDir, ["update-ref", `${ns}/exclude-${i}`, p]);
      deepen.push(`--shallow-exclude=${ns}/exclude-${i}`);
    }
  } else {
    deepen.push("--depth=1");
  }
  const seed = join(dir, "seed.git");
  await git(run, dir, ["init", "-q", "--bare", `--object-format=${src.format}`, seed]);
  const specs = [`+${ns}/head:refs/rud-sync/seed/head`, ...(src.base ? [`+${ns}/base:refs/rud-sync/seed/base`] : [])];
  await git(run, dir, ["--git-dir", seed, "fetch", "-q", "--no-tags", ...deepen, pathToFileURL(src.gitDir).href, ...specs]);
  await git(run, dir, ["--git-dir", seed, "bundle", "create", "-q", file, "--all"]);
  const shallowFile = join(seed, "shallow");
  return existsSync(shallowFile) ? readFileSync(shallowFile, "utf8").split("\n").filter(Boolean) : [];
}

/**
 * Makes the sandbox's ~/repo match the worktree: the same branch name at the
 * same commit (the real HEAD, or a sync commit on top of it for uncommitted
 * changes), `origin/<base>` at the mirror's commit, the history back to their
 * merge base (shallow below it), and the working files of the worktree's tree.
 */
export async function syncToSandbox(
  ctx: SandboxContext,
  record: SandboxRecord,
  excludes: string[],
  opts: { baseRef?: string; remoteUrl?: string } = {},
): Promise<{ record: SandboxRecord; result: SyncResult }> {
  const wt = record.worktreeDir;
  if (!existsSync(wt)) throw new Error(`worktree ${wt} no longer exists`);
  const t0 = Date.now();
  const tree = await worktreeTree(ctx.run, wt, excludes);
  const treeMs = Date.now() - t0;
  const head = await git(ctx.run, wt, ["rev-parse", "HEAD"]);
  const gitDir = await git(ctx.run, wt, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  let branch = await gitMaybe(ctx.run, wt, ["symbolic-ref", "-q", "--short", "HEAD"]);
  if (branch && !(await validRef(ctx.run, wt, branch, true))) branch = undefined;
  // The PR's base branch, else the mirror's default branch (a bare clone's HEAD).
  let baseRef = opts.baseRef || (await gitMaybe(ctx.run, wt, ["--git-dir", gitDir, "symbolic-ref", "-q", "--short", "HEAD"]));
  if (baseRef && !(await validRef(ctx.run, wt, `refs/remotes/origin/${baseRef}`))) baseRef = undefined;
  // No base with sync_exclude: its commits would carry the excluded files too.
  const base =
    baseRef && excludes.length === 0
      ? await gitMaybe(ctx.run, wt, ["rev-parse", "-q", "--verify", `refs/remotes/origin/${baseRef}^{commit}`])
      : undefined;
  if (record.syncedCommit && record.syncedTree === tree && record.syncedHead === head && record.syncedBase === base) {
    // Nothing to send, but a command may have changed files in the sandbox:
    // put them back, so what runs next is exactly the worktree's state.
    const check = await boatExecCapture(
      ctx.client,
      record.id,
      [
        `cd ~/${REMOTE_REPO}`,
        'if [ -n "$(git status --porcelain)" ]; then git reset -q --hard HEAD && git clean -fdq && echo RUD_RESET; fi',
        "git rev-parse 'HEAD^{tree}'",
      ].join("\n"),
      { timeoutSeconds: 120 },
    );
    const remoteTree = check.stdout.trim().split("\n").pop() ?? "";
    if (check.exitCode === 0 && remoteTree === tree) {
      const reset = check.stdout.includes("RUD_RESET");
      return { record, result: { changed: reset, full: false, tree, commit: record.syncedCommit, head, base, ...(reset ? { reset: true } : {}) } };
    }
    // The sandbox does not hold what the record says: send it again below.
  }
  const headTree = await git(ctx.run, wt, ["rev-parse", "HEAD^{tree}"]);
  // With sync_exclude, real commits would carry the excluded files in their
  // trees, so the sandbox gets the tree alone: one commit, no history, no base.
  const withHistory = excludes.length === 0;
  const commit = !withHistory
    ? await syncCommit(ctx.run, wt, tree)
    : tree === headTree
      ? head
      : await syncCommit(ctx.run, wt, tree, head);
  const src: SyncSource = {
    tree,
    head,
    commit,
    branch,
    baseRef: base ? baseRef : undefined,
    base,
    gitDir,
    format: await git(ctx.run, wt, ["rev-parse", "--show-object-format"]),
  };
  // Commits the sandbox already holds (a sync-back commit exists only there, so it drops out).
  const known: string[] = [];
  for (const c of new Set([record.syncedCommit, record.syncedHead, record.syncedBase])) {
    if (c && (await gitMaybe(ctx.run, wt, ["cat-file", "-t", c])) === "commit") known.push(c);
  }
  const remoteUrl = opts.remoteUrl ?? `https://github.com/${ctx.repo}.git`;

  const attempt = async (seed: boolean): Promise<SyncResult & { ok: boolean; detail: string }> => {
    const tb = Date.now();
    const ns = `refs/rud-sync/${randomBytes(6).toString("hex")}`;
    const dir = mkdtempSync(join(tmpdir(), "rud-bundle-"));
    try {
      await git(ctx.run, wt, ["update-ref", `${ns}/head`, commit]);
      if (base) await git(ctx.run, wt, ["update-ref", `${ns}/base`, base]);
      const file = join(dir, "sync.bundle");
      let shallow: string[] = [];
      let bytes = 0;
      if (seed) {
        shallow = await writeSeedBundle(ctx.run, src, ns, dir, file);
        bytes = statSync(file).size;
      } else {
        const missing = await git(ctx.run, wt, ["rev-list", "-n", "1", commit, ...(base ? [base] : []), "--not", ...known]);
        if (missing) {
          const refs = [`${ns}/head`, ...(base ? [`${ns}/base`] : [])];
          await git(ctx.run, wt, ["bundle", "create", "-q", file, ...refs, ...known.map((c) => `^${c}`)]);
          bytes = statSync(file).size;
        }
      }
      const tu = Date.now();
      if (bytes > 0) await boatUpload(ctx.client, record.id, file, REMOTE_BUNDLE);
      const ta = Date.now();
      const repoDir = `~/${REMOTE_REPO}`;
      const script = [
        "set -euo pipefail",
        `B="$HOME"/${shq(REMOTE_BUNDLE)}`,
        `if [ ! -d ${repoDir}/.git ]; then rm -rf ${repoDir}; git init -q --object-format=${shq(src.format)} ${repoDir}; fi`,
        `cd ${repoDir}`,
        ...(shallow.length > 0
          ? [`printf '%s\\n' ${shallow.map(shq).join(" ")} >> .git/shallow`, "sort -u -o .git/shallow .git/shallow"]
          : []),
        ...(bytes > 0
          ? [
              `git fetch -q --no-tags "$B" '+refs/rud-sync/*:refs/rud/incoming/*'`,
              "git for-each-ref --format='delete %(refname)' refs/rud/incoming | git update-ref --stdin",
            ]
          : []),
        `git config remote.origin.url ${shq(remoteUrl)}`,
        `git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'`,
        ...(base && src.baseRef ? [`git update-ref ${shq(`refs/remotes/origin/${src.baseRef}`)} ${shq(base)}`] : []),
        `git update-ref refs/rud/synced ${shq(commit)}`,
        ...(branch
          ? [`git update-ref ${shq(`refs/heads/${branch}`)} ${shq(commit)}`, `git symbolic-ref HEAD ${shq(`refs/heads/${branch}`)}`]
          : [`git update-ref --no-deref HEAD ${shq(commit)}`]),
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
        full: seed,
        tree,
        commit,
        head,
        base,
        ...(seed ? { shallow } : {}),
        bundleBytes: bytes,
        ms: { tree: treeMs, bundle: tu - tb, upload: ta - tu, apply: done - ta },
      };
    } finally {
      const refs = (await gitMaybe(ctx.run, wt, ["for-each-ref", "--format=%(refname)", ns]))?.split("\n") ?? [];
      for (const ref of refs) await ctx.run("git", ["update-ref", "-d", ref], { cwd: wt, timeoutMs: 60_000 }).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  };
  let res = await attempt(known.length === 0);
  // The sandbox lacks something the thin bundle assumed (recreated, or history it never got): seed again.
  if (!res.ok && known.length > 0) res = await attempt(true);
  if (!res.ok) throw new Error(`sync to sandbox ${record.id} failed: ${res.detail}`);
  const next: SandboxRecord = {
    ...record,
    syncedTree: res.tree,
    syncedCommit: res.commit,
    syncedHead: head,
    syncedBase: base,
    syncedAt: nowOf(ctx).toISOString(),
  };
  saveSandbox(ctx, next);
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
  // Step 1 commits the sandbox's changes and writes the patch, but leaves HEAD
  // alone: if the download fails, a retry still sees the same changes.
  const script = [
    "set -euo pipefail",
    `cd ~/${REMOTE_REPO}`,
    "git add -A",
    "T=$(git write-tree)",
    "if [ \"$T\" = \"$(git rev-parse 'HEAD^{tree}')\" ]; then echo RUD_NOCHANGE; exit 0; fi",
    `C=$(${SYNC_ENV_SH} git commit-tree --no-gpg-sign "$T" -p HEAD -m ${shq(SYNC_MESSAGE)})`,
    `git diff --binary --no-renames HEAD "$C" > "$HOME"/${shq(REMOTE_PATCH)}`,
    "git diff --name-status --no-renames HEAD \"$C\"",
    "echo \"RUD_SYNCED $T $C\"",
  ].join("\n");
  const res = await boatExecCapture(ctx.client, record.id, script, { timeoutSeconds: 300 });
  if (res.exitCode !== 0) throw new Error(`sync-back failed in sandbox: ${(res.stderr || res.stdout).trim()}`);
  if (res.stdout.includes("RUD_NOCHANGE")) return { record, changes: [], applied: true };
  const marker = res.stdout.split("\n").find((l) => l.startsWith("RUD_SYNCED "));
  if (!marker) throw new Error(`sync-back: unexpected sandbox output: ${res.stdout.slice(-400)}`);
  const [, tree, commit] = marker.split(" ");
  // These come from the sandbox (untrusted) and reach git commands here.
  if (!OBJECT_ID.test(tree ?? "") || !OBJECT_ID.test(commit ?? "")) {
    throw new Error(`sync-back: the sandbox returned invalid object ids: ${marker.slice(0, 200)}`);
  }
  const changes = parseNameStatus(res.stdout.split("\n").filter((l) => !l.startsWith("RUD_")).join("\n"));

  const patchFile = join(patchDir, `syncback-${Date.now()}.patch`);
  await boatDownload(ctx.client, record.id, REMOTE_PATCH, patchFile);
  // A symlink or submodule entry could point the worktree at files outside it.
  const links = readFileSync(patchFile, "latin1").match(/^(?:new file mode|new mode|deleted file mode|old mode) (?:120000|160000)$/m);
  if (links) {
    return {
      record,
      changes,
      applied: false,
      patchFile,
      note: `refused: the sandbox's changes add or change a symlink or submodule (${links[0]}); nothing was applied. Inspect ${patchFile}`,
    };
  }
  // Step 2, only now: the sandbox's HEAD moves to the commit the host has the patch for.
  const moved = await boatExecCapture(ctx.client, record.id, `cd ~/${REMOTE_REPO} && git reset -q ${shq(commit)}`, { timeoutSeconds: 60 });
  if (moved.exitCode !== 0) throw new Error(`sync-back: could not update the sandbox: ${(moved.stderr || moved.stdout).trim()}`);
  let next: SandboxRecord = { ...record, syncedTree: tree, syncedCommit: commit, syncedAt: nowOf(ctx).toISOString() };
  saveSandbox(ctx, next);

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
    saveSandbox(ctx, next);
    note = "worktree and sandbox differ after applying (an excluded path changed?); the next sync re-sends the worktree";
  }
  return { record: next, changes, applied: true, ...(note ? { note } : {}) };
}

export const PULL_NAME = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,127}$/;

/**
 * Copies several sandbox files into `destDir` with one transfer: the sandbox
 * tars them (each under its target name), one `scp` fetches the archive, and
 * it is unpacked here only after every entry checks out as a regular file
 * with one of the expected names (the sandbox runs untrusted code). `remote`
 * paths are as `scp` takes them: relative to the sandbox home, or absolute.
 */
export async function pullFiles(
  ctx: SandboxContext,
  record: SandboxRecord,
  files: Array<{ remote: string; name: string }>,
  destDir: string,
): Promise<string[]> {
  const names = files.map((f) => f.name);
  for (const n of names) if (!PULL_NAME.test(n)) throw new Error(`not a plain file name: ${n}`);
  if (new Set(names).size !== names.length) throw new Error(`two files would get the same name: ${names.join(", ")}`);
  const archive = `.rud/pull-${randomBytes(6).toString("hex")}.tgz`;
  const script = [
    "set -euo pipefail",
    "cd ~",
    'D=$(mktemp -d "$HOME/.rud/pull.XXXXXX")',
    ...files.map(
      (f) =>
        `if [ ! -f ${shq(f.remote)} ] || [ -L ${shq(f.remote)} ]; then echo "not a regular file: "${shq(f.remote)} >&2; rm -rf "$D"; exit 3; fi; cp -- ${shq(f.remote)} "$D"/${shq(f.name)}`,
    ),
    `tar -czf ~/${shq(archive)} -C "$D" -- ${names.map(shq).join(" ")}`,
    'rm -rf "$D"',
  ].join("\n");
  const res = await boatExecCapture(ctx.client, record.id, script, { timeoutSeconds: 300 });
  if (res.exitCode !== 0) throw new Error(`sandbox pull failed: ${(res.stderr || res.stdout).trim()}`);
  const dir = mkdtempSync(join(tmpdir(), "rud-pull-"));
  try {
    const local = join(dir, "pull.tgz");
    await boatDownload(ctx.client, record.id, archive, local);
    await boatExecCapture(ctx.client, record.id, `rm -f ~/${shq(archive)}`, { timeoutSeconds: 60 }).catch(() => undefined);
    // Exactly the expected names (portable `tar -t`, GNU and bsdtar alike);
    // each must unpack as a regular file, checked with lstat below.
    const listing = await ctx.run("tar", ["-tzf", local], { cwd: dir, timeoutMs: 60_000 });
    if (listing.exitCode !== 0) throw new Error(`pulled archive is unreadable: ${listing.stderr.trim()}`);
    const entries = listing.stdout.split("\n").filter(Boolean).map((e) => e.replace(/^\.\//, ""));
    const expected = new Set(names);
    if (entries.length !== names.length || !entries.every((e) => expected.delete(e))) {
      throw new Error(`pulled archive does not hold exactly the expected files: ${entries.slice(0, 10).join(", ")}`);
    }
    const out = join(dir, "out");
    mkdirSync(out);
    const ex = await ctx.run("tar", ["-xzf", local, "-C", out, "--no-same-owner", "--no-same-permissions", "--", ...names], {
      cwd: dir,
      timeoutMs: 120_000,
    });
    if (ex.exitCode !== 0) throw new Error(`could not unpack pulled files: ${ex.stderr.trim()}`);
    mkdirSync(destDir, { recursive: true });
    const written: string[] = [];
    for (const n of names) {
      const src = join(out, n);
      if (!lstatSync(src).isFile()) throw new Error(`pulled ${n} is not a regular file`);
      const dest = join(destDir, n);
      copyFileSync(src, dest);
      written.push(dest);
    }
    return written;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  saveSandbox(ctx, next);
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
  const tag = opts.tag ?? hostTag(opts.stateRoot);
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
    // The run's own root (names carry its tag), whatever root the caller uses.
    const root = existsSync(runDirPath(stateRoot, meta.runId)) ? stateRoot : stateRootOf(runDir);
    const named = reapCandidates(await boatList(client), { stateRoot: root, runId: meta.runId, now: new Date(), idleMs: 0 });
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
  // A replaced sandbox the sweep deleted: its history entry says so now.
  const at = new Date().toISOString();
  for (const st of listPrStates(runDir)) {
    const history = st.sandboxHistory ?? [];
    if (!history.some((h) => deleted.includes(h.id) && !h.deletedAt)) continue;
    upsertPrState(runDir, st.repo, st.prNumber, {
      sandboxHistory: history.map((h) => (deleted.includes(h.id) && !h.deletedAt ? { ...h, deletedAt: at, deleteError: undefined } : h)),
    });
  }
  return { deleted, failed };
}

/** Whether a run (or a config) can put work on boat: the default backend, or any per-repo entry. */
// ---------------------------------------------------------------------------
// Time and cost (report)
// ---------------------------------------------------------------------------

/** boat.dev list prices per running hour (December 2026); the report labels the result an estimate. */
export const BOAT_HOURLY_USD: Record<BoatSandboxType, number> = { small: 0.018, default: 0.036, large: 0.072, xlarge: 0.2 };

/** Machine time of one sandbox: created until deleted, else until its auto-stop deadline or now. */
export function sandboxUsage(record: SandboxRecord, now = new Date()): { minutes: number; costUsd: number; live: boolean } {
  const start = Date.parse(record.createdAt);
  const deadline = Date.parse(record.expiresAt);
  // A replaced sandbox stopped counting when it was replaced (deleted, or already gone).
  const stopped = record.deletedAt ?? record.replacedAt;
  const end = stopped
    ? Date.parse(stopped)
    : Math.min(now.getTime(), Number.isFinite(deadline) ? deadline : now.getTime());
  const ms = Number.isFinite(start) && end > start ? end - start : 0;
  const minutes = ms / 60_000;
  return {
    minutes,
    costUsd: (minutes / 60) * (BOAT_HOURLY_USD[record.type] ?? BOAT_HOURLY_USD.default),
    live: !stopped && Number.isFinite(deadline) && deadline > now.getTime(),
  };
}

export function formatSandboxUsage(minutes: number, costUsd: number): string {
  const time = minutes < 1 ? "<1 min" : `${Math.round(minutes)} min`;
  return `${time}, est. $${costUsd < 0.01 ? costUsd.toFixed(4) : costUsd.toFixed(2)}`;
}

/** One line for the report header, or null when no PR used a sandbox. */
export function formatSandboxSummary(records: SandboxRecord[], now = new Date()): string | null {
  if (records.length === 0) return null;
  let minutes = 0;
  let cost = 0;
  let live = 0;
  let failed = 0;
  for (const r of records) {
    const u = sandboxUsage(r, now);
    minutes += u.minutes;
    cost += u.costUsd;
    if (u.live) live += 1;
    if (r.deleteError) failed += 1;
  }
  const parts = [
    `${records.length} boat.dev sandbox${records.length === 1 ? "" : "es"}, ${formatSandboxUsage(minutes, cost)} (machine time at list price)`,
  ];
  if (live > 0) parts.push(`${live} still running`);
  if (failed > 0) parts.push(`${failed} failed to delete`);
  return parts.join("; ");
}

export interface BoatReadiness {
  ok: boolean;
  /** One line per check, for `sandbox check` and the init-run refusal. */
  checks: Array<{ check: string; ok: boolean; detail: string }>;
  error?: string;
}

/**
 * What `init-run` (and `sandbox check`) verify before a run uses boat: the CLI
 * is signed in, the environment exists, this key can see it and it injects
 * nothing of the owner's, and the image is saved where this key can see it.
 * A key's actions (network.write) cannot be read; a sandbox start that lacks
 * one fails with a message saying which.
 */
export async function boatReadiness(client: BoatClient, execution: ExecutionConfig): Promise<BoatReadiness> {
  const checks: BoatReadiness["checks"] = [];
  const done = (error?: string): BoatReadiness => ({ ok: !error, checks, ...(error ? { error } : {}) });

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

/**
 * Whether a run would use boat: for its repos when they are known (an entry
 * for another repo must not make a local run need boat), else for any repo.
 */
export function configUsesBoat(
  cfg: { execution: ExecutionConfig; repos: Record<string, { execution?: { backend?: string } }> },
  runRepos?: string[],
): boolean {
  if (runRepos && runRepos.length > 0) {
    return runRepos.some((r) => (cfg.repos[r]?.execution?.backend ?? cfg.execution.backend) === "boat");
  }
  return cfg.execution.backend === "boat" || Object.values(cfg.repos).some((r) => r.execution?.backend === "boat");
}

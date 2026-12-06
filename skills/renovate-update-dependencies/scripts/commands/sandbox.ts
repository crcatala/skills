import { existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { getBoolFlag, getMultiFlag, getNumberFlag, getStringFlag, parseArgs, UsageError } from "../lib/args.ts";
import { getStateRoot, loadConfig } from "../lib/config.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
import {
  registeredSandboxProviders,
  remoteExecutionBackends,
  requireSandboxProvider,
  resolveSandboxProvider,
  type RemoteExecStreamResult,
  type SandboxProvider,
} from "../lib/executors/index.ts";
import { LEASE_IDLE_MS } from "../lib/leases.ts";
import {
  ensureTtl,
  PULL_NAME,
  pullFiles,
  REMOTE_REPO,
  type ReapEntry,
  reapSandboxes,
  remoteChanges,
  sandboxDown,
  type SandboxContext,
  sandboxUp,
  syncBackFromSandbox,
  syncToSandbox,
} from "../lib/sandbox.ts";
import { buildScrubbedEnv } from "../lib/security.ts";
import { prDirPath, readPrState, readRunMeta, sandboxCommandLabel, upsertPrState, withFileLockAsync } from "../lib/state.ts";
import type { ResolvedRepoConfig, SandboxRecord } from "../lib/types.ts";

const HELP = [
  "Usage: cli.ts sandbox <action> [options]",
  "",
  "Runs a PR's project commands in a throwaway boat.dev sandbox (execution.backend: boat).",
  "The worktree stays on this host and is the source of truth; see references/remote-execution.md.",
  "Every action except check and reap takes --run-dir <dir> --repo <o/r> --pr <n>.",
  "",
  "Actions:",
  "  check                       boat CLI signed in and the configured snapshot saved",
  "  up      [--worktree <path>] Create the PR's sandbox (or reuse its live one) and sync the worktree",
  "                              (default: the worktree `workspace prepare` recorded). Optional: sync and",
  "                              exec create the sandbox on first use.",
  "  sync                        Send the worktree's current state (no-op when unchanged)",
  "  exec    [--cwd <dir>] [--no-sync] [--sync-back] [--detach] -- <command>",
  "                              Sync, run <command> in the sandbox's copy (bash login shell), stream its",
  "                              output and exit with its exit code. One argument is a shell script; several",
  "                              are quoted and joined. --cwd is relative to the repo root, or ~/<dir>. --sync-back",
  "                              brings files the command changed (lockfile, codemod) into the worktree.",
  "                              --detach starts a server in the background and prints its processId.",
  "                              Runs under `set -o pipefail`, with the same guards as local commands: npm_config_yes=false and, with",
  "                              policy.ignore_scripts, lifecycle scripts off for npm, pnpm, yarn and bun.",
  "  status  --process <pid>     Status and recent output of a --detach process",
  "  kill    --process <pid>     Stop a --detach process and everything it started",
  "  sync-back                   Bring files changed in the sandbox into the worktree",
  "  pull    --from <path> [--from <path> ...] [--name <file>]",
  "                              Copy sandbox files (relative to the repo root, ~/…, or /tmp/…) into prs/<id>/proof/;",
  "                              several --from go as one archive in one transfer (--name only with one)",
  "  down                        Delete the PR's sandbox and confirm it is gone",
  "  reap    [--run-dir <dir>] [--state-root <dir>] [--dry-run]",
  "                              Delete this host's skill sandboxes whose run finished, vanished or went idle",
  "                              (with --run-dir: every sandbox of that run)",
].join("\n");

interface PrTarget {
  runDir: string;
  repo: string;
  prNumber: number;
}

function requireTarget(flags: Record<string, string | boolean | string[]>, action: string): PrTarget {
  const runDir = getStringFlag(flags, "run-dir");
  const repo = getStringFlag(flags, "repo");
  const prNumber = getNumberFlag(flags, "pr");
  if (!runDir || !repo || prNumber === undefined) {
    throw new UsageError(`sandbox ${action} requires --run-dir, --repo and --pr`);
  }
  return { runDir, repo, prNumber };
}

function resolvedConfig(t: PrTarget, worktreeDir?: string): ResolvedRepoConfig {
  return loadConfig({
    runDir: t.runDir,
    repo: t.repo,
    // The PR's own config file can only narrow settings (e.g. keep commands local).
    repoRoot: worktreeDir,
  });
}

function assertRunAllowsSandbox(
  t: PrTarget,
  cfg: ResolvedRepoConfig,
  overrideProvider?: SandboxProvider,
): { runId: string; provider: SandboxProvider } {
  const meta = readRunMeta(t.runDir);
  if (!meta) throw new Error(`No run.json found in run directory ${t.runDir}`);
  if (meta.mode === "plan-only") throw new Error("plan-only runs never run project commands; no sandbox");
  const provider = resolveSandboxProvider(cfg.execution.backend);
  if (!provider) {
    throw new Error(
      `execution.backend is "${cfg.execution.backend}" for ${t.repo}; run project commands on this host instead`,
    );
  }
  return { runId: meta.runId, provider: overrideProvider ?? provider };
}

function liveRecord(t: PrTarget, expectedProvider?: string): SandboxRecord {
  const sb = readPrState(t.runDir, t.repo, t.prNumber)?.sandbox;
  if (!sb || sb.deletedAt) {
    throw new Error(`no live sandbox for ${t.repo}#${t.prNumber}; run \`sandbox up --worktree <path>\` first`);
  }
  if (expectedProvider && sb.provider !== expectedProvider) {
    throw new Error(
      `sandbox ${sb.id} belongs to provider "${sb.provider}", not "${expectedProvider}"; run \`sandbox up\` to switch providers`,
    );
  }
  return sb;
}

/** The PR's base branch, so the sandbox gets `origin/<base>` and history to the merge base. */
function syncOptions(t: PrTarget): { baseRef?: string } {
  const baseRef = readPrState(t.runDir, t.repo, t.prNumber)?.baseRef;
  return baseRef ? { baseRef } : {};
}

/** The worktree to sync: the one `workspace prepare` recorded last, else the sandbox's. */
function worktreeFor(t: PrTarget): string | undefined {
  const state = readPrState(t.runDir, t.repo, t.prNumber);
  return state?.worktreeDir ?? state?.sandbox?.worktreeDir;
}

/**
 * The PR's live sandbox, created on first use (or again after its auto-stop
 * deadline erased it) from the worktree `workspace prepare` recorded.
 */
async function ensureSandbox(
  t: PrTarget,
  ctx: SandboxContext,
  cfg: ResolvedRepoConfig,
  runId: string,
  worktreeDir = worktreeFor(t),
): Promise<{ record: SandboxRecord; created: boolean }> {
  if (!worktreeDir) {
    throw new Error(
      `no worktree recorded for ${t.repo}#${t.prNumber}; run \`workspace prepare --run-dir ...\` or \`sandbox up --worktree <path>\``,
    );
  }
  const sb = readPrState(t.runDir, t.repo, t.prNumber)?.sandbox;
  // Deleted on purpose (`sandbox down`, `workspace cleanup`): only `sandbox up` starts another.
  if (sb?.deletedAt) {
    throw new Error(`the sandbox of ${t.repo}#${t.prNumber} was deleted (${sb.deletedAt}); run \`sandbox up\` to start a new one`);
  }
  if (!existsSync(worktreeDir)) throw new Error(`worktree ${worktreeDir} no longer exists`);
  const fresh =
    sb &&
    sb.provider === ctx.provider.id &&
    sb.worktreeDir === worktreeDir &&
    Date.parse(sb.expiresAt) - Date.now() > 60_000;
  if (fresh) return { record: sb, created: false };
  return withSandboxLock(t, () =>
    sandboxUp(ctx, { runId, worktreeDir, execution: cfg.execution, existing: readPrState(t.runDir, t.repo, t.prNumber)?.sandbox }),
  );
}

/**
 * The same install guards local commands get (`buildScrubbedEnv`), exported
 * in front of the remote command. Nothing else of this host's environment
 * goes along (its FORCE_COLOR, say, would override a command's NO_COLOR).
 */
export function remoteGuardPrefix(ignoreScripts: boolean): string {
  const guard = buildScrubbedEnv({}, { mode: "dependency-exec", ignoreScripts });
  // pipefail: `npm test | tail` must exit with npm's code, or proof shows a pass that failed.
  return `set -o pipefail\nexport ${Object.entries(guard)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(" ")}\n`;
}

/** Updates the PR's sandbox record (still `id`) under the PR's sandbox lock. */
function recordCommands(
  t: PrTarget,
  id: string,
  fn: (sb: SandboxRecord) => Pick<SandboxRecord, "running" | "lastCommand" | "background">,
): Promise<void> {
  return withSandboxLock(t, async () => {
    const sb = readPrState(t.runDir, t.repo, t.prNumber)?.sandbox;
    if (!sb || sb.id !== id) return;
    upsertPrState(t.runDir, t.repo, t.prNumber, { sandbox: { ...sb, ...fn(sb) } });
  });
}

/** How often a running `exec` checks the auto-stop deadline (it extends below 20 minutes left). */
const KEEPALIVE_MS = 5 * 60_000;

function lockPath(t: PrTarget): string {
  return join(prDirPath(t.runDir, t.repo, t.prNumber), "sandbox.lock");
}

/** Sync and sandbox creation hold the PR's lock: a dev server and a test run may start together. */
function withSandboxLock<T>(t: PrTarget, fn: () => Promise<T>): Promise<T> {
  mkdirSync(prDirPath(t.runDir, t.repo, t.prNumber), { recursive: true });
  return withFileLockAsync(lockPath(t), fn, { timeoutMs: 15 * 60_000, staleMs: 20 * 60_000, expireLiveHolder: false });
}

function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function commandFromPositionals(positionals: string[]): string {
  if (positionals.length === 0) throw new UsageError("sandbox exec needs a command after --");
  return positionals.length === 1 ? positionals[0] : positionals.map(shellQuote).join(" ");
}

export function remoteCwd(sub: string | undefined): string {
  if (!sub || sub === ".") return REMOTE_REPO;
  if (sub.split("/").includes("..")) throw new UsageError("--cwd must not contain ..");
  // `~/x` is under the sandbox home (a baseline checkout, say), as with `pull --from`.
  if (sub === "~" || sub === "~/") throw new UsageError("--cwd ~ is the sandbox home; name a folder under it (~/baseline)");
  if (sub.startsWith("~/")) return sub.slice(2).replace(/\/+$/, "");
  if (sub.startsWith("/")) {
    throw new UsageError("--cwd must be relative to the repo root or start with ~/ (no absolute paths)");
  }
  return `${REMOTE_REPO}/${sub.replace(/^\.\//, "")}`;
}

/** A sandbox path for scp: relative to the sandbox home, or under /tmp. */
export function remoteSourcePath(from: string): string {
  if (from.split("/").includes("..")) throw new UsageError("--from must not contain ..");
  if (from.startsWith("~/")) return from.slice(2);
  if (from.startsWith("/")) {
    if (!from.startsWith("/tmp/")) {
      throw new UsageError("--from must be relative to the repo root, start with ~/, or be under /tmp");
    }
    return from;
  }
  return `${REMOTE_REPO}/${from.replace(/^\.\//, "")}`;
}

function print(obj: unknown): void {
  console.log(JSON.stringify(obj, null, 2));
}

export async function cliSandbox(argv: string[], deps: { provider?: SandboxProvider } = {}): Promise<void> {
  const [action, ...rest] = argv;
  const { flags, positionals } = parseArgs(rest, {
    booleanFlags: ["help", "sync", "sync-back", "detach", "dry-run"],
    valueFlags: ["run-dir", "repo", "pr", "worktree", "cwd", "process", "name", "state-root"],
    multiFlags: ["from"],
  });
  if (!action || action === "--help" || action === "help" || getBoolFlag(flags, "help")) {
    console.log(HELP);
    return;
  }
  const run = defaultCommandRunner;

  switch (action) {
    case "check": {
      const cfg = loadConfig({ runDir: getStringFlag(flags, "run-dir") });
      const backend =
        cfg.execution.backend !== "local"
          ? cfg.execution.backend
          : (remoteExecutionBackends(cfg)[0] ?? registeredSandboxProviders()[0]);
      const provider = deps.provider ?? requireSandboxProvider(backend);
      const ready = await provider.checkReadiness(cfg.execution);
      print({ ok: ready.ok, backend: cfg.execution.backend, checks: ready.checks, ...(ready.error ? { error: ready.error } : {}) });
      if (!ready.ok) process.exitCode = 1;
      return;
    }

    case "reap": {
      const runDir = getStringFlag(flags, "run-dir");
      const stateRoot = getStringFlag(flags, "state-root") ?? getStateRoot();
      const runId = runDir ? readRunMeta(runDir)?.runId : undefined;
      if (runDir && !runId) throw new Error(`No run.json found in run directory ${runDir}`);
      const providers = deps.provider
        ? [deps.provider]
        : registeredSandboxProviders().map((id) => requireSandboxProvider(id));
      const entries: ReapEntry[] = [];
      for (const provider of providers) {
        entries.push(
          ...(await reapSandboxes(provider, {
            stateRoot,
            runId,
            idleMs: LEASE_IDLE_MS,
            dryRun: getBoolFlag(flags, "dry-run") ?? false,
          })),
        );
      }
      print({ reaped: entries });
      if (entries.some((e) => e.deleted === false)) process.exitCode = 1;
      return;
    }

    case "up": {
      const t = requireTarget(flags, action);
      const worktreeDir = getStringFlag(flags, "worktree") ?? worktreeFor(t);
      if (!worktreeDir) throw new UsageError("sandbox up requires --worktree <path> (none recorded by workspace prepare)");
      const cfg = resolvedConfig(t, worktreeDir);
      const { runId, provider } = assertRunAllowsSandbox(t, cfg, deps.provider);
      const ctx: SandboxContext = { provider, run, ...t };
      const out = await withSandboxLock(t, async () => {
        const existing = readPrState(t.runDir, t.repo, t.prNumber)?.sandbox;
        const { record, created } = await sandboxUp(ctx, { runId, worktreeDir, execution: cfg.execution, existing });
        const synced = await syncToSandbox(ctx, record, cfg.sync_exclude, syncOptions(t));
        return { created, record: synced.record, sync: synced.result };
      });
      print({
        sandbox: out.record.id,
        name: out.record.name,
        created: out.created,
        expiresAt: out.record.expiresAt,
        sync: out.sync,
        next: `cli.ts sandbox exec --run-dir ${t.runDir} --repo ${t.repo} --pr ${t.prNumber} -- '<command>'`,
      });
      return;
    }

    case "sync": {
      const t = requireTarget(flags, action);
      const cfg = resolvedConfig(t, worktreeFor(t));
      const { runId, provider } = assertRunAllowsSandbox(t, cfg, deps.provider);
      const ctx: SandboxContext = { provider, run, ...t };
      const { record, created } = await ensureSandbox(t, ctx, cfg, runId);
      const res = await withSandboxLock(t, async () =>
        syncToSandbox(ctx, liveRecord(t, provider.id), cfg.sync_exclude, syncOptions(t)),
      );
      print({ sandbox: record.id, created, sync: res.result });
      return;
    }

    case "exec": {
      const t = requireTarget(flags, action);
      const command = commandFromPositionals(positionals);
      const cwd = remoteCwd(getStringFlag(flags, "cwd"));
      const cfg = resolvedConfig(t, worktreeFor(t));
      const { runId, provider } = assertRunAllowsSandbox(t, cfg, deps.provider);
      const ctx: SandboxContext = { provider, run, ...t };
      const ttlMinutes = provider.ttlMinutes(cfg.execution);
      let { record, created } = await ensureSandbox(t, ctx, cfg, runId);
      if (created) process.stderr.write(`[sandbox ${record.id}] created for ${t.repo}#${t.prNumber}\n`);
      record = await ensureTtl(ctx, record, ttlMinutes);
      const script = remoteGuardPrefix(cfg.policy.ignore_scripts) + command;
      // A sandbox made just now has no copy yet, --no-sync or not.
      if (created || getBoolFlag(flags, "sync") !== false) {
        const synced = await withSandboxLock(t, async () =>
          syncToSandbox(ctx, liveRecord(t, provider.id), cfg.sync_exclude, syncOptions(t)),
        );
        record = synced.record;
        if (synced.result.reset) process.stderr.write(`[sandbox ${record.id}] discarded files changed only in the sandbox\n`);
      }
      if (getBoolFlag(flags, "detach")) {
        const started = await provider.execDetach(record.id, script, { cwd });
        await recordCommands(t, record.id, (sb) => ({
          background: [
            ...(sb.background ?? []),
            { command: sandboxCommandLabel(command), startedAt: new Date().toISOString(), processId: started.processId },
          ],
        }));
        print({
          sandbox: record.id,
          ...started,
          next: `cli.ts sandbox status|kill --run-dir ${t.runDir} --repo ${t.repo} --pr ${t.prNumber} --process ${started.processId}`,
        });
        return;
      }
      const startedAt = Date.now();
      // Shown in the monitor while it runs, then as a step note with its exit code.
      const entry = { command: sandboxCommandLabel(command), startedAt: new Date(startedAt).toISOString() };
      const notRunning = (sb: SandboxRecord) => (sb.running ?? []).filter((r) => r.startedAt !== entry.startedAt || r.command !== entry.command);
      await recordCommands(t, record.id, (sb) => ({ running: [...(sb.running ?? []), entry] }));
      let res: RemoteExecStreamResult;
      // A long command must not outlive the auto-stop deadline: keep pushing it out while it runs.
      const keepAlive = setInterval(() => {
        const sb = readPrState(t.runDir, t.repo, t.prNumber)?.sandbox;
        if (sb && sb.id === record.id && !sb.deletedAt) ensureTtl(ctx, sb, ttlMinutes).catch(() => undefined);
      }, KEEPALIVE_MS);
      keepAlive.unref();
      try {
        res = await provider.execStream(record.id, script, {
          cwd,
          onStdout: (s) => process.stdout.write(s),
          onStderr: (s) => process.stderr.write(s),
        });
      } catch (err) {
        await recordCommands(t, record.id, (sb) => ({ running: notRunning(sb) })).catch(() => undefined);
        throw err;
      } finally {
        clearInterval(keepAlive);
      }
      await recordCommands(t, record.id, (sb) => ({
        running: notRunning(sb),
        lastCommand: { ...entry, exitCode: res.exitCode, durationMs: Date.now() - startedAt },
      }));
      const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
      let syncBackFailed = false;
      let trailer = `[sandbox ${record.id}] exit ${res.exitCode} in ${secs}s`;
      if (getBoolFlag(flags, "sync-back")) {
        const back = await withSandboxLock(t, async () =>
          syncBackFromSandbox(ctx, liveRecord(t, provider.id), cfg.sync_exclude, prDirPath(t.runDir, t.repo, t.prNumber)),
        );
        trailer += back.changes.length
          ? `; ${back.applied ? "applied" : "NOT applied"} ${back.changes.length} changed file(s) to the worktree: ${back.changes.map((c) => c.path).join(", ")}`
          : "; no files changed";
        if (back.note) trailer += ` (${back.note})`;
        // The command's changes did not reach the worktree: that is a failure even if the command passed.
        if (!back.applied && res.exitCode === 0) syncBackFailed = true;
      } else {
        const changes = await remoteChanges(ctx, record).catch(() => []);
        if (changes.length) {
          trailer += `; the command changed ${changes.length} file(s) in the sandbox only: ${changes
            .slice(0, 10)
            .map((c) => c.path)
            .join(", ")}${changes.length > 10 ? ", …" : ""} (\`sandbox sync-back\` applies them; the next sync discards them)`;
        }
      }
      process.stderr.write(`${trailer}\n`);
      process.exitCode = syncBackFailed ? 1 : res.exitCode;
      return;
    }

    case "status":
    case "kill": {
      const t = requireTarget(flags, action);
      const pid = getNumberFlag(flags, "process");
      if (pid === undefined) throw new UsageError(`sandbox ${action} requires --process <pid>`);
      const record = liveRecord(t);
      const provider = deps.provider ?? requireSandboxProvider(record.provider);
      const res = action === "status"
        ? await provider.processStatus(record.id, pid)
        : await provider.processKill(record.id, pid);
      if (action === "kill") {
        await recordCommands(t, record.id, (sb) => ({ background: (sb.background ?? []).filter((b) => b.processId !== pid) }));
      }
      print({ sandbox: record.id, ...res });
      return;
    }

    case "sync-back": {
      const t = requireTarget(flags, action);
      const initial = liveRecord(t);
      const cfg = resolvedConfig(t, initial.worktreeDir);
      const { provider } = assertRunAllowsSandbox(t, cfg, deps.provider);
      const ctx: SandboxContext = { provider, run, ...t };
      const back = await withSandboxLock(t, async () =>
        syncBackFromSandbox(ctx, liveRecord(t, provider.id), cfg.sync_exclude, prDirPath(t.runDir, t.repo, t.prNumber)),
      );
      print({ sandbox: back.record.id, applied: back.applied, changes: back.changes, ...(back.patchFile ? { patchFile: back.patchFile } : {}), ...(back.note ? { note: back.note } : {}) });
      if (!back.applied) process.exitCode = 1;
      return;
    }

    case "pull": {
      const t = requireTarget(flags, action);
      const froms = getMultiFlag(flags, "from");
      if (froms.length === 0) throw new UsageError("sandbox pull requires --from <path> (repeatable)");
      if (froms.length > 1 && getStringFlag(flags, "name")) {
        throw new UsageError("--name works with a single --from; several files keep their own names");
      }
      const remotes = froms.map(remoteSourcePath);
      const record = liveRecord(t);
      const provider = deps.provider ?? requireSandboxProvider(record.provider);
      const proofDir = join(prDirPath(t.runDir, t.repo, t.prNumber), "proof");
      mkdirSync(proofDir, { recursive: true });
      if (remotes.length === 1) {
        const name = getStringFlag(flags, "name") ?? basename(remotes[0]);
        if (!PULL_NAME.test(name)) throw new UsageError(`--name must be a plain file name (letters, digits, . _ @ + -): ${name}`);
        const local = join(proofDir, name);
        await provider.download(record.id, remotes[0], local);
        print({ sandbox: record.id, from: remotes[0], file: local });
        return;
      }
      // Several files: one archive, one transfer (each transfer costs seconds).
      const files = await pullFiles({ provider, run, ...t }, record, remotes.map((r) => ({ remote: r, name: basename(r) })), proofDir);
      print({ sandbox: record.id, from: remotes, files });
      return;
    }

    case "down": {
      const t = requireTarget(flags, action);
      const sb = readPrState(t.runDir, t.repo, t.prNumber)?.sandbox;
      if (!sb) {
        print({ deleted: false, reason: "no sandbox recorded for this PR" });
        return;
      }
      if (sb.deletedAt) {
        print({ sandbox: sb.id, deleted: true, deletedAt: sb.deletedAt });
        return;
      }
      const provider = deps.provider ?? requireSandboxProvider(sb.provider);
      const next = await sandboxDown({ provider, run, ...t }, sb);
      print({ sandbox: sb.id, deleted: Boolean(next.deletedAt), ...(next.deleteError ? { error: next.deleteError } : {}) });
      if (!next.deletedAt) process.exitCode = 1;
      return;
    }

    default:
      throw new UsageError(`Unknown sandbox action: ${action}\n\n${HELP}`);
  }
}

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { redactSecrets } from "./security.ts";

/**
 * Processes a run left behind in its worktrees (a dev server, a browser, a
 * tmux session a Worker started and never stopped). Only processes whose
 * working directory or command line points inside the given roots are ever
 * touched, never the caller or its parents, so a shell that `cd`ed into a
 * worktree to run `workspace cleanup` survives it.
 */
export interface FoundProcess {
  pid: number;
  ppid: number;
  args: string;
  cwd?: string;
}

/** A listed process, with its command line split into arguments for matching. */
export type ProcessInfo = FoundProcess & { argv: string[] };

const MAX_ARGS = 200;

/**
 * `/proc/<pid>/cwd` and `lsof` give real paths, so a root under a symlink
 * (`~/.cache` linked elsewhere, macOS `/tmp`) is compared by its real path too.
 */
function realRoots(root: string): string[] {
  const out = [resolve(root)];
  try {
    const real = realpathSync(root);
    if (real !== out[0]) out.push(real);
  } catch {
    // Gone already: only the given path can match.
  }
  return out;
}

/** A command line as it may be stored and shown: credentials redacted, length capped. */
export function safeArgs(args: string): string {
  const redacted = redactSecrets(args).replace(
    /(--?(?:token|password|passwd|secret|api[-_]?key|access[-_]?key|auth)(?:=|\s+))(?!<redacted>)\S+/gi,
    "$1<redacted>",
  );
  return redacted.length > MAX_ARGS ? `${redacted.slice(0, MAX_ARGS)}…` : redacted;
}

function inside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function mentions(root: string, argv: string[]): boolean {
  const r = resolve(root);
  return argv.some((a) => a === r || a.includes(`${r}/`));
}

function readProc(procRoot: string): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  for (const name of readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    const dir = join(procRoot, name);
    try {
      const argv = readFileSync(join(dir, "cmdline"), "utf8").split("\0").filter(Boolean);
      // `pid (comm) state ppid ...`; comm may contain spaces or parentheses.
      const stat = readFileSync(join(dir, "stat"), "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      let cwd: string | undefined;
      try {
        cwd = readlinkSync(join(dir, "cwd"));
      } catch {
        // Another user's process, or gone: its cwd is unreadable.
      }
      out.push({ pid: Number(name), ppid, args: argv.join(" "), ...(cwd ? { cwd } : {}), argv });
    } catch {
      // Exited while listing.
    }
  }
  return out;
}

/** macOS and other systems without /proc: `ps` for commands, `lsof` for working directories. */
function readPs(): ProcessInfo[] {
  const out: ProcessInfo[] = [];
  let ps = "";
  try {
    ps = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return out;
  }
  const cwds = new Map<number, string>();
  try {
    const lsof = execFileSync("lsof", ["-a", "-d", "cwd", "-Fpn", "-u", String(process.getuid?.() ?? "")], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    let pid = 0;
    for (const line of lsof.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && pid) cwds.set(pid, line.slice(1));
    }
  } catch {
    // No lsof: match on command lines only.
  }
  for (const line of ps.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const cwd = cwds.get(pid);
    out.push({ pid, ppid: Number(m[2]), args: m[3], ...(cwd ? { cwd } : {}), argv: m[3].split(/\s+/) });
  }
  return out;
}

export function listProcesses(procRoot = "/proc"): ProcessInfo[] {
  return existsSync(procRoot) ? readProc(procRoot) : readPs();
}

/** This process and its parents: never stopped, whatever their cwd. */
function selfAndAncestors(all: FoundProcess[], selfPid: number): Set<number> {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const out = new Set<number>([selfPid]);
  let cur = byPid.get(selfPid);
  while (cur && cur.ppid > 1 && !out.has(cur.ppid)) {
    out.add(cur.ppid);
    cur = byPid.get(cur.ppid);
  }
  return out;
}

export function findProcessesUnder(
  roots: string[],
  options: { processes?: ProcessInfo[]; selfPid?: number } = {},
): FoundProcess[] {
  const live = roots.filter(Boolean).flatMap(realRoots);
  if (live.length === 0) return [];
  const all = options.processes ?? listProcesses();
  const spared = selfAndAncestors(all, options.selfPid ?? process.pid);
  return all
    .filter((p) => !spared.has(p.pid))
    .filter((p) => live.some((root) => (p.cwd !== undefined && inside(root, p.cwd)) || mentions(root, p.argv)))
    .map(({ pid, ppid, args, cwd }) => ({ pid, ppid, args: safeArgs(args), ...(cwd ? { cwd } : {}) }));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  // A zombie (exited, its parent hasn't reaped it) still answers signal 0.
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    // No /proc (macOS): signal 0 is all there is. With /proc, it just exited.
    return !existsSync("/proc");
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** SIGTERM, then SIGKILL whatever is still running after `graceMs`. */
export async function stopProcesses(
  procs: FoundProcess[],
  options: { graceMs?: number } = {},
): Promise<{ stopped: FoundProcess[]; survived: FoundProcess[] }> {
  if (procs.length === 0) return { stopped: [], survived: [] };
  const signal = (pid: number, sig: NodeJS.Signals) => {
    try {
      process.kill(pid, sig);
    } catch {
      // Already gone, or not ours to signal.
    }
  };
  for (const p of procs) signal(p.pid, "SIGTERM");
  const deadline = Date.now() + (options.graceMs ?? 3000);
  while (Date.now() < deadline && procs.some((p) => alive(p.pid))) await sleep(100);
  for (const p of procs) if (alive(p.pid)) signal(p.pid, "SIGKILL");
  await sleep(200);
  const survived = procs.filter((p) => alive(p.pid));
  return { stopped: procs.filter((p) => !survived.includes(p)), survived };
}

/** Find and stop everything running inside `roots`. */
export async function stopProcessesUnder(
  roots: string[],
  options: { graceMs?: number } = {},
): Promise<{ stopped: FoundProcess[]; survived: FoundProcess[] }> {
  return stopProcesses(findProcessesUnder(roots), options);
}

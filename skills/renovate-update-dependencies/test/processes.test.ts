import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { findProcessesUnder, safeArgs, stopProcessesUnder, type ProcessInfo } from "../scripts/lib/processes.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const proc = (pid: number, ppid: number, args: string, cwd?: string): ProcessInfo => ({ pid, ppid, args, argv: args.split(" "), ...(cwd ? { cwd } : {}) });

describe("leftover processes", () => {
  test("matches a cwd or argument inside a root, never a sibling path or the caller's own chain", () => {
    const root = "/cache/worktrees/run1/acme__app__1";
    const processes = [
      proc(10, 1, "node vite --port 5174", `${root}/games/x`),
      proc(11, 1, "tmux new -d -s base", "/scratch"),
      proc(12, 11, `npm run dev --prefix ${root}`, "/scratch"),
      proc(13, 1, "node vite", "/cache/worktrees/run1/acme__app__10"),
      // The caller's shell sits in the worktree: spared, as is everything up its chain.
      proc(20, 1, "bash", root),
      proc(21, 20, "node cli.ts workspace cleanup", root),
    ];
    const found = findProcessesUnder([root], { processes, selfPid: 21 });
    assert.deepEqual(found.map((p) => p.pid), [10, 12]);
    assert.deepEqual(findProcessesUnder([], { processes, selfPid: 21 }), []);
  });

  test("command lines are stored with credentials redacted", () => {
    assert.equal(safeArgs("node deploy.js --token abcdef123456 --port 3000"), "node deploy.js --token <redacted> --port 3000");
    assert.equal(safeArgs("curl -H x api_key=abcdef123456"), "curl -H x api_key=<redacted>");
    assert.match(safeArgs("gh auth ghp_abcdefghijklmnopqrstuvwxyz0123"), /gh auth <redacted>/);
    assert.equal(safeArgs("x".repeat(250)).length, 201);
  });

  test("a root under a symlink matches the real cwd /proc reports", { skip: process.platform !== "linux" }, async () => {
    const real = mkdtempSync(join(tmpdir(), "renovate-deps-real-"));
    const linkParent = mkdtempSync(join(tmpdir(), "renovate-deps-link-"));
    dirs.push(real, linkParent);
    const link = join(linkParent, "cache");
    symlinkSync(real, link);
    const child = spawn("sleep", ["30"], { cwd: real, stdio: "ignore", detached: true });
    const exited = new Promise((r) => child.on("exit", r));
    await new Promise((r) => setTimeout(r, 200));
    const { stopped } = await stopProcessesUnder([link], { graceMs: 2000 });
    assert.deepEqual(stopped.map((p) => p.pid), [child.pid]);
    await exited;
  });

  test("stops a real process running in a worktree", { skip: process.platform === "win32" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "renovate-deps-procs-"));
    dirs.push(root);
    const wt = join(root, "acme__app__1");
    mkdirSync(wt);
    const child = spawn("sleep", ["30"], { cwd: wt, stdio: "ignore", detached: true });
    const exited = new Promise((r) => child.on("exit", r));
    await new Promise((r) => setTimeout(r, 200));
    const { stopped, survived } = await stopProcessesUnder([root], { graceMs: 2000 });
    assert.deepEqual(stopped.map((p) => p.pid), [child.pid]);
    assert.deepEqual(survived, []);
    await exited;
  });
});

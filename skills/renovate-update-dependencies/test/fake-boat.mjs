#!/usr/bin/env node
// A stand-in for the boat.dev CLI used by sandbox tests. Each "sandbox" is a
// folder under $FAKE_BOAT_DIR/<id>/home that plays the sandbox home; commands run
// locally with bash. Output follows the real CLI's --json shapes (see
// scripts/lib/executors/boat.ts). Every call is appended to $FAKE_BOAT_DIR/calls.log.
//
// Knobs (environment): FAKE_BOAT_SIGNED_OUT=1, FAKE_BOAT_NO_SNAPSHOT=1,
// FAKE_BOAT_FAIL_NEW=1, FAKE_BOAT_FAIL_AFTER_CREATE=1 (created, then an error),
// FAKE_BOAT_UNDELETABLE=1, FAKE_BOAT_FAIL_DOWNLOAD=1 (scp from a sandbox fails), FAKE_BOAT_ENVS=<JSON list of
// {name, isDefault, safeForThirdParties}> (the environments the key can see),
// FAKE_BOAT_CORRUPT=<n,m> (the n-th, m-th created sandboxes return a different
// sha256 on every read, like a host with bad memory).
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = process.env.FAKE_BOAT_DIR;
if (!root) {
  console.error("FAKE_BOAT_DIR is not set");
  process.exit(2);
}
mkdirSync(root, { recursive: true });
const statePath = join(root, "state.json");
const load = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { seq: 0, sandboxes: {} });
const save = (s) => writeFileSync(statePath, JSON.stringify(s, null, 2));
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const fail = (code, error, status = 400) => {
  out({ event: "error", code, error, status });
  process.exit(1);
};

const args = process.argv.slice(2).filter((a) => a !== "--json" && a !== "--no-update");
appendFileSync(join(root, "calls.log"), `${JSON.stringify(args)}\n`);
const [cmd, ...rest] = args;
const dd = rest.indexOf("--");
const opts = dd >= 0 ? rest.slice(0, dd) : rest;
const tail = dd >= 0 ? rest.slice(dd + 1) : [];
const flag = (name) => {
  const i = opts.indexOf(name);
  return i >= 0 ? opts[i + 1] : undefined;
};
const has = (name) => opts.includes(name);
// The skill always passes the sandbox id first (`info <id>`, `delete <id> --yes`).
const positional = () => opts[0];
const homeOf = (id) => join(root, id, "home");
const mapRemote = (spec) => {
  const i = spec.indexOf(":");
  if (i <= 0 || !spec.startsWith("bx_")) return null;
  const id = spec.slice(0, i);
  const p = spec.slice(i + 1);
  // Relative paths start in the sandbox home, as with scp.
  return { id, path: p.startsWith("/") ? p : join(homeOf(id), p) };
};

const s = load();
const sb = (id) => s.sandboxes[id];

switch (cmd) {
  case "status":
    out({ account: { signedIn: process.env.FAKE_BOAT_SIGNED_OUT !== "1", plan: "test" } });
    break;
  case "env":
    if (opts[0] !== "list") fail("unknown_command", `fake boat: unsupported env ${opts[0]}`);
    out({
      environments: JSON.parse(
        process.env.FAKE_BOAT_ENVS ??
          '[{"name":"base","isDefault":true,"safeForThirdParties":false},{"name":"renovate","isDefault":false,"safeForThirdParties":true}]',
      ),
    });
    break;
  case "snapshots":
    out({ named: process.env.FAKE_BOAT_NO_SNAPSHOT === "1" ? [] : [{ name: "renovate-base", status: "ready" }] });
    break;
  case "new": {
    if (process.env.FAKE_BOAT_FAIL_NEW === "1") fail("rate_limited", "too many starts", 429);
    s.seq += 1;
    const id = `bx_fake${String(s.seq).padStart(3, "0")}`;
    const ttl = Number(flag("--ttl") ?? 3600);
    const now = Date.now();
    s.sandboxes[id] = {
      id,
      name: flag("--name") ?? `Box ${now}`,
      state: "ready",
      type: flag("--type") ?? "default",
      from: flag("--from"),
      environment: flag("--environment"),
      allowFrom: flag("--allow-from"),
      noEnv: has("--no-env"),
      noSnapshots: has("--no-snapshots"),
      createdAt: new Date(now).toISOString(),
      archiveAfter: new Date(now + ttl * 1000).toISOString(),
    };
    mkdirSync(homeOf(id), { recursive: true });
    save(s);
    out({ event: "created", id, ttlSeconds: ttl });
    if (process.env.FAKE_BOAT_FAIL_AFTER_CREATE === "1") fail("start_failed", "sandbox failed to start", 500);
    out({ event: "state", id, state: "ready" });
    out({ event: "ready", id, state: "ready", archiveAfter: s.sandboxes[id].archiveAfter });
    break;
  }
  case "info": {
    const id = positional();
    if (!sb(id)) {
      out({ event: "error", code: "not_found", error: "not found (404)", status: 404 });
      break; // the real CLI exits 0 here
    }
    out({ sandbox: sb(id) });
    break;
  }
  case "list":
    out({ pageInfo: { hasMore: false }, sandboxes: Object.values(s.sandboxes) });
    break;
  case "extend": {
    const id = positional();
    if (!sb(id)) fail("not_found", "not found", 404);
    sb(id).archiveAfter = new Date(Date.now() + Number(flag("--ttl")) * 1000).toISOString();
    save(s);
    out({ sandbox: sb(id) });
    break;
  }
  case "delete": {
    const id = positional();
    if (sb(id) && process.env.FAKE_BOAT_UNDELETABLE !== "1") {
      delete s.sandboxes[id];
      rmSync(join(root, id), { recursive: true, force: true });
      save(s);
    }
    out({ operation: { status: "pending", targetId: id } });
    break;
  }
  case "scp": {
    const [src, dst] = opts.filter((a) => !a.startsWith("--"));
    const r = mapRemote(src);
    const d = mapRemote(dst);
    const from = r ? r.path : src;
    const to = d ? d.path : dst;
    if ((r && !sb(r.id)) || (d && !sb(d.id))) fail("not_found", "no such sandbox", 404);
    if (r && process.env.FAKE_BOAT_FAIL_DOWNLOAD === "1") fail("scp_failed", "connection reset");
    if (!existsSync(from)) fail("scp_failed", `no such file: ${src}`);
    if (!existsSync(dirname(to))) fail("scp_failed", `no such directory for ${dst}`);
    copyFileSync(from, to);
    out({ copied: true });
    break;
  }
  case "exec": {
    const id = opts[0];
    if (!sb(id)) fail("not_found", "not found", 404);
    const home = homeOf(id);
    if (flag("--status")) {
      const pid = Number(flag("--status"));
      let running = true;
      try {
        process.kill(pid, 0);
      } catch {
        running = false;
      }
      out({ type: "command.status", processId: pid, running });
      break;
    }
    if (flag("--kill")) {
      const pid = Number(flag("--kill"));
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        // already gone
      }
      out({ command: null, processId: pid, running: false, signaled: true }); // the real CLI's shape
      break;
    }
    let script = tail[0] === "bash" && tail[1] === "-lc" ? tail[2] : tail.join(" ");
    const corrupt = (process.env.FAKE_BOAT_CORRUPT ?? "").split(",").filter(Boolean).map(Number);
    if (corrupt.includes(Number(id.replace(/\D/g, "")))) script = `sha256sum() { echo "$RANDOM$RANDOM$RANDOM  $1"; }\n${script}`;
    const cwd = join(home, flag("--cwd") ?? ".");
    if (!existsSync(cwd)) fail("sandbox_direct_failed", "cwd must be an existing directory.");
    // A fresh VM: none of the caller's environment, only what a login shell has.
    const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" };
    if (has("--detach")) {
      const log = join(home, `.proc-${Date.now()}.log`);
      const child = spawn("bash", ["-c", `exec >${JSON.stringify(log)} 2>&1; ${script}`], { cwd, env, detached: true, stdio: "ignore" });
      child.unref();
      out({ processId: child.pid, pid: child.pid, logPath: log, success: true });
      break;
    }
    const res = spawnSync("bash", ["-c", script], { cwd, env, encoding: "utf8" });
    const code = res.status ?? 1;
    if (flag("--timeout") === "0") {
      out({ type: "attached", processId: 1 });
      if (res.stdout) out({ type: "stdout", data: res.stdout });
      if (res.stderr) out({ type: "stderr", data: res.stderr });
      out({ type: "exit", exitCode: code, signal: null, status: "exited" });
    } else {
      out({ exitCode: code, stdout: res.stdout, stderr: res.stderr, timedOut: false, success: code === 0 });
    }
    process.exit(code);
  }
  default:
    fail("unknown_command", `fake boat: unsupported command ${cmd}`);
}

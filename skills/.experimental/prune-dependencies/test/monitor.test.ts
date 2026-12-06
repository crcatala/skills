import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { seedDemoState } from "../scripts/lib/demo-fixture.ts";
import {
  buildRunDetail,
  isLoopbackHostHeader,
  listRuns,
  resolveContainedPath,
} from "../scripts/lib/monitor/data.ts";
import { renderTuiFrame, stripTerminalControlChars } from "../scripts/lib/monitor/tui.ts";
import { startMonitorWebServer, stopRecordedWebMonitor } from "../scripts/lib/monitor/web.ts";
import { appendEvent, candidateDirPath, candidateProofDir, upsertCandidateState } from "../scripts/lib/state.ts";

const CLI_PATH = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));

function rawHttpGet(
  port: number,
  rawPath: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: rawPath,
        method,
        headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("prune-dependencies live monitor (data, TUI, localhost HTTP+SSE, security, --demo, --stop)", () => {
  test("listRuns, buildRunDetail, and renderTuiFrame project fleet state and strip ANSI control chars", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-mon-tui-"));
    try {
      const { activeRunId, activeRunDir } = seedDemoState(dir);
      const runs = listRuns(dir);
      assert.equal(runs.length, 2);
      assert.equal(runs[0].runId, activeRunId);

      // Inject malicious ANSI/OSC escape into a candidate message
      upsertCandidateState(activeRunDir, "acme/web-app", "node-fetch", {
        message: "\x1b[31mFAKE\x1b[0m\x1b]0;pwned\x07 clean message",
      });
      assert.equal(
        stripTerminalControlChars("\x1b[31mFAKE\x1b[0m\x1b]0;pwned\x07 clean"),
        "FAKE clean",
      );

      const detail = buildRunDetail(activeRunDir, activeRunId);
      assert.equal(detail.crossRepoOpportunities.length, 2);
      assert.ok(detail.counts.reposAudited >= 5);
      assert.equal(detail.counts.reposBusy, 1);

      const frame = renderTuiFrame(detail, { ansi: false, columns: 120 });
      assert.ok(frame.includes("Prune Monitor"));
      assert.ok(frame.includes("Phase B Execution"));
      assert.ok(frame.includes("Cross-Repo Opportunities"));
      assert.ok(!frame.includes("\x1b"));
      assert.ok(!frame.includes("\x07"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("web server serves API routes, redacts logs, enforces CSP, rejects bad Host/traversal/symlinks, and streams live SSE", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-mon-web-"));
    const { activeRunId, activeRunDir } = seedDemoState(dir);

    // Plant a secret in worker.log and a symlink escape in proof/
    const nfDir = candidateDirPath(activeRunDir, "acme/web-app", "node-fetch");
    const nfProofDir = candidateProofDir(activeRunDir, "acme/web-app", "node-fetch");
    mkdirSync(nfProofDir, { recursive: true });
    const fakeSecret = "ghp_abcdef1234567890abcdef123456";
    writeFileSync(join(nfDir, "worker.log"), `leaked token=${fakeSecret}\nok line\n`, "utf8");
    const outsideFile = join(dir, "secret.txt");
    writeFileSync(outsideFile, "OUTSIDE_SECRET", "utf8");
    symlinkSync(outsideFile, join(nfProofDir, "escape.txt"));

    assert.equal(isLoopbackHostHeader("127.0.0.1:4321"), true);
    assert.equal(isLoopbackHostHeader("localhost:4321"), true);
    assert.equal(isLoopbackHostHeader("[::1]:4321"), true);
    assert.equal(isLoopbackHostHeader("evil.example.com"), false);

    const escaped = resolveContainedPath(nfProofDir, ["escape.txt"], "file");
    assert.equal(escaped.ok, false);
    assert.equal(escaped.status, 403);

    const srv = await startMonitorWebServer({
      stateRoot: dir,
      port: 0,
      defaultRunId: activeRunId,
      pollIntervalMs: 80,
    });

    try {
      // 1. Dashboard HTML & strict CSP
      const indexRes = await rawHttpGet(srv.port, "/");
      assert.equal(indexRes.status, 200);
      assert.match(String(indexRes.headers["content-security-policy"] ?? ""), /frame-ancestors 'none'/);
      assert.match(indexRes.body, /Prune Dependencies/);

      // 2. GET /api/runs & /api/runs/:id
      const runsRes = await rawHttpGet(srv.port, "/api/runs");
      assert.equal(runsRes.status, 200);
      const runsBody = JSON.parse(runsRes.body) as { defaultRunId: string; runs: Array<{ runId: string }> };
      assert.equal(runsBody.defaultRunId, activeRunId);
      assert.equal(runsBody.runs.length, 2);

      const detailRes = await rawHttpGet(srv.port, `/api/runs/${activeRunId}`);
      assert.equal(detailRes.status, 200);
      const detail = JSON.parse(detailRes.body) as { runId: string; crossRepoOpportunities: unknown[]; candidates: Array<{ candId: string }> };
      assert.equal(detail.runId, activeRunId);
      assert.equal(detail.crossRepoOpportunities.length, 2);
      const nfCandId = "acme__web-app--node-fetch";

      // 3. Log redaction + artifact + sandboxed SVG proof + inventory
      const logRes = await rawHttpGet(srv.port, `/api/runs/${activeRunId}/candidates/${nfCandId}/log?kind=worker`);
      assert.equal(logRes.status, 200);
      assert.ok(!logRes.body.includes(fakeSecret));
      assert.ok(logRes.body.includes("<redacted>"));
      assert.ok(logRes.body.includes("ok line"));

      const artRes = await rawHttpGet(srv.port, `/api/runs/${activeRunId}/candidates/${nfCandId}/artifact/verifier.md`);
      assert.equal(artRes.status, 200);
      assert.match(artRes.body, /VERDICT: APPROVE/);

      const svgRes = await rawHttpGet(srv.port, `/api/runs/${activeRunId}/candidates/${nfCandId}/proof/web-fetch-smoke.svg`);
      assert.equal(svgRes.status, 200);
      assert.match(String(svgRes.headers["content-security-policy"] ?? ""), /sandbox/);

      const invRes = await rawHttpGet(srv.port, `/api/runs/${activeRunId}/repos/acme__web-app/inventory`);
      assert.equal(invRes.status, 200);
      assert.match(invRes.body, /Inventory: acme\/web-app/);

      // 4. Security rejections
      const badHost = await rawHttpGet(srv.port, "/api/runs", { Host: "attacker.example:80" });
      assert.equal(badHost.status, 403);

      const badMethod = await rawHttpGet(srv.port, "/api/runs", {}, "POST");
      assert.equal(badMethod.status, 405);

      const rawTrav = await rawHttpGet(srv.port, "/api/runs/../etc/passwd");
      assert.equal(rawTrav.status, 400);

      const encTrav = await rawHttpGet(srv.port, `/api/runs/${activeRunId}/candidates/${nfCandId}/proof/%2e%2e%2fsecret.txt`);
      assert.equal(encTrav.status, 400);

      const symRes = await rawHttpGet(srv.port, `/api/runs/${activeRunId}/candidates/${nfCandId}/proof/escape.txt`);
      assert.equal(symRes.status, 403);

      // 5. SSE live updates
      const sseReceived = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: srv.port,
            path: `/api/runs/${activeRunId}/events`,
          },
          (res) => {
            let acc = "";
            let triggered = false;
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              acc += chunk;
              if (!triggered && acc.includes("event: snapshot")) {
                triggered = true;
                appendEvent(activeRunDir, {
                  ts: new Date().toISOString(),
                  type: "candidate-phase",
                  repo: "acme/billing-rails",
                  slug: "rails-unused-frameworks",
                  phase: "verifying",
                  message: "SSE_LIVE_MARKER",
                });
              }
              if (acc.includes("SSE_LIVE_MARKER")) {
                req.destroy();
                resolve(acc);
              }
            });
          },
        );
        req.on("error", (err) => {
          if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err);
        });
        req.end();
        setTimeout(() => {
          req.destroy();
          reject(new Error("Timed out waiting for live SSE event"));
        }, 4000).unref();
      });
      assert.ok(sseReceived.includes("event: snapshot"));
      assert.ok(sseReceived.includes("event: run-event"));
      assert.ok(sseReceived.includes("SSE_LIVE_MARKER"));
    } finally {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI `monitor --demo --web` starts cleanly, serves demo fleet, and shuts down cleanly with `--stop`", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-mon-demo-cli-"));
    const readyFile = join(dir, "ready.json");
    const child = spawn(
      process.execPath,
      [
        CLI_PATH,
        "monitor",
        "--demo",
        "--web",
        "--no-sim",
        "--port",
        "0",
        "--state-root",
        dir,
        "--ready-file",
        readyFile,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const exitPromise = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });

    try {
      const deadline = Date.now() + 8000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.ok(existsSync(readyFile), "Expected --ready-file to be written");
      const ready = JSON.parse(readFileSync(readyFile, "utf8")) as {
        baseUrl: string;
        port: number;
        pid: number;
        runId: string;
      };
      assert.equal(ready.pid, child.pid);

      const resp = await fetch(`${ready.baseUrl}/api/runs`);
      assert.equal(resp.status, 200);
      const data = (await resp.json()) as { defaultRunId: string; runs: unknown[] };
      assert.equal(data.defaultRunId, ready.runId);
      assert.equal(data.runs.length, 2);

      const detailResp = await fetch(`${ready.baseUrl}/api/runs/${encodeURIComponent(ready.runId)}`);
      assert.equal(detailResp.status, 200);

      // Stop via stopRecordedWebMonitor (same path as `cli.ts monitor --stop`)
      const stopRes = await stopRecordedWebMonitor(dir);
      assert.equal(stopRes.stopped, true);
      assert.equal(stopRes.pid, child.pid);

      await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("monitor did not exit")), 4000)),
      ]);
    } finally {
      if (!child.killed) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore.
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

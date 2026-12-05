import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { buildRunDetail, listRuns } from "../scripts/lib/monitor/data.ts";
import { renderTuiFrame, stripTerminalControlChars } from "../scripts/lib/monitor/tui.ts";
import { startMonitorWebServer } from "../scripts/lib/monitor/web.ts";
import { seedDemoState, startDemoSimulation } from "../scripts/lib/demo-fixture.ts";
import {
  appendEvent,
  finishRun,
  initRun,
  prDirPath,
  prKey,
  readEvents,
  upsertPrState,
  writeDiscoveryResult,
  writeVerifierRecord,
} from "../scripts/lib/state.ts";
import { NO_HOST_ENV } from "./host-env.ts";

const cliPath = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));
const dashboardPath = fileURLToPath(
  new URL("../scripts/assets/dashboard.html", import.meta.url),
);

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-mon-"));
  tempDirs.push(dir);
  return dir;
};

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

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
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function seedSampleRun(stateRoot: string, runId: string, startedAt: string) {
  const { runDir, meta } = initRun({
    stateRoot,
    mode: "dry-run",
    repos: ["acme/web", "acme/api"],
    configSources: [],
    keepRuns: 20,
    runId,
    now: new Date(startedAt),
  });

  writeDiscoveryResult(runDir, {
    generatedAt: startedAt,
    scope: { mode: "explicit-repos", repos: ["acme/web", "acme/api"] },
    totals: {
      reposScanned: 2,
      reposWithRedBase: 1,
      prsFound: 4,
      actionable: 3,
      skippedCooldown: 1,
      skippedActionAge: 0,
      skippedAlreadyHeld: 0,
      skippedAutomergeGreen: 0,
      osvCount: 1,
    },
    repos: [
      {
        repo: "acme/web",
        defaultBranch: "main",
        baselineFailingChecks: ["legacy-e2e"],
        defaultBranchRed: true,
        branchProtection: {
          requiresApprovingReviews: false,
          requiredApprovingReviewCount: 0,
          requiresCommitSignatures: false,
          requiresStatusChecks: true,
          requiredStatusCheckContexts: ["test"],
          isProtected: true,
        },
        prs: [],
      },
    ],
    queue: [],
  });

  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  upsertPrState(
    runDir,
    "acme/web",
    42,
    {
      title: "fix(deps): update dependency vite to v7 [security]",
      url: "https://github.com/acme/web/pull/42",
      headSha: sha1,
      priority: "osv",
      phase: "migrating",
      harness: "codex",
      model: "gpt-5.4",
      ciState: "pending",
      message: "Updating vite config plugins",
    },
    new Date("2026-12-02T10:02:00.000Z"),
  );

  upsertPrState(
    runDir,
    "acme/web",
    43,
    {
      title: "chore(deps): update dependency react to v20 (major)",
      url: "https://github.com/acme/web/pull/43",
      headSha: sha2,
      priority: "major",
      phase: "held",
      harness: "native",
      ciState: "green",
      holdReason: "Requires architecture choice between Router A and B",
    },
    new Date("2026-12-02T10:03:00.000Z"),
  );

  upsertPrState(
    runDir,
    "acme/api",
    7,
    {
      title: "chore(deps): update dependency zod to v0.24",
      url: "https://github.com/acme/api/pull/7",
      priority: "minor-0x",
      phase: "merged-clean",
      ciState: "green",
      message: "Merged cleanly",
    },
    new Date("2026-12-02T10:04:00.000Z"),
  );

  upsertPrState(
    runDir,
    "acme/api",
    8,
    {
      title: "chore(deps): update dependency eslint to v10",
      priority: "major",
      phase: "skipped",
      skipReason: "cooldown",
      message: "stability-days pending",
    },
    new Date("2026-12-02T10:01:00.000Z"),
  );

  const pr42Dir = prDirPath(runDir, "acme/web", 42);
  writeFileSync(join(pr42Dir, "worker.log"), "line 1\nline 2\nbuilding app...\n", "utf8");
  writeFileSync(join(pr42Dir, "verifier.log"), "checking diff\nVERDICT: APPROVE\n", "utf8");
  writeFileSync(join(pr42Dir, "research.md"), "# Research\n\nBreaking change in **vite**.\n", "utf8");
  writeFileSync(join(pr42Dir, "assessment.md"), "# Assessment\n\nSafe migration.\n", "utf8");
  writeFileSync(join(pr42Dir, "verifier.md"), "VERDICT: APPROVE\nHEAD_SHA: " + sha1 + "\n", "utf8");
  writeVerifierRecord(runDir, "acme/web", 42, {
    verdict: "APPROVE",
    headSha: sha1,
    harness: "claude",
    model: "sonnet",
    verifierFile: join(pr42Dir, "verifier.md"),
    reviewedAt: "2026-12-02T10:05:00.000Z",
    summary: "All call sites migrated",
    findings: [],
  });

  const proofDir = join(pr42Dir, "proof");
  mkdirSync(proofDir, { recursive: true });
  // Minimal 1x1 PNG header bytes
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  writeFileSync(join(proofDir, "home.png"), pngBytes);
  writeFileSync(
    join(proofDir, "tui.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
    "utf8",
  );
  writeFileSync(join(proofDir, "smoke.txt"), "HTTP 200 OK\n", "utf8");
  writeFileSync(join(proofDir, "untrusted.html"), "<script>alert(1)</script>", "utf8");

  return { runDir, meta, pr42Id: prKey("acme/web", 42) };
}

describe("monitor TUI rendering", () => {
  test("renders top bar, scoreboard, PR table, priority badges, and strips terminal escape codes", () => {
    const stateRoot = mkTemp();
    const { runDir } = seedSampleRun(
      stateRoot,
      "20261202-100000-aaaaaa",
      "2026-12-02T10:00:00.000Z",
    );

    // Inject an untrusted PR title containing ANSI escape sequences.
    upsertPrState(
      runDir,
      "acme/web",
      99,
      {
        title: "chore(deps): \x1b[31mFAKE\x1b[0m\x1b]2;hijack\x07 package",
        priority: "runtime",
        phase: "dry-run-verified",
        message: "ok\x1b[2Jclean",
      },
      new Date("2026-12-02T10:05:00.000Z"),
    );

    const detail = buildRunDetail(
      runDir,
      "20261202-100000-aaaaaa",
      new Date("2026-12-02T10:06:30.000Z"),
    );
    const frame = renderTuiFrame(detail, {
      ansi: false,
      columns: 140,
      now: new Date("2026-12-02T10:06:30.000Z"),
    });

    assert.match(frame, /20261202-100000-aaaaaa/);
    assert.match(frame, /\[dry-run\]/);
    assert.match(frame, /Elapsed: 6m 30s/);
    assert.match(frame, /Merged: 1 \(1 clean, 0 migrated\)/);
    assert.match(frame, /Dry-Run Verified: 1/);
    assert.match(frame, /Held: 1/);
    assert.match(frame, /Skipped: 1/);
    assert.match(frame, /In Progress: 1/);
    assert.match(frame, /acme\/web#42/);
    assert.match(frame, /OSV/);
    assert.match(frame, /Major/);
    assert.match(frame, /0\.x/);
    assert.match(frame, /RUNTIME/);
    assert.match(frame, /codex\/gpt-5\.4/);
    assert.match(frame, /Updating vite config plugins/);
    // Escape sequences must be stripped from rendered output
    assert.equal(frame.includes("\x1b"), false);
    assert.equal(stripTerminalControlChars("hi\x1b[31mred\x1b[0m\nthere"), "hired there");
  });

  test("CLI monitor --once exits cleanly for existing and empty state roots", () => {
    const emptyRoot = mkTemp();
    const emptyRes = spawnSync(
      process.execPath,
      [cliPath, "monitor", "--once", "--state-root", emptyRoot],
      { encoding: "utf8" },
    );
    assert.equal(emptyRes.status, 0, emptyRes.stderr);
    assert.match(emptyRes.stdout, /No runs found/);

    const stateRoot = mkTemp();
    seedSampleRun(stateRoot, "20261202-100000-bbbbbb", "2026-12-02T10:00:00.000Z");
    const res = spawnSync(
      process.execPath,
      [
        cliPath,
        "monitor",
        "--run",
        "20261202-100000-bbbbbb",
        "--state-root",
        stateRoot,
        "--once",
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /20261202-100000-bbbbbb/);
    assert.match(res.stdout, /acme\/web#42/);
  });
});

describe("monitor --web HTTP/SSE server & security boundaries", () => {
  test("binds strictly to 127.0.0.1, serves dashboard, /api/runs, /api/runs/:id, logs, artifacts, and proofs", async () => {
    const stateRoot = mkTemp();
    seedSampleRun(stateRoot, "20261202-090000-older1", "2026-12-02T09:00:00.000Z");
    const { runDir, pr42Id } = seedSampleRun(
      stateRoot,
      "20261202-100000-newer2",
      "2026-12-02T10:00:00.000Z",
    );
    finishRun(join(stateRoot, "runs", "20261202-090000-older1"));

    const server = await startMonitorWebServer({
      stateRoot,
      port: 0,
      pollIntervalMs: 60,
    });
    try {
      assert.equal(server.host, "127.0.0.1");
      assert.ok(server.port > 0);
      assert.equal(server.url, `http://127.0.0.1:${server.port}`);

      // Dashboard HTML & security headers
      const dashRes = await fetch(`${server.url}/`);
      assert.equal(dashRes.status, 200);
      assert.match(dashRes.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(dashRes.headers.get("x-content-type-options"), "nosniff");
      assert.match(dashRes.headers.get("content-security-policy") ?? "", /default-src 'self'/);
      const dashHtml = await dashRes.text();
      assert.match(dashHtml, /Renovate Update Dependencies/);
      // Verify dashboard does not use raw innerHTML anywhere
      assert.equal(dashHtml.includes("innerHTML"), false);

      // Reject DNS-rebinding Host header and non-GET methods
      const badHost = await rawHttpGet(server.port, "/api/runs", {
        Host: "attacker.example.com",
      });
      assert.equal(badHost.status, 403);
      const badMethod = await rawHttpGet(server.port, "/api/runs", {}, "POST");
      assert.equal(badMethod.status, 405);

      // GET /api/runs (newest-first)
      const runsRes = await fetch(`${server.url}/api/runs`);
      assert.equal(runsRes.status, 200);
      const runsBody = (await runsRes.json()) as {
        defaultRunId: string;
        runs: Array<{ runId: string; active: boolean; counts: { total: number; held: number } }>;
      };
      assert.equal(runsBody.defaultRunId, "20261202-100000-newer2");
      assert.deepEqual(
        runsBody.runs.map((r) => r.runId),
        ["20261202-100000-newer2", "20261202-090000-older1"],
      );
      assert.equal(runsBody.runs[0].active, true);
      assert.equal(runsBody.runs[1].active, false);
      assert.equal(runsBody.runs[0].counts.held, 1);

      // GET /api/runs/:id
      const detailRes = await fetch(`${server.url}/api/runs/20261202-100000-newer2`);
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as {
        runId: string;
        discovery: { redBaseBranches: Array<{ repo: string; checks: string[] }> };
        prs: Array<{
          prId: string;
          artifacts: Record<string, boolean>;
          proofs: Array<{ file: string; mime: string }>;
        }>;
      };
      assert.equal(detail.runId, "20261202-100000-newer2");
      assert.equal(detail.discovery.redBaseBranches.length, 1);
      const pr42 = detail.prs.find((p) => p.prId === pr42Id);
      assert.ok(pr42);
      assert.equal(pr42.artifacts.research, true);
      assert.equal(pr42.artifacts.assessment, true);
      assert.equal(pr42.artifacts.verifierMd, true);
      assert.equal(pr42.artifacts.verifierJson, true);
      assert.equal(pr42.artifacts.workerLog, true);
      assert.equal(pr42.artifacts.verifierLog, true);
      assert.ok(pr42.proofs.some((p) => p.file === "home.png"));

      // Logs
      const workerLogRes = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/log?kind=worker`,
      );
      assert.equal(workerLogRes.status, 200);
      assert.equal(workerLogRes.headers.get("x-content-type-options"), "nosniff");
      assert.match(await workerLogRes.text(), /building app/);

      const verifierLogRes = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/log?kind=verifier`,
      );
      assert.equal(verifierLogRes.status, 200);
      assert.match(await verifierLogRes.text(), /VERDICT: APPROVE/);

      const badLogKind = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/log?kind=etc`,
      );
      assert.equal(badLogKind.status, 400);

      // Artifacts
      const researchRes = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/artifact/research.md`,
      );
      assert.equal(researchRes.status, 200);
      assert.match(await researchRes.text(), /Breaking change in \*\*vite\*\*/);

      const verifierJsonRes = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/artifact/verifier.json`,
      );
      assert.equal(verifierJsonRes.status, 200);
      assert.equal(((await verifierJsonRes.json()) as { verdict: string }).verdict, "APPROVE");

      const disallowedArtifact = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/artifact/state.json`,
      );
      assert.equal(disallowedArtifact.status, 400);

      // Proofs: PNG, SVG (sandboxed CSP), TXT, and untrusted HTML forced to octet-stream attachment
      const pngRes = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/proof/home.png`,
      );
      assert.equal(pngRes.status, 200);
      assert.equal(pngRes.headers.get("content-type"), "image/png");
      assert.equal(pngRes.headers.get("x-content-type-options"), "nosniff");

      const svgRes = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/proof/tui.svg`,
      );
      assert.equal(svgRes.status, 200);
      assert.equal(svgRes.headers.get("content-type"), "image/svg+xml");
      assert.match(svgRes.headers.get("content-security-policy") ?? "", /sandbox/);

      const htmlProofRes = await fetch(
        `${server.url}/api/runs/20261202-100000-newer2/prs/${pr42Id}/proof/untrusted.html`,
      );
      assert.equal(htmlProofRes.status, 200);
      assert.equal(htmlProofRes.headers.get("content-type"), "application/octet-stream");
      assert.match(htmlProofRes.headers.get("content-disposition") ?? "", /attachment/);

      // Ensure runDir stays intact
      assert.ok(existsSync(join(runDir, "run.json")));
    } finally {
      await server.close();
    }
  });

  test("rejects path traversal and symlink escapes with 400/403/404", async () => {
    const stateRoot = mkTemp();
    const outsideDir = mkTemp();
    const secretFile = join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "TOP_SECRET_VALUE\n", "utf8");

    const { runDir, pr42Id } = seedSampleRun(
      stateRoot,
      "20261202-110000-sec111",
      "2026-12-02T11:00:00.000Z",
    );

    const prDir = prDirPath(runDir, "acme/web", 42);
    // Create escaping symlinks inside proof/, prDir, and runs/
    symlinkSync(secretFile, join(prDir, "proof", "escape.txt"));
    symlinkSync(join(outsideDir, "does-not-exist.txt"), join(prDir, "proof", "broken.txt"));
    symlinkSync(secretFile, join(prDir, "proof", "escape.png"));
    symlinkSync(outsideDir, join(stateRoot, "runs", "20261202-110000-escapedrun"));

    // Replace assessment.md with a symlink escaping prDir
    const pr43Dir = prDirPath(runDir, "acme/web", 43);
    const pr43Id = prKey("acme/web", 43);
    symlinkSync(secretFile, join(pr43Dir, "assessment.md"));
    symlinkSync(secretFile, join(pr43Dir, "worker.log"));

    const server = await startMonitorWebServer({ stateRoot, port: 0 });
    try {
      // Raw path traversal attempts (400)
      const traversalPaths = [
        `/api/runs/../holds.json`,
        `/api/runs/..%2Fholds.json`,
        `/api/runs/20261202-110000-sec111/prs/${pr42Id}/proof/..%2F..%2Frun.json`,
        `/api/runs/20261202-110000-sec111/prs/${pr42Id}/proof/%2e%2e%2fworker.log`,
        `/api/runs/20261202-110000-sec111/prs/${pr42Id}/proof/home.png%00.txt`,
        `/api/runs/20261202-110000-sec111/prs/..%2F..%2Fetc/log`,
        `/api/runs/20261202-110000-sec111/prs/${pr42Id}/artifact/..%2Frun.json`,
      ];
      for (const p of traversalPaths) {
        const res = await rawHttpGet(server.port, p);
        assert.equal(res.status, 400, `Expected 400 for ${p}, got ${res.status}`);
        assert.equal(res.body.includes("TOP_SECRET_VALUE"), false);
      }

      // Symlink escape rejections (403)
      const escapePaths = [
        `/api/runs/20261202-110000-sec111/prs/${pr42Id}/proof/escape.txt`,
        `/api/runs/20261202-110000-sec111/prs/${pr42Id}/proof/escape.png`,
        `/api/runs/20261202-110000-sec111/prs/${pr42Id}/proof/broken.txt`,
        `/api/runs/20261202-110000-sec111/prs/${pr43Id}/artifact/assessment.md`,
        `/api/runs/20261202-110000-sec111/prs/${pr43Id}/log?kind=worker`,
        `/api/runs/20261202-110000-escapedrun`,
      ];
      for (const p of escapePaths) {
        const res = await rawHttpGet(server.port, p);
        assert.equal(res.status, 403, `Expected 403 for ${p}, got ${res.status}`);
        assert.equal(res.body.includes("TOP_SECRET_VALUE"), false);
      }

      // Missing valid targets (404)
      const missingRes = await rawHttpGet(
        server.port,
        `/api/runs/20261202-110000-sec111/prs/${pr42Id}/proof/missing.png`,
      );
      assert.equal(missingRes.status, 404);
    } finally {
      await server.close();
    }
  });

  test("rejects symlinked prs/ directory and escaped state/event files without leaking content", async () => {
    const stateRoot = mkTemp();
    const outsideDir = mkTemp();
    const outsidePrDir = join(outsideDir, "acme__app__1");
    mkdirSync(outsidePrDir, { recursive: true });
    writeFileSync(
      join(outsidePrDir, "state.json"),
      JSON.stringify({ repo: "acme/app", prNumber: 1, phase: "held", message: "OUTSIDE_SECRET" }),
      "utf8",
    );
    writeFileSync(join(outsidePrDir, "worker.log"), "OUTSIDE_SECRET_LOG\n", "utf8");
    writeFileSync(
      join(outsideDir, "events.ndjson"),
      `${JSON.stringify({ ts: "2026-12-02T00:00:00Z", type: "run.started", message: "OUTSIDE_EVENT" })}\n`,
      "utf8",
    );

    const runDir = join(stateRoot, "runs", "20261202-115500-symprs");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "run.json"),
      JSON.stringify({
        runId: "20261202-115500-symprs",
        startedAt: "2026-12-02T11:55:00.000Z",
        mode: "dry-run",
        scope: { repos: ["acme/app"] },
        stateDir: runDir,
        configSources: [],
      }),
      "utf8",
    );
    symlinkSync(outsideDir, join(runDir, "prs"));
    symlinkSync(join(outsideDir, "events.ndjson"), join(runDir, "events.ndjson"));

    const server = await startMonitorWebServer({ stateRoot, port: 0 });
    try {
      const logRes = await rawHttpGet(
        server.port,
        "/api/runs/20261202-115500-symprs/prs/acme__app__1/log?kind=worker",
      );
      assert.equal(logRes.status, 403);
      assert.equal(logRes.body.includes("OUTSIDE_SECRET"), false);

      const detailRes = await fetch(`${server.url}/api/runs/20261202-115500-symprs`);
      assert.equal(detailRes.status, 200);
      const text = await detailRes.text();
      assert.equal(text.includes("OUTSIDE_SECRET"), false);
      assert.equal(text.includes("OUTSIDE_EVENT"), false);
    } finally {
      await server.close();
    }
  });

  test("handles malformed discovery.json, null state.json, and corrupt run.json without crashing", async () => {
    const stateRoot = mkTemp();
    const { runDir } = seedSampleRun(
      stateRoot,
      "20261202-115800-badjson",
      "2026-12-02T11:58:00.000Z",
    );
    writeFileSync(join(runDir, "discovery.json"), "{", "utf8");
    const badPrDir = join(runDir, "prs", "acme__broken__99");
    mkdirSync(badPrDir, { recursive: true });
    writeFileSync(join(badPrDir, "state.json"), "null", "utf8");

    const corruptRunDir = join(stateRoot, "runs", "20261202-115900-corrupt");
    mkdirSync(corruptRunDir, { recursive: true });
    writeFileSync(join(corruptRunDir, "run.json"), "not-json", "utf8");

    const server = await startMonitorWebServer({ stateRoot, port: 0 });
    try {
      const runsRes = await fetch(`${server.url}/api/runs`);
      assert.equal(runsRes.status, 200);
      const runsData = (await runsRes.json()) as { runs: Array<{ runId: string }> };
      assert.equal(runsData.runs.length, 2);

      const detailRes = await fetch(`${server.url}/api/runs/20261202-115800-badjson`);
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as { prs: Array<{ prId: string }> };
      assert.ok(detail.prs.length >= 4);
      assert.equal(detail.prs.some((p) => p.prId === "acme__broken__99"), false);

      const corruptRes = await fetch(`${server.url}/api/runs/20261202-115900-corrupt`);
      assert.equal(corruptRes.status, 200);
    } finally {
      await server.close();
    }
  });

  test("falls back to newest retained run when defaultRunId was pruned or missing", async () => {
    const stateRoot = mkTemp();
    seedSampleRun(stateRoot, "20261202-120500-alive1", "2026-12-02T12:05:00.000Z");

    const server = await startMonitorWebServer({
      stateRoot,
      port: 0,
      defaultRunId: "20261202-010000-pruned",
    });
    try {
      const res = await fetch(`${server.url}/api/runs`);
      assert.equal(res.status, 200);
      const data = (await res.json()) as { defaultRunId: string | null };
      assert.equal(data.defaultRunId, "20261202-120500-alive1");
    } finally {
      await server.close();
    }
  });

  test("streams replayed and newly appended SSE events and state snapshots live", async () => {
    const stateRoot = mkTemp();
    const { runDir } = seedSampleRun(
      stateRoot,
      "20261202-120000-sse123",
      "2026-12-02T12:00:00.000Z",
    );

    const server = await startMonitorWebServer({
      stateRoot,
      port: 0,
      pollIntervalMs: 60,
      keepaliveMs: 10_000,
    });

    const controller = new AbortController();
    try {
      const resp = await fetch(
        `${server.url}/api/runs/20261202-120000-sse123/events`,
        { signal: controller.signal },
      );
      assert.equal(resp.status, 200);
      assert.match(resp.headers.get("content-type") ?? "", /text\/event-stream/);
      assert.ok(resp.body);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const received: Array<{ event: string; id?: string; data: unknown }> = [];

      const pumpUntil = async (predicate: () => boolean, timeoutMs = 4000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(
              `Timed out waiting for SSE condition. Received ${received.length} frame(s).`,
            );
          }
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("SSE read timeout")), remaining),
            ),
          ]);
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let sepIdx = buffer.indexOf("\n\n");
          while (sepIdx !== -1) {
            const rawBlock = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);
            sepIdx = buffer.indexOf("\n\n");

            if (!rawBlock.trim() || rawBlock.startsWith(":")) continue;
            let eventName = "message";
            let id: string | undefined;
            const dataLines: string[] = [];
            for (const line of rawBlock.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("id:")) id = line.slice(3).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              received.push({
                event: eventName,
                id,
                data: JSON.parse(dataLines.join("\n")),
              });
            }
          }
        }
      };

      // Wait for initial snapshot + replayed run.started event
      await pumpUntil(
        () =>
          received.some((m) => m.event === "snapshot") &&
          received.some(
            (m) =>
              m.event === "run-event" &&
              (m.data as { type?: string }).type === "run.started",
          ),
      );

      // Now mutate state atomically & append a live heartbeat event
      upsertPrState(runDir, "acme/web", 42, {
        phase: "verifying",
        ciState: "green",
        message: "Live SSE heartbeat update",
      });
      appendEvent(runDir, {
        ts: new Date().toISOString(),
        type: "pr.heartbeat",
        repo: "acme/web",
        prNumber: 42,
        phase: "verifying",
        message: "Blind verifier reviewing diff",
      });

      await pumpUntil(
        () =>
          received.some(
            (m) =>
              m.event === "run-event" &&
              (m.data as { message?: string }).message ===
                "Blind verifier reviewing diff",
          ) &&
          received.some(
            (m) =>
              m.event === "snapshot" &&
              (m.data as { prs?: Array<{ state: { prNumber: number; phase: string } }> }).prs?.some(
                (p) => p.state.prNumber === 42 && p.state.phase === "verifying",
              ),
          ),
      );

      controller.abort();
      await reader.cancel().catch(() => {});
    } finally {
      controller.abort();
      await server.close();
    }
  });

  test("streams live worker.log appends via ?stream=1 SSE endpoint", async () => {
    const stateRoot = mkTemp();
    const { runDir, pr42Id } = seedSampleRun(
      stateRoot,
      "20261202-121500-log999",
      "2026-12-02T12:15:00.000Z",
    );
    const pr42Log = join(prDirPath(runDir, "acme/web", 42), "worker.log");

    const server = await startMonitorWebServer({
      stateRoot,
      port: 0,
      pollIntervalMs: 50,
    });
    const controller = new AbortController();
    try {
      const resp = await fetch(
        `${server.url}/api/runs/20261202-121500-log999/prs/${pr42Id}/log?kind=worker&stream=1`,
        { signal: controller.signal },
      );
      assert.equal(resp.status, 200);
      assert.match(resp.headers.get("content-type") ?? "", /text\/event-stream/);
      assert.ok(resp.body);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let acc = "";

      const waitForText = async (needle: string, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs;
        while (!acc.includes(needle)) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(`Timed out waiting for "${needle}" in log stream`);
          }
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("Log stream timeout")), remaining),
            ),
          ]);
          if (chunk.done) break;
          acc += decoder.decode(chunk.value, { stream: true });
        }
      };

      await waitForText("building app...");
      writeFileSync(pr42Log, `${readFileSync(pr42Log, "utf8")}tests passed!\n`, "utf8");
      await waitForText("tests passed!");

      // Verify SSE emits byte-offset id: and Last-Event-ID resumes without duplication
      const idMatches = Array.from(acc.matchAll(/^id:\s*(\d+)$/gm)).map((m) => Number(m[1]));
      assert.ok(idMatches.length >= 2);
      const lastOffset = idMatches[idMatches.length - 1];

      controller.abort();
      await reader.cancel().catch(() => {});

      const controller2 = new AbortController();
      try {
        const resp2 = await fetch(
          `${server.url}/api/runs/20261202-121500-log999/prs/${pr42Id}/log?kind=worker&stream=1`,
          {
            signal: controller2.signal,
            headers: { "Last-Event-ID": String(lastOffset) },
          },
        );
        assert.equal(resp2.status, 200);
        assert.ok(resp2.body);
        const reader2 = resp2.body.getReader();
        writeFileSync(pr42Log, `${readFileSync(pr42Log, "utf8")}resumed line!\n`, "utf8");
        let acc2 = "";
        const deadline = Date.now() + 3000;
        while (!acc2.includes("resumed line!")) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error("Timed out waiting for resumed log chunk");
          const chunk = await Promise.race([
            reader2.read(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("Resume stream timeout")), remaining),
            ),
          ]);
          if (chunk.done) break;
          acc2 += decoder.decode(chunk.value, { stream: true });
        }
        assert.equal(acc2.includes("building app..."), false);
        assert.equal(acc2.includes("tests passed!"), false);
        controller2.abort();
        await reader2.cancel().catch(() => {});
      } finally {
        controller2.abort();
      }
    } finally {
      controller.abort();
      await server.close();
    }
  });

  test("prunes oldest runs per keep_runs and exposes retained runs via /api/runs", async () => {
    const stateRoot = mkTemp();
    const ids = [
      "20261202-010000-run001",
      "20261202-020000-run002",
      "20261202-030000-run003",
      "20261202-040000-run004",
      "20261202-050000-run005",
    ];
    for (const id of ids) {
      const { runDir } = initRun({
        stateRoot,
        mode: "dry-run",
        repos: ["acme/app"],
        configSources: [],
        keepRuns: 3,
        runId: id,
      });
      finishRun(runDir); // Unfinished, recently active runs are never pruned.
    }

    const server = await startMonitorWebServer({ stateRoot, port: 0 });
    try {
      const resp = await fetch(`${server.url}/api/runs`);
      assert.equal(resp.status, 200);
      const data = (await resp.json()) as { runs: Array<{ runId: string }> };
      assert.deepEqual(
        data.runs.map((r) => r.runId),
        [
          "20261202-050000-run005",
          "20261202-040000-run004",
          "20261202-030000-run003",
        ],
      );
      assert.equal(existsSync(join(stateRoot, "runs", "20261202-010000-run001")), false);
      assert.equal(existsSync(join(stateRoot, "runs", "20261202-020000-run002")), false);
    } finally {
      await server.close();
    }
  });
});

describe("init-run monitor commands and opt-in auto_launch", () => {
  test("prints exact TUI and Web commands by default without auto-launching", () => {
    const tmp = mkTemp();
    const stateRoot = join(tmp, "state");
    const res = spawnSync(
      process.execPath,
      [
        cliPath,
        "init-run",
        "--mode",
        "dry-run",
        "--repos",
        "acme/app",
        "--state-root",
        stateRoot,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ...NO_HOST_ENV,
          XDG_CONFIG_HOME: join(tmp, "cfg"),
          XDG_STATE_HOME: stateRoot,
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout) as {
      meta: { runId: string };
      monitor: {
        autoLaunch: string;
        tuiCommand: string;
        webCommand: string;
        launched?: unknown;
      };
    };
    assert.equal(out.monitor.autoLaunch, "none");
    assert.equal(out.monitor.launched, undefined);
    assert.match(out.monitor.tuiCommand, new RegExp(`monitor --run ${out.meta.runId}`));
    assert.match(out.monitor.webCommand, new RegExp(`monitor --web --run ${out.meta.runId}`));
  });

  test("launches detached localhost web dashboard when monitor.auto_launch is 'web'", async () => {
    const tmp = mkTemp();
    const cfgPath = join(tmp, "config.json");
    const stateRoot = join(tmp, "state");
    writeFileSync(
      cfgPath,
      JSON.stringify({ monitor: { auto_launch: "web", web_port: 0, keep_runs: 10 } }),
      "utf8",
    );

    const res = spawnSync(
      process.execPath,
      [
        cliPath,
        "init-run",
        "--mode",
        "dry-run",
        "--repos",
        "acme/app",
        "--config",
        cfgPath,
        "--state-root",
        stateRoot,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          ...NO_HOST_ENV,
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    );
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout) as {
      meta: { runId: string };
      monitor: {
        autoLaunch: string;
        launched?: { url: string; baseUrl: string; port: number; pid: number };
      };
    };
    assert.equal(out.monitor.autoLaunch, "web");
    assert.ok(out.monitor.launched, "Expected detached web dashboard to launch");
    const { pid, baseUrl, url } = out.monitor.launched;
    assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(url, new RegExp(`#run=${out.meta.runId}$`));

    try {
      const apiRes = await fetch(`${baseUrl}/api/runs`);
      assert.equal(apiRes.status, 200);
      const body = (await apiRes.json()) as { defaultRunId: string };
      assert.equal(body.defaultRunId, out.meta.runId);

      // Second init-run reuses the healthy detached monitor instead of leaking a second process
      const res2 = spawnSync(
        process.execPath,
        [
          cliPath,
          "init-run",
          "--mode",
          "dry-run",
          "--repos",
          "acme/app",
          "--config",
          cfgPath,
          "--state-root",
          stateRoot,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ...NO_HOST_ENV,
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
        },
      );
      assert.equal(res2.status, 0, res2.stderr);
      const out2 = JSON.parse(res2.stdout) as {
        monitor: { launched?: { pid: number; reused?: boolean } };
      };
      assert.equal(out2.monitor.launched?.pid, pid);
      assert.equal(out2.monitor.launched?.reused, true);

      // --no-auto-launch suppresses launching
      const res3 = spawnSync(
        process.execPath,
        [
          cliPath,
          "init-run",
          "--mode",
          "dry-run",
          "--repos",
          "acme/app",
          "--config",
          cfgPath,
          "--state-root",
          stateRoot,
          "--no-auto-launch",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ...NO_HOST_ENV,
            GIT_CONFIG_GLOBAL: "/dev/null",
          },
        },
      );
      assert.equal(res3.status, 0, res3.stderr);
      const out3 = JSON.parse(res3.stdout) as { monitor: { launched?: unknown } };
      assert.equal(out3.monitor.launched, undefined);

      // monitor --stop cleanly stops the detached server
      const stopRes = spawnSync(
        process.execPath,
        [cliPath, "monitor", "--stop", "--state-root", stateRoot],
        { encoding: "utf8" },
      );
      assert.equal(stopRes.status, 0, stopRes.stderr);
      assert.equal((JSON.parse(stopRes.stdout) as { stopped: boolean }).stopped, true);
    } finally {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
  });

  test("returns launchError without failing init-run when configured web_port is occupied", async () => {
    const tmp = mkTemp();
    const stateRoot = join(tmp, "state");
    const cfgPath = join(tmp, "config.json");

    const blocker = createNetServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const occupiedPort = (blocker.address() as { port: number }).port;
    try {
      writeFileSync(
        cfgPath,
        JSON.stringify({
          monitor: { auto_launch: "web", web_port: occupiedPort, keep_runs: 10 },
        }),
        "utf8",
      );

      const res = spawnSync(
        process.execPath,
        [
          cliPath,
          "init-run",
          "--mode",
          "dry-run",
          "--repos",
          "acme/app",
          "--config",
          cfgPath,
          "--state-root",
          stateRoot,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, ...NO_HOST_ENV, GIT_CONFIG_GLOBAL: "/dev/null" },
        },
      );
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout) as {
        monitor: { launched?: unknown; launchError?: string };
      };
      assert.equal(out.monitor.launched, undefined);
      assert.match(out.monitor.launchError ?? "", /exited early/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  test("dashboard.html is self-contained, guards stale artifact fetches, and handles empty headings without hanging", () => {
    const html = readFileSync(dashboardPath, "utf8");
    // The SVG namespace is an identifier, not a request; nothing else may name a URL.
    assert.doesNotMatch(html.replaceAll("http://www.w3.org/2000/svg", ""), /https?:\/\//i);
    assert.equal(html.includes("innerHTML"), false);
    assert.doesNotMatch(html, /<link\b|@import|src=["']http/i);
    assert.match(html, /prefers-color-scheme:\s*dark/);
    assert.match(html, /EventSource/);
    assert.match(html, /sheetRequestSeq/);
    assert.match(html, /AbortController/);
    // report.html injects its data here.
    assert.equal(html.split("<!--@renovate-run-data-->").length, 2);

    // Extract and run renderSafeMarkdown in a sandbox with a minimal DOM mock
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch);
    const fnMatch = scriptMatch[1].match(
      /(function el\([\s\S]*?\n      \})\s+function clear[\s\S]*?(function safeHttpUrl\([\s\S]*?\n      \})[\s\S]*?(function renderSafeMarkdown\([\s\S]*?\n      \})/,
    );
    assert.ok(fnMatch, "Expected el, safeHttpUrl, and renderSafeMarkdown in dashboard.html");

    const makeNode = (tag: string) => {
      const node: {
        tag: string;
        attrs: Record<string, string>;
        textContent: string;
        children: unknown[];
        className: string;
        setAttribute: (k: string, v: string) => void;
        appendChild: (c: unknown) => unknown;
      } = {
        tag,
        attrs: {},
        textContent: "",
        children: [],
        className: "",
        setAttribute(k: string, v: string) {
          this.attrs[k] = v;
        },
        appendChild(c: unknown) {
          this.children.push(c);
          return c;
        },
      };
      return node;
    };

    const sandbox = {
      URL,
      document: {
        createElement: (tag: string) => makeNode(tag),
        createTextNode: (text: string) => ({ tag: "#text", text }),
      },
      renderSafeMarkdown: undefined as unknown as (md: string) => ReturnType<typeof makeNode>,
    };
    runInNewContext(
      `${fnMatch[1]}\n${fnMatch[2]}\n${fnMatch[3]}\nthis.renderSafeMarkdown = renderSafeMarkdown;`,
      sandbox,
      { timeout: 1000 },
    );

    const rendered = sandbox.renderSafeMarkdown(
      "# \n###   \n# Valid Heading\n\n<img src=x onerror=alert(1)> and [click](javascript:alert(1))\n",
    );
    const serialized = JSON.stringify(rendered);
    assert.match(serialized, /Valid Heading/);
    // Ensure XSS payload stayed inert text (no img tag created, no javascript: href)
    assert.doesNotMatch(serialized, /"tag":"img"/);
    assert.doesNotMatch(serialized, /"href":"javascript:/);
  });

  test("dashboard derives per-step intervals, skips and holds from phase events", () => {
    const html = readFileSync(dashboardPath, "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
    const domain = script.match(/(const STEPS = \[[\s\S]*?const TERMINAL = new Set\([^\n]*\n)/);
    const since = script.match(/(const sinceStart = [\s\S]*?\n      };)/);
    const derive = script.match(/(function deriveSteps\([\s\S]*?\n      \})/);
    assert.ok(domain && since && derive, "Expected STEPS, sinceStart and deriveSteps in dashboard.html");
    const sandbox: { deriveSteps?: (...args: unknown[]) => any } = {};
    runInNewContext(`${domain[1]}\n${since[1]}\n${derive[1]}\nthis.deriveSteps = deriveSteps;`, sandbox, { timeout: 1000 });
    const start = Date.parse("2026-12-02T10:00:00Z");
    const at = (sec: number) => new Date(start + sec * 1000).toISOString();
    const ev = (sec: number, phase: string, message?: string) => ({ ts: at(sec), type: "pr.phase", phase, ...(message ? { message } : {}) });
    const ctx = { startMs: start, t: 900, active: true };
    // Results come from another VM realm; JSON gives plain objects for deepEqual.
    const step = (r: any, id: string) => JSON.parse(JSON.stringify(r.steps.find((s: any) => s.id === id)));

    // Migrated with a verifier round-trip (verify → migrate → verify), no prove step.
    const merged = sandbox.deriveSteps!(
      [ev(10, "queued"), ev(40, "preflight"), ev(60, "researching"), ev(120, "planning"), ev(150, "migrating"), ev(300, "verifying"),
        ev(360, "migrating", "Fixing verifier finding"), ev(420, "verifying"), ev(480, "ci-wait"), ev(600, "migrated-merged", "Merged")],
      { phase: "migrated-merged", updatedAt: at(600) },
      "migrated-merged",
      ctx,
    );
    assert.equal(merged.startT, 40);
    assert.equal(merged.endT, 600);
    assert.equal(merged.firstSeen, 10);
    assert.deepEqual(step(merged, "migrate").intervals, [{ start: 150, end: 300 }, { start: 360, end: 420 }]);
    assert.equal(step(merged, "migrate").duration, 210);
    assert.equal(step(merged, "verify").duration, 120);
    assert.equal(step(merged, "prove").status, "skipped");
    assert.equal(step(merged, "merge").status, "done");
    assert.equal(step(merged, "migrate").messages[0].text, "Fixing verifier finding");

    // Held at planning: the plan step is held, later steps never ran.
    const held = sandbox.deriveSteps!([ev(5, "preflight"), ev(20, "researching"), ev(90, "planning"), ev(130, "held")], { phase: "held", updatedAt: at(130) }, "held", ctx);
    assert.equal(step(held, "plan").status, "held");
    assert.equal(step(held, "migrate").status, "notrun");
    assert.equal(step(held, "merge").status, "notrun");

    // Held, then resumed in the same run and merged: the hold is not the end.
    const resumed = sandbox.deriveSteps!(
      [ev(5, "preflight"), ev(20, "researching"), ev(90, "planning"), ev(130, "held"), ev(400, "migrating"), ev(500, "verifying"), ev(560, "ci-wait"), ev(620, "migrated-merged")],
      { phase: "migrated-merged", updatedAt: at(620) },
      "migrated-merged",
      ctx,
    );
    assert.equal(resumed.endT, 620);
    assert.equal(step(resumed, "plan").status, "done");
    assert.deepEqual(step(resumed, "plan").intervals, [{ start: 90, end: 130 }]);
    assert.deepEqual(step(resumed, "migrate").intervals, [{ start: 400, end: 500 }]);
    assert.equal(step(resumed, "prove").status, "skipped");
    assert.equal(step(resumed, "merge").status, "done");

    // Failed, then retried and running again.
    const retried = sandbox.deriveSteps!([ev(5, "researching"), ev(60, "failed"), ev(800, "researching")], { phase: "researching", updatedAt: at(800) }, null, ctx);
    assert.equal(step(retried, "research").status, "running");
    assert.deepEqual(step(retried, "research").intervals, [{ start: 5, end: 60 }, { start: 800, end: 900 }]);

    // Derived `details` notes join the step's log after its message, marked as derived.
    const noted = sandbox.deriveSteps!(
      [ev(5, "researching"), { ts: at(30), type: "pr.updated", phase: "proving", message: "pnpm test passed", details: ["Proof added: test.txt"] }, ev(60, "ci-wait")],
      { phase: "ci-wait", updatedAt: at(60) },
      null,
      ctx,
    );
    assert.deepEqual(step(noted, "prove").messages.map((m: any) => [m.text, Boolean(m.auto)]), [["pnpm test passed", false], ["Proof added: test.txt", true]]);

    // Still running: the current step runs until now; later steps are pending.
    const running = sandbox.deriveSteps!([ev(700, "preflight"), ev(760, "researching")], { phase: "researching", updatedAt: at(760) }, null, ctx);
    assert.equal(step(running, "research").status, "running");
    assert.deepEqual(step(running, "research").intervals, [{ start: 760, end: 900 }]);
    assert.equal(step(running, "plan").status, "pending");
    assert.equal(running.endT, 900);
  });

  test("step log adds the state's facts and artifact links a step's events don't carry", () => {
    const html = readFileSync(dashboardPath, "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
    const refs = script.match(/(const RAN = new Set[\s\S]*?function stepRefs\([\s\S]*?\n      \})/);
    assert.ok(refs, "Expected RAN and stepRefs in dashboard.html");
    const sandbox: { stepRefs?: (...args: unknown[]) => any } = {};
    runInNewContext(`${refs[1]}\nthis.stepRefs = stepRefs;`, sandbox, { timeout: 1000 });
    const pr = {
      entry: { state: { track: "fast-path", ciState: "green", verifierVerdict: "APPROVE" } },
      artifacts: { research: true, verifierMd: true },
      proofs: [{}, {}, {}],
      outcome: "merged-clean",
    };
    const call = (id: string, status: string, lines: Array<{ text: string }> = []) => JSON.parse(JSON.stringify(sandbox.stepRefs!(pr, { id, status }, lines)));
    assert.deepEqual(call("research", "done"), [{ key: "research", text: "Research notes" }]);
    assert.deepEqual(call("plan", "done"), [{ text: "Track: fast-path" }]);
    assert.deepEqual(call("plan", "done", [{ text: "Track: fast-path" }]), [], "a fact the log already states isn't repeated");
    assert.deepEqual(call("plan", "done", [{ text: "Nothing on the fast-path list" }]), [{ text: "Track: fast-path" }], "a bare value in other words isn't the fact");
    assert.deepEqual(call("prove", "running"), [{ key: "proof", text: "3 proof files" }]);
    assert.deepEqual(call("verify", "done"), [{ text: "Blind verifier: APPROVE" }, { key: "verifier", text: "verifier.md" }]);
    assert.deepEqual(call("ci", "done", [{ text: "CI green on f8fb2ad: 2 checks passed" }]), []);
    assert.deepEqual(call("prove", "skipped"), [], "a step that never ran gets no links");
    // The decision brief goes on whichever step the PR was held in.
    const held = { ...pr, outcome: "held", artifacts: { assessment: true } };
    assert.deepEqual(JSON.parse(JSON.stringify(sandbox.stepRefs!(held, { id: "research", status: "held" }, []))), [{ key: "decision", text: "Decision brief" }]);
  });

  test("monitor --demo seeds multi-repo fixture with proofs, briefs, historical run, and live simulation", async () => {
    const res = spawnSync(
      process.execPath,
      [cliPath, "monitor", "--demo", "--once"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /20261202-130000-demo02/);
    assert.match(res.stdout, /acme\/web-app#412/);
    assert.match(res.stdout, /OSV/);
    assert.match(res.stdout, /acme\/web-app#415/);
    assert.match(res.stdout, /held/);

    const stateRoot = mkTemp();
    const seeded = seedDemoState(stateRoot);
    const runs = listRuns(stateRoot);
    assert.equal(runs.length, 2);
    assert.equal(runs[0].runId, seeded.activeRunId);
    assert.equal(runs[1].runId, seeded.historicalRunId);
    assert.equal(runs[0].active, true);
    assert.equal(runs[1].active, false);

    const detail = buildRunDetail(seeded.activeRunDir, seeded.activeRunId);
    assert.equal(detail.prs.length, 9);
    assert.equal(detail.discovery?.redBaseBranches.length, 1);
    const pr398 = detail.prs.find((p) => p.state.prNumber === 398);
    assert.ok(pr398);
    assert.equal(pr398.proofs.length, 3);
    assert.equal(pr398.artifacts.verifierMd, true);

    // Each fact is recorded in its own phase, so its derived note lands on that step.
    const notes = readEvents(seeded.activeRunDir)
      .filter((e) => e.prNumber === 398)
      .flatMap((e) => (e.details ?? []).map((d) => `${e.phase}: ${d}`));
    assert.deepEqual(notes, [
      "planning: Track: migrate",
      "migrating: Summary: Removed deprecated context.getFilename() calls in 2 custom lint rules",
      "migrating: Diff scope: 5 files changed (agent edits)",
      "migrating: Diff: 5 files changed, 41 insertions(+), 37 deletions(-)",
      "proving: Proof added: eslint-smoke.svg, pixel.png, lint-output.txt",
    ]);

    // Live simulation advances PR #412 from migrating -> proving
    const stop = startDemoSimulation(seeded.activeRunDir, { intervalMs: 250 });
    try {
      await new Promise((r) => setTimeout(r, 380));
      const updated = buildRunDetail(seeded.activeRunDir, seeded.activeRunId);
      const pr412 = updated.prs.find((p) => p.state.prNumber === 412);
      assert.equal(pr412?.state.phase, "proving");
    } finally {
      stop();
    }
  });
});

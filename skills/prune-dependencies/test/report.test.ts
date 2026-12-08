import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  escapeMdText,
  generateReport,
  readEmbeddedReportData,
  safeHttpUrl,
  safeProofHref,
  serializeForScriptTag,
} from "../scripts/commands/report.ts";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { seedDemoState } from "../scripts/lib/demo-fixture.ts";
import { claimRepoLease } from "../scripts/lib/leases.ts";
import {
  appendEvent,
  candidateDirPath,
  candidateProofDir,
  initRun,
  readRunMeta,
  upsertCandidateState,
  upsertRepoState,
  writeVerifierRecord,
} from "../scripts/lib/state.ts";

const CLI_PATH = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));

describe("prune-dependencies executive reports (report.md & offline report.html)", () => {
  test("safeProofHref, safeHttpUrl, and serializeForScriptTag block XSS vectors", () => {
    assert.equal(safeHttpUrl("https://github.com/acme/web/pull/1"), "https://github.com/acme/web/pull/1");
    assert.equal(safeHttpUrl("http://127.0.0.1:8080/a"), "http://127.0.0.1:8080/a");
    assert.equal(safeHttpUrl("javascript:alert(1)"), null);
    assert.equal(safeHttpUrl("data:text/html,<script>alert(1)</script>"), null);
    assert.equal(safeHttpUrl("vbscript:msgbox(1)"), null);

    assert.equal(safeProofHref("candidates/a/proof/shot.png"), "candidates/a/proof/shot.png");
    assert.equal(safeProofHref("https://example.com/p.png"), "https://example.com/p.png");
    assert.equal(safeProofHref("javascript:alert(1)"), null);
    assert.equal(safeProofHref("JAVASCRIPT:alert(1)"), null);
    assert.equal(safeProofHref("data:image/svg+xml,<svg onload=alert(1)>"), null);
    assert.equal(safeProofHref("//evil.example/a.png"), null);

    const serialized = serializeForScriptTag({
      evil: "</script><img src=x onerror=alert(1)>&\u2028\u2029",
    });
    assert.ok(!serialized.includes("</script>"));
    assert.ok(!serialized.includes("<img"));
    assert.ok(serialized.includes("\\u003c/script\\u003e"));
    assert.ok(serialized.includes("\\u0026"));
    assert.ok(serialized.includes("\\u2028"));
    assert.ok(serialized.includes("\\u2029"));
    assert.deepEqual(JSON.parse(serialized), {
      evil: "</script><img src=x onerror=alert(1)>&\u2028\u2029",
    });
  });

  test("renders complete multi-repo fleet report.md and offline report.html with embedded proofs", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-report-fleet-"));
    try {
      const { activeRunDir } = seedDemoState(dir);
      const res = generateReport({ runDir: activeRunDir });

      const md = readFileSync(res.mdPath, "utf8");
      const html = readFileSync(res.htmlPath, "utf8");

      // Inverted-pyramid report.md sections
      assert.match(md, /# Dependency Prune Report/);
      assert.match(md, /\*\*Scoreboard:\*\*/);
      assert.match(md, /\*\*Skill:\*\* build demo3a9f10c2/);
      // Decisions first: what needs the user, then what is left to pick.
      const order = ["## Needs you", "## Decide", "## Other results", "## Run health", "## All shortlisted candidates", "## Reference"];
      const positions = order.map((h) => md.indexOf(`\n${h}\n`));
      assert.ok(positions.every((pos) => pos > 0), `missing section: ${order[positions.indexOf(-1)]}`);
      assert.deepEqual([...positions].sort((a, b) => a - b), positions);
      assert.match(md, /### Draft PRs to review/);
      assert.match(md, /### Unverified or failed/);
      assert.match(md, /### Verified in dry run/);
      assert.match(md, /### Not pursued/);
      assert.match(md, /### Quick wins \(\d+\)/);
      assert.match(md, /`node-fetch`/);
      assert.match(md, /`lodash`/);
      assert.match(md, /resume it with `--from-audit 20261201-090000-demo01`/);
      assert.match(md, /Repos: 5\/6 audited \(carried over\)/);
      assert.match(md, /\*\*Excl\*\*: installed only because/);
      assert.match(md, /### Out of scope: upgrades/);
      assert.match(md, /GHSA-demo-vite-fs-deny/);
      assert.match(md, /### Ledger re-checks/);
      assert.match(md, /GHSA-demo-ms-redos/);
      assert.match(md, /pnpm vite --port 4173/);
      assert.match(md, /### Agent usage/);
      assert.doesNotMatch(md, /None\./);

      // Offline HTML CSP & embedded data integrity
      assert.match(html, /Content-Security-Policy/);
      assert.match(html, /default-src 'none'/);
      assert.match(html, /connect-src 'none'/);
      assert.doesNotMatch(html, /https?:\/\/fonts\.googleapis|cdn\.jsdelivr|unpkg\.com/);

      const embedded = readEmbeddedReportData(html);
      assert.ok(embedded);
      assert.equal(embedded.kind, "prune-run-report");
      assert.equal(embedded.detail.crossRepoOpportunities.length, 2);
      assert.ok(embedded.detail.shortlist.length >= 10);
      assert.ok(embedded.detail.osvUpgrades.length >= 4);
      assert.ok(embedded.detail.ledgerRechecks.length >= 2);

      // Verify image thumbnail inlining (data URI) and verifier rounds
      const nf = embedded.detail.candidates.find(
        (c) => c.state.repo === "acme/web-app" && c.state.slug === "node-fetch",
      );
      assert.ok(nf);
      assert.equal(nf.verifier?.rounds.length, 2);
      assert.equal(nf.verifier?.rounds[0].verdict, "REQUEST_CHANGES");
      assert.equal(nf.verifier?.rounds[1].verdict, "APPROVE");
      const svgProof = nf.proofs.find((p) => p.file === "web-fetch-smoke.svg");
      assert.ok(svgProof?.isImage);
      assert.ok(svgProof?.url.startsWith("data:image/svg+xml;base64,"));
      const txtProof = nf.proofs.find((p) => p.file === "clean-reinstall.txt");
      assert.ok(txtProof?.text?.includes("196 passed"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--finalize releases leases, redacts secrets, sanitizes malicious URLs, and blocks symlink proof escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-report-sec-"));
    try {
      const stateRoot = join(dir, "state");
      const { runDir, meta } = initRun({
        stateRoot,
        mode: "draft-pr",
        repos: ["acme/sec-app"],
        configSources: [],
        keepRuns: 10,
      });

      const lease = claimRepoLease({
        stateRoot,
        repo: "acme/sec-app",
        runId: meta.runId,
        mode: "draft-pr",
      });
      assert.equal(lease.ok, true);

      upsertRepoState(runDir, "acme/sec-app", {
        phase: "audited",
        directDepsCount: 5,
        shortlist: [
          {
            slug: "evil-pkg",
            packageName: "evil-pkg</script><script>alert(1)</script>",
            ecosystem: "npm",
            role: "runtime",
            verdict: "remove",
            payoff: "high",
            effort: "low",
            risk: "low",
            confidence: "high",
            reason: "Unused <img src=x onerror=alert(1)>",
          },
        ],
      });

      upsertCandidateState(runDir, "acme/sec-app", "evil-pkg", {
        packageName: "evil-pkg</script><script>alert(1)</script>",
        ecosystem: "npm",
        verdict: "remove",
        phase: "draft-pr-opened",
        prUrl: "javascript:alert(1)",
        proofPaths: ["javascript:alert(2)", "../../outside.txt", "proof/leak.txt"],
      });

      const candDir = candidateDirPath(runDir, "acme/sec-app", "evil-pkg");
      const proofDir = candidateProofDir(runDir, "acme/sec-app", "evil-pkg");
      mkdirSync(proofDir, { recursive: true });

      // Outside secret file referenced via symlink inside proof/
      const outsideSecret = join(dir, "outside.png");
      writeFileSync(outsideSecret, "SECRET-OUTSIDE-IMAGE", "utf8");
      symlinkSync(outsideSecret, join(proofDir, "escape.png"));

      // Log & proof containing tokens that must be redacted
      const fakeGhToken = "ghp_1234567890abcdefghijklmnop";
      const fakeOpenAiKey = "sk-proj-1234567890abcdefghij";
      writeFileSync(
        join(candDir, "worker.log"),
        `Authorization: Bearer supersecretbearertoken123456\ntoken=${fakeGhToken}\n`,
        "utf8",
      );
      writeFileSync(
        join(proofDir, "leak.txt"),
        `API_KEY=${fakeOpenAiKey}\nnormal output line\n`,
        "utf8",
      );

      const res = generateReport({ runDir, finalize: true });

      // Lease released (a second run can now claim it) and finishedAt stamped
      const nextLease = claimRepoLease({
        stateRoot,
        repo: "acme/sec-app",
        runId: "20261205-999999-next01",
        mode: "draft-pr",
      });
      assert.equal(nextLease.ok, true);
      assert.ok(readRunMeta(runDir)?.finishedAt);

      const html = readFileSync(res.htmlPath, "utf8");
      assert.ok(!html.includes("</script><script>alert(1)</script>"));
      assert.ok(!html.includes(fakeGhToken));
      assert.ok(!html.includes(fakeOpenAiKey));
      assert.ok(!html.includes("supersecretbearertoken123456"));
      assert.ok(!html.includes("SECRET-OUTSIDE-IMAGE"));

      const embedded = readEmbeddedReportData(html);
      assert.ok(embedded);
      const cand = embedded.detail.candidates[0];
      assert.equal(cand.state.prUrl, undefined);
      assert.ok(!cand.state.proofPaths?.some((p) => p.startsWith("javascript:") || p.includes("..")));
      assert.ok(cand.embedded.workerLog?.includes("<redacted>"));
      const leakProof = cand.proofs.find((p) => p.file === "leak.txt");
      assert.ok(leakProof?.text?.includes("<redacted>"));
      assert.ok(leakProof?.text?.includes("normal output line"));
      assert.equal(cand.proofs.find((p) => p.file === "escape.png"), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("redacts structured verifier/event secrets, strips host.sessionFile, escapes Markdown links/images, tolerates malformed audit state, and persists --from-audit shortlist", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-report-hardening-"));
    try {
      const stateRoot = join(dir, "state");
      const { runDir } = initRun({
        stateRoot,
        mode: "audit-only",
        repos: ["acme/app"],
        configSources: [],
        keepRuns: 10,
        agents: {
          worker: {
            harness: "native",
            preflight: "native",
            host: {
              name: "claude-code",
              sessionFile: "/tmp/private/session-secret.jsonl",
            },
          },
        },
      });

      const synthToken = "ghp_99887766554433221100aabbccddeeff";
      // Malformed/partial shortlist item (missing packageName) + partial osvUpgrade (missing advisories)
      // + Markdown link/image injection + synthetic credential in verifier finding & event
      upsertRepoState(runDir, "acme/app", {
        phase: "audited",
        directDepsCount: 3,
        shortlist: [
          { slug: "broken-no-pkg" } as unknown as NonNullable<Parameters<typeof upsertRepoState>[2]["shortlist"]>[number],
          {
            slug: "left-pad",
            packageName: "left-pad",
            ecosystem: "npm",
            role: "runtime",
            verdict: "remove",
            payoff: "high",
            effort: "low",
            risk: "low",
            confidence: "high",
            reason: "Unused ![pixel](https://evil.example/p.png) [click](javascript:alert(1))",
          },
        ],
        osvUpgrades: [
          {
            packageName: "vite",
            summary: "Upgrade [now](https://evil.example) token=" + synthToken,
          } as unknown as NonNullable<Parameters<typeof upsertRepoState>[2]["osvUpgrades"]>[number],
        ],
      });

      upsertCandidateState(runDir, "acme/app", "left-pad", {
        packageName: "left-pad",
        ecosystem: "npm",
        verdict: "remove",
        phase: "draft-pr-opened",
        reason: `Leaked in reason: ${synthToken}`,
      });
      writeVerifierRecord(runDir, "acme/app", "left-pad", {
        verdict: "APPROVE",
        headSha: "a".repeat(40),
        summary: `Checked with ${synthToken}`,
        findings: [{ severity: "warning", message: `Found ${synthToken}` }],
        harness: "codex",
        round: 1,
        rounds: [
          {
            round: 1,
            verdict: "APPROVE",
            headSha: "a".repeat(40),
            summary: `Checked with ${synthToken}`,
            findings: [{ severity: "warning", message: `Found ${synthToken}` }],
            harness: "codex",
            recordedAt: new Date().toISOString(),
          },
        ],
        recordedAt: new Date().toISOString(),
      });
      appendEvent(runDir, {
        ts: new Date().toISOString(),
        type: "candidate-phase",
        repo: "acme/app",
        slug: "left-pad",
        phase: "draft-pr-opened",
        message: `Event leaked ${synthToken}`,
      });

      const res = generateReport({ runDir, finalize: true });
      const md = readFileSync(res.mdPath, "utf8");
      const html = readFileSync(res.htmlPath, "utf8");

      // Markdown escaping blocks raw image/link injection
      assert.equal(escapeMdText("![x](http://a) [y](javascript:1)"), "!\\[x\\](http://a) \\[y\\](javascript:1)");
      assert.ok(!md.includes("![pixel](https://evil.example/p.png)"));
      assert.ok(!md.includes("[click](javascript:alert(1))"));
      assert.ok(!md.includes("[now](https://evil.example)"));

      // Structured secret redaction + sessionFile stripping
      assert.ok(!md.includes(synthToken));
      assert.ok(!html.includes(synthToken));
      assert.ok(!html.includes("session-secret.jsonl"));
      const embedded = readEmbeddedReportData(html);
      assert.ok(embedded);
      assert.equal(embedded.detail.meta?.agents?.worker?.host?.sessionFile, undefined);

      // End-to-end emit --audit-json + init-run --from-audit persists shortlist into resumed run
      const auditJsonPath = join(dir, "audit.json");
      writeFileSync(
        auditJsonPath,
        JSON.stringify({
          shortlist: [
            {
              slug: "node-fetch",
              packageName: "node-fetch",
              ecosystem: "npm",
              role: "runtime",
              verdict: "replace-native",
              payoff: "high",
              effort: "low",
              risk: "low",
              confidence: "high",
              reason: "Native fetch available",
            },
          ],
          osvUpgrades: [{ packageName: "openssl", advisories: ["CVE-2026-1"] }],
        }),
        "utf8",
      );
      const emitOut = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "emit",
          "--run-dir",
          runDir,
          "--repo",
          "acme/app",
          "--repo-phase",
          "audited",
          "--audit-json",
          auditJsonPath,
        ],
        { encoding: "utf8" },
      );
      assert.ok(JSON.parse(emitOut).osvUpgrades.length === 1);

      const auditRunId = readRunMeta(runDir)!.runId;
      const resumedOut = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "init-run",
          "--dry-run",
          "--from-audit",
          auditRunId,
          "--state-root",
          stateRoot,
          "--skip-preflight",
        ],
        { encoding: "utf8" },
      );
      const resumed = JSON.parse(resumedOut) as { runDir: string };
      const resumedReport = generateReport({ runDir: resumed.runDir });
      assert.equal(resumedReport.counts.shortlistTotal, 1);
      assert.equal(resumedReport.counts.osvUpgradeAlerts, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("report surfaces runtimeClosureDelta, omits PENDING on not-pursued, and labels audit-only orchestrator", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-report-dogfood-"));
    const stateRoot = join(dir, "state");
    try {
      const { runDir } = initRun({
        stateRoot,
        mode: "audit-only",
        repos: ["acme/cli-a", "acme/cli-b"],
        configSources: [],
        agents: {
          worker: {
            harness: "native",
            host: {
              name: "claude-code",
              version: "2.1.337",
              model: "claude-opus-5-5",
              effort: "medium",
              modelSource: "session",
              effortSource: "session",
            },
            preflight: "native",
          },
          verifier: {
            harness: "native",
            host: {
              name: "claude-code",
              version: "2.1.337",
              model: "claude-opus-5-5",
              effort: "medium",
              modelSource: "session",
              effortSource: "session",
            },
            preflight: "native",
          },
        },
      });

      const meta = readRunMeta(runDir)!;
      meta.finishedAt = new Date().toISOString();
      meta.usage = {
        computedAt: new Date().toISOString(),
        host: {
          name: "claude-code",
          stats: {
            source: "claude",
            sessions: 1,
            assistantMessages: 10,
            toolCalls: 12,
            tokens: {
              input: 100,
              output: 5000,
              cacheRead: 500000,
              cacheWrite: 10000,
              reasoning: 2500,
              total: 517600,
            },
            models: ["claude-opus-5-5"],
          },
        },
      };
      writeFileSync(join(runDir, "run.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");

      for (const [repo, excl] of [
        ["acme/cli-a", 1],
        ["acme/cli-b", 4],
      ] as const) {
        upsertRepoState(runDir, repo, {
          phase: "audited",
          directDepsCount: 10,
          shortlist: [
            {
              slug: "ora",
              packageName: "ora",
              ecosystem: "npm",
              role: "runtime",
              verdict: "inline",
              payoff: "medium",
              effort: "low",
              risk: "low",
              confidence: "high",
              exclusivePackages: excl,
              runtimeClosureDelta: -17,
              reason: "Spinner only",
            },
          ],
        });
      }
      upsertCandidateState(runDir, "acme/cli-a", "ora", {
        phase: "not-pursued",
        packageName: "ora",
        verdict: "inline",
        reason: "Skipped before verification",
      });

      const res = generateReport({ runDir, finalize: false });
      const md = readFileSync(res.mdPath, "utf8");
      const html = readFileSync(res.htmlPath, "utf8");

      assert.match(md, /orchestrator claude-code \(native\)\/claude-opus-5-5 · medium \(v2\.1\.337\)/);
      assert.match(md, /\| claude-code \(orchestrator\) \|/);
      assert.match(md, /\| Reasoning \|/);
      // acme/cli-a's ora was taken into Phase B, so only acme/cli-b's is left to decide.
      assert.match(md, /\*\*#\d+ · `ora`\*\* · inline · acme\/cli-b · Runtime Δ -17 · Excl -4 {2}\n/);
      assert.match(md, /\| Runtime Δ \|/);
      assert.match(md, /\| -1 \| -17 \|/);
      assert.match(md, /\| acme\/cli-a \| ora \| `not-pursued` \| `inline` \| — \| Skipped before verification \|/);
      assert.ok(!md.includes("| PENDING |"));
      assert.ok(html.includes("totalRuntimeClosureDelta"));
      assert.ok(html.includes("runtimeClosureDelta"));

      // Cross-repo runtime delta edge cases: partial delta omitted, measured 0 kept, positive growth ranked below reductions
      upsertRepoState(runDir, "acme/cli-a", {
        phase: "audited",
        directDepsCount: 10,
        shortlist: [
          {
            slug: "dev-tool",
            packageName: "dev-tool",
            ecosystem: "npm",
            role: "dev",
            verdict: "remove",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            exclusivePackages: 0,
            runtimeClosureDelta: 0,
            reason: "Unused dev dep",
          },
          {
            slug: "partial-pkg",
            packageName: "partial-pkg",
            ecosystem: "npm",
            role: "runtime",
            verdict: "swap",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            exclusivePackages: 0,
            runtimeClosureDelta: -5,
            reason: "Has delta in cli-a only",
          },
          {
            slug: "growth-swap",
            packageName: "growth-swap",
            ecosystem: "npm",
            role: "runtime",
            verdict: "swap",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            exclusivePackages: 0,
            runtimeClosureDelta: 10,
            reason: "Net growth swap",
          },
          {
            slug: "small-drop",
            packageName: "small-drop",
            ecosystem: "npm",
            role: "runtime",
            verdict: "inline",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            exclusivePackages: 0,
            runtimeClosureDelta: -2,
            reason: "Small runtime drop",
          },
        ],
      });
      upsertRepoState(runDir, "acme/cli-b", {
        phase: "audited",
        directDepsCount: 10,
        shortlist: [
          {
            slug: "dev-tool",
            packageName: "dev-tool",
            ecosystem: "npm",
            role: "dev",
            verdict: "remove",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            exclusivePackages: 0,
            runtimeClosureDelta: 0,
            reason: "Unused dev dep",
          },
          {
            slug: "partial-pkg",
            packageName: "partial-pkg",
            ecosystem: "npm",
            role: "runtime",
            verdict: "swap",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            exclusivePackages: 0,
            reason: "No runtime delta reported here",
          },
          {
            slug: "growth-swap",
            packageName: "growth-swap",
            ecosystem: "npm",
            role: "runtime",
            verdict: "swap",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            exclusivePackages: 0,
            runtimeClosureDelta: 10,
            reason: "Net growth swap",
          },
          {
            slug: "small-drop",
            packageName: "small-drop",
            ecosystem: "npm",
            role: "runtime",
            verdict: "inline",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            exclusivePackages: 0,
            runtimeClosureDelta: -2,
            reason: "Small runtime drop",
          },
        ],
      });

      const res2 = generateReport({ runDir, finalize: false });
      const md2 = readFileSync(res2.mdPath, "utf8");
      const embedded2 = readEmbeddedReportData(readFileSync(res2.htmlPath, "utf8"))!;
      const dups2 = embedded2.detail.crossRepoOpportunities;
      const byName = Object.fromEntries(dups2.map((d) => [d.packageName, d]));
      assert.equal(byName["dev-tool"].totalRuntimeClosureDelta, 0);
      assert.equal(byName["partial-pkg"].totalRuntimeClosureDelta, undefined);
      assert.equal(byName["small-drop"].totalRuntimeClosureDelta, -4);
      assert.equal(byName["growth-swap"].totalRuntimeClosureDelta, 20);
      assert.ok(
        dups2.findIndex((d) => d.packageName === "small-drop") <
          dups2.findIndex((d) => d.packageName === "growth-swap"),
        "reductions must rank ahead of positive runtime growth",
      );
      // One decision per package across repos; a runtime delta missing in one repo is not summed.
      assert.match(md2, /`dev-tool`\*\* · remove · 2 repos: acme\/cli-a, acme\/cli-b · Runtime Δ 0 {2}\n/);
      assert.match(md2, /`partial-pkg`\*\* · swap · 2 repos: acme\/cli-a, acme\/cli-b {2}\n/);
      assert.match(md2, /`growth-swap`\*\* · swap · 2 repos: acme\/cli-a, acme\/cli-b · Runtime Δ \+20 {2}\n/);

      // proof/path.txt fallback populates Proof Path in report.md and report.html when state.proofPath is unset
      const proofDir = candidateProofDir(runDir, "acme/cli-a", "ora");
      mkdirSync(proofDir, { recursive: true });
      writeFileSync(join(proofDir, "path.txt"), "removal\n", "utf8");
      upsertCandidateState(runDir, "acme/cli-a", "ora", {
        phase: "dry-run-verified",
        packageName: "ora",
        verdict: "remove",
        metricDelta: "tree 10→9",
      });
      const res3 = generateReport({ runDir, finalize: false });
      const md3 = readFileSync(res3.mdPath, "utf8");
      const embedded3 = readEmbeddedReportData(readFileSync(res3.htmlPath, "utf8"))!;
      assert.match(md3, /\| acme\/cli-a \| ora \| `remove` \| `removal` \| tree 10→9 \|/);
      const oraCand = embedded3.detail.candidates.find((c) => c.state.slug === "ora");
      assert.equal(oraCand?.state.proofPath, "removal");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

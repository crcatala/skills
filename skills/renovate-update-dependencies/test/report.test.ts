import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  generateReport,
  readEmbeddedReportData,
  renderReportHtml,
  type StaticRunData,
} from "../scripts/commands/report.ts";
import { sweepRunWorktrees } from "../scripts/lib/finalize.ts";
import { claimRepoLease } from "../scripts/lib/leases.ts";
import { describeDependency, verifierConcerns } from "../scripts/lib/run-view.ts";
import {
  initRun,
  prDirPath,
  readRunMeta,
  upsertPrState,
  verifierMdPath,
  writeDiscoveryResult,
  writeVerifierRecord,
} from "../scripts/lib/state.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-report-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

// Tiny valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

describe("generateReport", () => {
  test("renders inverted-pyramid report.md and offline self-contained report.html with inline proof thumbnails and XSS escaping", () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/web", "acme/api"],
      configSources: ["built-in defaults"],
      keepRuns: 5,
      runId: "20261202-100000-rep001",
      now: new Date("2026-12-02T10:00:00Z"),
    });

    // Seed discovery.json with a red default branch
    writeDiscoveryResult(runDir, {
      generatedAt: "2026-12-02T10:00:05Z",
      scope: { mode: "explicit-repos", repos: ["acme/web", "acme/api"] },
      totals: {
        reposScanned: 2,
        reposWithRedBase: 1,
        prsFound: 6,
        actionable: 5,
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

    // 1. Held PR with Decision Brief + XSS attempt in title
    const heldDir = prDirPath(runDir, "acme/web", 10);
    mkdirSync(heldDir, { recursive: true });
    writeFileSync(
      join(heldDir, "assessment.md"),
      [
        "# Decision Brief: acme/web#10",
        "## Exact Risk",
        "Prisma v7 requires Postgres 16; production runs Postgres 14.",
        "## Options",
        "- **Option A (Recommended):** Upgrade RDS to Postgres 16 first, then re-run.",
        "- **Option B:** Defer Prisma v7 until Q1 infra window.",
        "## Recommendation",
        "Choose Option A after scheduling a maintenance window.",
      ].join("\n"),
    );
    upsertPrState(runDir, "acme/web", 10, {
      phase: "held",
      title: 'chore(deps): prisma v7 <script>alert("xss")</script>',
      url: "https://github.com/acme/web/pull/10",
      headSha: "1111111111111111111111111111111111111111",
      holdReason: "Requires Postgres 16 outside repo",
    });

    // 2. Ready for human merge
    upsertPrState(runDir, "acme/api", 20, {
      phase: "ready-for-human-merge",
      title: "fix(deps): update undici [security]",
      url: "https://github.com/acme/api/pull/20",
      headSha: "2222222222222222222222222222222222222222",
      edited: false,
      message: "Branch protection requires 1 human approval",
    });

    // 3. Migrated & Merged with Blind Verifier + inline PNG proof thumbnail
    const migDir = prDirPath(runDir, "acme/web", 30);
    mkdirSync(join(migDir, "proof"), { recursive: true });
    writeFileSync(join(migDir, "proof", "home.png"), TINY_PNG);
    writeFileSync(
      verifierMdPath(runDir, "acme/web", 30),
      "VERDICT: APPROVE\nHEAD_SHA: 3333333333333333333333333333333333333333\n",
    );
    writeVerifierRecord(runDir, "acme/web", 30, {
      verdict: "APPROVE",
      headSha: "3333333333333333333333333333333333333333",
      harness: "claude",
      model: "claude-fable-5-2",
      verifierFile: verifierMdPath(runDir, "acme/web", 30),
      reviewedAt: "2026-12-02T10:15:00Z",
      findings: [
        { severity: "note", message: "Checked every call site." },
        {
          file: "vitest.config.ts",
          line: 4,
          endLine: 9,
          severity: "warning",
          message: "poolOptions moved; a later 4.x may drop the alias.\n- detail | with pipe",
        },
      ],
    });
    upsertPrState(runDir, "acme/web", 30, {
      phase: "migrated-merged",
      title: "chore(deps): update vitest to v4 (major)",
      url: "https://github.com/acme/web/pull/30",
      headSha: "3333333333333333333333333333333333333333",
      edited: true,
      refactorSummary: "Migrated poolOptions to top-level vitest config",
      diffStats: "3 files, +24/-18",
      proofFiles: ["proof/home.png"],
    });

    // 4. Merged cleanly
    upsertPrState(runDir, "acme/api", 40, {
      phase: "merged-clean",
      title: "chore(deps): update zod to v4",
      url: "https://github.com/acme/api/pull/40",
      priority: "major",
      headSha: "4444444444444444444444444444444444444444",
    });

    // 5. Skipped (cooldown) + Failed with worker.log
    upsertPrState(runDir, "acme/web", 50, {
      phase: "skipped",
      title: "chore(deps): update react to v20",
      url: "https://github.com/acme/web/pull/50",
      skipReason: "cooldown",
      message: "Waiting on renovate/stability-days",
    });
    const failDir = prDirPath(runDir, "acme/api", 60);
    mkdirSync(failDir, { recursive: true });
    writeFileSync(join(failDir, "worker.log"), "crash trace\n");
    upsertPrState(runDir, "acme/api", 60, {
      phase: "failed",
      title: "chore(deps): update ruby",
      url: "javascript:alert(1)", // malicious URL must be stripped!
      message: "Worker timed out after 45m",
    });

    const result = generateReport({
      runDir,
      finalize: true,
      now: new Date("2026-12-02T10:18:00Z"),
    });

    assert.equal(result.counts.mergedTotal, 2);
    assert.equal(result.counts.mergedClean, 1);
    assert.equal(result.counts.migratedMerged, 1);
    assert.equal(result.counts.readyForHumanMerge, 1);
    assert.equal(result.counts.held, 1);
    assert.equal(result.counts.skipped, 1);
    assert.equal(result.counts.failed, 1);
    assert.equal(result.counts.durationLabel, "18m");
    assert.equal(
      result.scoreboard,
      "Merged: 2 (1 clean, 1 migrated) · Ready for Human Merge: 1 · Held: 1 · Skipped: 1 · Failed: 1 · Duration: 18m",
    );
    assert.equal(readRunMeta(runDir)?.finishedAt, "2026-12-02T10:18:00.000Z");

    const md = readFileSync(result.mdPath, "utf8");
    // Inverted pyramid order check
    const idx1 = md.indexOf("## 1. Decisions Needed (Held PRs)");
    const idx2 = md.indexOf("## 2. Ready for Human Merge");
    const idx3 = md.indexOf("## 3. Migrated & Merged");
    const idx4 = md.indexOf("## 4. Routine Upgrades (Merged Cleanly)");
    const idx5 = md.indexOf("## 5. Skipped, Red Base Branches & Failed");
    assert.ok(idx1 > 0 && idx1 < idx2 && idx2 < idx3 && idx3 < idx4 && idx4 < idx5);
    assert.match(md, /Choose Option A after scheduling a maintenance window/);
    assert.match(md, /APPROVE \(claude\/claude-fable-5-2\) · ⚠ warning: vitest\.config\.ts:4-9 — poolOptions moved; a later 4\.x may drop the alias\. \|/);
    assert.doesNotMatch(md, /Checked every call site/);
    assert.doesNotMatch(md, /detail \\\| with pipe/);
    assert.match(md, /legacy-e2e/);
    assert.match(md, /worker\.log/);

    const html = readFileSync(result.htmlPath, "utf8");
    // The monitor page with the run embedded, a CSP that allows no network, no leftover marker.
    assert.match(html, /<title>Renovate Update Dependencies/);
    assert.match(html, /Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'/);
    assert.match(html, /connect-src 'none'/);
    assert.doesNotMatch(html, /<!--@renovate-run-data-->/);
    assert.doesNotMatch(html, /https?:\/\/cdn\./i);
    // Inline PNG data URI embedded
    assert.match(html, /data:image\/png;base64,/);
    // XSS neutralized: the title stays JSON data, escaped so it can't open a tag
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /\\u003cscript\\u003ealert/);
    assert.doesNotMatch(html, /javascript:alert/);

    const data = readEmbeddedReportData(html);
    assert.ok(data);
    assert.equal(data.kind, "renovate-run-report");
    assert.equal(data.detail.runId, "20261202-100000-rep001");
    assert.equal(data.detail.active, false);
    const pr = (n: number) => data.detail.prs.find((p) => p.state.prNumber === n)!;
    assert.equal(pr(10).state.title, 'chore(deps): prisma v7 <script>alert("xss")</script>');
    assert.match(pr(10).embedded.assessment ?? "", /Option A \(Recommended\)/);
    assert.deepEqual(pr(30).view.verifierConcerns, ["warning: vitest.config.ts:4-9 — poolOptions moved; a later 4.x may drop the alias."]);
    assert.match(pr(30).view.verifierLabel, /^APPROVE \(claude\/claude-fable-5-2\)/);
    assert.equal(pr(30).proofs[0].isImage, true);
    assert.match(pr(30).proofs[0].url, /^data:image\/png;base64,/);
    assert.equal(pr(60).state.url, undefined, "javascript: PR URL is dropped from the embed");
    assert.equal(pr(60).embedded.workerLog, "crash trace\n");
    assert.deepEqual(data.detail.discovery?.redBaseBranches, [{ repo: "acme/web", checks: ["legacy-e2e"] }]);
    // Every phase change is embedded, so the page can draw step timings offline.
    assert.ok(data.events.some((e) => e.type === "pr.phase" && e.prNumber === 10 && e.phase === "held"));
  });

  test("report.html embeds only files inside the PR directory (no symlinks, no absolute proof paths)", () => {
    const stateRoot = mkTemp();
    const outside = mkTemp();
    writeFileSync(join(outside, "secret.txt"), "TOP-SECRET-OUTSIDE");
    writeFileSync(join(outside, "secret.png"), TINY_PNG);
    const { runDir } = initRun({ stateRoot, mode: "autonomous", repos: ["acme/web"], configSources: [], keepRuns: 5, now: new Date("2026-12-02T10:00:00Z") });
    const dir = prDirPath(runDir, "acme/web", 5);
    mkdirSync(join(dir, "proof"), { recursive: true });
    symlinkSync(join(outside, "secret.txt"), join(dir, "research.md"));
    symlinkSync(join(outside, "secret.txt"), join(dir, "worker.log"));
    symlinkSync(join(outside, "secret.txt"), join(dir, "proof", "linked.txt"));
    symlinkSync(join(outside, "secret.png"), join(dir, "proof", "linked.png"));
    writeFileSync(join(dir, "proof", "real.txt"), "inside proof");
    writeFileSync(join(dir, "verifier.log"), "x".repeat(200 * 1024) + "TAIL-MARK");
    upsertPrState(runDir, "acme/web", 5, {
      phase: "migrated-merged",
      title: "chore(deps): update dependency vite to v7",
      proofFiles: [join(outside, "secret.txt"), "proof/real.txt"],
    });
    const res = generateReport({ runDir, now: new Date("2026-12-02T10:05:00Z") });
    const html = readFileSync(res.htmlPath, "utf8");
    assert.doesNotMatch(html, /TOP-SECRET-OUTSIDE/);
    assert.equal(html.includes(outside), false, "no path outside the run is embedded");
    const pr = readEmbeddedReportData(html)!.detail.prs[0];
    assert.equal(pr.embedded.research, undefined);
    assert.equal(pr.embedded.workerLog, undefined);
    assert.equal(pr.artifacts.research, false);
    assert.deepEqual(pr.state.proofFiles, ["proof/real.txt"]);
    assert.equal(pr.proofs.find((x) => x.file === "real.txt")?.text, "inside proof");
    assert.equal(pr.proofs.find((x) => x.file === "linked.txt")?.text, undefined);
    assert.equal(pr.proofs.some((x) => x.isImage), false, "a symlinked image is not inlined");
    // Logs keep their tail, read without loading the whole file.
    assert.match(pr.embedded.verifierLog ?? "", /^… \(\d+ earlier bytes not embedded\)\n/);
    assert.match(pr.embedded.verifierLog ?? "", /TAIL-MARK$/);
  });

  test("report.html keeps a hostile </script> in run data inside the JSON block", () => {
    const data = {
      kind: "renovate-run-report",
      version: 1,
      generatedAt: "2026-12-02T10:00:00Z",
      detail: { runId: "r", meta: null, active: false, discovery: null, view: { agents: null, usageSummary: null, usageRows: [], skillBuild: null, warnings: [] }, prs: [] },
      events: [{ ts: "2026-12-02T10:00:00Z", type: "pr.heartbeat", message: "</script><img src=x onerror=alert(1)> \u2028 & done" }],
    } as unknown as StaticRunData;
    const template = "<html><head><!--@renovate-run-data--></head><body><script>app()</script></body></html>";
    const html = renderReportHtml(data, template);
    assert.equal(html.split("</script>").length - 1, 2, "only the data block and the app script close");
    assert.doesNotMatch(html, /<img/);
    assert.equal(readEmbeddedReportData(html)?.events[0].message, "</script><img src=x onerror=alert(1)> \u2028 & done");
    assert.throws(() => renderReportHtml(data, "<html></html>"), /marker/);
  });

  test("describeDependency prefers Renovate's update table and falls back to the title", () => {
    const state = (title: string) => ({ repo: "a/b", prNumber: 1, phase: "queued", proofFiles: [], updatedAt: "", title }) as any;
    assert.deepEqual(
      describeDependency(state("x"), { updates: [{ package: "vite", from: "^6.3.5", to: "^7.0.2" }, { package: "vitest", to: "4" }] } as any),
      { name: "vite", from: "6.3.5", to: "7.0.2", more: 1 },
    );
    assert.deepEqual(describeDependency(state("chore(deps): update dependency eslint to v10 (major)")), { name: "eslint", to: "v10" });
    assert.deepEqual(describeDependency(state("chore(deps): update docker.io/library/node Docker tag to v22")), { name: "docker.io/library/node", to: "v22" });
    assert.deepEqual(describeDependency(state("fix(deps): update actions/checkout action to v5")), { name: "actions/checkout", to: "v5" });
    assert.deepEqual(describeDependency(state("chore(deps): lock file maintenance")), { name: "lock file maintenance" });
  });

  test("renders dry-run-verified and in-progress PRs and blocks javascript: proof links", () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      now: new Date("2026-12-02T10:00:00Z"),
    });

    upsertPrState(runDir, "acme/app", 7, {
      phase: "dry-run-verified",
      title: "chore(deps): update eslint to v10",
      url: "https://github.com/acme/app/pull/7",
      edited: true,
      refactorSummary: "Updated flat config",
      proofFiles: ["javascript:alert(1)", "proof/missing-trace.txt"],
    });
    upsertPrState(runDir, "acme/app", 8, {
      phase: "migrating",
      title: "chore(deps): update typescript to v6",
      message: "Still running typecheck",
    });

    const res = generateReport({
      runDir,
      now: new Date("2026-12-02T10:05:00Z"),
    });
    assert.equal(res.counts.dryRunVerified, 1);
    assert.equal(res.counts.inProgress, 1);
    assert.match(res.scoreboard, /Dry-Run Verified: 1/);
    assert.match(res.scoreboard, /In Progress: 1/);

    const md = readFileSync(res.mdPath, "utf8");
    assert.match(md, /## Dry-Run Verified \(Would Merge\)/);
    assert.match(md, /acme\/app#7/);
    assert.match(md, /### In Progress \/ Unfinished PRs/);
    assert.match(md, /acme\/app#8/);
    assert.doesNotMatch(md, /\]\(javascript:/i);

    const html = readFileSync(res.htmlPath, "utf8");
    assert.doesNotMatch(html, /javascript:/i);
    const data = readEmbeddedReportData(html)!;
    const pr7 = data.detail.prs.find((p) => p.state.prNumber === 7)!;
    assert.equal(pr7.view.wouldOutcome, "migrated-merged");
    assert.deepEqual(pr7.state.proofFiles, ["proof/missing-trace.txt"]);
    // The file doesn't exist, so the page neither links nor embeds it (D51).
    assert.deepEqual(pr7.proofs.map((p) => p.file), []);
    assert.equal(data.detail.prs.find((p) => p.state.prNumber === 8)?.state.phase, "migrating");
    assert.equal(data.detail.active, true);
  });

  test("plan-only: shows planning PRs as Planned verdicts, not In Progress", () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "plan-only",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      now: new Date("2026-12-02T10:00:00Z"),
    });

    upsertPrState(runDir, "acme/app", 11, {
      phase: "planning",
      track: "fast-path",
      title: "chore(deps): update vitest to v5",
      refactorSummary: "Breaking-change audit is clean. Merge.",
    });
    upsertPrState(runDir, "acme/app", 12, {
      phase: "planning",
      track: "migrate",
      title: "chore(deps): update eslint to v10",
      refactorSummary: "Convert to flat config.",
    });
    upsertPrState(runDir, "acme/app", 13, {
      phase: "queued",
      title: "chore(deps): update ora to v10",
    });

    const res = generateReport({
      runDir,
      now: new Date("2026-12-02T10:05:00Z"),
    });
    assert.equal(res.counts.planned, 2);
    assert.equal(res.counts.inProgress, 1);
    assert.match(res.scoreboard, /Planned: 2/);
    assert.match(res.scoreboard, /In Progress: 1/);

    const md = readFileSync(res.mdPath, "utf8");
    assert.match(md, /## Planned \(Plan-Only Verdicts\)/);
    assert.match(md, /acme\/app#11[^\n]*fast-path \(would merge as-is\)[^\n]*Breaking-change audit is clean/);
    assert.match(md, /acme\/app#12[^\n]*migrate \(would edit, verify, then merge\)/);
    const unfinished = md.slice(md.indexOf("### In Progress / Unfinished PRs"));
    assert.match(unfinished, /acme\/app#13/);
    assert.doesNotMatch(unfinished, /acme\/app#1[12]/);

    const prs = readEmbeddedReportData(readFileSync(res.htmlPath, "utf8"))!.detail.prs;
    const view = (n: number) => prs.find((p) => p.state.prNumber === n)!.view;
    assert.equal(view(11).planned, true);
    assert.equal(view(11).planTrack, "fast-path (would merge as-is)");
    assert.equal(view(12).planTrack, "migrate (would edit, verify, then merge)");
    assert.equal(view(13).planned, false);
  });

  test("warns when discovery could not read a Renovate PR body", () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "plan-only",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      now: new Date("2026-12-02T10:00:00Z"),
    });
    const pr = { repo: "acme/app", number: 7, bodyFormat: "unrecognized", renovateVersion: "46.0.0" };
    writeDiscoveryResult(runDir, {
      generatedAt: "2026-12-02T10:00:05Z",
      scope: { mode: "explicit-repos", repos: ["acme/app"] },
      totals: {
        reposScanned: 1,
        reposWithRedBase: 0,
        prsFound: 1,
        actionable: 1,
        skippedCooldown: 0,
        skippedActionAge: 0,
        skippedAlreadyHeld: 0,
        skippedAutomergeGreen: 0,
        osvCount: 0,
        unrecognizedBodies: 1,
      },
      repos: [{ repo: "acme/app", defaultBranchRed: false, prs: [pr] }],
      queue: [],
    } as unknown as Parameters<typeof writeDiscoveryResult>[1]);

    const res = generateReport({ runDir, now: new Date("2026-12-02T10:05:00Z") });
    const md = readFileSync(res.mdPath, "utf8");
    assert.match(md, /### Discovery Warnings\n- Renovate PR body format not recognized on 1 PR \(acme\/app#7\) written by Renovate 46\.0\.0/);
    const warnings = readEmbeddedReportData(readFileSync(res.htmlPath, "utf8"))!.detail.view.warnings;
    assert.match(warnings[0], /^Renovate PR body format not recognized on 1 PR \(acme\/app#7\)/);
  });

  test("planning outside plan-only stays In Progress", () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
      now: new Date("2026-12-02T10:00:00Z"),
    });
    upsertPrState(runDir, "acme/app", 21, { phase: "planning", track: "fast-path" });

    const res = generateReport({ runDir, now: new Date("2026-12-02T10:05:00Z") });
    assert.equal(res.counts.planned, 0);
    assert.equal(res.counts.inProgress, 1);
    assert.doesNotMatch(readFileSync(res.mdPath, "utf8"), /## Planned/);
  });

  test("verifierConcerns lists blocking before warnings, cuts long text, and counts the rest", () => {
    const base = { verdict: "APPROVE" as const, headSha: "a".repeat(40), harness: "claude", verifierFile: "v.md", reviewedAt: "x" };
    const lines = verifierConcerns({
      verifier: {
        ...base,
        findings: [
          { severity: "warning", message: "w1" },
          { severity: "note", message: "n1" },
          { severity: "blocking", file: "a.ts", line: 3, message: "b".repeat(400) },
          { severity: "warning", message: "w2" },
        ],
      },
    });
    assert.equal(lines.length, 3);
    assert.match(lines[0], /^blocking: a\.ts:3 — b+…$/);
    assert.ok(lines[0].length < 280);
    assert.equal(lines[1], "warning: w1");
    assert.equal(lines[2], "+1 more in verifier.md");
    assert.deepEqual(verifierConcerns({ verifier: null }), []);
  });
});

describe("run 10c report fixes", () => {
  test("human-merge reason, red base during the run, missing proof and leftover processes", async () => {
    const stateRoot = mkTemp();
    const cacheRoot = mkTemp();
    const { runDir, meta } = initRun({ stateRoot, mode: "autonomous", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    const runId = meta.runId;
    upsertPrState(runDir, "acme/app", 1, {
      phase: "ready-for-human-merge",
      title: "chore(deps): node 26",
      url: "https://github.com/acme/app/pull/1",
      refactorSummary: "Fast-path",
      humanMergeReason: "The `main` rules require a code-owner review.",
      message: "Verified & CI-green; a human merges it. The `main` rules require a code-owner review.",
    });
    const prDir = prDirPath(runDir, "acme/app", 2);
    mkdirSync(join(prDir, "proof"), { recursive: true });
    writeFileSync(join(prDir, "proof", "kept.txt"), "ok\n");
    upsertPrState(runDir, "acme/app", 2, {
      phase: "migrated-merged",
      title: "fix(deps): three",
      url: "https://github.com/acme/app/pull/2",
      edited: true,
      proofFiles: [join(prDir, "proof", "kept.txt"), join(prDir, "proof", "replaced.png"), "proof/gone.txt"],
      baseRedSeen: { baseRef: "main", sha: "fd80428d66126d23223056bc83aa28805280097b", checks: ["typecheck"], at: "x" },
    });

    // The sweep records what it stopped and removes the empty run folder.
    const runRoot = join(cacheRoot, "worktrees", runId);
    mkdirSync(runRoot, { recursive: true });
    const seenRoots: string[][] = [];
    await sweepRunWorktrees(runDir, {
      cacheRoot,
      stop: async (roots) => {
        seenRoots.push(roots);
        return { stopped: [{ pid: 42, ppid: 1, args: "node vite --port 5174", cwd: join(runRoot, "acme__app__2") }], survived: [] };
      },
    });
    assert.deepEqual(seenRoots, [[runRoot]]);
    assert.equal(existsSync(runRoot), false);
    assert.equal(readRunMeta(runDir)?.leftovers?.stopped[0].pid, 42);

    const { mdPath } = generateReport({ runDir, finalize: true });
    const md = readFileSync(mdPath, "utf8");
    assert.match(md, /\| PR \| Title \| Why a human merges \| Summary \|/);
    assert.match(md, /acme\/app#1\]\([^)]*\) \| chore\(deps\): node 26 \| The `main` rules require a code-owner review\. \| Fast-path \|/);
    assert.match(md, /### Target Branch Red During the Run\n- acme\/app: `main` was red at `fd80428` when #2 was checked for merge \(`typecheck` failing there\)\./);
    assert.match(md, /\[kept\.txt\]\(prs\/[^)]+\/proof\/kept\.txt\), replaced\.png \(missing\), gone\.txt \(missing\)/);
    assert.match(md, /### Processes Left Running\n- Stopped `node vite --port 5174` \(pid 42\) in `acme__app__2`/);
    const data = readEmbeddedReportData(readFileSync(join(runDir, "report.html"), "utf8")) as StaticRunData;
    assert.ok(data.detail.view.warnings.some((w) => /was red at `fd80428`/.test(w)));
    assert.ok(data.detail.view.warnings.some((w) => /Stopped `node vite/.test(w)));
    // Gone proof files are neither linked nor embedded in report.html.
    const pr2 = data.detail.prs.find((p) => p.state.prNumber === 2);
    assert.deepEqual(pr2?.proofs.map((p) => p.file), ["kept.txt"]);
  });

  test("finalize marks the run finished and releases leases even if discovery.json is corrupt", () => {
    const stateRoot = mkTemp();
    const { runDir, meta } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
    });
    const claimed = claimRepoLease({
      stateRoot,
      repo: "acme/app",
      runId: meta.runId,
      mode: "autonomous",
    });
    assert.equal(claimed.ok, true);

    // Corrupt discovery.json so report reading throws.
    writeFileSync(join(runDir, "discovery.json"), "{truncated", "utf8");
    assert.throws(() => generateReport({ runDir, finalize: true }));

    // Finalization ran before reading report inputs: finishedAt is set and the
    // repo lease is released so a subsequent run is not blocked as repo-busy.
    assert.ok(readRunMeta(runDir)?.finishedAt);
    const nextClaim = claimRepoLease({
      stateRoot,
      repo: "acme/app",
      runId: "20261205-235959-ffffff",
      mode: "autonomous",
    });
    assert.equal(nextClaim.ok, true);
  });
});

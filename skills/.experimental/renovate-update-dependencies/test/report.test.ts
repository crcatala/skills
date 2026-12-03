import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { generateReport, verifierConcerns } from "../scripts/commands/report.ts";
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
    assert.match(html, /<div class="verifier-concern">⚠ warning: vitest\.config\.ts:4-9 — poolOptions moved/);
    // Inline PNG data URI embedded
    assert.match(html, /data:image\/png;base64,/);
    // XSS neutralized
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;alert/);
    assert.doesNotMatch(html, /javascript:alert/);
    // Self-contained: no external stylesheet/script links
    assert.doesNotMatch(html, /https?:\/\/cdn\./i);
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
    assert.match(html, /Dry-Run Verified \(Would Merge\)/);
    assert.match(html, /In Progress \/ Unfinished PRs/);
    assert.doesNotMatch(html, /href="javascript:/i);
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

    const html = readFileSync(res.htmlPath, "utf8");
    assert.match(html, /Planned \(Plan-Only Verdicts\)/);
    assert.match(html, /<span class="lbl">Planned<\/span>/);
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
    assert.match(readFileSync(res.htmlPath, "utf8"), /<h3>Discovery Warnings<\/h3>/);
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

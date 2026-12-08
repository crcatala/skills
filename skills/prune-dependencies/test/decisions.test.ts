import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { generateReport, readEmbeddedReportData } from "../scripts/commands/report.ts";
import {
  buildDecideView,
  buildRunDecisions,
  DECISION_TIERS,
  decisionTier,
  firstSentence,
  shortlistLabel,
} from "../scripts/lib/decisions.ts";
import { buildRunDetail } from "../scripts/lib/monitor/data.ts";
import { ALL_VERDICTS, buildFleetShortlist, computePruneScoreboardCounts } from "../scripts/lib/run-view.ts";
import { candidateDirPath, upsertCandidateState, upsertRepoState } from "../scripts/lib/state.ts";
import {
  isLedgerSlug,
  VALID_CANDIDATE_PHASES,
  type AuditCandidateSummary,
  type CandidateStateRecord,
  type RepoStateRecord,
  type RunMeta,
} from "../scripts/lib/types.ts";

function item(packageName: string, extra: Partial<AuditCandidateSummary> = {}): AuditCandidateSummary {
  return {
    slug: packageName.replace(/[^a-z0-9.-]+/gi, "-").toLowerCase(),
    packageName,
    ecosystem: "npm",
    role: "runtime",
    verdict: "swap",
    payoff: "medium",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: `Reason for ${packageName}.`,
    ...extra,
  };
}

function writeRun(
  root: string,
  runId: string,
  meta: Partial<RunMeta>,
  repos: Record<string, Partial<RepoStateRecord>>,
): string {
  const runDir = join(root, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "run.json"),
    JSON.stringify({ runId, mode: "audit-only", startedAt: "2026-11-01T00:00:00Z", repos: Object.keys(repos), ...meta }),
  );
  for (const [repo, patch] of Object.entries(repos)) {
    upsertRepoState(runDir, repo, { phase: "audited", ...patch });
  }
  return runDir;
}

describe("decision view: tiers, labels and grouping", () => {
  test("tiers put payoff against effort, risk and confidence", () => {
    const r = (payoff: string, effort: string, risk: string, confidence: string) =>
      decisionTier({ payoff, effort, risk, confidence } as never);
    assert.equal(r("high", "low", "low", "medium"), "quick-win");
    assert.equal(r("medium", "low", "medium", "high"), "quick-win");
    assert.equal(r("high", "low", "medium", "medium"), "worth-a-look");
    assert.equal(r("low", "low", "low", "high"), "worth-a-look");
    assert.equal(r("high", "medium", "low", "high"), "worth-a-look");
    assert.equal(r("high", "low", "high", "high"), "risky");
    assert.equal(r("high", "low", "low", "low"), "risky");
  });

  test("group candidates get a short label; reasons shorten to their first sentence", () => {
    assert.equal(shortlistLabel("keytar", "keytar"), "keytar");
    assert.equal(
      shortlistLabel("commander, axios, @lasuillard/raindrop-client, cli-table3, ora, picocolors", "bundled-runtime-deps-to-dev"),
      "bundled runtime deps to dev (6 packages)",
    );
    assert.equal(shortlistLabel("dev extra (pytest, ruff, mypy)", "dev-extra"), "dev extra (3 packages)");
    assert.equal(shortlistLabel("a, b", "x".repeat(60)), "a (2 packages)");

    assert.equal(
      firstSentence("Only src/cli/spinner.ts uses it; e.g. a spinner. yocto-spinner covers it. More."),
      "Only src/cli/spinner.ts uses it; e.g. a spinner.",
    );
    assert.equal(firstSentence("No full stop here"), "No full stop here");
    assert.equal(firstSentence("Only used in src/a. Drop it."), "Only used in src/a.");
    assert.equal(firstSentence("Written by J. Smith in 2019. Unmaintained."), "Written by J. Smith in 2019.");
    assert.equal(firstSentence("Covers i.e. both cases. Next."), "Covers i.e. both cases.");
    const long = firstSentence(`${"word ".repeat(80)}end.`, 50);
    assert.ok(long.length <= 50 && long.endsWith("…"), long);
  });

  test("one decision per package and verdict across repos, open items only", () => {
    const repoStates = [
      { repo: "acme/a", phase: "audited", shortlist: [item("keytar", { risk: "medium", confidence: "medium", exclusivePackages: 34, runtimeClosureDelta: -35, summary: "Swap to @napi-rs/keyring" }), item("ora", { runtimeClosureDelta: -15 })] },
      { repo: "acme/b", phase: "audited", shortlist: [item("keytar", { exclusivePackages: 34, runtimeClosureDelta: -35 }), item("ora")] },
      { repo: "acme/c", phase: "audited", shortlist: [item("left-pad", { verdict: "remove", risk: "high" }), item("zod", { verdict: "keep" })] },
    ] as RepoStateRecord[];
    const cands = [
      { repo: "acme/c", slug: "left-pad", phase: "draft-pr-opened" },
    ] as CandidateStateRecord[];
    const { shortlist } = buildFleetShortlist(repoStates, cands);
    const view = buildDecideView({ runId: "run-1", finishedAt: "x" } as RunMeta, shortlist, null);

    assert.equal(view.open, 4);
    assert.equal(view.picked, 1);
    assert.equal(view.resumeRunId, "run-1");
    const groups = view.tiers.flatMap((t) => t.groups.map((g) => ({ ...g, tier: t.id })));
    assert.deepEqual(groups.map((g) => g.label).sort(), ["keytar", "ora"]);

    const keytar = groups.find((g) => g.label === "keytar")!;
    assert.deepEqual(keytar.repos, ["acme/a", "acme/b"]);
    assert.equal(keytar.numbers.length, 2);
    // The hardest repo sets the group's risk, so it is not a quick win.
    assert.equal(keytar.risk, "medium");
    assert.equal(keytar.confidence, "medium");
    assert.equal(keytar.tier, "worth-a-look");
    assert.equal(keytar.exclusivePackages, 68);
    assert.equal(keytar.runtimeClosureDelta, -70);
    assert.equal(keytar.summary, "Swap to @napi-rs/keyring");

    const ora = groups.find((g) => g.label === "ora")!;
    assert.equal(ora.tier, "quick-win");
    // acme/b has no runtime delta, so a sum would understate the total.
    assert.equal(ora.runtimeClosureDelta, undefined);
    assert.equal(ora.summary, "Reason for ora.");

    // A from-audit run resumes from the audit it reused; nothing open means no command.
    const fromAudit = buildDecideView({ runId: "run-2", fromAuditRunId: "run-1" } as RunMeta, shortlist, null);
    assert.equal(fromAudit.resumeRunId, "run-1");
    const allPicked = buildDecideView({ runId: "run-1" } as RunMeta, shortlist.map((s) => ({ ...s, candidatePhase: "working" as const })), null);
    assert.equal(allPicked.resumeRunId, null);
    assert.equal(allPicked.open, 0);
  });
});

describe("comparison with the previous audit", () => {
  test("tags new and still-open items and explains what was resolved", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-decisions-"));
    try {
      const runs = join(tmp, "runs");
      writeRun(runs, "20261101-090000-aaaaaa", {}, {
        "acme/a": { shortlist: [item("keytar"), item("ora", { verdict: "inline" }), item("tsx", { verdict: "remove" }), item("chalk"), item("moment")] },
        "acme/gone": { shortlist: [item("lodash")] },
      });
      // Newer, but it reused an audit rather than auditing, so it is not "the last audit".
      writeRun(runs, "20261115-090000-bbbbbb", { fromAuditRunId: "20261101-090000-aaaaaa", mode: "dry-run" }, {
        "acme/a": { shortlist: [item("keytar")] },
      });
      const current = writeRun(runs, "20261201-090000-cccccc", {}, {
        "acme/a": {
          shortlist: [item("keytar"), item("ora"), item("new-dep")],
          previouslyDecided: [{ packageName: "tsx", verdict: "remove", decidedAt: "2026-11-10", note: "Open draft PR #62" }],
          keptDeps: [{ packageName: "chalk", verdict: "keep", reason: "Used in 30 files" }],
        },
        "acme/fresh": { shortlist: [item("debug")] },
      });

      const detail = buildRunDetail(current);
      const c = detail.decide.comparison!;
      assert.ok(c, "expected a comparison");
      assert.deepEqual(c.previousAudits.map((a) => [a.runId, a.repos]), [["20261101-090000-aaaaaa", ["acme/a"]]]);
      assert.deepEqual(c.comparedRepos, ["acme/a"]);
      assert.deepEqual(c.firstAuditRepos, ["acme/fresh"]);
      assert.equal(c.newCount, 1);
      assert.equal(c.stillOpenCount, 2);
      assert.deepEqual(
        c.resolved.map((r) => [r.packageName, r.outcome]),
        [
          ["chalk", "Now kept: Used in 30 files"],
          ["moment", "Not in this audit's shortlist: removed, no longer a candidate, or not reached"],
          ["tsx", "Decided: remove (2026-11-10). Open draft PR #62"],
        ],
      );
      const groups = detail.decide.tiers.flatMap((t) => t.groups);
      const by = (label: string) => groups.find((g) => g.label === label)!;
      const hist = (label: string) => by(label).history[0];
      assert.equal(hist("keytar").change, "still-open");
      assert.equal(hist("ora").change, "still-open");
      assert.equal(hist("ora").previousVerdict, "inline");
      assert.equal(hist("new-dep").change, "new");
      assert.deepEqual(by("debug").history, []);

      // A --from-audit run compares the audit it reused with the one before it.
      const resumed = writeRun(runs, "20261202-090000-dddddd", { fromAuditRunId: "20261201-090000-cccccc", mode: "dry-run" }, {
        "acme/a": { shortlist: [item("keytar")] },
      });
      assert.equal(buildRunDetail(resumed).decide.comparison?.previousAudits[0].runId, "20261101-090000-aaaaaa");

      // The first audit has nothing to compare with.
      const first = join(runs, "20261101-090000-aaaaaa");
      assert.equal(buildRunDecisions(first, null, [], []).comparison, null);

      const report = generateReport({ runDir: current });
      const md = readFileSync(report.mdPath, "utf8");
      assert.match(md, /## Since the last audit\n\nCompared with `20261101-090000-aaaaaa` \(2026-11-01\) for 1 repo: \*\*1 new\*\*, \*\*2 still open\*\*, \*\*3 resolved\*\*\. First audit for acme\/fresh\./);
      assert.match(md, /`ora`\*\* · swap · acme\/a · _still open \(was inline\)_ {2}\n/);
      assert.match(md, /- \*\*acme\/a\*\* — `tsx` \(remove\): Decided: remove/);
      const embedded = readEmbeddedReportData(readFileSync(report.htmlPath, "utf8"))!;
      assert.equal(embedded.detail.decide.comparison?.newCount, 1);
      assert.ok(embedded.detail.decide.metricHelp.runtime.startsWith("Runtime Δ"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("carry-overs: ledger PR and used-surface location", () => {
  test("the ledger PR is not counted as a dependency draft PR", () => {
    assert.ok(isLedgerSlug("ledger-2026-12-08"));
    assert.ok(isLedgerSlug("ledger-20261208"));
    assert.ok(!isLedgerSlug("ledger-utils"));
    const counts = computePruneScoreboardCounts(null, null, [], [
      { repo: "acme/a", slug: "ora", phase: "draft-pr-opened" },
      { repo: "acme/a", slug: "ledger-2026-12-08", phase: "draft-pr-opened" },
    ] as CandidateStateRecord[]);
    assert.equal(counts.draftPrsOpened, 1);
    assert.equal(counts.ledgerPrsOpened, 1);
    assert.equal(counts.phaseBTotal, 1);
  });

  test("used-surface.md is read from proof/, and still from the candidate dir in older runs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-used-surface-"));
    try {
      const runDir = writeRun(join(tmp, "runs"), "20261201-090000-eeeeee", { mode: "dry-run" }, {
        "acme/a": { shortlist: [item("ora"), item("chalk")] },
      });
      upsertCandidateState(runDir, "acme/a", "ora", { phase: "working", packageName: "ora" });
      upsertCandidateState(runDir, "acme/a", "chalk", { phase: "working", packageName: "chalk" });
      const oraDir = candidateDirPath(runDir, "acme/a", "ora");
      mkdirSync(join(oraDir, "proof"), { recursive: true });
      writeFileSync(join(oraDir, "proof", "used-surface.md"), "# ora surface\n");
      writeFileSync(join(candidateDirPath(runDir, "acme/a", "chalk"), "used-surface.md"), "# chalk surface\n");

      const detail = buildRunDetail(runDir);
      for (const slug of ["ora", "chalk"]) {
        assert.equal(detail.candidates.find((c) => c.state.slug === slug)?.artifacts.usedSurface, true, slug);
      }
      const embedded = readEmbeddedReportData(readFileSync(generateReport({ runDir }).htmlPath, "utf8"))!;
      const surface = (slug: string) => embedded.detail.candidates.find((c) => c.state.slug === slug)?.embedded.usedSurface;
      assert.equal(surface("ora"), "# ora surface\n");
      assert.equal(surface("chalk"), "# chalk surface\n");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("glossary in the web UI and report.html", () => {
  test("every verdict, tier, status, mode and rating has a plain-language entry", () => {
    const html = readFileSync(new URL("../scripts/assets/dashboard.html", import.meta.url), "utf8");
    const start = html.indexOf("const GLOSSARY = [");
    const end = html.indexOf("const GLOSS_INDEX");
    assert.ok(start > 0 && end > start, "glossary block markers moved");
    const glossary = new Function(`${html.slice(start, end)}; return GLOSSARY;`)() as Array<{
      id: string;
      terms: Array<{ key: string; text: string }>;
    }>;
    const keys = (id: string) => new Set(glossary.find((g) => g.id === id)?.terms.map((t) => t.key));
    for (const g of glossary) for (const t of g.terms) assert.ok(t.text.length > 10, `${g.id}:${t.key} needs a description`);

    const expect = (id: string, wanted: Iterable<string>) => {
      const have = keys(id);
      for (const k of wanted) assert.ok(have.has(k), `glossary group "${id}" is missing "${k}"`);
    };
    expect("verdict", ALL_VERDICTS);
    expect("tier", DECISION_TIERS.map((t) => t.id));
    expect("status", [...VALID_CANDIDATE_PHASES, "unfinished", "ledger"]);
    expect("audit", ["audited", "repo-busy", "skipped", "failed", "unfinished"]);
    expect("mode", ["audit-only", "dry-run", "draft-pr"]);
    expect("rating", ["payoff", "effort", "risk", "confidence"]);
    expect("metric", ["excl", "runtime"]);
    expect("change", ["new", "still-open", "reconsidered", "same-commit", "resolved"]);
    expect("step", ["audit", "pick", "execute", "report"]);

    // Every literal data-term the page sets points at a real entry.
    for (const m of html.matchAll(/[tT]erm\("([a-z]+)", "([a-z-]+)"/g)) {
      assert.ok(keys(m[1]).has(m[2]), `data-term ${m[1]}:${m[2]} has no glossary entry`);
    }
  });
});

describe("review follow-ups", () => {
  test("each repo is compared with its own latest audit, and workspace is part of an item's identity", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-per-repo-"));
    try {
      const runs = join(tmp, "runs");
      writeRun(runs, "20261101-090000-aaaaaa", {}, {
        "acme/a": { shortlist: [item("old-a")] },
        "acme/b": { shortlist: [item("left-pad"), item("old-b")] },
      });
      // A later single-repo audit must not hide acme/b's history.
      writeRun(runs, "20261110-090000-bbbbbb", {}, {
        "acme/a": { shortlist: [item("chalk", { workspace: "packages/web" }), item("zod", { workspace: "packages/web" }), item("zod", { slug: "zod-api", workspace: "packages/api" })] },
      });
      const current = writeRun(runs, "20261201-090000-cccccc", {}, {
        "acme/a": { shortlist: [item("chalk", { workspace: "packages/cli" }), item("zod", { workspace: "packages/web" }), item("zod", { slug: "zod-api", workspace: "packages/api" })] },
        "acme/b": { shortlist: [item("left-pad")] },
      });
      const c = buildRunDetail(current).decide.comparison!;
      assert.deepEqual(c.previousAudits.map((a) => [a.runId, a.repos]), [
        ["20261110-090000-bbbbbb", ["acme/a"]],
        ["20261101-090000-aaaaaa", ["acme/b"]],
      ]);
      assert.deepEqual(c.firstAuditRepos, []);
      assert.deepEqual(c.resolved.map((r) => `${r.repo}:${r.packageName}`), ["acme/a:chalk", "acme/b:old-b"]);
      // chalk moved workspace (new); both zod entries are still open; left-pad is still open.
      assert.equal(c.newCount, 1);
      assert.equal(c.stillOpenCount, 3);
      const md = readFileSync(generateReport({ runDir: current }).mdPath, "utf8");
      assert.match(md, /Compared each repo with its previous audit \(`20261110-090000-bbbbbb` \(2026-11-01\) for acme\/a; `20261101-090000-aaaaaa` \(2026-11-01\) for acme\/b\)/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("only items from finished audits are numbered and offered in Decide", () => {
    const repoStates = [
      { repo: "acme/done", phase: "audited", shortlist: [item("chalk"), item("ora", { payoff: "low" })] },
      { repo: "acme/stuck", phase: "researching", shortlist: [item("keytar", { payoff: "high" })] },
    ] as RepoStateRecord[];
    const { shortlist } = buildFleetShortlist(repoStates, []);
    assert.deepEqual(shortlist.map((s) => [s.packageName, s.number]), [["keytar", undefined], ["chalk", 1], ["ora", 2]]);
    const view = buildDecideView({ runId: "r", finishedAt: "x" } as RunMeta, shortlist, null);
    const groups = view.tiers.flatMap((t) => t.groups);
    assert.deepEqual(groups.map((g) => [g.label, g.numbers]).sort(), [["chalk", [1]], ["ora", [2]]]);
    assert.equal(view.open, 2);
    // A --from-audit run loads only the finished repo, and numbers it the same way.
    const resumed = buildFleetShortlist([repoStates[0]], []).shortlist;
    assert.deepEqual(resumed.map((s) => [s.packageName, s.number]), [["chalk", 1], ["ora", 2]]);
  });

  test("the dashboard's candidate label matches the report's", () => {
    const html = readFileSync(new URL("../scripts/assets/dashboard.html", import.meta.url), "utf8");
    const start = html.indexOf("// ── Domain: steps, outcomes, per-item timelines");
    const end = html.indexOf("// ── View & theme menu");
    const candLabel = new Function(`${html.slice(start, end)}; return candLabel;`)() as (s: { packageName?: string; slug?: string }) => string;
    const cases: Array<[string, string]> = [
      ["keytar", "keytar"],
      ["commander, axios, ora", "bundled-runtime-deps-to-dev"],
      ["dev extra (pytest, ruff, mypy)", "dev-extra"],
      ["a, b", "x".repeat(60)],
      ["@scope/pkg", "at-scope-pkg"],
    ];
    for (const [packageName, slug] of cases) {
      assert.equal(candLabel({ packageName, slug }), shortlistLabel(packageName, slug), packageName);
    }
    assert.equal(candLabel({ slug: "ledger-2026-12-08" }), "Decision ledger");
  });
});

describe("audit consistency: kept last time, same commit, change reasons, interactions", () => {
  test("flags reconsidered items and same-commit repos, and shows why verdicts changed", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-consistency-"));
    try {
      const runs = join(tmp, "runs");
      writeRun(runs, "20261101-090000-aaaaaa", {}, {
        "acme/a": {
          auditHeadSha: "1111111",
          shortlist: [item("ora")],
          keptDeps: [{ packageName: "kleur", verdict: "keep", reason: "0 deps" }],
        },
        "acme/b": { auditHeadSha: "2222222", shortlist: [] },
      });
      const current = writeRun(runs, "20261201-090000-cccccc", {}, {
        "acme/a": {
          auditHeadSha: "1111111",
          shortlist: [
            item("ora", { verdict: "inline", changeReason: "Only two call sites remain after src/ui was deleted" }),
            item("kleur", { verdict: "replace-native", interactions: [{ with: "ora", note: "Moot for users if ora is bundled" }] }),
          ],
        },
        "acme/b": { auditHeadSha: "3333333", shortlist: [item("debug")] },
      });
      const detail = buildRunDetail(current);
      const c = detail.decide.comparison!;
      assert.deepEqual(c.sameCommitRepos, ["acme/a"]);
      assert.equal(c.reconsideredCount, 1);
      assert.equal(c.newCount, 1);
      assert.equal(c.stillOpenCount, 1);

      const groups = detail.decide.tiers.flatMap((t) => t.groups);
      const by = (label: string) => groups.find((g) => g.label === label)!;
      const kleur = by("kleur");
      assert.deepEqual(kleur.history, [{ repo: "acme/a", change: "reconsidered", keptReason: "0 deps", sameCommit: true, unexplained: true }]);
      const oraNumber = detail.shortlist.find((x) => x.packageName === "ora")!.number;
      assert.deepEqual(kleur.interactions, [{ repo: "acme/a", label: "ora", number: oraNumber, note: "Moot for users if ora is bundled" }]);
      const ora = by("ora");
      assert.deepEqual(ora.history, [{
        repo: "acme/a", change: "still-open", previousVerdict: "swap", sameCommit: true,
        changeReason: "Only two call sites remain after src/ui was deleted",
      }]);
      // acme/b moved on to a new commit: a new item there is not a change of judgment.
      assert.deepEqual(by("debug").history, [{ repo: "acme/b", change: "new" }]);

      const md = readFileSync(generateReport({ runDir: current }).mdPath, "utf8");
      assert.match(md, /`kleur`\*\* · replace-native · acme\/a .*_kept last time, same commit as last time_/);
      assert.match(md, /  Kept last time: 0 deps {2}\n  No reason given for the change, although the repo is at the same commit\. {2}\n/);
      assert.match(md, new RegExp(`  Interacts with #${oraNumber} ora: Moot for users if ora is bundled {2}\\n`));
      assert.match(md, /_still open \(was swap; same commit as last time\)_/);
      assert.match(md, /  What changed: Only two call sites remain after src\/ui was deleted {2}\n/);
      assert.match(md, /\*\*1 new\*\*, \*\*1 kept last time\*\*, \*\*1 still open\*\*/);
      assert.match(md, /Same commit as last time: acme\/a\./);

      // The auditor gets the same history from the CLI.
      const cli = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));
      const out = JSON.parse(execFileSync(process.execPath, [cli, "previous-audit", "--run-dir", current, "--repo", "acme/a"], { encoding: "utf8" }));
      assert.equal(out.found, true);
      assert.equal(out.runId, "20261101-090000-aaaaaa");
      assert.equal(out.sameCommit, true);
      assert.deepEqual(out.shortlist.map((x: { packageName: string }) => x.packageName), ["ora"]);
      assert.deepEqual(out.keptDeps.map((x: { packageName: string }) => x.packageName), ["kleur"]);
      const none = JSON.parse(execFileSync(process.execPath, [cli, "previous-audit", "--run-dir", current, "--repo", "acme/new"], { encoding: "utf8" }));
      assert.equal(none.found, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("review follow-ups on audit consistency", () => {
  test("a card keeps each repo's history apart, and kept entries match by any listed package", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-mixed-history-"));
    try {
      const runs = join(tmp, "runs");
      writeRun(runs, "20261101-090000-aaaaaa", {}, {
        "acme/a": { auditHeadSha: "aaa", shortlist: [item("kleur", { verdict: "replace-native" }), item("twine")] },
        // Kept as part of a grouped entry, and as a keep verdict on the shortlist.
        "acme/b": { auditHeadSha: "bbb", shortlist: [item("chalk", { verdict: "keep" })], keptDeps: [{ packageName: "colors (kleur, picocolors)", verdict: "keep", reason: "0 deps" }] },
      });
      const current = writeRun(runs, "20261201-090000-cccccc", {}, {
        "acme/a": {
          auditHeadSha: "aaa",
          shortlist: [item("kleur", { verdict: "replace-native" })],
          keptDeps: [{ packageName: "twine", verdict: "keep", reason: "needed for twine check" }],
        },
        "acme/b": { auditHeadSha: "bbb", shortlist: [item("kleur", { verdict: "replace-native", changeReason: "Node 22 floor makes styleText available" }), item("chalk", { verdict: "replace-native" })] },
      });
      const detail = buildRunDetail(current);
      const groups = detail.decide.tiers.flatMap((t) => t.groups);
      const kleur = groups.find((g) => g.label === "kleur")!;
      assert.deepEqual(kleur.history, [
        { repo: "acme/a", change: "still-open" },
        { repo: "acme/b", change: "reconsidered", keptReason: "0 deps", sameCommit: true, changeReason: "Node 22 floor makes styleText available" },
      ]);
      const chalk = groups.find((g) => g.label === "chalk")!;
      assert.deepEqual(chalk.history, [{ repo: "acme/b", change: "reconsidered", keptReason: "Reason for chalk.", sameCommit: true, unexplained: true }]);

      // Flagged last time, kept now at the same commit: say so, and say there was no reason.
      const c = detail.decide.comparison!;
      const twine = c.resolved.find((r) => r.packageName === "twine")!;
      assert.equal(twine.kind, "kept");
      assert.equal(twine.sameCommit, true);

      const md = readFileSync(generateReport({ runDir: current }).mdPath, "utf8");
      assert.match(md, /  acme\/a: still open {2}\n  acme\/b: kept last time, same commit as last time\. Kept last time: 0 deps\. What changed: Node 22 floor makes styleText available {2}\n/);
      assert.match(md, /`twine` \(swap\): Now kept: needed for twine check _\(same commit as last time; no reason given\)_/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("interactions prefer an exact slug and keep distinct numbers; unknown targets show as written", () => {
    const repoStates = [{
      repo: "acme/a",
      phase: "audited",
      shortlist: [
        item("ora", { slug: "ora", interactions: [{ with: "colors", note: "Shares output code" }, { with: "missing-thing", note: "Unknown target" }] }),
        // Its package name is "colors", but another item's slug is exactly "colors".
        item("colors", { slug: "colors-pkg" }),
        item("kleur", { slug: "colors" }),
      ],
    }] as RepoStateRecord[];
    const { shortlist } = buildFleetShortlist(repoStates, []);
    const view = buildDecideView({ runId: "r", finishedAt: "x" } as RunMeta, shortlist, null);
    const ora = view.tiers.flatMap((t) => t.groups).find((g) => g.label === "ora")!;
    const kleurNumber = shortlist.find((x) => x.slug === "colors")!.number;
    assert.deepEqual(ora.interactions, [
      { repo: "acme/a", label: "kleur", number: kleurNumber, note: "Shares output code" },
      { repo: "acme/a", label: "missing-thing", note: "Unknown target" },
    ]);
  });

  test("previous-audit says when the commit is unknown", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-null-sha-"));
    try {
      const runs = join(tmp, "runs");
      writeRun(runs, "20261101-090000-aaaaaa", {}, { "acme/a": { shortlist: [item("ora")] } });
      const current = writeRun(runs, "20261201-090000-cccccc", {}, { "acme/a": { shortlist: [] } });
      const cli = fileURLToPath(new URL("../scripts/cli.ts", import.meta.url));
      const out = JSON.parse(execFileSync(process.execPath, [cli, "previous-audit", "--run-dir", current, "--repo", "acme/a"], { encoding: "utf8" }));
      assert.equal(out.sameCommit, null);
      assert.match(out.note, /Commit unknown/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

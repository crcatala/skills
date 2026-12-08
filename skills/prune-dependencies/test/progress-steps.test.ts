import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildRunDetail, readEventsTolerant } from "../scripts/lib/monitor/data.ts";
import { renderTuiFrame } from "../scripts/lib/monitor/tui.ts";
import { listCandidateStates, readCandidateState, readRepoState } from "../scripts/lib/state.ts";
import { VALID_CANDIDATE_PHASES, VALID_REPO_PHASES } from "../scripts/lib/types.ts";

const CLI_PATH = new URL("../scripts/cli.ts", import.meta.url).pathname;

function runCli(args: string[]): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { stdout: `${e.stdout ?? ""}${e.stderr ?? ""}`, status: e.status ?? 1 };
  }
}

const item = (packageName: string) => ({
  packageName,
  ecosystem: "npm",
  verdict: "remove",
  payoff: "medium",
  effort: "low",
  risk: "low",
  confidence: "high",
  reason: `${packageName} is unused`,
});

describe("prune-dependencies step tracking for the live monitor", () => {
  test("audit steps record research progress, partial shortlists, and drop stale stubs on `audited`", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-steps-"));
    try {
      const stateRoot = join(tmp, "state");
      const init = runCli(["init-run", "--audit-only", "--repos", "acme/demo,acme/other", "--state-root", stateRoot]);
      assert.equal(init.status, 0);
      const { runDir, runId } = JSON.parse(init.stdout) as { runDir: string; runId: string };
      const emitRepo = (...extra: string[]) =>
        runCli(["emit", "--run-dir", runDir, "--repo", "acme/demo", ...extra]);

      assert.equal(emitRepo("--repo-phase", "inventorying").status, 0);
      assert.equal(emitRepo("--repo-phase", "triaging").status, 0);
      assert.equal(emitRepo("--repo-phase", "scanning").status, 0);

      // A partial shortlist shows up while research is still running.
      const partial = join(tmp, "partial.json");
      writeFileSync(partial, JSON.stringify({ shortlist: [item("left-pad"), item("is-odd")] }));
      const mid = emitRepo("--repo-phase", "researching", "--progress", "2/3", "--audit-json", partial);
      assert.equal(mid.status, 0);
      const midState = readRepoState(runDir, "acme/demo");
      assert.equal(midState?.phase, "researching");
      assert.deepEqual(midState?.researchProgress, { done: 2, total: 3 });
      assert.equal(readCandidateState(runDir, "acme/demo", "is-odd")?.phase, "shortlisted");

      // The TUI shows where the audit is.
      const frame = renderTuiFrame(buildRunDetail(runDir), { ansi: false, columns: 120 });
      assert.match(frame, /Auditing/);
      assert.match(frame, /acme\/demo\s+research 2\/3 · 2 shortlisted so far/);

      for (const bad of ["3", "4/3", "a/b"]) {
        const res = emitRepo("--repo-phase", "researching", "--progress", bad);
        assert.notEqual(res.status, 0, `--progress ${bad} should be rejected`);
      }

      // Research dropped is-odd: its untouched stub goes when the final shortlist lands.
      // Research also revised left-pad: the still-shortlisted stub takes the final entry.
      const final = join(tmp, "final.json");
      writeFileSync(final, JSON.stringify({ shortlist: [{ ...item("left-pad"), verdict: "inline", reason: "two call sites", summary: "Inline the two call sites", changeReason: "A third call site was removed", interactions: [{ with: "is-odd", note: "Shares a helper" }, { with: "", note: "dropped" }] }] }));
      assert.equal(emitRepo("--repo-phase", "audited", "--audit-json", final).status, 0);
      assert.deepEqual(
        listCandidateStates(runDir).map((c) => c.slug),
        ["left-pad"],
      );
      const leftPad = readCandidateState(runDir, "acme/demo", "left-pad");
      assert.equal(leftPad?.verdict, "inline");
      assert.equal(leftPad?.reason, "two call sites");
      // The optional one-line summary survives emit's normalization.
      const kept = readRepoState(runDir, "acme/demo")?.shortlist?.[0];
      assert.equal(kept?.summary, "Inline the two call sites");
      assert.equal(kept?.changeReason, "A third call site was removed");
      assert.deepEqual(kept?.interactions, [{ with: "is-odd", note: "Shares a helper" }]);

      // A late step emit cannot reopen the finished audit.
      const late = emitRepo("--repo-phase", "scanning");
      assert.notEqual(late.status, 0);
      assert.match(late.stdout, /already audited/);
      assert.equal(readRepoState(runDir, "acme/demo")?.phase, "audited");

      const phases = readEventsTolerant(runDir)
        .filter((e) => e.type === "repo-phase")
        .map((e) => e.phase);
      assert.deepEqual(phases, ["inventorying", "triaging", "scanning", "researching", "audited"]);
      const progressEvent = readEventsTolerant(runDir).find((e) => e.phase === "researching");
      assert.deepEqual(progressEvent?.data, { progress: { done: 2, total: 3 } });

      const counts = buildRunDetail(runDir).counts;
      assert.equal(counts.reposAudited, 1);

      // acme/other stopped mid-research: its partial shortlist must not reach a resumed run.
      const otherPartial = join(tmp, "other.json");
      writeFileSync(otherPartial, JSON.stringify({ shortlist: [item("is-even")] }));
      assert.equal(
        runCli(["emit", "--run-dir", runDir, "--repo", "acme/other", "--repo-phase", "researching", "--progress", "1/4", "--audit-json", otherPartial]).status,
        0,
      );
      const resumed = runCli(["init-run", "--dry-run", "--from-audit", runId, "--state-root", stateRoot, "--worker", "self", "--verifier", "native"]);
      assert.equal(resumed.status, 0, resumed.stdout);
      const resumedJson = JSON.parse(resumed.stdout) as {
        auditCandidates: Array<{ repo: string; candidate: { slug: string } }>;
        unfinishedInAudit: string[];
        showUser: string;
      };
      assert.deepEqual(resumedJson.auditCandidates.map((c) => `${c.repo}:${c.candidate.slug}`), ["acme/demo:left-pad"]);
      assert.deepEqual(resumedJson.unfinishedInAudit, ["acme/other"]);
      assert.match(resumedJson.showUser, /audit unfinished: acme\/other/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("a persisted REQUEST_CHANGES verdict sends the candidate back to `working` and logs it", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-steps-"));
    try {
      const init = runCli(["init-run", "--dry-run", "--repo", "acme/demo", "--state-root", join(tmp, "state")]);
      assert.equal(init.status, 0);
      const { runDir } = JSON.parse(init.stdout) as { runDir: string };
      const sha = "e".repeat(40);
      const emitCand = (...extra: string[]) =>
        runCli(["emit", "--run-dir", runDir, "--repo", "acme/demo", "--slug", "kleur", ...extra]);

      assert.equal(emitCand("--phase", "working", "--message", "Commit 1: characterization tests").status, 0);
      assert.equal(readCandidateState(runDir, "acme/demo", "kleur")?.message, "Commit 1: characterization tests");
      // A phase change without a message clears the stale "what it is doing now" text.
      assert.equal(emitCand("--phase", "verifying").status, 0);
      assert.equal(readCandidateState(runDir, "acme/demo", "kleur")?.message, undefined);

      const md = join(tmp, "verifier.md");
      writeFileSync(md, `VERDICT: REQUEST_CHANGES\nHEAD_SHA: ${sha}\nSUMMARY: timeout error shape differs\n`);
      const res = emitCand("--phase", "verifying", "--head-sha", sha, "--verifier-file", md);
      assert.equal(res.status, 0);
      assert.equal(readCandidateState(runDir, "acme/demo", "kleur")?.phase, "working");

      const evs = readEventsTolerant(runDir).filter((e) => e.slug === "kleur");
      assert.deepEqual(
        evs.map((e) => `${e.type}:${e.phase}`),
        ["candidate-phase:working", "candidate-phase:verifying", "verifier:REQUEST_CHANGES", "candidate-phase:working"],
      );
      assert.match(evs[evs.length - 1].message ?? "", /Changes requested in round 1/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("the dashboard ships the three views and its step phases match the CLI's", () => {
    const html = readFileSync(new URL("../scripts/assets/dashboard.html", import.meta.url), "utf8");
    assert.match(html, /const VIEW_FACTORIES = \{ board: BoardView, matrix: MatrixView, waterfall: WaterfallView \}/);
    const stepPhases = [...html.matchAll(/\{ id: "[a-z]+", phase: "([a-z-]+)", label:/g)].map((m) => m[1]);
    assert.equal(stepPhases.length, 10);
    for (const phase of stepPhases) {
      assert.ok(
        VALID_REPO_PHASES.has(phase as never) || VALID_CANDIDATE_PHASES.has(phase as never),
        `dashboard step phase "${phase}" is not a phase the CLI emits`,
      );
    }
  });
});

// ── Dashboard timeline model ──────────────────────────────────────────────
// The model block of dashboard.html is plain JS with no DOM use, so it runs here
// unchanged; these fixtures pin the statuses, outcomes and "Needs you" entries.
type Step = { id: string; label: string; status: string; intervals: Array<{ start: number; end: number }> };
type Item = {
  id: string;
  kind: string;
  outcome: string | null;
  outcomeMeta: { needs: boolean } | null;
  running: boolean;
  message: string;
  steps: Step[];
};
type Model = { items: Item[]; runSteps: Array<{ id: string }> };

function loadModel(): (detail: unknown, events: unknown[], nowMs: number) => Model {
  const html = readFileSync(new URL("../scripts/assets/dashboard.html", import.meta.url), "utf8");
  const start = html.indexOf("// ── Domain: steps, outcomes, per-item timelines");
  const end = html.indexOf("// ── View & theme menu");
  assert.ok(start > 0 && end > start, "dashboard model block markers moved");
  return new Function(`${html.slice(start, end)}; return buildModel;`)() as never;
}

const T0 = Date.parse("2026-12-01T10:00:00Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const candEv = (sec: number, phase: string, message?: string) => ({
  ts: at(sec), type: "candidate-phase", repo: "acme/app", slug: "kleur", phase, ...(message ? { message } : {}),
});
const repoEv = (sec: number, phase: string) => ({ ts: at(sec), type: "repo-phase", repo: "acme/app", phase });

function candModel(
  events: Array<Record<string, unknown>>,
  finalPhase: string,
  opts: { active?: boolean; message?: string; finishedSec?: number } = {},
): Item {
  const buildModel = loadModel();
  const active = opts.active ?? false;
  const last = Date.parse(String(events[events.length - 1].ts));
  const detail = {
    runId: "r",
    active,
    meta: { mode: "draft-pr", startedAt: at(0), ...(active ? {} : { finishedAt: at(opts.finishedSec ?? 3600) }), repos: ["acme/app"] },
    repos: [],
    candidates: [{ candId: "c1", state: { repo: "acme/app", slug: "kleur", packageName: "kleur", phase: finalPhase, updatedAt: new Date(last).toISOString(), ...(opts.message ? { message: opts.message } : {}) } }],
  };
  return buildModel(detail, events, active ? last + 30_000 : T0 + 3_600_000).items[0];
}
const status = (p: Item) => Object.fromEntries(p.steps.map((s) => [s.id, s.status]));

describe("dashboard timeline model", () => {
  test("a review loop shows two work and verify passes, then a draft PR that needs review", () => {
    const p = candModel(
      [
        candEv(10, "preparing"), candEv(20, "working"), candEv(200, "scoped"), candEv(210, "verifying"),
        candEv(400, "working"), candEv(500, "scoped"), candEv(510, "verifying"), candEv(700, "verified"),
        candEv(720, "draft-pr-opened"),
      ],
      "draft-pr-opened",
    );
    assert.equal(p.outcome, "draft-pr-opened");
    assert.equal(p.outcomeMeta?.needs, true);
    assert.equal(p.steps.find((s) => s.id === "work")?.intervals.length, 2);
    assert.equal(p.steps.find((s) => s.id === "verify")?.intervals.length, 2);
    assert.deepEqual(status(p), { prepare: "done", work: "done", scope: "done", verify: "done", publish: "done" });
  });

  test("a dry run never shows Publish as done, even after the approving verdict", () => {
    const p = candModel(
      [candEv(10, "preparing"), candEv(20, "working"), candEv(200, "scoped"), candEv(210, "verifying"), candEv(400, "verified"), candEv(430, "dry-run-verified")],
      "dry-run-verified",
    );
    assert.equal(p.outcomeMeta?.needs, false);
    assert.equal(status(p).publish, "skipped");
    assert.equal(p.steps.find((s) => s.id === "publish")?.intervals.length, 0);
  });

  test("REJECT ends as not pursued; a failure that is resumed runs again", () => {
    const rejected = candModel([candEv(10, "working"), candEv(100, "verifying"), candEv(200, "not-pursued")], "not-pursued");
    assert.equal(rejected.outcome, "not-pursued");
    assert.equal(rejected.outcomeMeta?.needs, false);

    const resumed = candModel([candEv(10, "working"), candEv(100, "failed"), candEv(150, "working")], "working", { active: true });
    assert.equal(resumed.outcome, null);
    assert.equal(resumed.running, true);
    assert.equal(status(resumed).work, "running");
  });

  test("an item left mid-step when the run ended is unfinished and needs you", () => {
    const p = candModel([candEv(10, "preparing"), candEv(20, "working")], "working");
    assert.equal(p.outcome, "unfinished");
    assert.equal(p.outcomeMeta?.needs, true);
    assert.equal(status(p).work, "stalled");
  });

  test("a card's message comes from the current phase, not an earlier one", () => {
    const p = candModel([candEv(10, "working", "Commit 1: characterization tests"), candEv(100, "verifying")], "verifying", { active: true });
    assert.notEqual(p.message, "Commit 1: characterization tests");
    assert.equal(p.message, "Verify…");
  });

  test("legacy audits (one `auditing` step, or none for --here) show a finished Audit step", () => {
    const buildModel = loadModel();
    for (const events of [[repoEv(5, "auditing"), repoEv(300, "audited")], [repoEv(300, "audited")]]) {
      const detail = {
        runId: "r",
        active: false,
        meta: { mode: "audit-only", startedAt: at(0), finishedAt: at(400), repos: ["acme/app"] },
        repos: [{ repoId: "acme__app", state: { repo: "acme/app", phase: "audited", updatedAt: at(300), shortlist: [] } }],
        candidates: [],
      };
      const model = buildModel(detail, events, T0 + 400_000);
      const p = model.items[0];
      assert.equal(p.steps[0].label, "Audit");
      assert.equal(p.steps[0].status, "done");
      // No Phase B in an audit-only run: the header has no Execute step.
      assert.deepEqual(model.runSteps.map((r) => r.id), ["audit", "report"]);
    }
  });

  test("a --from-audit run leaves out the carried-over repo audits", () => {
    const buildModel = loadModel();
    const detail = {
      runId: "r",
      active: true,
      meta: { mode: "draft-pr", startedAt: at(0), fromAuditRunId: "older", repos: ["acme/app"] },
      repos: [{ repoId: "acme__app", state: { repo: "acme/app", phase: "audited", updatedAt: at(0), shortlist: [] } }],
      candidates: [{ candId: "c1", state: { repo: "acme/app", slug: "kleur", phase: "working", updatedAt: at(20) } }],
    };
    const model = buildModel(detail, [candEv(20, "working")], T0 + 60_000);
    assert.deepEqual(model.items.map((p) => p.kind), ["cand"]);
  });

  test("a --from-audit run draws the pick wait as the gate, open until work starts", () => {
    const buildModel = loadModel() as unknown as (d: unknown, e: unknown[], n: number) => {
      gate: { start: number; end: number; open: boolean } | null;
      runSteps: Array<{ id: string; status: string }>;
    };
    const detail = (phase: string, active: boolean) => ({
      runId: "r",
      active,
      meta: { mode: "dry-run", startedAt: at(0), fromAuditRunId: "older", repos: ["acme/app"], ...(active ? {} : { finishedAt: at(900) }) },
      discovery: { discoveredAt: at(10) },
      repos: [],
      candidates: [{ candId: "c1", state: { repo: "acme/app", slug: "kleur", packageName: "kleur", phase, updatedAt: at(800) } }],
    });
    const waiting = buildModel({ ...detail("shortlisted", true) }, [], T0 + 120_000);
    assert.deepEqual(waiting.gate, { start: 10, end: 120, open: true });
    assert.equal(waiting.runSteps.find((r) => r.id === "pick")?.status, "running");

    const picked = buildModel(detail("dry-run-verified", false), [candEv(250, "preparing"), candEv(800, "dry-run-verified")], T0 + 900_000);
    assert.deepEqual(picked.gate, { start: 10, end: 250, open: false });
    assert.deepEqual(picked.runSteps.map((r) => r.id), ["pick", "execute", "report"]);
  });

  test("group candidates and the ledger PR get readable names", () => {
    const buildModel = loadModel() as unknown as (d: unknown, e: unknown[], n: number) => {
      items: Array<Item & { name: string; fullName: string; sub: string; outcomeMeta: { needs: boolean; cta?: string } | null }>;
    };
    const pkgs = "commander, axios, @lasuillard/raindrop-client, cli-table3, ora, picocolors";
    const detail = {
      runId: "r",
      active: false,
      meta: { mode: "draft-pr", startedAt: at(0), finishedAt: at(900), repos: ["acme/app"] },
      repos: [],
      candidates: [
        { candId: "c1", state: { repo: "acme/app", slug: "bundled-runtime-deps-to-dev", packageName: pkgs, verdict: "regroup", phase: "dry-run-verified", updatedAt: at(500) } },
        { candId: "c2", state: { repo: "acme/app", slug: "ledger-2026-12-08", phase: "draft-pr-opened", updatedAt: at(800) } },
      ],
    };
    const model = buildModel(detail, [], T0 + 900_000);
    const group = model.items.find((p) => p.id === "c1")!;
    assert.equal(group.name, "bundled runtime deps to dev (6 packages)");
    assert.equal(group.fullName, pkgs);
    const ledger = model.items.find((p) => p.id === "c2")!;
    assert.equal(ledger.name, "Decision ledger");
    assert.equal(ledger.sub, "ledger");
    assert.equal(ledger.outcomeMeta?.cta, "Review the ledger PR →");
  });
});

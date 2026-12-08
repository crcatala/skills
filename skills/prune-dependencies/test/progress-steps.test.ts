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
      const init = runCli(["init-run", "--audit-only", "--repo", "acme/demo", "--state-root", join(tmp, "state")]);
      assert.equal(init.status, 0);
      const { runDir } = JSON.parse(init.stdout) as { runDir: string };
      const emitRepo = (...extra: string[]) =>
        runCli(["emit", "--run-dir", runDir, "--repo", "acme/demo", ...extra]);

      assert.equal(emitRepo("--repo-phase", "inventorying").status, 0);
      assert.equal(emitRepo("--repo-phase", "triaging").status, 0);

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

      assert.equal(emitRepo("--repo-phase", "scanning").status, 0);
      // Research dropped is-odd: its untouched stub goes when the final shortlist lands.
      const final = join(tmp, "final.json");
      writeFileSync(final, JSON.stringify({ shortlist: [item("left-pad")] }));
      assert.equal(emitRepo("--repo-phase", "audited", "--audit-json", final).status, 0);
      assert.deepEqual(
        listCandidateStates(runDir).map((c) => c.slug),
        ["left-pad"],
      );

      const phases = readEventsTolerant(runDir)
        .filter((e) => e.type === "repo-phase")
        .map((e) => e.phase);
      assert.deepEqual(phases, ["inventorying", "triaging", "researching", "scanning", "audited"]);
      const progressEvent = readEventsTolerant(runDir).find((e) => e.phase === "researching");
      assert.deepEqual(progressEvent?.data, { progress: { done: 2, total: 3 } });

      const counts = buildRunDetail(runDir).counts;
      assert.equal(counts.reposAudited, 1);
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

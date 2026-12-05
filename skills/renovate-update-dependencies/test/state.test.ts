import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  describePrChange,
  finishRun,
  clearLocalHold,
  formatHoldMarker,
  getLocalHold,
  initRun,
  parseHoldMarker,
  pruneOldRuns,
  readEvents,
  readHoldIndex,
  readPrState,
  readRunMeta,
  recordLocalHold,
  upsertPrState,
  verifierMdPath,
  withFileLock,
  writeVerifierRecord,
} from "../scripts/lib/state.ts";

const stateModuleUrl = new URL("../scripts/lib/state.ts", import.meta.url).href;

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-state-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("run store and events.ndjson", () => {
  test("initializes run metadata, appends events, and updates PR state atomically", () => {
    const stateRoot = mkTemp();
    const { runDir, meta } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: ["built-in defaults"],
      keepRuns: 5,
      runId: "20261202-100000-abc123",
    });

    assert.equal(readRunMeta(runDir)?.runId, meta.runId);
    assert.equal(readEvents(runDir).length, 1);
    assert.equal(readEvents(runDir)[0].type, "run.started");

    upsertPrState(runDir, "acme/app", 42, {
      phase: "migrating",
      headSha: "1111111111111111111111111111111111111111",
      edited: true,
      proofFiles: ["proof/home.png"],
      message: "Running codemod",
    });
    upsertPrState(runDir, "acme/app", 42, {
      phase: "verifying",
      proofFiles: ["proof/home.png", "proof/settings.png"],
      verifierApprovedSha: "1111111111111111111111111111111111111111",
    });

    const state = readPrState(runDir, "acme/app", 42);
    assert.ok(state);
    assert.equal(state.phase, "verifying");
    assert.equal(state.edited, true);
    assert.deepEqual(state.proofFiles, ["proof/home.png", "proof/settings.png"]);

    const events = readEvents(runDir);
    assert.equal(events.length, 3);
    assert.equal(events[1].type, "pr.phase");
    assert.equal(events[2].phase, "verifying");
  });

  test("prunes oldest run directories beyond keepRuns", () => {
    const stateRoot = mkTemp();
    const ids = [
      "20261201-010000-000001",
      "20261201-020000-000002",
      "20261201-030000-000003",
      "20261201-040000-000004",
    ];
    for (const runId of ids) {
      const { runDir } = initRun({
        stateRoot,
        mode: "plan-only",
        repos: ["acme/app"],
        configSources: [],
        keepRuns: 0,
        runId,
      });
      if (runId !== ids[1]) finishRun(runDir);
    }
    // ids[1] is unfinished and was active just now: another session may be
    // using it, so it survives past keepRuns.
    const removed = pruneOldRuns(stateRoot, 2);
    assert.deepEqual(removed, [ids[0]]);
    assert.equal(existsSync(join(stateRoot, "runs", ids[0])), false);
    assert.equal(existsSync(join(stateRoot, "runs", ids[1])), true);
    assert.equal(existsSync(join(stateRoot, "runs", ids[3])), true);
  });
});

describe("step notes derived from state changes", () => {
  const base = { repo: "acme/app", prNumber: 7, phase: "proving", proofFiles: ["proof/a.txt"], updatedAt: "" } as const;

  test("describes new or changed facts and nothing that is unchanged", () => {
    assert.deepEqual(
      describePrChange({ ...base, track: "fast-path", ciState: "pending" }, {
        phase: "ci-wait",
        track: "fast-path",
        ciState: "green",
        proofFiles: ["proof/a.txt", "proof/b.txt", "/abs/run/prs/x/proof/c.log"],
        diffStats: "2 files changed",
        refactorSummary: "No code changes needed",
      }),
      ["Summary: No code changes needed", "Diff: 2 files changed", "Proof added: b.txt, c.log", "CI: green"],
    );
    assert.deepEqual(describePrChange(null, { phase: "planning", track: "migrate" }), ["Track: migrate"]);
    assert.deepEqual(describePrChange({ ...base, track: "migrate" }, { phase: "proving", track: "migrate" }), []);
  });

  test("leaves out what the update's own message already says", () => {
    assert.deepEqual(
      describePrChange(base, { phase: "verifying", verifierVerdict: "APPROVE", message: "Blind verifier: APPROVE — ok" }),
      [],
    );
    assert.deepEqual(describePrChange(base, { phase: "verifying", verifierVerdict: "APPROVE" }), ["Blind verifier: APPROVE"]);
    // Field phrases: ci-wait's "CI green on …", discover's "Skipped during discovery: cooldown".
    assert.deepEqual(describePrChange(base, { phase: "ci-wait", ciState: "green", message: "CI green on f8fb2ad: 2 passed" }), []);
    assert.deepEqual(describePrChange(base, { phase: "skipped", skipReason: "cooldown", message: "Skipped during discovery: cooldown" }), []);
    // A bare value inside other words is not the note: "Nothing to migrate" doesn't say the track.
    assert.deepEqual(describePrChange(base, { phase: "planning", track: "migrate", message: "Nothing to migrate" }), ["Track: migrate"]);
    assert.deepEqual(describePrChange(base, { phase: "held", holdReason: "Needs a threshold decision", message: "threshold" }), ["Hold: Needs a threshold decision"]);
    assert.deepEqual(describePrChange(base, { phase: "ci-wait", ciState: "green", message: "All CI checks green" }), ["CI: green"]);
    // A new approval of a new head is a new verdict even when the verdict word is the same.
    assert.deepEqual(
      describePrChange({ ...base, verifierVerdict: "APPROVE", verifierApprovedSha: "a".repeat(40) }, {
        phase: "verifying",
        verifierVerdict: "APPROVE",
        verifierApprovedSha: "b".repeat(40),
      }),
      ["Blind verifier: APPROVE"],
    );
  });

  test("summarizes diff scope, caps long proof lists and drops names that aren't plain file names", () => {
    const [scope] = describePrChange(base, {
      phase: "migrating",
      diffScope: { baseSha: "a", headSha: "b", changedFiles: ["x.ts", ".github/workflows/ci.yml"], hasEdits: true, forbiddenTouches: [".github/workflows/ci.yml"], checkedAt: "t1" },
    });
    assert.equal(scope, "Diff scope: 2 files changed (agent edits); forbidden: .github/workflows/ci.yml");
    const many = Array.from({ length: 8 }, (_, i) => `proof/p${i}.txt`);
    assert.deepEqual(describePrChange(null, { phase: "proving", proofFiles: many }), ["Proof added: p0.txt, p1.txt, p2.txt, p3.txt, p4.txt +3 more"]);
    // Names that aren't plain are counted, not shown; letters in any script are plain.
    assert.deepEqual(describePrChange(null, { phase: "proving", proofFiles: ["javascript:alert(1)", "<img src=x>.png"] }), ["Proof added: 2 files"]);
    assert.deepEqual(describePrChange(null, { phase: "proving", proofFiles: ["proof/résumé.png", "proof/a#1.png", "x:y"] }), ["Proof added: résumé.png, a#1.png +1 more"]);
  });

  test("upsertPrState puts the notes on the event, next to the message", () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({ stateRoot, mode: "dry-run", repos: ["acme/app"], configSources: [], keepRuns: 5, runId: "20261202-100000-notes1" });
    upsertPrState(runDir, "acme/app", 7, { phase: "proving", message: "pnpm test passed" });
    upsertPrState(runDir, "acme/app", 7, { phase: "proving", proofFiles: ["proof/test.txt"] });
    upsertPrState(runDir, "acme/app", 7, { phase: "proving", proofFiles: ["proof/test.txt"] });
    const evs = readEvents(runDir).filter((e) => e.prNumber === 7);
    assert.equal(evs[0].message, "pnpm test passed");
    assert.equal(evs[0].details, undefined);
    assert.deepEqual(evs[1].details, ["Proof added: test.txt"]);
    assert.equal(evs[2].details, undefined, "re-registering the same proof adds no note");
    // The derived note never replaces the PR's own status message.
    assert.equal(readPrState(runDir, "acme/app", 7)?.message, "pnpm test passed");
  });
});

describe("hold index and markers", () => {
  test("records, retrieves, and clears local holds", () => {
    const stateRoot = mkTemp();
    recordLocalHold(stateRoot, {
      repo: "acme/app",
      prNumber: 7,
      headSha: "deadbeef1234",
      reason: "Requires Node 24 in production",
      heldAt: "2026-12-02T10:00:00.000Z",
    });
    const found = getLocalHold(stateRoot, "acme/app", 7);
    assert.equal(found?.headSha, "deadbeef1234");
    assert.equal(clearLocalHold(stateRoot, "acme/app", 7), true);
    assert.equal(getLocalHold(stateRoot, "acme/app", 7), null);
  });

  test("formats and parses machine-readable HTML hold markers", () => {
    const sha = "a1b2c3d4e5f6789012345678901234567890abcd";
    const marker = formatHoldMarker(sha);
    const body = `Holding PR for decision.\n\n${marker}\n`;
    assert.equal(parseHoldMarker(body), sha);
    assert.equal(parseHoldMarker("no marker here"), null);
  });

  test("serializes concurrent cross-process holds.json writes without losing records and recovers stale locks", async () => {
    const stateRoot = mkTemp();

    // Plant a stale lock pointing to a dead PID; withFileLock must recover it cleanly.
    const lockPath = join(stateRoot, "holds.json.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999999, createdAt: Date.now() - 60_000 }),
    );
    const recovered = withFileLock(lockPath, () => "ok");
    assert.equal(recovered, "ok");

    // Spawn 6 parallel child processes writing distinct repo holds into the same holds.json.
    const script = `
      import { recordLocalHold } from ${JSON.stringify(stateModuleUrl)};
      const idx = Number(process.env.WORKER_IDX);
      for (let i = 0; i < 3; i += 1) {
        recordLocalHold(process.env.STATE_ROOT, {
          repo: "acme/repo-" + idx,
          prNumber: i + 1,
          headSha: String(idx).repeat(40).slice(0, 40),
          reason: "parallel hold",
          heldAt: new Date().toISOString(),
        });
      }
    `;
    const children = Array.from({ length: 6 }, (_, idx) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: {
            ...process.env,
            STATE_ROOT: stateRoot,
            WORKER_IDX: String(idx),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr?.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker ${idx} exited ${code}: ${stderr}`));
        });
      }),
    );
    await Promise.all(children);

    const index = readHoldIndex(stateRoot);
    assert.equal(Object.keys(index).length, 18);
  });

  test("treats repo slugs case-insensitively in prKey, holdKey, PR state, and local holds", () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["Acme/App"],
      configSources: [],
      keepRuns: 5,
    });
    upsertPrState(runDir, "Acme/App", 7, {
      phase: "migrating",
      edited: true,
    });
    assert.equal(readPrState(runDir, "acme/app", 7)?.edited, true);

    recordLocalHold(stateRoot, {
      repo: "Acme/App",
      prNumber: 7,
      headSha: "a".repeat(40),
      reason: "case test",
      heldAt: "2026-12-02T10:00:00Z",
    });
    assert.equal(getLocalHold(stateRoot, "acme/app", 7)?.reason, "case test");
  });
});

describe("writeVerifierRecord", () => {
  test("keeps every round's verdict and markdown next to the latest one", () => {
    const runDir = mkTemp();
    const md = verifierMdPath(runDir, "acme/app", 9);
    mkdirSync(join(md, ".."), { recursive: true });
    for (const [i, verdict] of (["CHANGES_REQUESTED", "APPROVE"] as const).entries()) {
      writeFileSync(md, `VERDICT: ${verdict}\n`);
      writeVerifierRecord(runDir, "acme/app", 9, {
        verdict,
        headSha: String(i).repeat(40),
        harness: "codex",
        verifierFile: md,
        reviewedAt: "2026-12-03T00:00:00Z",
        findings: [],
      });
    }
    const dir = join(md, "..");
    assert.equal(JSON.parse(readFileSync(join(dir, "verifier.json"), "utf8")).verdict, "APPROVE");
    assert.equal(JSON.parse(readFileSync(join(dir, "verifier-r1.json"), "utf8")).verdict, "CHANGES_REQUESTED");
    assert.match(readFileSync(join(dir, "verifier-r1.md"), "utf8"), /CHANGES_REQUESTED/);
    assert.match(readFileSync(join(dir, "verifier-r2.md"), "utf8"), /APPROVE/);
  });
});

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  clearLocalHold,
  formatHoldMarker,
  getLocalHold,
  initRun,
  parseHoldMarker,
  pruneOldRuns,
  readEvents,
  readPrState,
  readRunMeta,
  recordLocalHold,
  upsertPrState,
} from "../scripts/lib/state.ts";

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
      initRun({
        stateRoot,
        mode: "plan-only",
        repos: ["acme/app"],
        configSources: [],
        keepRuns: 0,
        runId,
      });
    }
    const removed = pruneOldRuns(stateRoot, 2);
    assert.deepEqual(removed, [ids[0], ids[1]]);
    assert.equal(existsSync(join(stateRoot, "runs", ids[0])), false);
    assert.equal(existsSync(join(stateRoot, "runs", ids[3])), true);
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
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { finalizeRunState } from "../scripts/lib/finalize.ts";
import { assertRepoLease, claimRepoLease } from "../scripts/lib/leases.ts";
import {
  appendEvent,
  initRun,
  listCandidateStates,
  loadAuditCandidates,
  readEvents,
  readVerifierRecord,
  upsertCandidateState,
  upsertRepoState,
  writeVerifierRecord,
} from "../scripts/lib/state.ts";

const SHA = "b".repeat(40);

describe("prune-dependencies state, --from-audit, and leases", () => {
  test("persists repo/candidate state, verifier records, and loads --from-audit candidates", () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "prune-state-"));
    try {
      const { runDir, meta } = initRun({
        stateRoot,
        mode: "audit-only",
        repos: ["acme/web", "acme/cli"],
        owner: "acme",
        configSources: [],
        keepRuns: 10,
      });

      upsertRepoState(runDir, "acme/cli", {
        phase: "audited",
        directDepsCount: 12,
        candidatesCount: 1,
        shortlist: [
          {
            slug: "kleur",
            packageName: "kleur",
            ecosystem: "npm",
            role: "runtime",
            verdict: "replace-native",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            reason: "Node 22+ has util.styleText",
          },
        ],
      });

      const loaded = loadAuditCandidates(stateRoot, meta.runId);
      assert.equal(loaded.candidates.length, 1);
      assert.equal(loaded.candidates[0].repo, "acme/cli");
      assert.equal(loaded.candidates[0].candidate.packageName, "kleur");

      upsertCandidateState(runDir, "acme/cli", "@scope/pkg", {
        phase: "working",
        packageName: "@scope/pkg",
      });
      writeVerifierRecord(runDir, "acme/cli", "@scope/pkg", {
        verdict: "APPROVE",
        headSha: SHA,
        findings: [],
        harness: "native",
        round: 1,
        rounds: [
          {
            round: 1,
            verdict: "APPROVE",
            headSha: SHA,
            findings: [],
            harness: "native",
            recordedAt: new Date().toISOString(),
          },
        ],
        recordedAt: new Date().toISOString(),
      });

      assert.equal(listCandidateStates(runDir).length, 1);
      assert.equal(readVerifierRecord(runDir, "acme/cli", "@scope/pkg")?.verdict, "APPROVE");

      appendEvent(runDir, { ts: new Date().toISOString(), type: "candidate-phase", repo: "acme/cli", slug: "at-scope-pkg", phase: "verified" });
      assert.ok(readEvents(runDir).length >= 2);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  test("leases serialize concurrent draft-pr runs per repo and release on finalize", () => {
    const stateRoot = mkdtempSync(join(tmpdir(), "prune-lease-"));
    try {
      const r1 = initRun({
        stateRoot,
        mode: "draft-pr",
        repos: ["acme/app"],
        configSources: [],
        keepRuns: 10,
      });
      const r2 = initRun({
        stateRoot,
        mode: "draft-pr",
        repos: ["acme/app"],
        configSources: [],
        keepRuns: 10,
      });

      const c1 = claimRepoLease({
        stateRoot,
        repo: "acme/app",
        runId: r1.meta.runId,
        mode: "draft-pr",
      });
      assert.equal(c1.ok, true);

      const c2 = claimRepoLease({
        stateRoot,
        repo: "acme/app",
        runId: r2.meta.runId,
        mode: "draft-pr",
      });
      assert.equal(c2.ok, false);
      assert.throws(() => assertRepoLease(r2.runDir, "acme/app", "draft-pr"), /is being worked on/);

      // Read-only runs are never blocked.
      assert.doesNotThrow(() => assertRepoLease(r2.runDir, "acme/app", "dry-run"));
      assert.doesNotThrow(() => assertRepoLease(r2.runDir, "acme/app", "audit-only"));

      const fin = finalizeRunState(r1.runDir);
      assert.deepEqual(fin.releasedLeases, ["acme/app"]);

      // Now r2 can acquire.
      const c2After = claimRepoLease({
        stateRoot,
        repo: "acme/app",
        runId: r2.meta.runId,
        mode: "draft-pr",
      });
      assert.equal(c2After.ok, true);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

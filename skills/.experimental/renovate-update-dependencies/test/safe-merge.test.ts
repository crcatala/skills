import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { runSafeMerge } from "../scripts/commands/safe-merge.ts";
import { initRun, readPrState, upsertPrState } from "../scripts/lib/state.ts";
import type { CommandRunner } from "../scripts/lib/types.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-merge-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function makePrStatus(overrides: {
  headSha?: string;
  state?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  requiresApprovingReviews?: boolean;
  requiredChecks?: string[] | null;
  checks?: Array<Record<string, unknown>>;
} = {}) {
  const required = overrides.requiredChecks === undefined ? ["test"] : overrides.requiredChecks;
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 5,
          state: overrides.state ?? "OPEN",
          isDraft: false,
          baseRefName: "main",
          baseRef: {
            branchProtectionRule: {
              requiresApprovingReviews: overrides.requiresApprovingReviews ?? false,
              requiredApprovingReviewCount: overrides.requiresApprovingReviews ? 1 : 0,
              requiresCommitSignatures: false,
              requiresStatusChecks: required !== null,
              requiredStatusCheckContexts: required ?? [],
            },
          },
          headRefOid: overrides.headSha ?? SHA,
          mergeable: overrides.mergeable ?? "MERGEABLE",
          mergeStateStatus: overrides.mergeStateStatus ?? "CLEAN",
          commits: {
            nodes: [
              {
                commit: {
                  oid: overrides.headSha ?? SHA,
                  statusCheckRollup: {
                    contexts: {
                      nodes: overrides.checks ?? [
                        {
                          __typename: "CheckRun",
                          name: "test",
                          status: "COMPLETED",
                          conclusion: "SUCCESS",
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });
}

const baseOptions = {
  repo: "acme/app",
  prNumber: 5,
  expectedHeadSha: SHA,
  mode: "autonomous" as const,
  mergeStrategy: "squash" as const,
  edited: false,
  requireBlindVerifierOnEdits: true,
  respectStabilityDays: true,
  postComments: "never" as const,
  attachProof: true,
};

/** Runner that serves a PR status payload and records whether a merge was attempted. */
function statusRunner(payload: string): { runner: CommandRunner; merged: () => boolean } {
  let mergeCalled = false;
  const runner: CommandRunner = async (_cmd, args) => {
    if (args[0] === "api") return { stdout: payload, stderr: "", exitCode: 0 };
    if (args[0] === "pr" && args[1] === "merge") mergeCalled = true;
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  return { runner, merged: () => mergeCalled };
}

const checkRun = (name: string, conclusion: string, status = "COMPLETED") => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
});

describe("runSafeMerge", () => {
  test("blocks immediately in plan-only mode with zero GitHub calls", async () => {
    let called = false;
    const runner: CommandRunner = async () => {
      called = true;
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const res = await runSafeMerge({
      repo: "acme/app",
      prNumber: 5,
      expectedHeadSha: SHA,
      mode: "plan-only",
      mergeStrategy: "squash",
      edited: false,
      requireBlindVerifierOnEdits: true,
      respectStabilityDays: true,
      postComments: "never",
      attachProof: true,
      runner,
    });
    assert.equal(res.action, "plan-only-blocked");
    assert.equal(called, false);
  });

  test("rejects edited PR without Blind Verifier sign-off for exact headSha", async () => {
    const runner: CommandRunner = async () => {
      throw new Error("Should not call GitHub before Blind Verifier check");
    };
    const res = await runSafeMerge({
      repo: "acme/app",
      prNumber: 5,
      expectedHeadSha: SHA,
      mode: "autonomous",
      mergeStrategy: "squash",
      edited: true,
      requireBlindVerifierOnEdits: true,
      verifierApprovedSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      respectStabilityDays: true,
      postComments: "never",
      attachProof: true,
      runner,
    });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Blind Verifier approval is required/);
  });

  test("dry-run verifies Blind Verifier gate from state.json and makes zero GitHub calls", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    upsertPrState(runDir, "acme/app", 5, {
      phase: "verifying",
      headSha: SHA,
      edited: true,
      verifierApprovedSha: SHA,
    });

    let called = false;
    const runner: CommandRunner = async () => {
      called = true;
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const res = await runSafeMerge({
      repo: "acme/app",
      prNumber: 5,
      expectedHeadSha: SHA,
      mode: "dry-run",
      mergeStrategy: "squash",
      edited: false, // hydrated as true from state.json
      requireBlindVerifierOnEdits: true,
      respectStabilityDays: true,
      postComments: "all",
      attachProof: true,
      commentBody: "Would post if live",
      runDir,
      runner,
    });
    assert.equal(res.action, "dry-run-verified");
    assert.equal(res.outcome, "migrated-merged");
    assert.equal(res.commentPosted, false);
    assert.equal(called, false);
  });

  test("rejects when remote headSha changed on GitHub", async () => {
    const runner: CommandRunner = async () => ({
      stdout: makePrStatus({ headSha: "cccccccccccccccccccccccccccccccccccccccc" }),
      stderr: "",
      exitCode: 0,
    });
    const res = await runSafeMerge({
      repo: "acme/app",
      prNumber: 5,
      expectedHeadSha: SHA,
      mode: "autonomous",
      mergeStrategy: "squash",
      edited: false,
      requireBlindVerifierOnEdits: true,
      respectStabilityDays: true,
      postComments: "never",
      attachProof: true,
      runner,
    });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Head SHA changed/);
  });

  test("returns ready-for-human-merge when branch protection requires review", async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "api") {
        return {
          stdout: makePrStatus({
            requiresApprovingReviews: true,
            mergeStateStatus: "BLOCKED",
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const res = await runSafeMerge({
      repo: "acme/app",
      prNumber: 5,
      expectedHeadSha: SHA,
      mode: "autonomous",
      mergeStrategy: "squash",
      edited: true,
      requireBlindVerifierOnEdits: true,
      verifierApprovedSha: SHA,
      respectStabilityDays: true,
      postComments: "never",
      attachProof: true,
      commentBody: "Summary",
      runner,
    });

    assert.equal(res.action, "ready-for-human-merge");
    assert.equal(res.commentPosted, false);
    assert.equal(calls.some((c) => c.includes("pr merge")), false);
  });

  test("posts proof-attached comment when configured and squash-merges with --match-head-commit", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });

    const calls: string[][] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "api") {
        return { stdout: makePrStatus(), stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const res = await runSafeMerge({
      repo: "acme/app",
      prNumber: 5,
      expectedHeadSha: SHA,
      mode: "autonomous",
      mergeStrategy: "squash",
      edited: true,
      requireBlindVerifierOnEdits: true,
      verifierApprovedSha: SHA,
      respectStabilityDays: true,
      postComments: "migrated-and-holds",
      attachProof: true,
      commentBody: "Migrated cleanly.",
      attachments: ["/tmp/proof.png"],
      runDir,
      runner,
    });

    assert.equal(res.action, "merged");
    assert.equal(res.outcome, "migrated-merged");
    assert.equal(res.commentPosted, true);

    const commentCall = calls.find((c) => c[1] === "pr" && c[2] === "comment");
    assert.ok(commentCall);
    assert.ok(commentCall.includes("--attach"));
    assert.ok(commentCall.includes("/tmp/proof.png"));

    const mergeCall = calls.find((c) => c[1] === "pr" && c[2] === "merge");
    assert.ok(mergeCall);
    assert.ok(mergeCall.includes("--squash"));
    assert.ok(mergeCall.includes("--match-head-commit"));
    assert.ok(mergeCall.includes(SHA));

    assert.equal(readPrState(runDir, "acme/app", 5)?.phase, "migrated-merged");
  });

  test("the run's recorded dry-run mode is binding even when the call says autonomous", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    const { runner, merged } = statusRunner(makePrStatus());
    const res = await runSafeMerge({ ...baseOptions, runDir, runner });
    assert.equal(res.action, "dry-run-verified");
    assert.equal(res.mode, "dry-run");
    assert.equal(merged(), false);
  });

  test("refuses a --run-dir without run.json", async () => {
    const { runner } = statusRunner(makePrStatus());
    await assert.rejects(
      runSafeMerge({ ...baseOptions, runDir: mkTemp(), runner }),
      /No run\.json/,
    );
  });

  test("rejects failing and pending CI checks", async () => {
    for (const [conclusion, status, pattern] of [
      ["FAILURE", "COMPLETED", /Failing CI checks: test/],
      ["", "IN_PROGRESS", /Pending CI checks: test/],
    ] as const) {
      const { runner, merged } = statusRunner(
        makePrStatus({ checks: [checkRun("test", conclusion, status)] }),
      );
      const res = await runSafeMerge({ ...baseOptions, runner });
      assert.equal(res.action, "rejected");
      assert.match(res.reason ?? "", pattern);
      assert.equal(merged(), false);
    }
  });

  test("a failing check is not hidden by a passing check with the same name", async () => {
    const { runner, merged } = statusRunner(
      makePrStatus({
        checks: [checkRun("test", "FAILURE"), checkRun("test", "SUCCESS")],
      }),
    );
    const res = await runSafeMerge({ ...baseOptions, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Failing CI checks: test/);
    assert.equal(merged(), false);
  });

  test("rejects when no checks reported, unless explicitly allowed", async () => {
    const payload = makePrStatus({ checks: [], requiredChecks: null });
    const blocked = statusRunner(payload);
    const res = await runSafeMerge({ ...baseOptions, runner: blocked.runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /No CI checks reported/);
    assert.equal(blocked.merged(), false);

    const allowed = statusRunner(payload);
    const ok = await runSafeMerge({
      ...baseOptions,
      allowNoChecks: true,
      runner: allowed.runner,
    });
    assert.equal(ok.action, "merged");
  });

  test("rejects when a required check of the target branch has not reported", async () => {
    const { runner, merged } = statusRunner(
      makePrStatus({ checks: [checkRun("lint", "SUCCESS")], requiredChecks: ["test"] }),
    );
    const res = await runSafeMerge({ ...baseOptions, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Required checks on main have not reported: test/);
    assert.equal(merged(), false);
  });

  test("rejects while mergeability is UNKNOWN", async () => {
    const { runner, merged } = statusRunner(makePrStatus({ mergeable: "UNKNOWN" }));
    const res = await runSafeMerge({ ...baseOptions, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /mergeable=UNKNOWN/);
    assert.equal(merged(), false);
  });

  test("rejects when renovate/artifacts failed even though CI is green", async () => {
    const { runner, merged } = statusRunner(
      makePrStatus({
        checks: [
          checkRun("test", "SUCCESS"),
          { __typename: "StatusContext", context: "renovate/artifacts", state: "FAILURE" },
        ],
      }),
    );
    const res = await runSafeMerge({ ...baseOptions, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Renovate artifact update failed/);
    assert.equal(merged(), false);
  });
});

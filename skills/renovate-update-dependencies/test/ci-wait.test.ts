import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { runCiWait } from "../scripts/commands/ci-wait.ts";
import type { CommandRunner } from "../scripts/lib/types.ts";

function makeLivePayload(opts: {
  state?: string;
  headSha?: string;
  checks?: Array<Record<string, unknown>>;
  requiresStatusChecks?: boolean;
  requiredChecks?: string[];
}) {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 10,
          state: opts.state ?? "OPEN",
          isDraft: false,
          baseRefName: "main",
          baseRef: {
            branchProtectionRule: {
              requiresApprovingReviews: false,
              requiredApprovingReviewCount: 0,
              requiresCommitSignatures: false,
              requiresStatusChecks: opts.requiresStatusChecks ?? true,
              requiredStatusCheckContexts: opts.requiredChecks ?? ["test"],
            },
          },
          headRefOid: opts.headSha ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          commits: {
            nodes: [
              {
                commit: {
                  oid: opts.headSha ?? "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  statusCheckRollup: {
                    contexts: {
                      nodes: opts.checks ?? [],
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

describe("runCiWait", () => {
  test("waits through grace window when 0 checks appear initially, then resolves green", async () => {
    let clock = 0;
    let calls = 0;
    const runner: CommandRunner = async () => {
      calls += 1;
      if (calls === 1) {
        return { stdout: makeLivePayload({ checks: [] }), stderr: "", exitCode: 0 };
      }
      if (calls === 2) {
        return {
          stdout: makeLivePayload({
            checks: [
              { __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: null },
            ],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return {
        stdout: makeLivePayload({
          checks: [
            { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
            { __typename: "CheckRun", name: "baseline-red", status: "COMPLETED", conclusion: "FAILURE" },
          ],
        }),
        stderr: "",
        exitCode: 0,
      };
    };

    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      baselineFailingChecks: ["baseline-red"],
      graceSeconds: 20,
      pollSeconds: 5,
      timeoutMinutes: 5,
      runner,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(res.status, "green");
    assert.equal(res.polls, 3);
    assert.equal(res.effectiveFailingChecks.length, 0);
  });

  test("returns sha-mismatch immediately when Renovate force-pushes mid-wait", async () => {
    const runner: CommandRunner = async () => ({
      stdout: makeLivePayload({ headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }),
      stderr: "",
      exitCode: 0,
    });

    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      runner,
    });

    assert.equal(res.status, "sha-mismatch");
    assert.equal(res.observedHeadSha, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  });

  test("stops immediately with cooldown-pending on renovate/stability-days", async () => {
    const runner: CommandRunner = async () => ({
      stdout: makeLivePayload({
        checks: [
          {
            __typename: "StatusContext",
            context: "renovate/stability-days",
            state: "PENDING",
          },
        ],
      }),
      stderr: "",
      exitCode: 0,
    });

    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      runner,
    });

    assert.equal(res.status, "cooldown-pending");
  });

  test("fetches compact failing job log tails on real CI failure", async () => {
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[1] === "graphql") {
        return {
          stdout: makeLivePayload({
            checks: [
              {
                __typename: "CheckRun",
                name: "unit-tests",
                status: "COMPLETED",
                conclusion: "FAILURE",
                databaseId: 98765,
                detailsUrl: "https://github.com/acme/app/actions/runs/1/job/98765",
              },
            ],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[1] === "repos/acme/app/actions/jobs/98765/logs") {
        return {
          stdout: "line1\nline2\nError: expected 1 to equal 2\n",
          stderr: "",
          exitCode: 0,
        };
      }
      throw new Error(`Unexpected call: ${args.join(" ")}`);
    };

    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      tailLines: 2,
      runner,
    });

    assert.equal(res.status, "failed");
    assert.equal(res.failingLogs.length, 1);
    assert.equal(res.failingLogs[0].jobId, "98765");
    assert.match(res.failingLogs[0].tail, /Error: expected 1 to equal 2/);
  });

  test("times out cleanly when checks remain pending past timeoutMinutes", async () => {
    let clock = 0;
    const runner: CommandRunner = async () => ({
      stdout: makeLivePayload({
        checks: [
          { __typename: "CheckRun", name: "slow-ci", status: "IN_PROGRESS", conclusion: null },
        ],
      }),
      stderr: "",
      exitCode: 0,
    });

    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      pollSeconds: 30,
      timeoutMinutes: 1,
      runner,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(res.status, "timeout");
    assert.equal(res.effectivePendingChecks.length, 1);
  });

  const SHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const fakeClock = () => {
    let clock = 0;
    return {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
  };

  test("reports a failed renovate/artifacts gate as a failure", async () => {
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[1] === "graphql") {
        return {
          stdout: makeLivePayload({
            checks: [
              { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
              { __typename: "StatusContext", context: "renovate/artifacts", state: "FAILURE" },
            ],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: SHA,
      runner,
      ...fakeClock(),
    });
    assert.equal(res.status, "failed");
    assert.deepEqual(
      res.effectiveFailingChecks.map((c) => c.name),
      ["renovate/artifacts"],
    );
  });

  test("keeps waiting while a required check of the target branch has not reported", async () => {
    const runner: CommandRunner = async () => ({
      stdout: makeLivePayload({
        checks: [
          { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
        ],
        requiredChecks: ["test"],
      }),
      stderr: "",
      exitCode: 0,
    });
    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: SHA,
      pollSeconds: 30,
      timeoutMinutes: 1,
      runner,
      ...fakeClock(),
    });
    assert.equal(res.status, "timeout");
    assert.deepEqual(res.missingRequiredChecks, ["test"]);
  });

  test("tolerates a transient gh failure mid-poll but gives up on persistent errors", async () => {
    let calls = 0;
    const flaky: CommandRunner = async () => {
      calls += 1;
      if (calls === 1) return { stdout: "", stderr: "HTTP 401: Bad credentials", exitCode: 1 };
      return {
        stdout: makeLivePayload({
          checks: [
            { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
          ],
        }),
        stderr: "",
        exitCode: 0,
      };
    };
    const ok = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: SHA,
      runner: flaky,
      ...fakeClock(),
    });
    assert.equal(ok.status, "green");

    const broken: CommandRunner = async () => ({
      stdout: JSON.stringify({ errors: [{ message: "Something went wrong" }] }),
      stderr: "",
      exitCode: 0,
    });
    await assert.rejects(
      runCiWait({
        repo: "acme/app",
        prNumber: 10,
        expectedHeadSha: SHA,
        runner: broken,
        ...fakeClock(),
      }),
      /GitHub GraphQL error/,
    );
  });
});

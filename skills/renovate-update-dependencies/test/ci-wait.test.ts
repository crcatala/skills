import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { describeCiWait, recordCiWait, runCiWait, type CiWaitResult } from "../scripts/commands/ci-wait.ts";
import { initRun, readEvents, readPrState, upsertPrState } from "../scripts/lib/state.ts";
import type { CommandRunner, NormalizedCheck } from "../scripts/lib/types.ts";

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

  const A = "a".repeat(40);
  const OLD = "0".repeat(40);
  const OTHER = "b".repeat(40);
  const green = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }];
  const lagged = (heads: string[]) => {
    let clock = 0;
    let calls = 0;
    const runner: CommandRunner = async () => {
      const headSha = heads[Math.min(calls, heads.length - 1)];
      calls += 1;
      return { stdout: makeLivePayload({ headSha, checks: green }), stderr: "", exitCode: 0 };
    };
    return { runner, now: () => clock, sleep: async (ms: number) => void (clock += ms) };
  };

  test("waits while GitHub still shows the head this run's push replaced", async () => {
    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: A,
      pushReplacedSha: OLD,
      ...lagged([OLD, OLD, A]),
    });
    assert.equal(res.status, "green");
    assert.equal(res.polls, 3);
  });

  test("still reports sha-mismatch when the replaced head outlasts the push lag", async () => {
    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: A,
      pushReplacedSha: OLD,
      pushLagSeconds: 20,
      ...lagged([OLD]),
    });
    assert.equal(res.status, "sha-mismatch");
    assert.equal(res.observedHeadSha, OLD);
    assert.ok(res.elapsedSeconds >= 20);
  });

  test("the wait for checks to register starts when the pushed head appears, not before", async () => {
    // Unprotected branch: no required checks, so zero checks could read green.
    let clock = 0;
    const runner: CommandRunner = async () => {
      const t = clock / 1000;
      const headSha = t < 30 ? OLD : A;
      // CI registers its check 10 s after GitHub shows the new head.
      const checks = t < 40 ? [] : green;
      return { stdout: makeLivePayload({ headSha, checks, requiresStatusChecks: false }), stderr: "", exitCode: 0 };
    };
    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: A,
      pushReplacedSha: OLD,
      graceSeconds: 20,
      pollSeconds: 5,
      runner,
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    });
    assert.equal(res.status, "green");
    assert.equal(res.checks.length, 1);
  });

  test("a head other than the replaced one is a real move and stops at once", async () => {
    const res = await runCiWait({
      repo: "acme/app",
      prNumber: 10,
      expectedHeadSha: A,
      pushReplacedSha: OLD,
      ...lagged([OTHER]),
    });
    assert.equal(res.status, "sha-mismatch");
    assert.equal(res.polls, 1);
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

  test("fetches a coloured log that gh refuses to print by default, without its escape codes", async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_cmd, args) => {
      calls.push(args);
      if (args[1] === "graphql") {
        return {
          stdout: makeLivePayload({
            checks: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", databaseId: 4242 }],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args.join(" ") === "api repos/acme/app/actions/jobs/4242/logs") {
        return {
          stdout: "",
          stderr: "the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway",
          exitCode: 1,
        };
      }
      if (args.join(" ") === "api --allow-escape-sequences repos/acme/app/actions/jobs/4242/logs") {
        return { stdout: "\x1b[41m FAIL \x1b[49m tests/room.test.ts\n\x1b[31mAssertionError\x1b[39m: expected true to be false\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected call: ${args.join(" ")}`);
    };

    const res = await runCiWait({ repo: "acme/app", prNumber: 10, expectedHeadSha: "a".repeat(40), runner });

    assert.equal(res.status, "failed");
    assert.equal(res.failingLogs[0].tail, "FAIL  tests/room.test.ts\nAssertionError: expected true to be false");
    assert.equal(calls.filter((a) => a.at(-1) === "repos/acme/app/actions/jobs/4242/logs").length, 2);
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

describe("CI wait step notes", () => {
  const tempDirs: string[] = [];
  after(() => {
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
  });
  const sha = "f8fb2ad6aa13f8fb2ad6aa13f8fb2ad6aa13f8fb";
  const check = (name: string, state: NormalizedCheck["state"]): NormalizedCheck => ({
    name, state, rawState: state.toUpperCase(), kind: "check-run", isRenovateGate: false, isBaselineFailure: false,
  });
  const result = (over: Partial<CiWaitResult>): CiWaitResult => ({
    status: "green", repo: "acme/app", prNumber: 7, expectedHeadSha: sha, observedHeadSha: sha, elapsedSeconds: 248, polls: 9,
    checks: [check("test", "pass"), check("build", "pass")], renovateGates: [], effectiveFailingChecks: [], effectivePendingChecks: [],
    missingRequiredChecks: [], failingLogs: [], ...over,
  });

  test("describes each result in one line", () => {
    assert.equal(describeCiWait(result({})), "CI green on f8fb2ad: 2 passed (4m 08s)");
    // Skipped, neutral and base-branch failures are not counted as passed.
    const mixed = [check("test", "pass"), check("lint", "skipped"), check("docs", "neutral"), { ...check("e2e", "fail"), isBaselineFailure: true }];
    assert.equal(
      describeCiWait(result({ checks: mixed, elapsedSeconds: 61 })),
      "CI green on f8fb2ad: 1 passed, 2 skipped, 1 failing on the base branch too (ignored) (1m 01s)",
    );
    assert.equal(
      describeCiWait(result({ status: "failed", effectiveFailingChecks: [check("test", "fail")], elapsedSeconds: 42 })),
      "CI failed on f8fb2ad: test (42s)",
    );
    assert.equal(
      describeCiWait(result({ status: "timeout", elapsedSeconds: 1800, effectivePendingChecks: [check("e2e", "pending")], missingRequiredChecks: ["deploy-preview"] })),
      "CI timeout on f8fb2ad after 30m 00s; still waiting on e2e, deploy-preview",
    );
    assert.match(describeCiWait(result({ status: "sha-mismatch", observedHeadSha: "1234567" + "0".repeat(33) })), /expected f8fb2ad, found 1234567/);
  });

  const newRun = (id: string) => {
    const stateRoot = mkdtempSync(join(tmpdir(), "renovate-deps-ciwait-"));
    tempDirs.push(stateRoot);
    return initRun({ stateRoot, mode: "autonomous", repos: ["acme/app"], configSources: [], keepRuns: 5, runId: `20261202-100000-${id}` }).runDir;
  };
  const prEvents = (runDir: string, n = 7) =>
    readEvents(runDir).filter((e) => e.prNumber === n).map((e) => [e.phase, e.message, e.details]);

  test("records the wait and its result on a PR of the run, and nothing for other PRs", () => {
    const runDir = newRun("ciwai1");
    upsertPrState(runDir, "acme/app", 7, { phase: "verifying" });

    recordCiWait(runDir, "acme/app", 7, { start: sha });
    recordCiWait(runDir, "acme/app", 7, { result: result({}) });
    recordCiWait(runDir, "acme/app", 99, { start: sha });

    const state = readPrState(runDir, "acme/app", 7);
    assert.equal(state?.phase, "ci-wait");
    assert.equal(state?.ciState, "green");
    assert.deepEqual(prEvents(runDir).slice(1), [
      ["ci-wait", "CI pending on f8fb2ad; waiting for checks", undefined],
      ["ci-wait", "CI green on f8fb2ad: 2 passed (4m 08s)", undefined],
    ]);
    assert.equal(readPrState(runDir, "acme/app", 99), null);
  });

  test("a moved head or closed PR ends the wait's pending as unknown", () => {
    const runDir = newRun("ciwai2");
    upsertPrState(runDir, "acme/app", 7, { phase: "verifying", ciState: "green" });
    recordCiWait(runDir, "acme/app", 7, { start: sha });
    recordCiWait(runDir, "acme/app", 7, { result: result({ status: "sha-mismatch", observedHeadSha: "1".repeat(40) }) });
    assert.equal(readPrState(runDir, "acme/app", 7)?.ciState, "unknown");
  });

  test("never reopens a finished PR, and ignores the result of a wait a newer one replaced", () => {
    const runDir = newRun("ciwai3");
    upsertPrState(runDir, "acme/app", 7, { phase: "ready-for-human-merge", ciState: "green" });
    recordCiWait(runDir, "acme/app", 7, { start: sha });
    recordCiWait(runDir, "acme/app", 7, { result: result({ status: "failed", effectiveFailingChecks: [check("test", "fail")] }) });
    assert.equal(readPrState(runDir, "acme/app", 7)?.phase, "ready-for-human-merge");
    assert.equal(readPrState(runDir, "acme/app", 7)?.ciState, "green");
    assert.equal(prEvents(runDir).length, 1, "nothing recorded on the finished PR");

    const newer = "b".repeat(40);
    upsertPrState(runDir, "acme/app", 8, { phase: "verifying" });
    recordCiWait(runDir, "acme/app", 8, { start: sha });
    recordCiWait(runDir, "acme/app", 8, { start: newer });
    recordCiWait(runDir, "acme/app", 8, { result: result({ status: "failed", effectiveFailingChecks: [check("test", "fail")] }) });
    const st = readPrState(runDir, "acme/app", 8);
    assert.equal(st?.ciState, "pending", "the older wait's failure doesn't overwrite the newer wait");
    assert.equal(st?.message, "CI pending on bbbbbbb; waiting for checks");
  });

  test("records a wait that errored instead of leaving it pending", () => {
    const runDir = newRun("ciwai4");
    upsertPrState(runDir, "acme/app", 7, { phase: "verifying" });
    recordCiWait(runDir, "acme/app", 7, { start: sha });
    recordCiWait(runDir, "acme/app", 7, { sha, error: new Error("gh: HTTP 502 Bad Gateway\n<html>…") });
    const st = readPrState(runDir, "acme/app", 7);
    assert.equal(st?.ciState, "unknown");
    assert.equal(st?.message, "CI wait on f8fb2ad failed: gh: HTTP 502 Bad Gateway");
  });
});

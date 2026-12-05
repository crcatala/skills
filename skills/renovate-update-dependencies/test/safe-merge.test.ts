import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { runSafeMerge } from "../scripts/commands/safe-merge.ts";
import {
  initRun,
  prDirPath,
  readPrState,
  upsertPrState,
  verifierMdPath,
  writeVerifierRecord,
} from "../scripts/lib/state.ts";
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
  isCrossRepository?: boolean;
  mergeable?: string;
  mergeStateStatus?: string;
  requiresApprovingReviews?: boolean;
  requiredChecks?: string[] | null;
  checks?: Array<Record<string, unknown>>;
  baseChecks?: Array<Record<string, unknown>>;
  commitAuthors?: Array<{ login?: string | null; name?: string }>;
} = {}) {
  const required = overrides.requiredChecks === undefined ? ["test"] : overrides.requiredChecks;
  const commitAuthors = overrides.commitAuthors ?? [
    { login: "renovate", name: "renovate[bot]" },
  ];
  const commits = commitAuthors.map((author, i) => ({
    commit: {
      oid: i === commitAuthors.length - 1 ? (overrides.headSha ?? SHA) : `000000000000000000000000000000000000000${i}`,
      author: {
        user: author.login ? { login: author.login } : null,
        name: author.name ?? null,
      },
      statusCheckRollup:
        i === commitAuthors.length - 1
          ? {
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: overrides.checks ?? [
                  {
                    __typename: "CheckRun",
                    name: "test",
                    status: "COMPLETED",
                    conclusion: "SUCCESS",
                  },
                ],
              },
            }
          : null,
    },
  }));

  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 5,
          state: overrides.state ?? "OPEN",
          isDraft: false,
          isCrossRepository: overrides.isCrossRepository ?? false,
          baseRefName: "main",
          baseRef: {
            target: {
              oid: "base000000000000000000000000000000000000",
              statusCheckRollup: {
                contexts: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: overrides.baseChecks ?? [],
                },
              },
            },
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
          commits: { nodes: commits },
        },
      },
    },
  });
}

function seedVerifierApproval(
  runDir: string,
  repo: string,
  prNumber: number,
  sha: string,
  verdict: "APPROVE" | "CHANGES_REQUESTED" = "APPROVE",
  diffScopeSha: string = sha,
): void {
  const dir = prDirPath(runDir, repo, prNumber);
  mkdirSync(dir, { recursive: true });
  const mdPath = verifierMdPath(runDir, repo, prNumber);
  writeFileSync(
    mdPath,
    `VERDICT: ${verdict}\nHEAD_SHA: ${sha}\nSUMMARY: Audited diff and proofs.\n`,
    "utf8",
  );
  writeVerifierRecord(runDir, repo, prNumber, {
    verdict,
    headSha: sha,
    harness: "claude",
    model: "claude-fable-5-2",
    verifierFile: mdPath,
    reviewedAt: "2026-12-02T10:00:00.000Z",
    findings: [],
  });
  upsertPrState(runDir, repo, prNumber, {
    phase: "verifying",
    headSha: diffScopeSha,
    edited: true,
    diffScope: {
      baseSha: "0".repeat(40),
      headSha: diffScopeSha,
      changedFiles: ["src/index.ts"],
      hasEdits: true,
      forbiddenTouches: [],
      checkedAt: "2026-12-02T10:00:00.000Z",
    },
    verifierVerdict: verdict,
    verifierApprovedSha: verdict === "APPROVE" ? sha : null,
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
  attachScreenshots: false,
};

/** Runner that serves a PR status payload, empty changed files, and records merges. */
function statusRunner(
  payload: string,
  prFilesPayload = "[]",
): { runner: CommandRunner; merged: () => boolean } {
  let mergeCalled = false;
  const runner: CommandRunner = async (_cmd, args) => {
    if (args[0] === "api" && args[1] === "graphql") {
      return { stdout: payload, stderr: "", exitCode: 0 };
    }
    if (args[0] === "api" && args[1]?.endsWith("/files")) {
      return { stdout: prFilesPayload, stderr: "", exitCode: 0 };
    }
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
      ...baseOptions,
      mode: "plan-only",
      runner,
    });
    assert.equal(res.action, "plan-only-blocked");
    assert.equal(called, false);
  });

  test("rejects edited PR without persisted Blind Verifier approval for exact headSha", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    seedVerifierApproval(
      runDir,
      "acme/app",
      5,
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "APPROVE",
      SHA,
    );

    const runner: CommandRunner = async () => {
      throw new Error("Should not call GitHub before Blind Verifier check");
    };
    const res = await runSafeMerge({
      ...baseOptions,
      edited: true,
      runDir,
      runner,
    });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Blind Verifier approval is required/);
  });

  test("rejects when --run-dir has no persisted state for the PR", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    const runner: CommandRunner = async () => {
      throw new Error("Should reject before calling GitHub");
    };
    const res = await runSafeMerge({ ...baseOptions, runDir, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /No persisted PR state found/);
  });

  test("rejects edited PR when diffScope.headSha is stale", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    seedVerifierApproval(runDir, "acme/app", 5, SHA, "APPROVE", "9".repeat(40));

    const runner: CommandRunner = async () => {
      throw new Error("Should reject before calling GitHub");
    };
    const res = await runSafeMerge({ ...baseOptions, runDir, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Recorded diffScope\.headSha/);
  });

  test("detects non-Renovate commits on GitHub (and spoofed author names) even when --edited is false", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    upsertPrState(runDir, "acme/app", 5, {
      phase: "queued",
      headSha: SHA,
      edited: false,
      diffScope: {
        baseSha: "0".repeat(40),
        headSha: SHA,
        changedFiles: [],
        hasEdits: false,
        forbiddenTouches: [],
        checkedAt: "2026-12-02T10:00:00.000Z",
      },
    });
    const { runner, merged } = statusRunner(
      makePrStatus({
        commitAuthors: [
          { login: "renovate", name: "renovate[bot]" },
          // Spoofed display name with no renovate login!
          { login: null, name: "renovate[bot]" },
        ],
      }),
    );

    const res = await runSafeMerge({
      ...baseOptions,
      edited: false,
      runDir,
      runner,
    });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /detected non-Renovate commit/);
    assert.equal(merged(), false);
  });

  test("rejects cross-repository fork PRs", async () => {
    const { runner, merged } = statusRunner(
      makePrStatus({ isCrossRepository: true }),
    );
    const res = await runSafeMerge({ ...baseOptions, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /cross-repository fork/);
    assert.equal(merged(), false);
  });

  test("rejects when persisted diffScope recorded forbidden path touches", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    upsertPrState(runDir, "acme/app", 5, {
      phase: "migrating",
      headSha: SHA,
      edited: true,
      diffScope: {
        baseSha: "1111111111111111111111111111111111111111",
        headSha: SHA,
        changedFiles: [".github/workflows/ci.yml"],
        hasEdits: true,
        forbiddenTouches: [".github/workflows/ci.yml"],
        checkedAt: "2026-12-02T10:00:00.000Z",
      },
    });
    const runner: CommandRunner = async () => {
      throw new Error("Should reject before calling GitHub");
    };
    const res = await runSafeMerge({ ...baseOptions, runDir, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Forbidden path\(s\) modified/);
  });

  test("dry-run verifies persisted Blind Verifier gate from runDir and makes zero GitHub calls", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    seedVerifierApproval(runDir, "acme/app", 5, SHA);

    let called = false;
    const runner: CommandRunner = async () => {
      called = true;
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const res = await runSafeMerge({
      ...baseOptions,
      mode: "dry-run",
      edited: false, // hydrated as true from state.json
      postComments: "all",
      runDir,
      runner,
    });
    assert.equal(res.action, "dry-run-verified");
    assert.equal(res.outcome, "migrated-merged");
    assert.equal(res.commentPosted, false);
    assert.equal(called, false);
    // Dry-run outcome is persisted for report.md / report.html
    assert.equal(readPrState(runDir, "acme/app", 5)?.phase, "dry-run-verified");
  });

  test("rejects when remote headSha changed on GitHub", async () => {
    const { runner } = statusRunner(
      makePrStatus({ headSha: "cccccccccccccccccccccccccccccccccccccccc" }),
    );
    const res = await runSafeMerge({ ...baseOptions, runner });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Head SHA changed/);
  });

  test("returns ready-for-human-merge when branch protection requires review", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    seedVerifierApproval(runDir, "acme/app", 5, SHA);

    const calls: string[] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (args[0] === "api" && args[1] === "graphql") {
        return {
          stdout: makePrStatus({
            requiresApprovingReviews: true,
            mergeStateStatus: "BLOCKED",
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "api" && args[1]?.endsWith("/files")) {
        return { stdout: "[]", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const res = await runSafeMerge({
      ...baseOptions,
      edited: true,
      runDir,
      runner,
    });

    assert.equal(res.action, "ready-for-human-merge");
    assert.equal(res.commentPosted, false);
    assert.equal(calls.some((c) => c.includes("pr comment")), false);
    assert.equal(calls.some((c) => c.includes("pr merge")), false);
  });

  test("names the rule and code owners that block the merge (D50) and records a red base (D49)", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({ stateRoot, mode: "autonomous", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    seedVerifierApproval(runDir, "acme/app", 5, SHA);
    const runner: CommandRunner = async (_cmd, args) => {
      const joined = args.join(" ");
      if (args[0] === "api" && args[1] === "graphql") {
        return {
          stdout: makePrStatus({
            mergeStateStatus: "BLOCKED",
            baseChecks: [{ __typename: "CheckRun", name: "typecheck", status: "COMPLETED", conclusion: "FAILURE" }],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (joined.includes("rules/branches/main")) {
        return {
          stdout: JSON.stringify([
            { type: "deletion" },
            { type: "pull_request", parameters: { required_approving_review_count: 0, require_code_owner_review: true } },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (joined.includes("contents/.github/CODEOWNERS")) {
        return { stdout: "# owned\n/.github/ @owner\n/games/**/AGENTS.md\n", stderr: "", exitCode: 0 };
      }
      if (joined.includes("/pulls/5/files?per_page=100")) {
        return {
          stdout: JSON.stringify([[{ filename: ".github/workflows/ci.yml" }, { filename: ".github/workflows/deploy.yml" }, { filename: "games/x/AGENTS.md" }]]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "api" && args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const res = await runSafeMerge({ ...baseOptions, edited: true, runDir, runner });
    assert.equal(res.action, "ready-for-human-merge");
    const state = readPrState(runDir, "acme/app", 5);
    assert.equal(
      state?.humanMergeReason,
      "The `main` rules require a code-owner review, and CODEOWNERS assigns `.github/workflows/ci.yml` and 1 more file to `@owner`.",
    );
    assert.match(res.reason ?? "", /code-owner review/);
    assert.deepEqual(state?.baseRedSeen && { sha: state.baseRedSeen.sha, checks: state.baseRedSeen.checks }, {
      sha: "base000000000000000000000000000000000000",
      checks: ["typecheck"],
    });
  });

  test("posts the scrubbed review comment after a squash merge with --match-head-commit", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "autonomous",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    seedVerifierApproval(runDir, "acme/app", 5, SHA);
    const proofDir = join(prDirPath(runDir, "acme/app", 5), "proof");
    mkdirSync(proofDir, { recursive: true });
    writeFileSync(join(proofDir, "board.png"), "png");
    upsertPrState(runDir, "acme/app", 5, {
      refactorSummary: `Ported config; thanks @someone, see #12 and ${["", "home", "dev"].join("/")}/app/x.ts`,
      proofFiles: [join(proofDir, "board.png")],
    });

    const calls: string[][] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "api" && args[1] === "graphql") {
        return { stdout: makePrStatus(), stderr: "", exitCode: 0 };
      }
      if (args[0] === "api" && args[1]?.endsWith("/files")) {
        return { stdout: "[]", stderr: "", exitCode: 0 };
      }
      if (args[0] === "pr" && args[1] === "comment") {
        return { stdout: "https://github.com/acme/app/pull/5#issuecomment-99\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const res = await runSafeMerge({
      ...baseOptions,
      edited: true,
      postComments: "migrated-and-holds",
      runDir,
      runner,
    });

    assert.equal(res.action, "merged");
    assert.equal(res.outcome, "migrated-merged");
    assert.equal(res.commentPosted, true);
    assert.equal(res.commentUrl, "https://github.com/acme/app/pull/5#issuecomment-99");
    assert.equal(readPrState(runDir, "acme/app", 5)?.reviewCommentUrl, res.commentUrl);

    const commentIdx = calls.findIndex((c) => c[1] === "pr" && c[2] === "comment");
    const mergeIdx = calls.findIndex((c) => c[1] === "pr" && c[2] === "merge");
    assert.ok(commentIdx > mergeIdx && mergeIdx >= 0, "comment is posted after the merge");
    const commentCall = calls[commentIdx];
    const body = commentCall[commentCall.indexOf("--body") + 1];
    assert.match(body, /Dependency upgrade review: merged \(migrated and verified\)/);
    assert.match(body, /thanks `@someone`, see `#12`/);
    assert.doesNotMatch(body, /\/home\//);
    // Screenshots stay off unless github.attach_screenshots is on.
    assert.equal(commentCall.includes("--attach"), false);

    const mergeCall = calls.find((c) => c[1] === "pr" && c[2] === "merge");
    assert.ok(mergeCall);
    assert.ok(mergeCall.includes("--squash"));
    assert.ok(mergeCall.includes("--match-head-commit"));
    assert.ok(mergeCall.includes(SHA));

    assert.equal(readPrState(runDir, "acme/app", 5)?.phase, "migrated-merged");
  });

  test("a comment that cannot be posted never blocks the merge", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({ stateRoot, mode: "autonomous", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    seedVerifierApproval(runDir, "acme/app", 5, SHA);
    const calls: string[][] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "api" && args[1] === "graphql") return { stdout: makePrStatus(), stderr: "", exitCode: 0 };
      if (args[0] === "api" && args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
      if (args[0] === "pr" && args[1] === "comment") return { stdout: "", stderr: "HTTP 502", exitCode: 1 };
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const res = await runSafeMerge({ ...baseOptions, edited: true, postComments: "all", runDir, runner });
    assert.equal(res.action, "merged");
    assert.equal(res.commentPosted, false);
    assert.match(res.commentNote ?? "", /comment not posted: gh pr comment failed/);
  });

  test("subtracts live failing checks on the target branch automatically from GitHub", async () => {
    const { runner, merged } = statusRunner(
      makePrStatus({
        baseChecks: [checkRun("flaky-base", "FAILURE")],
        checks: [checkRun("test", "SUCCESS"), checkRun("flaky-base", "FAILURE")],
      }),
    );
    const res = await runSafeMerge({ ...baseOptions, runner });
    assert.equal(res.action, "merged");
    assert.equal(merged(), true);
  });

  test("re-checks pinned GitHub Action age at merge time and rejects young Actions", async () => {
    const youngSha = "e".repeat(40);
    let mergeCalled = false;
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] === "api" && args[1] === "graphql") {
        if (args.includes("owner=actions")) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  object: {
                    oid: youngSha,
                    committedDate: "2026-12-01T00:00:00Z",
                    associatedPullRequests: { nodes: [] },
                    checkSuites: { nodes: [{ createdAt: "2026-12-01T00:05:00Z" }] },
                  },
                  releases: { nodes: [] },
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: makePrStatus(), stderr: "", exitCode: 0 };
      }
      if (args[0] === "api" && args[1]?.endsWith("/files")) {
        return {
          stdout: JSON.stringify([
            {
              filename: ".github/workflows/ci.yml",
              patch: `+      - uses: actions/checkout@${youngSha}`,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "pr" && args[1] === "merge") mergeCalled = true;
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const res = await runSafeMerge({
      ...baseOptions,
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
    });
    assert.equal(res.action, "rejected");
    assert.match(res.reason ?? "", /Pinned GitHub Action age gate failed at merge time/);
    assert.equal(mergeCalled, false);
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
    upsertPrState(runDir, "acme/app", 5, {
      phase: "queued",
      headSha: SHA,
      edited: false,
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

  test("merges a re-pushed head only when its files match the commit this run pushed and tested", async () => {
    for (const [tree, expectMerged] of [["t1", true], ["t2", false]] as const) {
      const stateRoot = mkTemp();
      const { runDir } = initRun({ stateRoot, mode: "autonomous", repos: ["acme/app"], configSources: [], keepRuns: 5 });
      upsertPrState(runDir, "acme/app", 5, {
        phase: "ci-wait",
        headSha: SHA,
        edited: false,
        pushedSha: "d".repeat(40),
        pushedTreeSha: "t1",
      });
      const calls: string[][] = [];
      const runner: CommandRunner = async (_cmd, args) => {
        calls.push(args);
        if (args[0] === "api" && args[1] === "graphql") return { stdout: makePrStatus(), stderr: "", exitCode: 0 };
        if (args[0] === "api" && args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
        if (args[0] === "api" && args[1] === `repos/acme/app/commits/${SHA}`) return { stdout: `${tree}\n`, stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      const res = await runSafeMerge({ ...baseOptions, runDir, runner });
      if (expectMerged) {
        assert.equal(res.action, "merged", res.reason);
      } else {
        assert.equal(res.action, "rejected");
        assert.match(res.reason ?? "", /files differ/);
        assert.equal(calls.some((c) => c[0] === "pr" && c[1] === "merge"), false);
      }
    }
  });

  describe("workflow files that never ran on the PR (D5)", () => {
    const DEPLOY = "on:\n  push:\n    branches: [main]\njobs:\n  d:\n    environment: production\n    steps:\n      - run: npx wrangler deploy\n";
    const runnerFor = (patch: string, opts: { runsFail?: boolean } = {}) => {
      let merged = false;
      const runner: CommandRunner = async (_cmd, args) => {
        const joined = args.join(" ");
        if (args[0] === "api" && args[1] === "graphql") return { stdout: makePrStatus(), stderr: "", exitCode: 0 };
        if (joined.includes("/files")) {
          return { stdout: JSON.stringify([{ filename: ".github/workflows/deploy.yml", patch }]), stderr: "", exitCode: 0 };
        }
        if (joined.includes("/actions/runs")) {
          return opts.runsFail
            ? { stdout: "", stderr: "HTTP 403: Resource not accessible", exitCode: 1 }
            : { stdout: JSON.stringify({ workflow_runs: [{ path: ".github/workflows/ci.yml", event: "pull_request" }] }), stderr: "", exitCode: 0 };
        }
        if (joined.includes("/contents/.github/workflows/deploy.yml")) return { stdout: DEPLOY, stderr: "", exitCode: 0 };
        if (args[0] === "pr" && args[1] === "merge") merged = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      return { runner, merged: () => merged };
    };
    const autonomousRun = () => {
      const { runDir } = initRun({ stateRoot: mkTemp(), mode: "autonomous", repos: ["acme/app"], configSources: [], keepRuns: 5 });
      upsertPrState(runDir, "acme/app", 5, { phase: "verifying", headSha: SHA, notes: ["kept note"] });
      return runDir;
    };

    test("a publishing workflow changed beyond a version goes to a human, with a note", async () => {
      const runDir = autonomousRun();
      const { runner, merged } = runnerFor("-      - run: npx wrangler deploy\n+      - run: npx wrangler deploy --minify");
      const res = await runSafeMerge({ ...baseOptions, runDir, runner });
      assert.equal(res.action, "ready-for-human-merge");
      assert.match(res.reason ?? "", /deploy\.yml \(targets a deployment environment/);
      assert.equal(merged(), false);
      const state = readPrState(runDir, "acme/app", 5);
      assert.equal(state?.phase, "ready-for-human-merge");
      assert.equal(state?.notes?.[0], "kept note");
      assert.match(state?.notes?.[1] ?? "", /^Workflow not run on this PR: `deploy\.yml`.*leaves the merge to a human/);
      assert.equal(state?.workflowCoverage?.[0]?.ran, false);
    });

    test("a version-only bump of the same workflow merges, with a note", async () => {
      const runDir = autonomousRun();
      const { runner, merged } = runnerFor("-          node-version: 24\n+          node-version: 26");
      const res = await runSafeMerge({ ...baseOptions, runDir, runner });
      assert.equal(res.action, "merged");
      assert.equal(merged(), true);
      assert.match(readPrState(runDir, "acme/app", 5)?.notes?.[1] ?? "", /first real run comes after merge/);
    });

    test("if GitHub can't say which workflows ran, nothing merges", async () => {
      const { runner, merged } = runnerFor("-          node-version: 24\n+          node-version: 26", { runsFail: true });
      const res = await runSafeMerge({ ...baseOptions, runner });
      assert.equal(res.action, "rejected");
      assert.match(res.reason ?? "", /Could not check which changed workflows ran.*HTTP 403/);
      assert.equal(merged(), false);
    });

    test("dry-run reports a human merge from discovery's coverage, without GitHub calls", async () => {
      const { runDir } = initRun({ stateRoot: mkTemp(), mode: "dry-run", repos: ["acme/app"], configSources: [], keepRuns: 5 });
      upsertPrState(runDir, "acme/app", 5, {
        phase: "verifying",
        headSha: SHA,
        workflowCoverage: [{ path: ".github/workflows/deploy.yml", ran: false, publishSignals: ["targets a deployment environment"], versionOnly: false }],
      });
      const calls: string[] = [];
      const runner: CommandRunner = async (_cmd, args) => {
        calls.push(args.join(" "));
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      const res = await runSafeMerge({ ...baseOptions, mode: "dry-run", runDir, runner });
      assert.equal(res.action, "dry-run-verified");
      assert.equal(res.outcome, "ready-for-human-merge");
      assert.match(readPrState(runDir, "acme/app", 5)?.message ?? "", /would go to a human/);
      assert.deepEqual(calls, []);
    });
  });
});

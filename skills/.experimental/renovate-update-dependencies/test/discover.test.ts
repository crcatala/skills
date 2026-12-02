import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { formatDiscoverHuman, runDiscover } from "../scripts/commands/discover.ts";
import {
  classifyPr,
  extractPinnedActionsFromPatch,
  isRenovatePr,
} from "../scripts/lib/github.ts";
import { formatHoldMarker, recordLocalHold } from "../scripts/lib/state.ts";
import type { CommandRunner } from "../scripts/lib/types.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-disc-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("Renovate helpers", () => {
  test("detects Renovate PRs by bot login or branch prefix", () => {
    assert.equal(isRenovatePr({ author: "renovate", headRefName: "foo" }), true);
    assert.equal(isRenovatePr({ author: "app/renovate", headRefName: "foo" }), true);
    assert.equal(
      isRenovatePr({ author: "human", headRefName: "renovate/react-19.x" }),
      true,
    );
    assert.equal(
      isRenovatePr({ author: "human", headRefName: "feat/login" }),
      false,
    );
  });

  test("extracts SHA-pinned GitHub Actions from workflow patch hunks", () => {
    const patch = [
      "@@ -10,2 +10,2 @@",
      "-      - uses: actions/checkout@1111111111111111111111111111111111111111 # v4",
      "+      - uses: actions/checkout@2222222222222222222222222222222222222222 # v5",
      "+      - uses: github/codeql-action/init@3333333333333333333333333333333333333333",
    ].join("\n");
    const refs = extractPinnedActionsFromPatch(".github/workflows/ci.yml", patch);
    assert.equal(refs.length, 2);
    assert.equal(refs[0].actionRepo, "actions/checkout");
    assert.equal(refs[0].sha, "2222222222222222222222222222222222222222");
    assert.equal(refs[1].actionRepo, "github/codeql-action");
  });

  test("classifies bare-major titles and avoids false OSV hits on CVE text inside release notes", () => {
    const jsdom = classifyPr({
      title: "chore(deps): update dependency jsdom to v31",
      body: "Release notes mention CVE-2026-99999 fixed upstream.",
      labels: ["dependencies"],
      headRef: "renovate/jsdom-31.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(jsdom.isOsv, false);
    assert.equal(jsdom.isMajor, true);
    assert.equal(jsdom.priority, "major");

    const sec = classifyPr({
      title: "fix(deps): update dependency vitest to v4 [security]",
      body: "Security update",
      labels: ["dependencies"],
      headRef: "renovate/vitest-4.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(sec.isOsv, true);
    assert.equal(sec.isMajor, true);
    assert.equal(sec.priority, "osv");
  });
});

describe("runDiscover", () => {
  test("prioritizes OSV, subtracts baseline CI, and skips cooldown/action-age/held/automerge-green", async () => {
    const stateRoot = mkTemp();
    const cfgDir = mkTemp();

    // Record local hold for PR #5
    recordLocalHold(stateRoot, {
      repo: "acme/app",
      prNumber: 5,
      headSha: "sha5555555555555555555555555555555555555",
      reason: "Waiting on infra",
      heldAt: "2026-12-01T00:00:00.000Z",
    });

    const graphQlPayload = {
      data: {
        repository: {
          nameWithOwner: "acme/app",
          defaultBranchRef: {
            name: "main",
            target: {
              oid: "base000",
              statusCheckRollup: {
                contexts: {
                  nodes: [
                    {
                      __typename: "CheckRun",
                      name: "flaky-lint",
                      status: "COMPLETED",
                      conclusion: "FAILURE",
                    },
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
            branchProtectionRule: {
              requiresApprovingReviews: false,
              requiredApprovingReviewCount: 0,
              requiresCommitSignatures: false,
              requiresStatusChecks: true,
              requiredStatusCheckContexts: ["test"],
            },
          },
          pullRequests: {
            nodes: [
              // Non-Renovate PR (ignored)
              {
                number: 1,
                title: "feat: human work",
                url: "https://github.com/acme/app/pull/1",
                body: "",
                isDraft: false,
                headRefName: "feat/human",
                baseRefName: "main",
                headRefOid: "sha1111",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: null,
                author: { login: "alice" },
                labels: { nodes: [] },
                commits: { nodes: [] },
                comments: { nodes: [] },
              },
              // PR #2: Major bump with baseline flaky-lint failure subtracted -> actionable!
              {
                number: 2,
                title: "chore(deps): update dependency vitest to v4 (major)",
                url: "https://github.com/acme/app/pull/2",
                body: "| Package | Update |\n| vitest | `major` |",
                isDraft: false,
                headRefName: "renovate/major-vitest",
                baseRefName: "main",
                headRefOid: "sha2222222222222222222222222222222222222",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: null,
                author: { login: "renovate" },
                labels: { nodes: [{ name: "dependencies" }] },
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: "sha2222222222222222222222222222222222222",
                        author: { user: { login: "renovate" }, name: "renovate[bot]" },
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              {
                                __typename: "CheckRun",
                                name: "flaky-lint",
                                status: "COMPLETED",
                                conclusion: "FAILURE",
                              },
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
                comments: { nodes: [] },
              },
              // PR #3: OSV security fix -> must be ranked FIRST ahead of PR #2!
              {
                number: 3,
                title: "fix(deps): update dependency undici [security]",
                url: "https://github.com/acme/app/pull/3",
                body: "Fixes CVE-2026-12345 via osv.dev vulnerability alerts.",
                isDraft: false,
                headRefName: "renovate/undici-6.x",
                baseRefName: "main",
                headRefOid: "sha3333333333333333333333333333333333333",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: null,
                author: { login: "renovate" },
                labels: { nodes: [{ name: "security" }] },
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: "sha3333333333333333333333333333333333333",
                        author: { user: { login: "renovate" }, name: "renovate[bot]" },
                        statusCheckRollup: { contexts: { nodes: [] } },
                      },
                    },
                  ],
                },
                comments: { nodes: [] },
              },
              // PR #4: Pending renovate/stability-days -> skipped:cooldown
              {
                number: 4,
                title: "chore(deps): update dependency zod to v4 (major)",
                url: "https://github.com/acme/app/pull/4",
                body: "",
                isDraft: false,
                headRefName: "renovate/major-zod",
                baseRefName: "main",
                headRefOid: "sha4444444444444444444444444444444444444",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: null,
                author: { login: "renovate" },
                labels: { nodes: [] },
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: "sha4444444444444444444444444444444444444",
                        author: { user: null, name: "renovate[bot]" },
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              {
                                __typename: "StatusContext",
                                context: "renovate/stability-days",
                                state: "PENDING",
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
                comments: { nodes: [] },
              },
              // PR #5: Locally held at same SHA -> skipped:already-held
              {
                number: 5,
                title: "chore(deps): update dependency react to v20 (major)",
                url: "https://github.com/acme/app/pull/5",
                body: "",
                isDraft: false,
                headRefName: "renovate/major-react",
                baseRefName: "main",
                headRefOid: "sha5555555555555555555555555555555555555",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: null,
                author: { login: "renovate" },
                labels: { nodes: [] },
                commits: { nodes: [] },
                comments: { nodes: [] },
              },
              // PR #6: Automerge armed and green -> skipped:automerge-green
              {
                number: 6,
                title: "chore(deps): update non-major npm dependencies",
                url: "https://github.com/acme/app/pull/6",
                body: "",
                isDraft: false,
                headRefName: "renovate/npm-minor",
                baseRefName: "main",
                headRefOid: "sha6666666666666666666666666666666666666",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: { mergeMethod: "SQUASH" },
                author: { login: "renovate" },
                labels: { nodes: [] },
                commits: { nodes: [] },
                comments: { nodes: [] },
              },
              // PR #7: SHA-pinned GitHub Action commit only 2 days old -> skipped:action-age
              {
                number: 7,
                title: "chore(deps): update github-actions",
                url: "https://github.com/acme/app/pull/7",
                body: "Updates actions/checkout",
                isDraft: false,
                headRefName: "renovate/github-actions",
                baseRefName: "main",
                headRefOid: "sha7777777777777777777777777777777777777",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: null,
                author: { login: "renovate" },
                labels: { nodes: [] },
                commits: { nodes: [] },
                comments: { nodes: [] },
              },
              // PR #8: Held via GitHub comment marker -> skipped:already-held
              {
                number: 8,
                title: "chore(deps): update dependency prisma to v7 (major)",
                url: "https://github.com/acme/app/pull/8",
                body: "",
                isDraft: false,
                headRefName: "renovate/major-prisma",
                baseRefName: "main",
                headRefOid: "8888888888888888888888888888888888888888",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: null,
                author: { login: "renovate" },
                labels: { nodes: [] },
                commits: { nodes: [] },
                comments: {
                  nodes: [
                    {
                      body: `Hold.\n${formatHoldMarker("8888888888888888888888888888888888888888")}`,
                      createdAt: "2026-12-01T12:00:00Z",
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    };

    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git" && args[0] === "rev-parse") {
        return { stdout: "/fake/acme-app\n", stderr: "", exitCode: 0 };
      }
      if (cmd === "git" && args[0] === "remote") {
        return {
          stdout: "git@github.com:acme/app.git\n",
          stderr: "",
          exitCode: 0,
        };
      }
      if (cmd === "gh" && args[0] === "api" && args[1] === "graphql") {
        return { stdout: JSON.stringify(graphQlPayload), stderr: "", exitCode: 0 };
      }
      if (
        cmd === "gh" &&
        args[0] === "api" &&
        /^repos\/acme\/app\/pulls\/\d+\/files$/.test(args[1]) &&
        args[1] !== "repos/acme/app/pulls/7/files"
      ) {
        return { stdout: "[]", stderr: "", exitCode: 0 };
      }
      if (cmd === "gh" && args[0] === "api" && args[1] === "repos/acme/app/pulls/7/files") {
        return {
          stdout: JSON.stringify([
            {
              filename: ".github/workflows/ci.yml",
              patch:
                "+      - uses: actions/checkout@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (
        cmd === "gh" &&
        args[0] === "api" &&
        args[1] === "repos/actions/checkout/commits/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      ) {
        return { stdout: "2026-11-30T10:00:00Z\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const result = await runDiscover({
      cwd: "/fake/acme-app",
      env: {
        XDG_CONFIG_HOME: cfgDir,
        RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: stateRoot,
      },
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
    });

    assert.equal(result.scope.mode, "current-repo");
    assert.deepEqual(result.scope.repos, ["acme/app"]);
    assert.equal(result.totals.prsFound, 7);
    assert.equal(result.totals.reposWithRedBase, 1);
    assert.equal(result.totals.actionable, 2);
    assert.equal(result.totals.skippedCooldown, 1);
    assert.equal(result.totals.skippedActionAge, 1);
    assert.equal(result.totals.skippedAlreadyHeld, 2);
    assert.equal(result.totals.skippedAutomergeGreen, 1);

    // Queue order: OSV (#3) before Major (#2)
    assert.deepEqual(
      result.queue.map((p) => p.number),
      [3, 2],
    );
    assert.equal(result.queue[0].priority, "osv");
    assert.equal(result.queue[1].priority, "major");
    // Baseline flaky-lint failure was subtracted from PR #2
    assert.equal(result.queue[1].effectiveFailingChecks.length, 0);

    const human = formatDiscoverHuman(result);
    assert.match(human, /\[osv\] acme\/app#3/);
    assert.match(human, /Red default branch\(es\): acme\/app \(flaky-lint\)/);

    // With --recheck, held PRs #5 and #8 re-enter the queue
    const rechecked = await runDiscover({
      cwd: "/fake/acme-app",
      recheck: true,
      env: {
        XDG_CONFIG_HOME: cfgDir,
        RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: stateRoot,
      },
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
    });
    assert.equal(rechecked.totals.skippedAlreadyHeld, 0);
    assert.equal(rechecked.totals.actionable, 4);
  });

  test("fleet --owner mode narrows via gh search prs and deduplicates Action commit-date lookups", async () => {
    const stateRoot = mkTemp();
    const cfgDir = mkTemp();
    let commitApiCalls = 0;

    const makeRepoPayload = (repo: string) => ({
      data: {
        repository: {
          nameWithOwner: repo,
          defaultBranchRef: {
            name: "main",
            target: { oid: "base", statusCheckRollup: { contexts: { nodes: [] } } },
            branchProtectionRule: null,
          },
          pullRequests: {
            nodes: [
              {
                number: 1,
                title: "chore(deps): update github-actions",
                url: `https://github.com/${repo}/pull/1`,
                body: "Updates actions/checkout",
                isDraft: false,
                headRefName: "renovate/github-actions",
                baseRefName: "main",
                headRefOid: "1111111111111111111111111111111111111111",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                autoMergeRequest: null,
                author: { login: "renovate" },
                labels: { nodes: [] },
                commits: { nodes: [] },
                comments: { nodes: [] },
              },
            ],
          },
        },
      },
    });

    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      if (cmd === "gh" && args[0] === "search" && args[1] === "prs") {
        return {
          stdout: JSON.stringify([
            { repository: { nameWithOwner: "acme/one" } },
            { repository: { nameWithOwner: "acme/two" } },
            { repository: { nameWithOwner: "acme/one" } },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (cmd === "gh" && args[0] === "api" && args[1] === "graphql") {
        const nameArg = args.find((a) => a.startsWith("name=")) ?? "name=one";
        const name = nameArg.split("=")[1];
        return {
          stdout: JSON.stringify(makeRepoPayload(`acme/${name}`)),
          stderr: "",
          exitCode: 0,
        };
      }
      if (cmd === "gh" && args[0] === "api" && args[1].endsWith("/pulls/1/files")) {
        return {
          stdout: JSON.stringify([
            {
              filename: ".github/workflows/ci.yml",
              patch: "+      - uses: actions/checkout@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (
        cmd === "gh" &&
        args[0] === "api" &&
        args[1] === "repos/actions/checkout/commits/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      ) {
        commitApiCalls += 1;
        return { stdout: "2026-11-01T00:00:00Z\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const result = await runDiscover({
      owner: "acme",
      env: {
        XDG_CONFIG_HOME: cfgDir,
        RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: stateRoot,
      },
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
    });

    assert.equal(result.scope.mode, "owner");
    assert.deepEqual(result.scope.repos, ["acme/one", "acme/two"]);
    assert.equal(result.totals.actionable, 2);
    assert.equal(commitApiCalls, 1);
  });

  const renovatePr = (
    number: number,
    title: string,
    rollup: Array<Record<string, unknown>> = [],
  ) => ({
    number,
    title,
    url: `https://github.com/acme/app/pull/${number}`,
    body: "",
    isDraft: false,
    headRefName: `renovate/pr-${number}`,
    baseRefName: "main",
    headRefOid: String(number).repeat(40).slice(0, 40),
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: { mergeMethod: "SQUASH" },
    author: { login: "renovate" },
    labels: { nodes: [] },
    commits: {
      nodes: [
        {
          commit: {
            oid: String(number).repeat(40).slice(0, 40),
            author: { user: { login: "renovate" }, name: "renovate[bot]" },
            statusCheckRollup: { contexts: { nodes: rollup } },
          },
        },
      ],
    },
    comments: { nodes: [] },
  });

  const repoPayload = (prs: unknown[]) =>
    JSON.stringify({
      data: {
        repository: {
          nameWithOwner: "acme/app",
          defaultBranchRef: {
            name: "main",
            target: { oid: "base", statusCheckRollup: { contexts: { nodes: [] } } },
            branchProtectionRule: null,
          },
          pullRequests: { nodes: prs },
        },
      },
    });

  test("checks Action age on every PR and fails closed when files cannot be read", async () => {
    const young = "b".repeat(40);
    const payload = repoPayload([
      // Third-party Action bump whose title/branch/body never mention github-actions.
      renovatePr(1, "chore(deps): update astral-sh/setup-uv action to v6"),
      // File listing fails: the age is unverified, so it must not pass.
      renovatePr(2, "chore(deps): update dependency left-pad to v2"),
    ]);
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      if (args[1] === "graphql") return { stdout: payload, stderr: "", exitCode: 0 };
      if (args[1] === "repos/acme/app/pulls/1/files") {
        return {
          stdout: JSON.stringify([
            {
              filename: ".github/workflows/ci.yml",
              patch: `+      - uses: astral-sh/setup-uv@${young} # v6`,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[1] === "repos/acme/app/pulls/2/files") {
        return { stdout: "", stderr: "HTTP 403: rate limited", exitCode: 1 };
      }
      if (args[1] === `repos/astral-sh/setup-uv/commits/${young}`) {
        return { stdout: "2026-12-01T00:00:00Z\n", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const result = await runDiscover({
      repo: "acme/app",
      env: { XDG_CONFIG_HOME: mkTemp(), RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: mkTemp() },
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
    });
    const [pr1, pr2] = result.repos[0].prs;
    assert.equal(pr1.skipReason, "action-age");
    assert.equal(pr1.actionAgeFindings[0].actionRepo, "astral-sh/setup-uv");
    assert.equal(pr2.skipReason, "action-age");
    assert.match(pr2.actionAgeFindings[0].error ?? "", /Unable to list pull request files/);
  });

  test("treats a failed renovate/artifacts gate as a failing check", async () => {
    const payload = repoPayload([
      renovatePr(3, "chore(deps): update dependency left-pad to v2", [
        { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
        { __typename: "StatusContext", context: "renovate/artifacts", state: "FAILURE" },
      ]),
    ]);
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      if (args[1] === "graphql") return { stdout: payload, stderr: "", exitCode: 0 };
      if (args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };
    const result = await runDiscover({
      repo: "acme/app",
      env: { XDG_CONFIG_HOME: mkTemp(), RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: mkTemp() },
      runner,
    });
    const pr = result.repos[0].prs[0];
    // Automerge is armed, but the broken artifacts gate keeps the PR actionable.
    assert.equal(pr.skipReason, null);
    assert.deepEqual(
      pr.effectiveFailingChecks.map((c) => c.name),
      ["renovate/artifacts"],
    );
  });

  test("never falls back to a fleet scan without an explicit flag", async () => {
    const cfgDir = mkTemp();
    mkdirSync(join(cfgDir, "renovate-update-dependencies"), { recursive: true });
    writeFileSync(
      join(cfgDir, "renovate-update-dependencies", "config.json"),
      JSON.stringify({ scope: { default_owner: "acme" } }),
    );
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };
    await assert.rejects(
      runDiscover({
        env: { XDG_CONFIG_HOME: cfgDir, RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: mkTemp() },
        runner,
      }),
      /no --repo, --repos, --owner, or --all/,
    );
  });
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { formatDiscoverHuman, runDiscover } from "../scripts/commands/discover.ts";
import {
  extractPinnedActionsFromPatch,
  verifyPinnedActionAges,
} from "../scripts/lib/action-age.ts";
import { collectAllRollupContexts } from "../scripts/lib/github.ts";
import { classifyRenovatePr as classifyPr, isRenovatePr } from "../scripts/lib/sources/renovate.ts";
import {
  formatHoldMarker,
  initRun,
  readDiscoveryResult,
  readPrState,
  recordLocalHold,
  upsertPrState,
} from "../scripts/lib/state.ts";
import { claimRepoLease } from "../scripts/lib/leases.ts";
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

  test("tightens isRuntime so library packages containing node/ruby/typescript classify as major", () => {
    const adapterNode = classifyPr({
      title: "chore(deps): update dependency @sveltejs/adapter-node to v6",
      body: "| `@sveltejs/adapter-node` | major |",
      labels: ["dependencies"],
      headRef: "renovate/sveltejs-adapter-node-6.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(adapterNode.isRuntime, false);
    assert.equal(adapterNode.isMajor, true);
    assert.equal(adapterNode.priority, "major");

    const sentryRuby = classifyPr({
      title: "chore(deps): update dependency sentry-ruby to v6",
      body: "| `sentry-ruby` | major |",
      labels: ["dependencies"],
      headRef: "renovate/sentry-ruby-6.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(sentryRuby.isRuntime, false);
    assert.equal(sentryRuby.isMajor, true);
    assert.equal(sentryRuby.priority, "major");

    const typesNode = classifyPr({
      title: "chore(deps): update dependency @types/node to v24",
      body: "| `@types/node` | major |",
      labels: ["dependencies"],
      headRef: "renovate/types-node-24.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(typesNode.isRuntime, false);
    assert.equal(typesNode.priority, "major");

    const tsEslint = classifyPr({
      title: "chore(deps): update dependency typescript-eslint to v9",
      body: "| `typescript-eslint` | major |",
      labels: ["dependencies"],
      headRef: "renovate/typescript-eslint-9.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(tsEslint.isRuntime, false);
    assert.equal(tsEslint.priority, "major");

    const actualNode = classifyPr({
      title: "chore(deps): update dependency node to v22",
      body: "| `node` | major |",
      labels: ["dependencies"],
      headRef: "renovate/node-22.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(actualNode.isRuntime, true);
    assert.equal(actualNode.priority, "runtime");

    const actualRuby = classifyPr({
      title: "chore(deps): update ruby docker tag to v3.4",
      body: "| `ruby` | minor |",
      labels: ["dependencies"],
      headRef: "renovate/ruby-3.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(actualRuby.isRuntime, true);
    assert.equal(actualRuby.priority, "runtime");

    const actualTs = classifyPr({
      title: "chore(deps): update dependency typescript to v6",
      body: "| `typescript` | major |",
      labels: ["dependencies"],
      headRef: "renovate/typescript-6.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(actualTs.isRuntime, true);
    assert.equal(actualTs.priority, "runtime");

    // Cargo crates and Go modules must not classify as runtime
    const rustCrate = classifyPr({
      title: "Update Rust crate serde to v2",
      body: "| `serde` | major |",
      labels: ["dependencies"],
      headRef: "renovate/serde-2.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(rustCrate.isRuntime, false);
    assert.equal(rustCrate.isMajor, true);
    assert.equal(rustCrate.priority, "major");

    const goModule = classifyPr({
      title: "Update Go module github.com/foo/bar to v2",
      body: "| `github.com/foo/bar` | major |",
      labels: ["dependencies"],
      headRef: "renovate/github.com-foo-bar-2.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(goModule.isRuntime, false);
    assert.equal(goModule.priority, "major");

    // Official Docker library images for runtimes still classify as runtime
    const officialDockerNode = classifyPr({
      title: "Update docker.io/library/node Docker tag to v24",
      body: "| `docker.io/library/node` | major |",
      labels: ["dependencies"],
      headRef: "renovate/node-24.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(officialDockerNode.isRuntime, true);
    assert.equal(officialDockerNode.priority, "runtime");

    const customDockerNodeApp = classifyPr({
      title: "Update ghcr.io/myorg/node-app Docker tag to v2",
      body: "| `ghcr.io/myorg/node-app` | major |",
      labels: ["dependencies"],
      headRef: "renovate/myorg-node-app-2.x",
      autoMergeEnabled: false,
      mergeable: "MERGEABLE",
      effectiveFailingChecks: [],
      prioritizeOsv: true,
    });
    assert.equal(customDockerNodeApp.isRuntime, false);
    assert.equal(customDockerNodeApp.priority, "major");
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
        const ownerArg = args.find((a) => a.startsWith("owner="));
        if (ownerArg === "owner=actions") {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  object: {
                    oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    committedDate: "2026-11-30T10:00:00Z",
                    associatedPullRequests: { nodes: [] },
                    checkSuites: { nodes: [{ createdAt: "2026-11-30T10:01:00Z" }] },
                  },
                  releases: { nodes: [] },
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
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
        const ownerArg = args.find((a) => a.startsWith("owner="));
        if (ownerArg === "owner=actions") {
          commitApiCalls += 1;
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  object: {
                    oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    committedDate: "2026-11-01T00:00:00Z",
                    associatedPullRequests: { nodes: [] },
                    checkSuites: { nodes: [] },
                  },
                  releases: {
                    nodes: [
                      {
                        tagName: "v5.0.0",
                        publishedAt: "2026-11-01T01:00:00Z",
                        tagCommit: { oid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
                      },
                    ],
                  },
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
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
      if (args[1] === "graphql") {
        const ownerArg = args.find((a) => a.startsWith("owner="));
        if (ownerArg === "owner=astral-sh") {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  object: {
                    oid: young,
                    committedDate: "2026-12-01T00:00:00Z",
                    associatedPullRequests: { nodes: [] },
                    checkSuites: { nodes: [] },
                  },
                  release: {
                    tagName: "v6",
                    publishedAt: "2026-12-01T02:00:00Z",
                    tagCommit: { oid: young },
                  },
                  releases: { nodes: [] },
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: payload, stderr: "", exitCode: 0 };
      }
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

  test("defeats backdated Action committer dates using server-verified release/PR/checkSuite timestamps", async () => {
    const sha = "c".repeat(40);
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[1] === "repos/acme/app/pulls/9/files") {
        return {
          stdout: JSON.stringify([
            {
              filename: ".github/workflows/ci.yml",
              patch: `+      - uses: evil/action@${sha} # v1.0.0`,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[1] === "graphql") {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                object: {
                  oid: sha,
                  // Attacker backdated GIT_COMMITTER_DATE to 2020!
                  committedDate: "2020-01-01T00:00:00Z",
                  associatedPullRequests: { nodes: [] },
                  // Server recorded first CI check suite 1 day ago.
                  checkSuites: { nodes: [{ createdAt: "2026-12-01T10:00:00Z" }] },
                },
                release: {
                  tagName: "v1.0.0",
                  // Server recorded release publication 6 hours ago.
                  publishedAt: "2026-12-02T04:00:00Z",
                  tagCommit: { oid: sha },
                },
                releases: { nodes: [] },
              },
            },
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    };

    const findings = await verifyPinnedActionAges("acme/app", 9, 7, {
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
    });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].meetsAge, false);
    assert.equal(findings[0].timestampSource, "release-published");
    assert.equal(findings[0].timestampVerified, true);
    assert.equal(findings[0].observedAt, "2026-12-02T04:00:00Z");
  });

  test("honors requireVerifiedTimestamp when only committerDate exists on an Action commit", async () => {
    const sha = "d".repeat(40);
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[1] === "repos/acme/app/pulls/10/files") {
        return {
          stdout: JSON.stringify([
            {
              filename: ".github/workflows/ci.yml",
              patch: `+      - uses: minimal/action@${sha}`,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              object: {
                oid: sha,
                committedDate: "2026-10-01T00:00:00Z",
                associatedPullRequests: { nodes: [] },
                checkSuites: { nodes: [] },
              },
              releases: { nodes: [] },
            },
          },
        }),
        stderr: "",
        exitCode: 0,
      };
    };

    // Default fallback allows committerDate while marking timestampVerified: false
    const defaultFindings = await verifyPinnedActionAges("acme/app", 10, 7, {
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
      requireVerifiedTimestamp: false,
    });
    assert.equal(defaultFindings[0].meetsAge, true);
    assert.equal(defaultFindings[0].timestampVerified, false);
    assert.equal(defaultFindings[0].timestampSource, "committer-date");

    // Strict mode fails closed when no server-side timestamp exists
    const strictFindings = await verifyPinnedActionAges("acme/app", 10, 7, {
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
      requireVerifiedTimestamp: true,
    });
    assert.equal(strictFindings[0].meetsAge, false);
    assert.match(strictFindings[0].error ?? "", /No GitHub server-verified timestamp/);
  });

  test("paginates GraphQL statusCheckRollup contexts and fails closed on truncated pages", async () => {
    const page2Runner: CommandRunner = async (_cmd, args) => {
      assert.ok(args.includes("after=cursor-1"));
      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              object: {
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        __typename: "CheckRun",
                        name: "check-101",
                        status: "COMPLETED",
                        conclusion: "FAILURE",
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
        stderr: "",
        exitCode: 0,
      };
    };

    const collected = await collectAllRollupContexts(
      "acme/app",
      "a".repeat(40),
      {
        pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
        nodes: [{ __typename: "CheckRun", name: "check-1", status: "COMPLETED", conclusion: "SUCCESS" }],
      },
      page2Runner,
    );
    assert.equal(collected.length, 2);
    assert.equal(collected[1].name, "check-101");

    // Missing pageInfo at 100-item ceiling fails closed
    const fullPageWithoutPageInfo = Array.from({ length: 100 }, (_, i) => ({
      __typename: "CheckRun",
      name: `c-${i}`,
      status: "COMPLETED",
      conclusion: "SUCCESS",
    }));
    await assert.rejects(
      collectAllRollupContexts("acme/app", "a".repeat(40), {
        nodes: fullPageWithoutPageInfo,
      }),
      /without pageInfo/,
    );

    // hasNextPage without endCursor fails closed
    await assert.rejects(
      collectAllRollupContexts("acme/app", "a".repeat(40), {
        pageInfo: { hasNextPage: true, endCursor: null },
        nodes: [],
      }),
      /truncated/,
    );
  });

  test("persists discovery.json and seeds per-PR state.json when --run-dir is supplied", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 5,
    });
    const payload = repoPayload([
      renovatePr(11, "chore(deps): update dependency vitest to v4 (major)", [
        { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
      ]),
    ]);
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      if (args[1] === "graphql") return { stdout: payload, stderr: "", exitCode: 0 };
      if (args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    await runDiscover({
      repo: "acme/app",
      runDir,
      env: { XDG_CONFIG_HOME: mkTemp(), RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: stateRoot },
      runner,
    });

    assert.equal(existsSync(join(runDir, "discovery.json")), true);
    assert.equal(readDiscoveryResult(runDir)?.totals.prsFound, 1);
    const prState = readPrState(runDir, "acme/app", 11);
    assert.equal(prState?.phase, "skipped");
    assert.equal(prState?.skipReason, "automerge-green");
  });

  test("skips a repo another live writing run holds as repo-busy", async () => {
    const stateRoot = mkTemp();
    const other = initRun({ stateRoot, mode: "autonomous", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    claimRepoLease({ stateRoot, repo: "acme/app", runId: other.meta.runId, mode: "autonomous" });
    const { runDir } = initRun({ stateRoot, mode: "autonomous", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    const payload = repoPayload([
      renovatePr(11, "chore(deps): update dependency vitest to v4 (major)", [
        { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
      ]),
    ]);
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      if (args[1] === "graphql") return { stdout: payload, stderr: "", exitCode: 0 };
      if (args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
      if (args[1]?.includes("/actions/runs") || args[1]?.includes("/commits/")) {
        return { stdout: "{}", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const result = await runDiscover({
      repo: "acme/app",
      runDir,
      env: { XDG_CONFIG_HOME: mkTemp(), RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: stateRoot },
      runner,
    });

    assert.equal(result.queue.length, 0);
    assert.equal(result.totals.skippedRepoBusy, 1);
    assert.equal(result.repos[0].busy?.runId, other.meta.runId);
    assert.equal(readPrState(runDir, "acme/app", 11)?.skipReason, "repo-busy");
  });

  test("notes an @types/node major above the repo's oldest supported Node", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({ stateRoot, mode: "dry-run", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    const typesBody = readFileSync(
      join(import.meta.dirname, "fixtures", "renovate-bodies", "types-node-major.md"),
      "utf8",
    );
    // No automerge, so both stay actionable and the queue printout shows the note.
    const types = { ...renovatePr(12, "chore(deps): update dependency @types/node to v26"), body: typesBody, autoMergeRequest: null };
    const other = { ...renovatePr(13, "chore(deps): update dependency vitest to v5"), autoMergeRequest: null };
    const parsed = JSON.parse(repoPayload([types, other]));
    parsed.data.repository.packageJson = { text: JSON.stringify({ engines: { node: "^22.21.0 || >=24.0.0" } }) };
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      if (args[1] === "graphql") return { stdout: JSON.stringify(parsed), stderr: "", exitCode: 0 };
      if (args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
      if (args[1]?.includes("/actions/runs") || args[1]?.includes("/commits/")) {
        return { stdout: "{}", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const result = await runDiscover({
      repo: "acme/app",
      runDir,
      env: { XDG_CONFIG_HOME: mkTemp(), RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: stateRoot },
      runner,
    });

    const pr12 = result.repos[0].prs.find((p) => p.number === 12);
    const pr13 = result.repos[0].prs.find((p) => p.number === 13);
    assert.equal(pr12?.notes?.length, 1);
    assert.match(pr12!.notes![0], /`@types\/node` 26 is newer than the oldest supported Node \(22, from `engines\.node`\)/);
    assert.match(pr12!.notes![0], /Node 23–26 APIs/);
    assert.match(pr12!.notes![0], /"allowedVersions": "<23"/);
    assert.equal(pr13?.notes, undefined);
    assert.deepEqual(readPrState(runDir, "acme/app", 12)?.notes, pr12!.notes);
    assert.match(formatDiscoverHuman(result), /note: `@types\/node` 26/);
  });

  test("notes a changed workflow that never ran on the PR (D5)", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({ stateRoot, mode: "dry-run", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    const pr = { ...renovatePr(14, "chore(deps): update dependency node to v26"), autoMergeRequest: null, files: { nodes: [{ path: ".github/workflows/nightly.yml" }] } };
    const plain = { ...renovatePr(16, "chore(deps): update dependency vitest to v5"), autoMergeRequest: null, files: { nodes: [{ path: "package.json" }] } };
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      if (args[1] === "graphql") return { stdout: repoPayload([pr, plain]), stderr: "", exitCode: 0 };
      if (args[1] === "repos/acme/app/pulls/14/files") {
        return { stdout: JSON.stringify([{ filename: ".github/workflows/nightly.yml", patch: "-          node-version: 24\n+          node-version: 26" }]), stderr: "", exitCode: 0 };
      }
      if (args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
      if (args[1]?.includes("/actions/runs?head_sha=")) {
        return { stdout: JSON.stringify({ workflow_runs: [{ path: ".github/workflows/ci.yml", event: "pull_request" }] }), stderr: "", exitCode: 0 };
      }
      if (args.some((a) => a.includes("/contents/.github/workflows/nightly.yml"))) {
        return { stdout: "on:\n  schedule:\n    - cron: '0 3 * * *'\n", stderr: "", exitCode: 0 };
      }
      if (args[1]?.includes("/commits/")) return { stdout: "{}", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const result = await runDiscover({
      repo: "acme/app",
      runDir,
      env: { XDG_CONFIG_HOME: mkTemp(), RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: stateRoot },
      runner,
    });
    const pr14 = result.repos[0].prs.find((p) => p.number === 14);
    assert.match(pr14?.notes?.[0] ?? "", /^Workflow not run on this PR: `nightly\.yml` changed/);
    assert.deepEqual(pr14?.workflowCoverage, [{ path: ".github/workflows/nightly.yml", ran: false, publishSignals: [], versionOnly: true }]);
    assert.equal(readPrState(runDir, "acme/app", 14)?.workflowCoverage?.length, 1);
    assert.equal(result.repos[0].prs.find((p) => p.number === 16)?.notes, undefined);
  });

  test("workflow coverage: checks PRs with more than 100 files, records lookup errors, and replaces stale coverage", async () => {
    const stateRoot = mkTemp();
    const { runDir } = initRun({ stateRoot, mode: "dry-run", repos: ["acme/app"], configSources: [], keepRuns: 5 });
    // 120 changed files; the first 100 the query returns include no workflow.
    const big = {
      ...renovatePr(21, "chore(deps): update all non-major dependencies"),
      autoMergeRequest: null,
      files: { totalCount: 120, nodes: Array.from({ length: 100 }, (_, i) => ({ path: `src/f${i}.ts` })) },
    };
    let runsFail = true;
    const runner: CommandRunner = async (cmd, args) => {
      if (cmd === "git") return { stdout: "", stderr: "not a git repo", exitCode: 128 };
      if (args[1] === "graphql") return { stdout: repoPayload([big]), stderr: "", exitCode: 0 };
      if (args[1] === "repos/acme/app/pulls/21/files") {
        return { stdout: JSON.stringify([{ filename: ".github/workflows/nightly.yml", patch: "-  node-version: 24\n+  node-version: 26" }]), stderr: "", exitCode: 0 };
      }
      if (args[1]?.endsWith("/files")) return { stdout: "[]", stderr: "", exitCode: 0 };
      if (args[1]?.includes("/actions/runs?head_sha=")) {
        return runsFail
          ? { stdout: "", stderr: "HTTP 403: Resource not accessible", exitCode: 1 }
          : { stdout: JSON.stringify([{ workflow_runs: [{ path: ".github/workflows/nightly.yml", event: "push" }] }]), stderr: "", exitCode: 0 };
      }
      if (args[1]?.includes("/commits/")) return { stdout: "{}", stderr: "", exitCode: 0 };
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };
    const env = { XDG_CONFIG_HOME: mkTemp(), RENOVATE_UPDATE_DEPENDENCIES_STATE_DIR: stateRoot };

    const first = await runDiscover({ repo: "acme/app", runDir, env, runner });
    assert.match(first.repos[0].prs[0].workflowCoverageError ?? "", /workflow runs: HTTP 403/);
    assert.match(readPrState(runDir, "acme/app", 21)?.workflowCoverageError ?? "", /HTTP 403/);

    // Seed stale coverage, then rediscover: it is replaced, not kept.
    upsertPrState(runDir, "acme/app", 21, {
      workflowCoverage: [{ path: ".github/workflows/deploy.yml", ran: false, publishSignals: ["x"], versionOnly: false }],
    });
    runsFail = false;
    await runDiscover({ repo: "acme/app", runDir, env, runner });
    const state = readPrState(runDir, "acme/app", 21);
    assert.deepEqual(state?.workflowCoverage, [{ path: ".github/workflows/nightly.yml", ran: true, publishSignals: [], versionOnly: true }]);
    assert.equal(state?.workflowCoverageError, null);
  });

  test("handles multi-page --slurp PR file lists (>30 files) and fails closed on missing workflow patch", async () => {
    const sha = "e".repeat(40);
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[1] === "repos/acme/app/pulls/15/files") {
        assert.ok(args.includes("--slurp"));
        // Simulate 2 paginated pages from `gh api --paginate --slurp`
        const page1 = Array.from({ length: 30 }, (_, i) => ({
          filename: `src/file-${i}.ts`,
          patch: "+const x = 1;",
        }));
        const page2 = [
          {
            filename: ".github/workflows/ci.yml",
            patch: `+      - uses: actions/checkout@${sha}`,
          },
        ];
        return { stdout: JSON.stringify([page1, page2]), stderr: "", exitCode: 0 };
      }
      if (args[1] === "repos/acme/app/pulls/16/files") {
        return {
          stdout: JSON.stringify([[{ filename: ".github/workflows/huge.yml" }]]),
          stderr: "",
          exitCode: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              object: {
                oid: sha,
                committedDate: "2026-11-01T00:00:00Z",
                associatedPullRequests: { nodes: [] },
                checkSuites: { nodes: [{ createdAt: "2026-11-01T00:05:00Z" }] },
              },
              releases: { nodes: [] },
            },
          },
        }),
        stderr: "",
        exitCode: 0,
      };
    };

    const slurped = await verifyPinnedActionAges("acme/app", 15, 7, {
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
    });
    assert.equal(slurped.length, 1);
    assert.equal(slurped[0].meetsAge, true);

    const missingPatch = await verifyPinnedActionAges("acme/app", 16, 7, {
      runner,
      now: new Date("2026-12-02T10:00:00Z"),
    });
    assert.equal(missingPatch.length, 1);
    assert.equal(missingPatch[0].meetsAge, false);
    assert.match(missingPatch[0].error ?? "", /no diff patch/);
  });

  test("excludes cross-repository fork PRs and ignores spoofed git author names", async () => {
    const forkPr = {
      ...renovatePr(21, "chore(deps): spoofed fork PR"),
      isCrossRepository: true,
    };
    const spoofedCommitPr = {
      ...renovatePr(22, "chore(deps): update foo to v2"),
      autoMergeRequest: null,
      commits: {
        nodes: [
          {
            commit: {
              oid: "2".repeat(40),
              // Spoofed display name containing "renovate", but no linked renovate login!
              author: { user: null, name: "renovate[bot]" },
              statusCheckRollup: { contexts: { nodes: [] } },
            },
          },
        ],
      },
    };
    const payload = repoPayload([forkPr, spoofedCommitPr]);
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
    assert.deepEqual(
      result.repos[0].prs.map((p) => p.number),
      [22],
    );
    assert.equal(result.repos[0].prs[0].hasExternalCommits, true);
  });

  test("does not set requiresHumanMerge when BLOCKED is caused by failing required CI checks", async () => {
    const blockedByFailingCi = {
      ...renovatePr(31, "chore(deps): update dependency vitest to v4 (major)", [
        { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" },
      ]),
      autoMergeRequest: null,
      mergeStateStatus: "BLOCKED",
    };
    const blockedWithGreenCi = {
      ...renovatePr(32, "chore(deps): update dependency eslint to v10 (major)", [
        { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
      ]),
      autoMergeRequest: null,
      mergeStateStatus: "BLOCKED",
    };
    const payload = repoPayload([blockedByFailingCi, blockedWithGreenCi]);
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

    const pr31 = result.repos[0].prs.find((p) => p.number === 31);
    const pr32 = result.repos[0].prs.find((p) => p.number === 32);
    assert.ok(pr31);
    assert.ok(pr32);
    assert.equal(pr31.effectiveFailingChecks.length, 1);
    assert.equal(pr31.requiresHumanMerge, false);
    assert.equal(pr32.effectiveFailingChecks.length, 0);
    assert.equal(pr32.requiresHumanMerge, true);

    const human = formatDiscoverHuman(result);
    const line31 = human.split("\n").find((l) => l.includes("acme/app#31")) ?? "";
    const line32 = human.split("\n").find((l) => l.includes("acme/app#32")) ?? "";
    assert.doesNotMatch(line31, /\[human-merge\]/);
    assert.match(line32, /\[human-merge\]/);
  });
});

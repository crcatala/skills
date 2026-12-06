import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { describeCiWait, runCiWait } from "../scripts/commands/ci-wait.ts";
import { runDiscover } from "../scripts/commands/discover.ts";
import { runSafeMerge } from "../scripts/commands/safe-merge.ts";
import { buildRunSummary } from "../scripts/commands/summary.ts";
import { countPriorNonBotCommits, fetchPrLiveStatus, listOwnerRepos } from "../scripts/lib/github.ts";
import {
  defaultPrSources,
  failingArtifactGates,
  findPendingCooldownGate,
  isAnyBotCommit,
  isAnyBotGateCheck,
  isCooldownGateCheck,
  matchPrSource,
  PRIORITY_RANK,
  queryAuthorsForSources,
  registeredPrSources,
  resolvePrSources,
  sourceDisplayNameForGate,
  type PrSource,
} from "../scripts/lib/sources/index.ts";
import { renovateSource } from "../scripts/lib/sources/renovate.ts";
import { initRun, upsertPrState } from "../scripts/lib/state.ts";
import type { CommandRunner } from "../scripts/lib/types.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "rud-sources-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

/** Minimal synthetic second PrSource proving the core pipeline is bot-agnostic. */
const fakeDependabotSource: PrSource = {
  id: "dependabot",
  displayName: "Dependabot",
  queryAuthors: ["app/dependabot"],
  cooldownGatePrefixes: ["dependabot/cooldown"],
  artifactGatePrefixes: ["dependabot/lockfile"],
  matchesPr: ({ author, headRefName }) =>
    (author ?? "").toLowerCase() === "dependabot[bot]" ||
    (headRefName ?? "").startsWith("dependabot/"),
  isBotCommit: ({ login }) => (login ?? "").toLowerCase() === "dependabot[bot]",
  isBotGateCheck: (name) => name.toLowerCase().startsWith("dependabot/"),
  parseUpdates: (body) => {
    const m = /Bumps `([^`]+)` from ([\d.]+) to ([\d.]+)/.exec(body);
    if (!m) return { format: body.trim() ? "unrecognized" : "empty", rows: [] };
    return { format: "table", rows: [{ package: m[1], from: m[2], to: m[3] }], botVersion: "2.1.0" };
  },
  classifyPr(input) {
    const parsed = this.parseUpdates(input.body);
    const isMajor = parsed.rows.some((r) => r.from?.split(".")[0] !== r.to?.split(".")[0]);
    const priority = isMajor ? "major" : "other";
    return {
      isOsv: false,
      isMajor,
      isZeroX: false,
      isGrouped: parsed.rows.length > 1,
      isRuntime: false,
      priority,
      priorityRank: PRIORITY_RANK[priority],
      bodyFormat: parsed.format,
      ...(parsed.rows.length ? { updates: parsed.rows } : {}),
      ...(parsed.botVersion ? { botVersion: parsed.botVersion } : {}),
    };
  },
};

describe("PrSource registry and helpers", () => {
  test("defaults to renovateSource and validates unknown source IDs", () => {
    assert.deepEqual(registeredPrSources(), ["renovate"]);
    assert.deepEqual(defaultPrSources().map((s) => s.id), ["renovate"]);
    assert.deepEqual(resolvePrSources().map((s) => s.id), ["renovate"]);
    assert.deepEqual(resolvePrSources(["renovate", "renovate"]).map((s) => s.id), ["renovate"]);
    assert.throws(() => resolvePrSources(["unknown"]), /Unknown PR source/);
  });

  test("renovateSource exposes expected authors, gates, commit matching, and parseUpdates", () => {
    assert.deepEqual(renovateSource.queryAuthors, ["app/renovate"]);
    assert.equal(renovateSource.matchesPr({ author: "renovate[bot]", headRefName: "foo" }), true);
    assert.equal(renovateSource.matchesPr({ author: "human", headRefName: "dependabot/npm/a" }), false);
    assert.equal(renovateSource.isBotCommit({ login: "renovate[bot]" }), true);
    assert.equal(renovateSource.isBotCommit({ login: "human", name: "renovate[bot]" }), false);
    assert.equal(renovateSource.isBotGateCheck("renovate/stability-days"), true);
    assert.equal(renovateSource.isBotGateCheck("ci/test"), false);
    const parsed = renovateSource.parseUpdates("| Package | Change |\n|---|---|\n| react | `18.3.0` → `19.0.0` |\n");
    assert.equal(parsed.format, "table");
    assert.deepEqual(parsed.rows, [{ package: "react", from: "18.3.0", to: "19.0.0" }]);
  });

  test("multi-source helpers route PRs, commits, authors, and gates to the matching adapter", () => {
    const sources = [renovateSource, fakeDependabotSource];
    assert.deepEqual(queryAuthorsForSources(sources), ["app/renovate", "app/dependabot"]);
    assert.equal(matchPrSource({ author: "dependabot[bot]", headRefName: "dependabot/npm/vite-6" }, sources)?.id, "dependabot");
    assert.equal(matchPrSource({ author: "renovate", headRefName: "renovate/vite-6.x" }, sources)?.id, "renovate");
    assert.equal(matchPrSource({ author: "alice", headRefName: "feat/x" }, sources), null);

    assert.equal(isAnyBotCommit({ login: "dependabot[bot]" }, sources), true);
    assert.equal(isAnyBotCommit({ login: "alice" }, sources), false);
    assert.equal(isAnyBotGateCheck("dependabot/cooldown", sources), true);
    assert.equal(sourceDisplayNameForGate("dependabot/cooldown", sources), "Dependabot");
    assert.equal(sourceDisplayNameForGate("renovate/artifacts", sources), "Renovate");

    const gates = [
      { name: "dependabot/cooldown", state: "pending" as const, rawState: "PENDING", kind: "status" as const, isRenovateGate: true, isBaselineFailure: false },
      { name: "dependabot/lockfile", state: "fail" as const, rawState: "FAILURE", kind: "status" as const, isRenovateGate: true, isBaselineFailure: false },
    ];
    assert.equal(findPendingCooldownGate(gates, sources)?.name, "dependabot/cooldown");
    assert.deepEqual(failingArtifactGates(gates, sources).map((g) => g.name), ["dependabot/lockfile"]);

    // Renovate preserves exact `renovate/stability-days` matching (a suffixed check is not treated as cooldown).
    assert.equal(isCooldownGateCheck("renovate/stability-days", [renovateSource]), true);
    assert.equal(isCooldownGateCheck("renovate/stability-days/extra", [renovateSource]), false);
    assert.equal(
      findPendingCooldownGate(
        [{ name: "renovate/stability-days/extra", state: "pending", rawState: "PENDING", kind: "status", isRenovateGate: true, isBaselineFailure: false }],
        [renovateSource],
      ),
      undefined,
    );
  });
});

describe("custom PrSource end-to-end through github, discover, summary, ci-wait, and safe-merge", () => {
  test("listOwnerRepos and buildRunSummary query authors from active PrSources", async () => {
    const queriedAuthors: string[] = [];
    const runner: CommandRunner = async (_cmd, args) => {
      const idx = args.indexOf("--author");
      if (idx >= 0) queriedAuthors.push(args[idx + 1]);
      if (args[0] === "search") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ repository: { nameWithOwner: "acme/web" } }]),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "list") {
        const author = args[idx + 1];
        const items = author === "app/renovate" ? [{ number: 1 }, { number: 2 }] : [{ number: 2 }, { number: 3 }];
        return { exitCode: 0, stdout: JSON.stringify(items), stderr: "" };
      }
      return { exitCode: 0, stdout: "[]", stderr: "" };
    };

    const repos = await listOwnerRepos("acme", {
      onlyWithOpenSourcePrs: true,
      sources: [fakeDependabotSource],
      runner,
    });
    assert.deepEqual(repos, ["acme/web"]);
    assert.deepEqual(queriedAuthors, ["app/dependabot"]);

    queriedAuthors.length = 0;
    const summary = await buildRunSummary({
      scope: { repos: ["acme/web"] },
      sources: [renovateSource, fakeDependabotSource],
      runner,
      env: { XDG_CONFIG_HOME: mkTemp() },
    });
    assert.deepEqual(queriedAuthors, ["app/renovate", "app/dependabot"]);
    // PR #2 returned by both authors is deduplicated -> {1, 2, 3} = 3.
    assert.equal(summary.openRenovatePrs["acme/web"], 3);
  });

  test("countPriorNonBotCommits counts non-bot tip commits using the active PrSource", async () => {
    const runner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: [
        "1111111111111111111111111111111111111111\tdependabot[bot]",
        "2222222222222222222222222222222222222222\talice",
      ].join("\n"),
      stderr: "",
    });
    const res = await countPriorNonBotCommits("acme/web", 10, {
      sources: [fakeDependabotSource],
      runner,
    });
    assert.deepEqual(res, {
      priorCommits: 1,
      headSha: "2222222222222222222222222222222222222222",
    });
  });

  test("discover, ci-wait, and safe-merge honor a custom PrSource's gates and classification", async () => {
    const headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const tmp = mkTemp();
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[0] === "api" && args[1] === "graphql") {
        const query = args.find((a) => a.startsWith("query=")) ?? "";
        if (query.includes("pullRequests(")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  nameWithOwner: "acme/web",
                  defaultBranchRef: {
                    name: "main",
                    target: { oid: "0000000000000000000000000000000000000000", statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } },
                    branchProtectionRule: null,
                  },
                  pullRequests: {
                    nodes: [
                      {
                        number: 42,
                        title: "Bump vite from 5.4.0 to 6.0.0",
                        url: "https://github.com/acme/web/pull/42",
                        body: "Bumps `vite` from 5.4.0 to 6.0.0.",
                        isDraft: false,
                        isCrossRepository: false,
                        headRefName: "dependabot/npm/vite-6.0.0",
                        baseRefName: "main",
                        headRefOid: headSha,
                        mergeable: "MERGEABLE",
                        mergeStateStatus: "CLEAN",
                        autoMergeRequest: null,
                        author: { login: "dependabot[bot]" },
                        labels: { nodes: [] },
                        files: { totalCount: 1, nodes: [{ path: "package.json" }] },
                        commits: {
                          nodes: [
                            {
                              commit: {
                                oid: headSha,
                                author: { user: { login: "dependabot[bot]" }, name: "dependabot[bot]" },
                                statusCheckRollup: {
                                  contexts: {
                                    pageInfo: { hasNextPage: false },
                                    nodes: [
                                      { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
                                      { __typename: "StatusContext", context: "dependabot/cooldown", state: "PENDING" },
                                    ],
                                  },
                                },
                              },
                            },
                          ],
                        },
                        comments: { nodes: [] },
                      },
                    ],
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  number: 42,
                  state: "OPEN",
                  isDraft: false,
                  isCrossRepository: false,
                  baseRefName: "main",
                  baseRef: {
                    target: { oid: "0000000000000000000000000000000000000000", statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } },
                    branchProtectionRule: null,
                  },
                  headRefOid: headSha,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: headSha,
                          author: { user: { login: "dependabot[bot]" }, name: "dependabot[bot]" },
                          statusCheckRollup: {
                            contexts: {
                              pageInfo: { hasNextPage: false },
                              nodes: [
                                { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
                                { __typename: "StatusContext", context: "dependabot/cooldown", state: "PENDING" },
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
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "[]", stderr: "" };
    };

    const disc = await runDiscover({
      repo: "acme/web",
      sources: [fakeDependabotSource],
      runner,
      env: { XDG_STATE_HOME: join(tmp, "state"), XDG_CONFIG_HOME: join(tmp, "cfg") },
    });
    assert.equal(disc.totals.prsFound, 1);
    assert.equal(disc.repos[0].prs[0].priority, "major");
    assert.equal(disc.repos[0].prs[0].hasExternalCommits, false);
    assert.equal(disc.repos[0].prs[0].skipReason, "cooldown");

    const wait = await runCiWait({
      repo: "acme/web",
      prNumber: 42,
      expectedHeadSha: headSha,
      sources: [fakeDependabotSource],
      runner,
      sleep: async () => undefined,
    });
    assert.equal(wait.status, "cooldown-pending");
    assert.equal(
      describeCiWait(wait, [fakeDependabotSource]),
      `CI pending on ${headSha.slice(0, 7)}: dependabot/cooldown has not passed yet`,
    );

    const { runDir } = initRun({
      stateRoot: join(tmp, "state2"),
      mode: "autonomous",
      repos: ["acme/web"],
      configSources: [],
      keepRuns: 10,
    });
    upsertPrState(runDir, "acme/web", 42, { headSha });
    const merge = await runSafeMerge({
      repo: "acme/web",
      prNumber: 42,
      expectedHeadSha: headSha,
      mode: "autonomous",
      mergeStrategy: "squash",
      requireBlindVerifierOnEdits: true,
      respectStabilityDays: true,
      verifyPinnedActionAge: false,
      postComments: "never",
      attachScreenshots: false,
      runDir,
      sources: [fakeDependabotSource],
      runner,
    });
    assert.equal(merge.action, "rejected");
    assert.match(merge.reason ?? "", /Dependabot cooldown gate \(dependabot\/cooldown\) is PENDING/);
  });

  test("two-source scoping: another bot's commit on a Renovate PR still counts as external", async () => {
    const both = [renovateSource, fakeDependabotSource];
    const sha1 = "1111111111111111111111111111111111111111";
    const sha2 = "2222222222222222222222222222222222222222";

    const commitRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: [`${sha1}\trenovate[bot]`, `${sha2}\tdependabot[bot]`].join("\n"),
      stderr: "",
    });
    const prior = await countPriorNonBotCommits("acme/web", 99, {
      sources: both,
      pr: { author: "renovate[bot]", headRefName: "renovate/foo-2.x" },
      runner: commitRunner,
    });
    assert.deepEqual(prior, { priorCommits: 1, headSha: sha2 });

    const liveRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 99,
              state: "OPEN",
              isDraft: false,
              isCrossRepository: false,
              headRefName: "renovate/foo-2.x",
              baseRefName: "main",
              author: { login: "renovate[bot]" },
              baseRef: {
                target: { oid: sha1, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } },
                branchProtectionRule: null,
              },
              headRefOid: sha2,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              commits: {
                nodes: [
                  { commit: { oid: sha1, author: { user: { login: "renovate[bot]" }, name: "renovate[bot]" } } },
                  {
                    commit: {
                      oid: sha2,
                      author: { user: { login: "dependabot[bot]" }, name: "dependabot[bot]" },
                      statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [] } },
                    },
                  },
                ],
              },
            },
          },
        },
      }),
      stderr: "",
    });
    const live = await fetchPrLiveStatus("acme/web", 99, { sources: both, runner: liveRunner });
    assert.equal(live.hasExternalCommits, true);
  });
});

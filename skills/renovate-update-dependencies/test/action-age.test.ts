import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  extractPinnedActionsFromPatch,
  resolveActionCommitTimestamp,
  verifyPinnedActionAges,
} from "../scripts/lib/action-age.ts";
import type { CommandRunner } from "../scripts/lib/types.ts";

describe("lib/action-age", () => {
  test("extractPinnedActionsFromPatch parses quoted, subpath, tag-hinted refs and ignores removed lines", () => {
    const sha1 = "1111111111111111111111111111111111111111";
    const sha2 = "2222222222222222222222222222222222222222";
    const sha3 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const patch = [
      "+++ b/.github/workflows/ci.yml",
      `-      - uses: actions/checkout@${sha1} # v4`,
      `+      - uses: "actions/checkout@${sha2}" # tag=v5.0.0`,
      `+      - uses: actions/checkout@${sha2} # duplicate ignored`,
      `+      - uses: github/codeql-action/upload-sarif@${sha3} # v3`,
      "+      - uses: actions/setup-node@v4",
    ].join("\n");

    const refs = extractPinnedActionsFromPatch(".github/workflows/ci.yml", patch);
    assert.deepEqual(refs, [
      {
        workflowPath: ".github/workflows/ci.yml",
        uses: `actions/checkout@${sha2}`,
        actionRepo: "actions/checkout",
        sha: sha2,
        tagHint: "v5.0.0",
      },
      {
        workflowPath: ".github/workflows/ci.yml",
        uses: `github/codeql-action@${sha3.toLowerCase()}`,
        actionRepo: "github/codeql-action",
        sha: sha3.toLowerCase(),
        tagHint: "v3",
      },
    ]);
  });

  test("resolveActionCommitTimestamp rejects invalid slugs and picks the newest conservative timestamp", async () => {
    const bad = await resolveActionCommitTimestamp("not-a-slug", "1111111111111111111111111111111111111111");
    assert.equal(bad.timestampVerified, false);
    assert.match(bad.error ?? "", /Invalid action repository slug/);

    const sha = "2222222222222222222222222222222222222222";
    const runner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            object: {
              oid: sha,
              committedDate: "2020-01-01T00:00:00Z", // backdated
              associatedPullRequests: { nodes: [{ mergedAt: "2026-11-20T00:00:00Z" }] },
              checkSuites: {
                nodes: [
                  { createdAt: "2026-12-04T00:00:00Z" }, // later re-run ignored
                  { createdAt: "2026-11-19T00:00:00Z" }, // earliest suite wins for check-suite
                ],
              },
            },
            release: {
              tagName: "v5.0.0",
              publishedAt: "2026-12-02T00:00:00Z", // freshest server-verified publication
              tagCommit: { oid: sha },
            },
            releases: { nodes: [] },
          },
        },
      }),
      stderr: "",
    });

    const resolved = await resolveActionCommitTimestamp("actions/checkout", sha, { tagHint: "v5.0.0", runner });
    assert.equal(resolved.timestampVerified, true);
    assert.equal(resolved.timestampSource, "release-published");
    assert.equal(resolved.observedAt, "2026-12-02T00:00:00Z");
    assert.equal(resolved.committedAt, "2020-01-01T00:00:00Z");
  });

  test("verifyPinnedActionAges fails closed on PR files API failure and deduplicates lookups across calls", async () => {
    const failingRunner: CommandRunner = async () => ({ exitCode: 1, stdout: "", stderr: "HTTP 500" });
    const errFindings = await verifyPinnedActionAges("acme/app", 1, 7, { runner: failingRunner });
    assert.equal(errFindings.length, 1);
    assert.equal(errFindings[0].meetsAge, false);
    assert.match(errFindings[0].error ?? "", /Unable to list pull request files/);

    let graphqlCalls = 0;
    const sha = "3333333333333333333333333333333333333333";
    const runner: CommandRunner = async (_cmd, args) => {
      if (args[1]?.includes("/files")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { filename: ".github/workflows/ci.yml", patch: `+ - uses: actions/checkout@${sha}` },
          ]),
          stderr: "",
        };
      }
      graphqlCalls += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          data: {
            repository: {
              object: {
                oid: sha,
                committedDate: "2026-11-01T00:00:00Z",
                associatedPullRequests: { nodes: [{ mergedAt: "2026-11-01T00:00:00Z" }] },
                checkSuites: { nodes: [] },
              },
              releases: { nodes: [] },
            },
          },
        }),
        stderr: "",
      };
    };

    const cache = new Map();
    const now = new Date("2026-12-05T00:00:00Z");
    const first = await verifyPinnedActionAges("acme/app", 1, 7, { runner, now, commitDateCache: cache });
    const second = await verifyPinnedActionAges("acme/app", 2, 7, { runner, now, commitDateCache: cache });
    assert.equal(first[0].meetsAge, true);
    assert.equal(second[0].meetsAge, true);
    assert.equal(graphqlCalls, 1);
  });
});

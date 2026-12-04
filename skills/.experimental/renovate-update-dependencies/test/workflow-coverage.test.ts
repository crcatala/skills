import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CommandRunner } from "../scripts/lib/types.ts";
import {
  fetchWorkflowCoverage,
  isVersionOnlyPatch,
  publishSignals,
  ranWorkflowPaths,
  refreshWorkflowNote,
  WORKFLOW_NOTE_PREFIX,
  workflowCoverageNote,
  workflowsNeedingHuman,
  type WorkflowCoverage,
} from "../scripts/lib/workflow-coverage.ts";

const DEPLOY = `name: deploy
on:
  push:
    branches: [main]
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 26
      - run: npx wrangler deploy
        env:
          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
`;

const NIGHTLY = `name: nightly
on:
  schedule:
    - cron: "0 3 * * *"
permissions:
  contents: read
jobs:
  live:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test -- --live
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`;

describe("workflow coverage", () => {
  test("a version-only patch moves only Action refs and version values", () => {
    assert.equal(isVersionOnlyPatch("@@ -1 +1 @@\n-          node-version: 24\n+          node-version: 26"), true);
    assert.equal(
      isVersionOnlyPatch(
        "-      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2\n+      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4.3.0",
      ),
      true,
    );
    assert.equal(isVersionOnlyPatch('-        python-version: ["3.12"]\n+        python-version: ["3.12", "3.14"]'), true);
    assert.equal(isVersionOnlyPatch("-          node-version-file: .nvmrc\n+          node-version: 26"), false);
    assert.equal(isVersionOnlyPatch("-          - 24\n+          - 26\n+  # renovate: datasource=node"), true);
    assert.equal(isVersionOnlyPatch("-      - run: npm publish\n+      - run: npm publish --provenance"), false);
    assert.equal(isVersionOnlyPatch("+      node-version: 26\n+      - run: echo hi"), false);
    // Swapping or adding an Action is not a version bump.
    assert.equal(isVersionOnlyPatch("-      - uses: actions/checkout@aaa\n+      - uses: evil/checkout@bbb"), false);
    assert.equal(isVersionOnlyPatch("+      - uses: some/new-action@v1"), false);
    assert.equal(isVersionOnlyPatch("-      - uses: actions/checkout@v4\n+      - uses: Actions/Checkout@v5"), true);
    // A version value is a token or a list of tokens, not free text.
    assert.equal(isVersionOnlyPatch("-          version: latest\n+          version: run anything here"), false);
    assert.equal(isVersionOnlyPatch("-          node-version: '>=22'\n+          node-version: lts/*"), true);
    assert.equal(isVersionOnlyPatch(undefined), false);
    assert.equal(isVersionOnlyPatch(""), false);
  });

  test("publishing signals: secrets beyond GITHUB_TOKEN, environments, write permissions, publish commands", () => {
    const deploy = publishSignals(DEPLOY);
    assert.ok(deploy.some((s) => /CLOUDFLARE_API_TOKEN/.test(s)));
    assert.ok(deploy.includes("targets a deployment environment"));
    assert.ok(deploy.some((s) => /wrangler deploy/.test(s)));
    assert.deepEqual(publishSignals(NIGHTLY), []);
    assert.deepEqual(publishSignals("permissions:\n  id-token: write\n"), ["has `id-token: write`"]);
    assert.deepEqual(publishSignals("jobs:\n  r:\n    secrets: inherit\n"), ["passes all secrets to a called workflow"]);
    assert.deepEqual(publishSignals("permissions: { contents: write }\n"), ["has `contents: write`"]);
    assert.deepEqual(publishSignals("permissions: { contents: read, packages: write }\n"), ["has `packages: write`"]);
    assert.deepEqual(publishSignals("env:\n  T: ${{ secrets['NPM_TOKEN'] }}\n"), ["uses secrets (NPM_TOKEN)"]);
    assert.deepEqual(publishSignals("      - uses: softprops/action-gh-release@v2\n"), ["uses `softprops/action-gh-release`"]);
    assert.deepEqual(publishSignals("      - uses: peaceiris/actions-gh-pages@v4\n        with:\n          github_token: ${{ secrets.GITHUB_TOKEN }}\n"), ["uses `peaceiris/actions-gh-pages`"]);
    assert.deepEqual(publishSignals("      - uses: docker/build-push-action@v6\n"), ["uses `docker/build-push-action`"]);
    assert.deepEqual(publishSignals("      - run: npx semantic-release\n"), ["runs `semantic-release`"]);
    assert.deepEqual(publishSignals("      - run: npx changeset publish\n"), ["runs `changeset publish`"]);
    assert.deepEqual(publishSignals(undefined), []);
  });

  test("only runs that use the head's copy count, plus this repo's reusable workflows they called", () => {
    const head = "h".repeat(40);
    const ran = ranWorkflowPaths(
      [
        { path: ".github/workflows/ci.yml", event: "pull_request", conclusion: "success", referenced_workflows: [
          { path: "acme/app/.github/workflows/reusable-test.yml@refs/heads/renovate/x", sha: head },
          // Same repo, but called at `@main`: the old copy ran, not the PR's.
          { path: "acme/app/.github/workflows/release.yml@main", sha: "m".repeat(40) },
          { path: "other/shared/.github/workflows/lint.yml@v1", sha: head },
        ] },
        { path: ".github/workflows/labeler.yml", event: "pull_request_target" },
        { path: ".github/workflows/branch.yml@refs/heads/renovate/x", event: "push", conclusion: null },
        // Never executed its jobs: a broken file is exactly what this is for.
        { path: ".github/workflows/broken.yml", event: "pull_request", conclusion: "startup_failure" },
        { path: ".github/workflows/gated.yml", event: "pull_request", conclusion: "skipped" },
        { path: ".github/workflows/approval.yml", event: "pull_request", conclusion: "action_required" },
      ],
      "acme/app",
      head,
    );
    assert.deepEqual([...ran].sort(), [
      ".github/workflows/branch.yml",
      ".github/workflows/ci.yml",
      ".github/workflows/reusable-test.yml",
    ]);
  });

  test("note wording and when a human merges", () => {
    const ran: WorkflowCoverage = { path: ".github/workflows/ci.yml", ran: true, publishSignals: [], versionOnly: true };
    assert.equal(workflowCoverageNote([ran]), undefined);
    assert.equal(workflowCoverageNote(undefined), undefined);

    const nightly: WorkflowCoverage = { path: ".github/workflows/nightly.yml", ran: false, publishSignals: [], versionOnly: false };
    const note = workflowCoverageNote([ran, nightly]) ?? "";
    assert.ok(note.startsWith(WORKFLOW_NOTE_PREFIX));
    assert.match(note, /`nightly\.yml` changed, but it didn't run on this PR/);
    assert.match(note, /first real run comes after merge/);
    assert.deepEqual(workflowsNeedingHuman([ran, nightly]), []);

    // A publishing workflow with only a version bump: still merges, with the note.
    const deployBump: WorkflowCoverage = { path: ".github/workflows/deploy.yml", ran: false, publishSignals: ["targets a deployment environment"], versionOnly: true };
    assert.deepEqual(workflowsNeedingHuman([deployBump]), []);
    assert.match(workflowCoverageNote([deployBump]) ?? "", /watch that run/);

    // A publishing workflow changed beyond a version: a human merges.
    const deployEdit = { ...deployBump, versionOnly: false };
    assert.deepEqual(workflowsNeedingHuman([deployEdit]), [deployEdit]);
    assert.match(workflowCoverageNote([deployEdit]) ?? "", /`deploy\.yml` publishes or deploys \(targets a deployment environment\).*leaves the merge to a human/);
    // ...but not when it actually ran on the PR.
    assert.deepEqual(workflowsNeedingHuman([{ ...deployEdit, ran: true }]), []);

    assert.deepEqual(refreshWorkflowNote(["other", `${WORKFLOW_NOTE_PREFIX}stale`], [ran]), ["other"]);
    assert.equal(refreshWorkflowNote([], [nightly]).length, 1);
  });

  test("fetch reads files, runs and only the idle files' contents", async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (_cmd, args) => {
      const joined = args.join(" ");
      calls.push(joined);
      if (joined.includes("/pulls/7/files")) {
        return {
          stdout: JSON.stringify([[
            { filename: ".github/workflows/ci.yml", patch: "-  node-version: 24\n+  node-version: 26" },
            { filename: ".github/workflows/deploy.yml", patch: "-      - run: npx wrangler deploy\n+      - run: npx wrangler deploy --env prod" },
            { filename: "package.json", patch: "" },
          ]]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (joined.includes("/actions/runs?head_sha=abc")) {
        assert.ok(args.includes("--paginate") && args.includes("--slurp"));
        return {
          stdout: JSON.stringify([
            { workflow_runs: [{ path: ".github/workflows/lint.yml", event: "pull_request" }] },
            { workflow_runs: [{ path: ".github/workflows/ci.yml", event: "pull_request" }] },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (joined.includes("/contents/.github/workflows/deploy.yml?ref=abc")) return { stdout: DEPLOY, stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "unexpected", exitCode: 1 };
    };
    const out = await fetchWorkflowCoverage("acme/app", 7, "abc", runner);
    assert.ok("coverage" in out);
    assert.deepEqual(out.coverage.map((w) => [w.path, w.ran, w.versionOnly]), [
      [".github/workflows/ci.yml", true, true],
      [".github/workflows/deploy.yml", false, false],
    ]);
    assert.equal(workflowsNeedingHuman(out.coverage).length, 1);
    assert.equal(calls.filter((c) => c.includes("/contents/")).length, 1);

    // No workflow files: one call, empty coverage.
    const quiet: CommandRunner = async () => ({ stdout: JSON.stringify([{ filename: "package.json" }]), stderr: "", exitCode: 0 });
    assert.deepEqual(await fetchWorkflowCoverage("acme/app", 7, "abc", quiet), { coverage: [] });

    // Runs unreadable: an error, never an assumption.
    const broken: CommandRunner = async (_cmd, args) =>
      args.join(" ").includes("/files")
        ? { stdout: JSON.stringify([{ filename: ".github/workflows/ci.yml", patch: "+x" }]), stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "HTTP 403", exitCode: 1 };
    const err = await fetchWorkflowCoverage("acme/app", 7, "abc", broken);
    assert.ok("error" in err && /workflow runs: HTTP 403/.test(err.error));
  });
});

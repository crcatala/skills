import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { formatDiscoverHuman, formatUnrecognizedBodies } from "../scripts/commands/discover.ts";
import {
  classifyRenovatePr as classifyPr,
  parseRenovateUpdateTable,
  renovateVersionFromBody,
  versionCore,
} from "../scripts/lib/sources/renovate.ts";
import { describeDependency } from "../scripts/lib/run-view.ts";
import type { DiscoverResult, DiscoveredPr, PrStateRecord } from "../scripts/lib/types.ts";

// Real Renovate bodies (trimmed after the table, debug comment kept). When
// Renovate changes its format, add the new body here rather than editing these.
const fixture = (name: string): string =>
  readFileSync(join(import.meta.dirname, "fixtures", "renovate-bodies", `${name}.md`), "utf8");

function classify(title: string, headRef: string, body: string) {
  return classifyPr({
    title,
    body,
    labels: ["dependencies"],
    headRef,
    autoMergeEnabled: false,
    mergeable: "MERGEABLE",
    effectiveFailingChecks: [],
    prioritizeOsv: true,
  });
}

describe("Renovate update table", () => {
  test("parses the current format (caret ranges, → arrow, no Update column)", () => {
    const rows = parseRenovateUpdateTable(fixture("js-dependencies-zerox"));
    assert.ok(rows);
    assert.equal(rows.length, 5);
    assert.deepEqual(rows[2], { package: "three", from: "^0.186.1", to: "^0.187.0" });
    assert.equal(rows[0].package, "@cloudflare/vite-plugin");
  });

  test("parses the legacy format (Update column, -> arrow)", () => {
    const rows = parseRenovateUpdateTable(fixture("legacy-update-column"));
    assert.deepEqual(rows, [
      { package: "eslint", from: "8.57.0", to: "9.0.0", updateType: "major" },
    ]);
  });

  test("reads unlinked Change cells and extra columns (GitHub Actions node-version)", () => {
    const rows = parseRenovateUpdateTable(fixture("actions-node-runtime"));
    assert.deepEqual(rows, [{ package: "node", from: "24", to: "26", updateType: "major" }]);
  });

  test("a table without versions is still recognized (lock file maintenance)", () => {
    const rows = parseRenovateUpdateTable(fixture("lock-file-maintenance"));
    assert.deepEqual(rows, [{ package: "lockFileMaintenance" }]);
  });

  test("ignores tables inside the release notes (format drift stays visible)", () => {
    assert.equal(parseRenovateUpdateTable(fixture("release-notes-table")), null);
    const c = classify("chore(deps): update dependency foo", "renovate/foo", fixture("release-notes-table"));
    assert.equal(c.bodyFormat, "unrecognized");
    assert.equal(c.isGrouped, false);
    assert.equal(c.isZeroX, false);
  });

  test("keeps escaped pipes inside a cell (widened ranges)", () => {
    const body = "| Package | Change |\n|---|---|\n| foo | `^1.0.0` → `^1.0.0 \\|\\| ^2.0.0` |\n";
    assert.deepEqual(parseRenovateUpdateTable(body), [
      { package: "foo", from: "^1.0.0", to: "^1.0.0 || ^2.0.0" },
    ]);
    const c = classify("chore(deps): update dependency foo", "renovate/foo", body);
    assert.equal(c.bodyFormat, "table");
    assert.equal(c.isMajor, true);
  });

  test("returns null when there is no table with a Change column", () => {
    assert.equal(parseRenovateUpdateTable("Bumps foo from 1.0 to 2.0."), null);
    assert.equal(parseRenovateUpdateTable("| `node` | major |"), null);
  });

  test("versionCore strips range prefixes and rejects digests", () => {
    assert.deepEqual(versionCore("^0.186.1"), [0, 186]);
    assert.deepEqual(versionCore("~> 4.2"), [4, 2]);
    assert.deepEqual(versionCore("v5"), [5, undefined]);
    assert.deepEqual(versionCore(">= 22.0.0 < 27"), [22, 0]);
    assert.deepEqual(versionCore("5.20261125.1"), [5, 20261125]);
    assert.deepEqual(versionCore("0.2.x"), [0, 2]);
    assert.deepEqual(versionCore("1.x"), [1, undefined]);
    assert.deepEqual(versionCore("^1.0.0 || ^2.0.0"), [2, 0]);
    assert.deepEqual(versionCore('"~> 4.0"'), [4, 0]);
    assert.deepEqual(versionCore('"2.21.2"'), [2, 21]);
    assert.deepEqual(versionCore("'~> 4.2'"), [4, 2]);
    assert.deepEqual(versionCore('"~> 4.0", ">= 4.0.1"'), [4, 0]);
    assert.equal(versionCore("<3,>=2.28"), null);
    assert.equal(versionCore("abc1234"), null);
    assert.equal(versionCore("1a2b3c4"), null);
    assert.equal(versionCore(undefined), null);
  });

  test("reads the Renovate version from the hidden debug comment", () => {
    assert.equal(renovateVersionFromBody(fixture("js-dependencies-zerox")), "45.12.0");
    assert.equal(renovateVersionFromBody("<!--renovate-debug:not-json-->"), undefined);
    assert.equal(renovateVersionFromBody("no comment"), undefined);
    const junk = Buffer.from(JSON.stringify({ updatedInVer: "1.0\n**pwned**" })).toString("base64");
    assert.equal(renovateVersionFromBody(`<!--renovate-debug:${junk}-->`), undefined);
  });
});

describe("classifyPr with real Renovate bodies", () => {
  test("a 0.x minor inside a group is a breaking 0.x bump (three 0.186 → 0.187)", () => {
    const c = classify("fix(deps): update js dependencies", "renovate/js-dependencies", fixture("js-dependencies-zerox"));
    assert.equal(c.bodyFormat, "table");
    assert.equal(c.isZeroX, true);
    assert.equal(c.isMajor, false);
    assert.equal(c.isGrouped, true);
    assert.equal(c.priority, "minor-0x");
  });

  test("a multi-package table is grouped even when the title does not say so", () => {
    const c = classify("chore(deps): update type definitions", "renovate/type-definitions", fixture("type-definitions-grouped"));
    assert.equal(c.isGrouped, true);
    assert.equal(c.isZeroX, true, "@types/three 0.186 → 0.187");
    assert.equal(c.updates?.length, 3);
  });

  test("majors come from the version change without an Update column", () => {
    const c = classify("chore(deps): update dependency @types/node to v26", "renovate/major-type-definitions", fixture("types-node-major"));
    assert.equal(c.isMajor, true);
    assert.equal(c.isGrouped, false);
    assert.equal(c.priority, "major");
  });

  test("runtime priority still wins for typescript", () => {
    const c = classify("chore(deps): update dependency typescript to v7", "renovate/typescript-7.x", fixture("typescript-major"));
    assert.equal(c.isMajor, true);
    assert.equal(c.priority, "runtime");
  });

  test("an empty table or unreadable versions are flagged, not trusted", () => {
    const empty = classify("chore(deps): update foo", "renovate/foo", "| Package | Change |\n|---|---|\n");
    assert.equal(empty.bodyFormat, "unrecognized");
    const odd = classify("chore(deps): update foo", "renovate/foo", "| Package | Change |\n|---|---|\n| foo | `latest` → `next` |\n");
    assert.equal(odd.bodyFormat, "unrecognized");
    const lock = classify("chore(deps): lock file maintenance", "renovate/lock-file-maintenance", fixture("lock-file-maintenance"));
    assert.equal(lock.bodyFormat, "table");
  });

  test("x-ranges are read as versions (0.1.x → 0.2.x is a breaking 0.x bump)", () => {
    const c = classify("chore(deps): update foo", "renovate/foo", "| Package | Change |\n|---|---|\n| foo | `0.1.x` → `0.2.x` |\n");
    assert.equal(c.bodyFormat, "table");
    assert.equal(c.priority, "minor-0x");
  });

  test("digests are never majors, with or without an Update column", () => {
    const typed = classify(
      "chore(deps): update foo digest",
      "renovate/foo-digest",
      "| Package | Update | Change |\n|---|---|---|\n| foo | digest | `8765432` → `1234567` |\n",
    );
    assert.equal(typed.bodyFormat, "table");
    assert.equal(typed.isMajor, false);
    const untyped = classify(
      "chore(deps): update foo digest",
      "renovate/foo-digest",
      "| Package | Change |\n|---|---|\n| foo | `8765432` → `1234567` |\n",
    );
    assert.equal(untyped.bodyFormat, "table");
    assert.equal(untyped.isMajor, false);
  });

  test("an explicit Update type beats the version comparison", () => {
    const c = classify(
      "chore(deps): roll back foo",
      "renovate/foo-rollback",
      "| Package | Update | Change |\n|---|---|---|\n| foo | rollback | `3.0.0` -> `2.9.0` |\n",
    );
    assert.equal(c.isMajor, false);
  });

  test("a parsed table silences the legacy body patterns (0.x patch in -> format)", () => {
    const body = "| Package | Type | Update | Change |\n|---|---|---|---|\n| foo | dependencies | patch | `0.3.1` -> `0.3.2` |\n";
    const c = classify("chore(deps): update dependency foo", "renovate/foo", body);
    assert.equal(c.bodyFormat, "table");
    assert.equal(c.isZeroX, false);
    assert.equal(c.priority, "other");
  });

  test("parses quoted Bundler Gemfile ranges/pins and strips changelog links (D54)", () => {
    const ranged = parseRenovateUpdateTable(fixture("ruby-gemfile-quoted-range"));
    assert.deepEqual(ranged, [{ package: "js_from_routes", from: "~> 4.0", to: "~> 5.0" }]);
    const cRange = classify(
      "chore(deps): update dependency js_from_routes to v5",
      "renovate/js_from_routes-5.x",
      fixture("ruby-gemfile-quoted-range"),
    );
    assert.equal(cRange.bodyFormat, "table");
    assert.equal(cRange.isMajor, true);
    assert.equal(cRange.priority, "major");

    const pinned = parseRenovateUpdateTable(fixture("ruby-gemfile-quoted-pin"));
    assert.deepEqual(pinned, [{ package: "json", from: "2.21.2", to: "3.2.0" }]);
    const cPin = classify(
      "chore(deps): update dependency json to v3",
      "renovate/json-3.x",
      fixture("ruby-gemfile-quoted-pin"),
    );
    assert.equal(cPin.bodyFormat, "table");
    assert.equal(cPin.isMajor, true);
    assert.equal(cPin.priority, "major");

    const grouped = parseRenovateUpdateTable(fixture("ruby-dependencies-grouped"));
    assert.deepEqual(
      grouped?.map((r) => r.package),
      ["bootsnap", "brakeman", "puma", "rails", "solid_queue"],
    );

    // Compound quoted Bundler constraints stay balanced in both parser and report display.
    const compoundBody =
      '| Package | Change |\n|---|---|\n| [foo](https://example.com/foo) | `"~> 4.0", ">= 4.0.1"` → `"~> 5.0", ">= 5.0.1"` |\n';
    const compoundRows = parseRenovateUpdateTable(compoundBody);
    assert.deepEqual(compoundRows, [
      { package: "foo", from: '"~> 4.0", ">= 4.0.1"', to: '"~> 5.0", ">= 5.0.1"' },
    ]);
    const cCompound = classify("chore(deps): update dependency foo to v5", "renovate/foo-5.x", compoundBody);
    assert.equal(cCompound.bodyFormat, "table");
    assert.equal(cCompound.isMajor, true);
    const label = describeDependency(
      { title: "chore(deps): update dependency foo to v5" } as PrStateRecord,
      { updates: compoundRows } as DiscoveredPr,
    );
    assert.deepEqual(label, {
      name: "foo",
      from: '"~> 4.0", ">= 4.0.1"',
      to: '"~> 5.0", ">= 5.0.1"',
    });
    const singleLabel = describeDependency(
      { title: "chore(deps): update dependency js_from_routes to v5" } as PrStateRecord,
      { updates: [{ package: "js_from_routes", from: '"~> 4.0"', to: '"~> 5.0"' }] } as DiscoveredPr,
    );
    assert.deepEqual(singleLabel, { name: "js_from_routes", from: "4.0", to: "5.0" });
  });

  test("grouped ecosystem PRs do not classify as runtime (D55)", () => {
    const rubyDeps = classify(
      "chore(deps): update ruby dependencies",
      "renovate/ruby-dependencies",
      fixture("ruby-dependencies-grouped"),
    );
    assert.equal(rubyDeps.bodyFormat, "table");
    assert.equal(rubyDeps.isRuntime, false);
    assert.equal(rubyDeps.isGrouped, true);
    assert.equal(rubyDeps.priority, "grouped");

    // Even a custom group titled "update ruby" with non-runtime packages stays grouped.
    const customRubyGroup = classify(
      "chore(deps): update ruby",
      "renovate/ruby",
      fixture("ruby-dependencies-grouped"),
    );
    assert.equal(customRubyGroup.isRuntime, false);
    assert.equal(customRubyGroup.priority, "grouped");

    // Plural ecosystem nouns in the title also fail closed when the body is unparsed.
    const pythonPackages = classify("chore(deps): update python packages", "renovate/python-packages", "");
    assert.equal(pythonPackages.isRuntime, false);

    // An actual Ruby runtime bump still classifies as runtime.
    const rubyRuntime = classify(
      "chore(deps): update dependency ruby to v4.0.10",
      "renovate/ruby-version",
      "| Package | Update | Change |\n|---|---|---|\n| ruby | patch | `4.0.6` -> `4.0.10` |\n",
    );
    assert.equal(rubyRuntime.isRuntime, true);
    assert.equal(rubyRuntime.priority, "runtime");

    // Registry-prefixed official runtime images stay runtime too.
    for (const image of ["public.ecr.aws/docker/library/node", "docker.io/node"]) {
      const regNode = classify(
        "chore(deps): update node.js to v24",
        "renovate/node-24.x",
        `| Package | Change |\n|---|---|\n| ${image} | \`22-slim\` → \`24-slim\` |\n`,
      );
      assert.equal(regNode.bodyFormat, "table");
      assert.equal(regNode.isRuntime, true, image);
      assert.equal(regNode.priority, "runtime", image);
    }
  });

  test("an unrecognized body falls back to title/branch hints and says so", () => {
    const c = classify("chore(deps): update dependency foo to v3", "renovate/foo-3.x", "Some future body format.");
    assert.equal(c.bodyFormat, "unrecognized");
    assert.equal(c.isMajor, true, "title hint still applies");
    assert.equal(c.updates, undefined);
    assert.equal(classify("x", "renovate/x", "  ").bodyFormat, "empty");
  });
});

describe("unrecognized body warnings", () => {
  test("discover output flags the PR and names the Renovate version", () => {
    const pr = {
      repo: "acme/app",
      number: 7,
      title: "chore(deps): update dependency foo to v3",
      priority: "major",
      priorityRank: 3,
      bodyFormat: "unrecognized",
      renovateVersion: "46.0.0",
      requiresHumanMerge: false,
      effectiveFailingChecks: [],
      effectivePendingChecks: [],
      skipReason: null,
    } as unknown as DiscoveredPr;
    const result = {
      generatedAt: "2026-12-02T00:00:00Z",
      scope: { mode: "repo", repos: ["acme/app"] },
      totals: {
        reposScanned: 1,
        reposWithRedBase: 0,
        prsFound: 1,
        actionable: 1,
        skippedCooldown: 0,
        skippedActionAge: 0,
        skippedAlreadyHeld: 0,
        skippedAutomergeGreen: 0,
        osvCount: 0,
        unrecognizedBodies: 1,
      },
      repos: [{ repo: "acme/app", defaultBranchRed: false, prs: [pr] }],
      queue: [pr],
    } as unknown as DiscoverResult;
    const human = formatDiscoverHuman(result);
    assert.match(human, /Warning: 1 PR \(acme\/app#7\) written by Renovate 46\.0\.0/);
    assert.match(human, /acme\/app#7 .*\[body-unparsed\]/);
    assert.equal(
      formatUnrecognizedBodies([
        { repo: "a/b", number: 1 },
        { repo: "a/b", number: 2 },
      ]),
      "2 PRs (a/b#1, a/b#2)",
    );
  });
});

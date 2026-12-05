import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { renderReportMarkdown, type ReportPrEntry } from "../scripts/commands/report.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectNodeFloor,
  detectNodeFloorInDir,
  minNodeMajorFromRange,
  refreshTypesNodeNote,
  typesNodeAheadNote,
} from "../scripts/lib/node-floor.ts";

describe("node floor", () => {
  test("reads the lowest major a semver range allows", () => {
    assert.equal(minNodeMajorFromRange(">=22"), 22);
    assert.equal(minNodeMajorFromRange(">=22.19.0"), 22);
    assert.equal(minNodeMajorFromRange("^22.21.0 || >=24.0.0"), 22);
    assert.equal(minNodeMajorFromRange(">=24 || ^20.19"), 20);
    assert.equal(minNodeMajorFromRange("~18.17.0"), 18);
    assert.equal(minNodeMajorFromRange("22.x"), 22);
    assert.equal(minNodeMajorFromRange(">=18 <25"), 18);
    assert.equal(minNodeMajorFromRange("18 - 22"), 18);
    assert.equal(minNodeMajorFromRange(">21"), 22);
    assert.equal(minNodeMajorFromRange(">21.5"), 21);
    assert.equal(minNodeMajorFromRange("v20.11.1"), 20);
    // Comparators in one set all apply: the highest lower bound wins.
    assert.equal(minNodeMajorFromRange(">=18 >=22"), 22);
    assert.equal(minNodeMajorFromRange(">=18 >=22 || >=20"), 20);
    assert.equal(minNodeMajorFromRange(">21.x"), 22);
    assert.equal(minNodeMajorFromRange(">21.*"), 22);
    assert.equal(minNodeMajorFromRange("^22.0.0-rc.1"), 22);
    assert.equal(minNodeMajorFromRange("20.0.0-beta.1 - 24"), 20);
    assert.equal(minNodeMajorFromRange("*"), undefined);
    assert.equal(minNodeMajorFromRange("lts"), undefined);
  });

  test("prefers engines.node, then .nvmrc, then .node-version", () => {
    assert.deepEqual(
      detectNodeFloor({ packageJson: JSON.stringify({ engines: { node: ">=22" } }), nvmrc: "24\n" }),
      { major: 22, source: "engines.node" },
    );
    assert.deepEqual(detectNodeFloor({ packageJson: "{}", nvmrc: "v20.11.0\n" }), { major: 20, source: ".nvmrc" });
    assert.deepEqual(detectNodeFloor({ packageJson: "not json", nodeVersion: "18" }), { major: 18, source: ".node-version" });
    assert.equal(detectNodeFloor({ nvmrc: "lts/*" }), undefined);
    assert.equal(detectNodeFloor({}), undefined);
  });

  test("notes @types/node only when its major is above the floor", () => {
    const floor = { major: 22, source: "engines.node" } as const;
    const row = (to: string) => [{ package: "@types/node", from: "^22.20.1", to }];
    assert.equal(typesNodeAheadNote(row("^22.21.0"), floor), undefined);
    assert.equal(typesNodeAheadNote([{ package: "vitest", to: "^5.0.0" }], floor), undefined);
    assert.equal(typesNodeAheadNote(row("^26.0.0"), undefined), undefined);
    const one = typesNodeAheadNote(row("^23.0.0"), floor);
    assert.match(one ?? "", /catches Node 23 APIs/);
    assert.match(one ?? "", /newer than the oldest supported Node \(22, from `engines\.node`\)/);
    const fromNvmrc = typesNodeAheadNote(row("^26.0.0"), { major: 22, source: ".nvmrc" });
    assert.match(fromNvmrc ?? "", /newer than the repo's Node version \(22, from `\.nvmrc`\)/);
    assert.doesNotMatch(fromNvmrc ?? "", /oldest supported/);
    const many = typesNodeAheadNote(row("26.6.10"), floor);
    assert.match(many ?? "", /Node 23–26 APIs/);
    assert.match(many ?? "", /"allowedVersions": "<23"/);
  });

  test("no note when the PR stays within a major the repo already uses", () => {
    // A patch on @types/node 26 in a repo whose floor is 24: the gap predates the PR.
    const floor = { major: 24, source: "engines.node" } as const;
    const patch = [{ package: "@types/node", from: "26.6.6", to: "26.6.11" }];
    assert.equal(typesNodeAheadNote(patch, floor), undefined);
    const ranged = [{ package: "@types/node", from: "^25.0.0", to: "^25.3.0" }];
    assert.equal(typesNodeAheadNote(ranged, floor), undefined);
    // A new major still gets one, also when the old one was already above the floor.
    const major = [{ package: "@types/node", from: "^25.0.0", to: "^26.0.0" }];
    assert.match(typesNodeAheadNote(major, floor) ?? "", /Node 25–26 APIs/);
    // Unknown `from` (unparsed body): keep the note rather than drop it.
    assert.ok(typesNodeAheadNote([{ package: "@types/node", to: "^26.0.0" }], floor));
    // refresh drops a note discovery added before this rule.
    assert.deepEqual(refreshTypesNodeNote(["`@types/node` stale"], patch, floor), []);
  });

  test("the report lists notes for PRs it worked, not for skipped ones", () => {
    const entry = (prNumber: number, phase: ReportPrEntry["state"]["phase"]): ReportPrEntry => ({
      state: { repo: "acme/app", prNumber, phase, notes: [`note for #${prNumber}`], proofFiles: [], updatedAt: "x" },
      prDir: `/tmp/prs/${prNumber}`,
      verifier: null,
    });
    const md = renderReportMarkdown(null, null, [entry(1, "merged-clean"), entry(2, "skipped")], "Merged: 1");
    assert.match(md, /## Notes \(no action needed to merge\)\n\n- acme\/app#1: note for #1\n/);
    assert.doesNotMatch(md, /note for #2/);
    assert.doesNotMatch(renderReportMarkdown(null, null, [], "Merged: 0"), /## Notes/);
  });

  test("refreshes the @types/node note from a checkout and keeps other notes", () => {
    const dir = mkdtempSync(join(tmpdir(), "renovate-deps-floor-"));
    try {
      writeFileSync(join(dir, ".nvmrc"), "v24.1.0\n");
      assert.deepEqual(detectNodeFloorInDir(dir), { major: 24, source: ".nvmrc" });
      const updates = [{ package: "@types/node", from: "^22.0.0", to: "^26.0.0" }];
      const stale = "`@types/node` 26 is newer than the oldest supported Node (22, ...";
      const refreshed = refreshTypesNodeNote([stale, "other"], updates, detectNodeFloorInDir(dir));
      assert.equal(refreshed.length, 2);
      assert.equal(refreshed[0], "other");
      assert.match(refreshed[1], /the repo's Node version \(24, from `\.nvmrc`\)/);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ engines: { node: ">=26" } }));
      assert.deepEqual(refreshTypesNodeNote([stale, "other"], updates, detectNodeFloorInDir(dir)), ["other"]);
      assert.deepEqual(refreshTypesNodeNote(undefined, undefined, undefined), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

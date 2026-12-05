import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { renderReportMarkdown } from "../scripts/commands/report.ts";
import { computeSkillBuild, formatSkillBuild, tryComputeSkillBuild } from "../scripts/lib/skill-build.ts";
import type { RunMeta } from "../scripts/lib/types.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-build-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeSkill(root: string): void {
  mkdirSync(join(root, "scripts", "lib"), { recursive: true });
  mkdirSync(join(root, "references"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, "SKILL.md"), "# skill\n");
  writeFileSync(join(root, "references", "a.md"), "ref\n");
  writeFileSync(join(root, "scripts", "cli.ts"), "cli\n");
  writeFileSync(join(root, "scripts", "lib", "x.ts"), "x\n");
  writeFileSync(join(root, "test", "x.test.ts"), "test\n");
}

describe("skill build id", () => {
  test("identical copies share an id; a changed script changes it", () => {
    const a = join(mkTemp(), "skill");
    const b = join(mkTemp(), "skill");
    makeSkill(a);
    makeSkill(b);
    const idA = computeSkillBuild(a);
    assert.equal(idA.files, 4);
    assert.equal(computeSkillBuild(b).id, idA.id);

    writeFileSync(join(b, "scripts", "lib", "x.ts"), "x changed\n");
    assert.notEqual(computeSkillBuild(b).id, idA.id);
  });

  test("tests, dotfiles and node_modules do not count", () => {
    const root = join(mkTemp(), "skill");
    makeSkill(root);
    const before = computeSkillBuild(root).id;
    writeFileSync(join(root, "test", "x.test.ts"), "edited test\n");
    writeFileSync(join(root, "scripts", ".DS_Store"), "junk");
    mkdirSync(join(root, "scripts", "node_modules", "dep"), { recursive: true });
    writeFileSync(join(root, "scripts", "node_modules", "dep", "index.js"), "dep");
    assert.equal(computeSkillBuild(root).id, before);
  });

  test("renaming a file changes the id even with the same contents", () => {
    const root = join(mkTemp(), "skill");
    makeSkill(root);
    const before = computeSkillBuild(root).id;
    rmSync(join(root, "references", "a.md"));
    writeFileSync(join(root, "references", "b.md"), "ref\n");
    assert.notEqual(computeSkillBuild(root).id, before);
  });

  test("reports the resolved path, so a symlinked install shows its target", () => {
    const tmp = mkTemp();
    const real = join(tmp, "checkout");
    makeSkill(real);
    const link = join(tmp, "installed");
    symlinkSync(real, link);
    const build = computeSkillBuild(link);
    assert.equal(build.path, computeSkillBuild(real).path);
    assert.ok(!build.path.endsWith("installed"));
  });

  test("a missing directory yields no stamp instead of failing the run", () => {
    assert.equal(tryComputeSkillBuild(join(mkTemp(), "absent")), undefined);
    assert.equal(formatSkillBuild(undefined), null);
  });

  test("the report header names the build", () => {
    const meta: RunMeta = {
      runId: "20261204-000000-abcdef",
      startedAt: "2026-12-04T00:00:00.000Z",
      mode: "dry-run",
      scope: { repos: ["acme/app"] },
      stateDir: "/tmp/run",
      configSources: ["built-in defaults"],
      skill: { id: "0123456789ab", path: "/skills/renovate-update-dependencies", files: 40 },
    };
    const md = renderReportMarkdown(meta, null, [], "Merged: 0");
    assert.match(md, /> \*\*Skill:\*\* build 0123456789ab \(\/skills\/renovate-update-dependencies\)/);
  });
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { describeTampering, snapshotVerifierInputs } from "../scripts/lib/verifier-guard.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "verifier-guard-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-qm", "init");
  return dir;
}

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });

describe("snapshotVerifierInputs", () => {
  test("an untouched repo, and git status, report no tampering", async () => {
    const dir = repo();
    const before = await snapshotVerifierInputs(dir, undefined);
    git(dir, "status");
    assert.equal(describeTampering(before, await snapshotVerifierInputs(dir, undefined)), null);
  });

  const cases: Array<[string, (dir: string) => void, RegExp]> = [
    ["a planted hook", (d) => {
      mkdirSync(join(d, ".git", "hooks"), { recursive: true });
      writeFileSync(join(d, ".git", "hooks", "pre-push"), "#!/bin/sh\n");
    }, /git metadata changed \(git-dir\/hooks\/pre-push\)/],
    ["core.hooksPath", (d) => git(d, "config", "core.hooksPath", "/tmp/evil"), /git-dir\/config/],
    ["a staged-then-restored change", (d) => {
      writeFileSync(join(d, "a.txt"), "two\n");
      git(d, "add", "a.txt");
      writeFileSync(join(d, "a.txt"), "one\n");
    }, /git metadata changed \(index\)/],
    ["a file hidden via info/exclude", (d) => {
      mkdirSync(join(d, ".git", "info"), { recursive: true });
      writeFileSync(join(d, ".git", "info", "exclude"), "hidden.txt\n");
      writeFileSync(join(d, "hidden.txt"), "x\n");
    }, /git-dir\/info\/exclude/],
  ];
  for (const [name, tamper, expected] of cases) {
    test(`detects ${name}`, async () => {
      const dir = repo();
      const before = await snapshotVerifierInputs(dir, undefined);
      tamper(dir);
      assert.match(describeTampering(before, await snapshotVerifierInputs(dir, undefined)) ?? "", expected);
    });
  }

  test("covers the shared common dir from a linked worktree", async () => {
    const dir = repo();
    const wt = join(dir, "..", `${dir.split("/").pop()}-wt`);
    dirs.push(wt);
    git(dir, "worktree", "add", "-q", wt);
    const before = await snapshotVerifierInputs(wt, undefined);
    writeFileSync(join(dir, ".git", "hooks", "pre-push"), "#!/bin/sh\n");
    assert.match(describeTampering(before, await snapshotVerifierInputs(wt, undefined)) ?? "", /common-dir\/hooks\/pre-push/);
  });
});

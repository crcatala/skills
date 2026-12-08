import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parseHarnessSpec } from "../scripts/lib/harnesses.ts";

const CLI_PATH = new URL("../scripts/cli.ts", import.meta.url).pathname;

function runCli(args: string[], env: Record<string, string> = {}): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return { stdout: `${e.stdout ?? ""}${e.stderr ?? ""}`, status: e.status ?? 1 };
  }
}

describe("prune-dependencies harnesses & CLI integration", () => {
  test("parseHarnessSpec supports @effort and :effort forms and guards verifier=self", () => {
    assert.deepEqual(parseHarnessSpec("codex:gpt-6.2-sol@high", "verifier"), {
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
    });
    assert.deepEqual(parseHarnessSpec("codex:gpt-6.2-sol:high", "verifier"), {
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
    });
    assert.deepEqual(parseHarnessSpec("pi:anthropic/claude-sonnet-5-5@medium", "worker"), {
      harness: "pi",
      model: "anthropic/claude-sonnet-5-5",
      effort: "medium",
    });
    assert.deepEqual(parseHarnessSpec("self", "worker"), { harness: "self" });
    assert.throws(() => parseHarnessSpec("self", "verifier"), /cannot be "self"/);
    assert.throws(() => parseHarnessSpec("unknown:foo"), /Unsupported harness/);
  });

  test("CLI rejects unknown options with exit code 2", () => {
    const res = runCli(["init-run", "--bogus-flag"]);
    assert.equal(res.status, 2);
    assert.match(res.stdout, /Unknown option --bogus-flag/);
  });

  test("CLI end-to-end: init-run -> emit audit + native verifier -> finalize", () => {
    const tmp = mkdtempSync(join(tmpdir(), "prune-cli-"));
    try {
      const stateRoot = join(tmp, "state");
      const initRes = runCli([
        "init-run",
        "--audit-only",
        "--repo",
        "acme/demo",
        "--state-root",
        stateRoot,
      ]);
      assert.equal(initRes.status, 0);
      const initJson = JSON.parse(initRes.stdout) as { runId: string; runDir: string };
      assert.ok(initJson.runId);

      // Emit repo audit with shortlist JSON
      const shortlistPath = join(tmp, "shortlist.json");
      writeFileSync(
        shortlistPath,
        JSON.stringify([
          {
            slug: "kleur",
            packageName: "kleur",
            ecosystem: "npm",
            role: "runtime",
            verdict: "replace-native",
            payoff: "medium",
            effort: "low",
            risk: "low",
            confidence: "high",
            reason: "Node 22 has util.styleText",
          },
        ]),
      );
      const repoEmit = runCli([
        "emit",
        "--run-dir",
        initJson.runDir,
        "--repo",
        "acme/demo",
        "--repo-phase",
        "audited",
        "--audit-json",
        shortlistPath,
        "--direct-deps",
        "10",
      ]);
      assert.equal(repoEmit.status, 0);

      // Emit native verifier verdict
      const sha = "c".repeat(40);
      const verifierFile = join(tmp, "verifier.md");
      writeFileSync(verifierFile, `VERDICT: APPROVE\nHEAD_SHA: ${sha}\nSUMMARY: Solid proof.\n`);
      const vEmit = runCli([
        "emit",
        "--run-dir",
        initJson.runDir,
        "--repo",
        "acme/demo",
        "--slug",
        "kleur",
        "--phase",
        "verifying",
        "--head-sha",
        sha,
        "--verifier-file",
        verifierFile,
      ]);
      assert.equal(vEmit.status, 0);
      const vJson = JSON.parse(vEmit.stdout) as { verifier?: { verdict: string; headSha: string } };
      assert.equal(vJson.verifier?.verdict, "APPROVE");
      assert.equal(vJson.verifier?.headSha, sha);

      // Init a follow-up run with --from-audit
      const followUp = runCli([
        "init-run",
        "--dry-run",
        "--from-audit",
        initJson.runId,
        "--state-root",
        stateRoot,
        "--skip-preflight",
      ]);
      assert.equal(followUp.status, 0);
      const followJson = JSON.parse(followUp.stdout) as {
        auditCandidates?: Array<{ repo: string; candidate: { slug: string } }>;
      };
      assert.equal(followJson.auditCandidates?.length, 1);
      assert.equal(followJson.auditCandidates?.[0].candidate.slug, "kleur");

      // Finalize both runs
      assert.equal(runCli(["finalize", "--run-dir", initJson.runDir]).status, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

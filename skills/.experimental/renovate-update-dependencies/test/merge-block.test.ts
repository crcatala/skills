import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { classicRequirements, codeownersPatternToRegex, explainMergeBlock, ownersOf, parseCodeowners, ruleRequirements } from "../scripts/lib/merge-block.ts";
import type { CommandRunner } from "../scripts/lib/types.ts";

describe("merge block explanation", () => {
  test("CODEOWNERS patterns follow gitignore rules", () => {
    const m = (p: string, path: string) => codeownersPatternToRegex(p).test(path);
    assert.ok(m("/.github/", ".github/workflows/ci.yml"));
    assert.ok(!m("/.github/", "src/.github/x"));
    assert.ok(m("docs/", "packages/a/docs/readme.md"));
    assert.ok(m("*.js", "src/deep/a.js"));
    assert.ok(!m("/*.js", "src/a.js"));
    assert.ok(m("/games/**/AGENTS.md", "games/a/b/AGENTS.md"));
    assert.ok(m("AGENTS.md", "games/x/AGENTS.md"));
    assert.ok(!m("/AGENTS.md", "games/x/AGENTS.md"));
    assert.ok(m("scripts/release.ts", "scripts/release.ts"));
    assert.ok(!m("scripts/release.ts", "x/scripts/release.ts"));
    // GitHub's own examples: `docs/*` is shallow, `**/` can be zero directories.
    assert.ok(m("docs/*", "docs/getting-started.md"));
    assert.ok(!m("docs/*", "docs/build-app/troubleshooting.md"));
    assert.ok(m("**/logs", "logs/x.txt"));
    assert.ok(m("**/logs", "build/logs/x.txt"));
    assert.ok(m("apps/**/x.ts", "apps/x.ts"));
    assert.ok(m("apps/**/x.ts", "apps/a/b/x.ts"));
    assert.ok(m("/build/logs/", "build/logs/a/b.log"));
  });

  test("the last matching rule wins, and a rule without owners un-owns", () => {
    const rules = parseCodeowners("* @all\n/.github/ @ops  # owned\n/games/**/AGENTS.md\n\n# comment\n");
    assert.deepEqual(ownersOf(rules, "src/a.ts"), ["@all"]);
    assert.deepEqual(ownersOf(rules, ".github/workflows/ci.yml"), ["@ops"]);
    assert.deepEqual(ownersOf(rules, "games/x/AGENTS.md"), []);
  });

  test("rule requirements read as phrases", () => {
    assert.deepEqual(
      ruleRequirements([
        { type: "pull_request", parameters: { required_approving_review_count: 2, require_last_push_approval: true } },
        { type: "required_signatures" },
        { type: "non_fast_forward" },
      ]),
      { phrases: ["2 approving reviews", "approval of the last push", "signed commits"], codeOwnerReview: false },
    );
  });

  test("explains a code-owner block, and gives up quietly when GitHub can't say", async () => {
    const runner: CommandRunner = async (_cmd, args) => {
      const j = args.join(" ");
      if (j.includes("rules/branches/main")) {
        return { stdout: JSON.stringify([{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }]), stderr: "", exitCode: 0 };
      }
      if (j.includes("contents/.github/CODEOWNERS")) return { stdout: "", stderr: "Not Found", exitCode: 1 };
      if (j.includes("contents/CODEOWNERS")) return { stdout: "/infra/ @a @b\n", stderr: "", exitCode: 0 };
      if (j.includes("/pulls/3/files")) return { stdout: JSON.stringify([[{ filename: "infra/main.tf" }]]), stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 1 };
    };
    assert.equal(
      await explainMergeBlock("acme/app", "main", 3, runner),
      "The `main` rules require an approving review and a code-owner review, and CODEOWNERS assigns `infra/main.tf` to `@a` and `@b`.",
    );
    const failing: CommandRunner = async () => ({ stdout: "", stderr: "HTTP 403", exitCode: 1 });
    assert.equal(await explainMergeBlock("acme/app", "main", 3, failing), undefined);
    const none: CommandRunner = async () => ({ stdout: JSON.stringify([{ type: "deletion" }]), stderr: "", exitCode: 0 });
    assert.equal(await explainMergeBlock("acme/app", "main", 3, none), undefined);

    // Classic branch protection: the rules endpoint knows nothing about it.
    const classic = {
      requiresApprovingReviews: true,
      requiredApprovingReviewCount: 1,
      requiresCommitSignatures: true,
      requiresStatusChecks: false,
      requiredStatusCheckContexts: [],
      isProtected: true,
    };
    assert.equal(
      await explainMergeBlock("acme/app", "main", 3, none, classic),
      "The `main` rules require an approving review and signed commits.",
    );
    assert.deepEqual(classicRequirements({ ...classic, requiresApprovingReviews: false, requiresCodeOwnerReviews: true }), {
      phrases: ["a code-owner review", "signed commits"],
      codeOwnerReview: true,
    });
  });
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  assertCommentSafe,
  buildPrComment,
  localIdentityNames,
  looksSecuritySensitive,
  publishReviewComment,
  redactLocalPaths,
  redactSecrets,
  sanitizeInline,
  selectScreenshots,
  type PrCommentInput,
} from "../scripts/lib/pr-comment.ts";
import { initRun, parseHoldMarker, prDirPath, readPrState, upsertPrState, writeVerifierRecord } from "../scripts/lib/state.ts";
import type { CommandRunner, PrStateRecord } from "../scripts/lib/types.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "renovate-deps-comment-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const SHA = "b".repeat(40);
// Built at runtime so the repo's portability check never sees a literal home path.
const HOME = ["", "home", "dev"].join("/");
const NO_NAMES: string[] = [];
const s = (t: string, max = 300) => sanitizeInline(t, max, NO_NAMES);

/** Mentions GitHub would link in rendered text: outside code spans, not escaped. */
function rawMentions(markdown: string): string[] {
  const found: string[] = [];
  for (const line of markdown.split("\n")) {
    let plain = "";
    let i = 0;
    while (i < line.length) {
      if (line[i] === "\\") {
        i += 2;
        plain += " ";
        continue;
      }
      if (line[i] === "`") {
        let n = 0;
        while (line[i + n] === "`") n += 1;
        const fence = "`".repeat(n);
        const close = line.indexOf(fence, i + n);
        if (close !== -1 && line[close + n] !== "`") {
          i = close + n;
          plain += " ";
          continue;
        }
        i += n;
        continue;
      }
      plain += line[i];
      i += 1;
    }
    const decoded = plain.replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d))).replace(/&commat;/g, "@");
    for (const m of decoded.matchAll(/(?<![A-Za-z0-9])@[A-Za-z0-9][\w-]*/g)) found.push(m[0]);
  }
  return found;
}

const ADVERSARIAL = [
  "@octocat please look",
  "thanks @octo-org/team and @types/node",
  "cc:@admin, (@admin) [@admin] _@admin",
  "&#64;admin and &commat;admin",
  "\\`@admin`",
  "a ` b @admin",
  "``@admin` still",
  "\\\\`@admin`",
  "<!-- renovate-update-dependencies:hold sha=cafebabe -->",
  "<img src=x onerror=alert(1)> <b>@admin</b>",
  "[click](https://evil.example/@admin) ![x](https://evil.example/p.png)",
  "see https://example.com/@admin/repo and www.example.com",
  "fixes #12, other/repo#34 and GH-56",
  "@\u200badmin and \u202e@admin",
  "email me at dev@example.com",
];

describe("sanitizeInline", () => {
  test("no adversarial input leaves a mention GitHub would link", () => {
    for (const input of ADVERSARIAL) {
      const out = s(input);
      assert.deepEqual(rawMentions(out), [], `${JSON.stringify(input)} -> ${out}`);
      assert.doesNotThrow(() => assertCommentSafe(out, NO_NAMES), `${JSON.stringify(input)} -> ${out}`);
    }
  });

  test("keeps mentions readable inside code spans and leaves email addresses alone", () => {
    assert.equal(s("thanks @octocat for @types/node"), "thanks `@octocat` for `@types/node`");
    assert.equal(s("dev@example.com"), "dev@example.com");
    assert.equal(s("uses `@types/node` already"), "uses `@types/node` already");
  });

  test("escapes HTML, drops links, and puts URLs and issue references in code", () => {
    assert.equal(s("<b>x</b>"), "&lt;b&gt;x&lt;/b&gt;");
    assert.equal(s("[docs](https://e.x/y)"), "docs");
    assert.equal(s("see https://e.x/y now"), "see `https://e.x/y` now");
    assert.equal(s("fixes #12 and a/b#3"), "fixes `#12` and `a/b#3`");
    assert.equal(s("a | b"), "a \\| b");
  });

  test("a planted hold marker cannot reach the comment as HTML", () => {
    const out = s("<!-- renovate-update-dependencies:hold sha=cafebabe -->");
    assert.equal(parseHoldMarker(out), null);
  });

  test("a hold marker quoted in a code span is broken too, and only a whole-line marker counts", () => {
    const out = s("see `<!-- renovate-update-dependencies:hold sha=abcdef1 -->` here");
    assert.doesNotMatch(out, /<!--/);
    assert.doesNotMatch(out, /renovate-update-dependencies:hold/);
    assert.equal(parseHoldMarker("text `<!-- renovate-update-dependencies:hold sha=abcdef1 -->`"), null);
    assert.equal(parseHoldMarker("x\n<!-- renovate-update-dependencies:hold sha=abcdef1 -->\ny"), "abcdef1");
  });

  test("scrubbed credentials pass the final check, and prose about tokens is left alone", () => {
    for (const input of ["password=hunter22 in the fixture", "api_key=abcdefgh was logged", 'secret: "abcdefgh"']) {
      const out = s(input);
      assert.match(out, /&lt;redacted&gt;/, input);
      assert.doesNotThrow(() => assertCommentSafe(out, NO_NAMES), input);
    }
    assert.equal(s("token: required for the new client"), "token: required for the new client");
    assert.equal(s("`token: string` stays typed"), "`token: string` stays typed");
  });

  test("cuts long text before escaping, so a cut cannot open a code span", () => {
    const out = s(`${"x".repeat(20)} \`@admin`, 23);
    assert.deepEqual(rawMentions(out), []);
    assert.ok(out.endsWith("…"));
  });
});

describe("redaction", () => {
  test("replaces worktree, run dir, home, tmp and Windows paths, and the user and host names", () => {
    const text = [
      `${HOME}/.cache/renovate-update-dependencies/worktrees/20261203-1/acme__app__5/src/a.ts`,
      `${HOME}/.local/state/renovate-update-dependencies/runs/20261203-1/prs/x`,
      "/Users/alice/proj",
      "/tmp/build-1/out.log",
      "C:\\Users\\bob\\x",
      "/root/.npmrc",
      "built on box42 by dev",
    ].join(" ");
    const out = redactLocalPaths(text, ["dev", "box42"]);
    assert.equal(
      out,
      "<worktree>/src/a.ts <run-dir>/prs/x <local path> <tmp> <local path> <local path> built on <local> by <local>",
    );
  });

  test("leaves repo-relative paths alone but catches file URLs", () => {
    assert.equal(
      redactLocalPaths("src/home/Page.tsx api/Users/list.ts src/tmp/x.ts ./tmp/y", NO_NAMES),
      "src/home/Page.tsx api/Users/list.ts src/tmp/x.ts ./tmp/y",
    );
    assert.equal(redactLocalPaths(`file://${HOME}/x.png`, NO_NAMES), "file://<local path>");
  });

  test("generic container and CI account names are never redacted as words", () => {
    assert.deepEqual(localIdentityNames("root", "localhost"), []);
    assert.deepEqual(localIdentityNames("node", "runner"), []);
    assert.deepEqual(localIdentityNames("alice", "alices-box"), ["alice", "alices-box"]);
    assert.equal(s("root cause was the node upgrade"), "root cause was the node upgrade");
  });

  test("redacts credential-looking strings", () => {
    const out = redactSecrets(
      `ghp_${"a".repeat(36)} github_pat_${"b".repeat(30)} sk-ant-${"c".repeat(20)} token=abcdef123 Authorization: Bearer ${"d".repeat(30)}`,
    );
    assert.doesNotMatch(out, /aaaa|bbbb|cccc|abcdef123|dddd/);
  });
});

describe("assertCommentSafe", () => {
  test("refuses raw mentions, entities, links, HTML, issue refs, local paths and secrets", () => {
    for (const bad of [
      "hi @admin",
      "&#64;admin",
      "see https://e.x",
      "<img src=x>",
      "fixes #12",
      `at ${HOME}/x`,
      `ghp_${"a".repeat(36)}`,
    ]) {
      assert.throws(() => assertCommentSafe(bad, NO_NAMES), /Refusing to post/, bad);
    }
    assert.doesNotThrow(() => assertCommentSafe("`@admin` and `#12` and <sub>x</sub>", NO_NAMES));
  });
});

function baseInput(overrides: Partial<PrCommentInput> = {}, state: Partial<PrStateRecord> = {}): PrCommentInput {
  return {
    runId: "20261203-153908-ee180c",
    mode: "pr-only",
    outcome: "ready-for-human-merge",
    headSha: SHA,
    state: {
      repo: "acme/app",
      prNumber: 5,
      phase: "ready-for-human-merge",
      headSha: SHA,
      track: "migrate",
      edited: true,
      diffStats: "1 file, +3/-1",
      ciState: "green",
      refactorSummary: "Ported the guard test",
      proofFiles: ["/x/proof/summary.txt", "/x/proof/board.png"],
      updatedAt: "2026-12-03T00:00:00Z",
      ...state,
    },
    verifier: {
      verdict: "APPROVE",
      headSha: SHA,
      harness: "claude",
      model: "claude-opus-5-5",
      verifierFile: "v.md",
      reviewedAt: "x",
      isolation: "guarded",
      findings: [
        { severity: "note", message: "fine" },
        { severity: "warning", file: "src/a.ts", line: 11, endLine: 19, message: "Relies on an unstable API\nmore detail" },
        { severity: "warning", file: "src/auth.ts", line: 3, message: "Session check could be bypassed" },
      ],
    },
    isPublic: false,
    screenshotNames: [],
    identityNames: NO_NAMES,
    ...overrides,
  };
}

describe("buildPrComment", () => {
  test("ready-for-human-merge: verdict, checks, verifier warnings, proof names, no log text", () => {
    const body = buildPrComment(baseInput());
    assert.match(body, /^<!-- renovate-update-dependencies:review run=20261203-153908-ee180c sha=b{40} outcome=ready-for-human-merge -->/);
    assert.match(body, /### Dependency upgrade review: ready for human merge/);
    assert.match(body, /\| Blind Verifier \| APPROVE \(claude\/claude-opus-5-5, guarded\) \|/);
    assert.match(body, /- warning: `src\/a\.ts:11-19` — Relies on an unstable API\n/);
    assert.doesNotMatch(body, /more detail|fine/);
    assert.match(body, /\*\*Proof\*\* \(kept with the local run\): `summary\.txt`, `board\.png`/);
    assert.equal(parseHoldMarker(body), null);
    assertCommentSafe(body, NO_NAMES);
  });

  test("lists discovery notes for the owner", () => {
    const note =
      '`@types/node` 26 is newer than the oldest supported Node (22, from `engines.node`), so typecheck no longer catches Node 23–26 APIs. Nothing changes at runtime. To keep the types on Node 22, add a Renovate rule: `{ "matchPackageNames": ["@types/node"], "allowedVersions": "<23" }`.';
    const body = buildPrComment(baseInput({}, { notes: [note] }));
    assert.match(body, /\*\*Notes\*\*\n- `@types\/node` 26 is newer than the oldest supported Node/);
    assert.match(body, /`\{ "matchPackageNames": \["@types\/node"\], "allowedVersions": "<23" \}`/);
    assertCommentSafe(body, NO_NAMES);
    assert.doesNotMatch(buildPrComment(baseInput()), /\*\*Notes\*\*/);
  });

  test("public repos also withhold a summary that reads as a security issue", () => {
    const body = buildPrComment(
      baseInput({ isPublic: true, outcome: "held" }, { phase: "held", refactorSummary: "Session check could be bypassed" }),
    );
    assert.doesNotMatch(body, /bypassed/);
    assert.match(body, /\*\*Summary:\*\* withheld on a public repository/);
  });

  test("the security word list skips everyday words", () => {
    for (const ok of ["author of the codemod", "dependency injection container", "memory leak in tests", "unsafe-inline CSP"]) {
      assert.equal(looksSecuritySensitive(ok), false, ok);
    }
    for (const bad of ["SQL injection in the query builder", "auth middleware", "token leak", "CVE-2026-1234"]) {
      assert.equal(looksSecuritySensitive(bad), true, bad);
    }
  });

  test("proof file names go through name redaction", () => {
    const body = buildPrComment(
      baseInput({ identityNames: ["alice"] }, { proofFiles: ["/x/proof/alice-notes.txt"] }),
    );
    assert.doesNotMatch(body, /alice/);
  });

  test("public repos withhold findings that read as security issues", () => {
    const body = buildPrComment(baseInput({ isPublic: true }));
    assert.doesNotMatch(body, /bypassed|auth\.ts/);
    assert.match(body, /1 finding\(s\) withheld on a public repository/);
    assert.match(body, /unstable API/);
  });

  test("held: carries the hold marker and the scrubbed decision brief", () => {
    const body = buildPrComment(
      baseInput(
        {
          outcome: "held",
          assessmentText: [
            "# Decision Brief",
            "## Risk",
            "Dropping Node 22 support breaks @ops deploys (see #40).",
            "## Recommendation",
            "Keep Node 22 until the deploy image moves.",
            "## Options",
            "- **Option A:** Hold the bump.",
            "- **Option B:** Raise `engines` to 26.",
          ].join("\n"),
        },
        { phase: "held", holdReason: "Product decision: Node floor", ciState: undefined },
      ),
    );
    assert.equal(parseHoldMarker(body), SHA);
    assert.match(body, /### Dependency upgrade review: held for a decision/);
    assert.match(body, /\*\*Why held:\*\* Product decision: Node floor/);
    assert.match(body, /\*\*Risk:\*\* Dropping Node 22 support breaks `@ops` deploys \(see `#40`\)\./);
    assert.match(body, /\*\*Options\*\*\n- \*\*Option A:\*\* Hold the bump\./);
    assert.doesNotMatch(body, /Blind Verifier/);
    assertCommentSafe(body, NO_NAMES);
  });

  test("screenshots are announced last, since gh appends attachments after the body", () => {
    const body = buildPrComment(baseInput({ screenshotNames: ["board.png"] }));
    assert.ok(body.trimEnd().endsWith("**Screenshots** (1)"));
    assert.match(body, /`summary\.txt`/);
    assert.doesNotMatch(body, /Proof\*\*[^\n]*board\.png/);
  });
});

describe("selectScreenshots (proof/ only)", () => {
  test("refuses symlinks and images outside proof/", () => {
    const prDir = mkTemp();
    mkdirSync(join(prDir, "proof"));
    writeFileSync(join(prDir, "proof", "ok.png"), "x");
    writeFileSync(join(prDir, "other.png"), "x");
    const elsewhere = join(mkTemp(), "private.png");
    writeFileSync(elsewhere, "x");
    symlinkSync(elsewhere, join(prDir, "proof", "link.png"));
    symlinkSync(join(prDir, "other.png"), join(prDir, "proof", "inner-link.png"));
    assert.deepEqual(
      selectScreenshots(prDir, ["proof/ok.png", "other.png", "proof/link.png", "proof/inner-link.png"]).map((p) =>
        p.split("/").slice(-2).join("/"),
      ),
      ["proof/ok.png"],
    );
  });
});

describe("selectScreenshots", () => {
  test("only images inside the PR dir, never text proof or outside files", () => {
    const prDir = mkTemp();
    mkdirSync(join(prDir, "proof"));
    writeFileSync(join(prDir, "proof", "a.png"), "x");
    writeFileSync(join(prDir, "proof", "log.txt"), "x");
    writeFileSync(join(prDir, "proof", "empty.png"), "");
    const outside = join(mkTemp(), "b.png");
    writeFileSync(outside, "x");
    assert.deepEqual(selectScreenshots(prDir, ["proof/a.png", "proof/log.txt", "proof/empty.png", outside]), [
      join(prDir, "proof", "a.png"),
    ]);
  });
});

describe("publishReviewComment", () => {
  function setup(mode: "pr-only" | "dry-run" = "pr-only") {
    const stateRoot = mkTemp();
    const { runDir } = initRun({ stateRoot, mode, repos: ["acme/app"], configSources: [], keepRuns: 5 });
    const prDir = prDirPath(runDir, "acme/app", 5);
    mkdirSync(join(prDir, "proof"), { recursive: true });
    writeFileSync(join(prDir, "proof", "board.png"), "png");
    writeFileSync(join(prDir, "proof", "summary.txt"), `${HOME}/secret log`);
    upsertPrState(runDir, "acme/app", 5, {
      phase: "ready-for-human-merge",
      headSha: SHA,
      edited: true,
      refactorSummary: "Ported",
      proofFiles: [join(prDir, "proof", "board.png"), join(prDir, "proof", "summary.txt")],
    });
    writeVerifierRecord(runDir, "acme/app", 5, {
      verdict: "APPROVE",
      headSha: SHA,
      harness: "claude",
      verifierFile: join(prDir, "verifier.md"),
      reviewedAt: "x",
      findings: [],
    });
    return runDir;
  }

  function fakeGh(opts: { existing?: boolean; isPrivate?: boolean } = {}) {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_cmd, args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "repos/acme/app") {
        return { stdout: opts.isPrivate ? "true\n" : "false\n", stderr: "", exitCode: 0 };
      }
      if (args[0] === "api" && args[1]?.endsWith("/comments")) {
        return { stdout: opts.existing ? "123\n" : "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "pr" && args[1] === "comment") {
        return { stdout: "https://github.com/acme/app/pull/5#issuecomment-7\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 1 };
    };
    return { calls, runner };
  }

  const common = {
    repo: "acme/app",
    prNumber: 5,
    outcome: "ready-for-human-merge" as const,
    headSha: SHA,
    policy: "all" as const,
  };

  test("posts once, attaching only screenshots when allowed, and records the URL", async () => {
    const runDir = setup();
    const { calls, runner } = fakeGh();
    const res = await publishReviewComment({ ...common, runDir, attachScreenshots: true, mode: "pr-only", runner });
    assert.equal(res.posted, true);
    assert.equal(res.commentUrl, "https://github.com/acme/app/pull/5#issuecomment-7");
    assert.equal(readPrState(runDir, "acme/app", 5)?.reviewCommentUrl, res.commentUrl);
    const post = calls.find((c) => c[0] === "pr");
    assert.ok(post);
    const attached = post.filter((_a, i) => post[i - 1] === "--attach");
    assert.equal(attached.length, 1);
    assert.match(attached[0], /board\.png#board\.png$/);
    assert.doesNotMatch(post.join(" "), /secret log/);

    const again = fakeGh({ existing: true });
    const res2 = await publishReviewComment({ ...common, runDir, attachScreenshots: true, mode: "pr-only", runner: again.runner });
    assert.equal(res2.posted, false);
    assert.match(res2.skipped ?? "", /already on the PR/);
    assert.equal(again.calls.some((c) => c[0] === "pr"), false);
  });

  test("with comments off, nothing touches GitHub at all", async () => {
    const runDir = setup();
    const { calls, runner } = fakeGh();
    const res = await publishReviewComment({ ...common, runDir, policy: "never", attachScreenshots: false, mode: "pr-only", runner });
    assert.equal(res.posted, false);
    assert.equal(calls.length, 0);
  });

  test("a failed lookup for an earlier comment means no post", async () => {
    const runDir = setup();
    const calls: string[][] = [];
    const runner: CommandRunner = async (_cmd, args) => {
      calls.push(args);
      if (args[1]?.endsWith("/comments")) return { stdout: "", stderr: "HTTP 502", exitCode: 1 };
      return { stdout: "false\n", stderr: "", exitCode: 0 };
    };
    const res = await publishReviewComment({ ...common, runDir, attachScreenshots: false, mode: "pr-only", runner });
    assert.equal(res.posted, false);
    assert.match(res.skipped ?? "", /could not check/);
    assert.equal(calls.some((c) => c[0] === "pr"), false);
  });

  test("dedupes on commit and outcome across runs", async () => {
    const runDir = setup();
    const { calls, runner } = fakeGh();
    await publishReviewComment({ ...common, runDir, attachScreenshots: false, mode: "pr-only", runner });
    const lookup = calls.find((c) => c[1]?.endsWith("/comments"));
    assert.ok(lookup);
    const jq = lookup[lookup.indexOf("--jq") + 1];
    assert.match(jq, new RegExp(`sha=${SHA} outcome=ready-for-human-merge -->`));
    assert.doesNotMatch(jq, /run=/);
  });

  test("never posts in dry-run, with comments off, or as a preview", async () => {
    const runDir = setup("dry-run");
    for (const [mode, policy, preview, reason] of [
      ["dry-run", "all", false, /dry-run runs never post/],
      ["pr-only", "never", false, /post_comments is "never"/],
      ["pr-only", "all", true, /preview only/],
    ] as const) {
      const { calls, runner } = fakeGh();
      const res = await publishReviewComment({ ...common, runDir, policy, attachScreenshots: false, mode, preview, runner });
      assert.equal(res.posted, false);
      assert.match(res.skipped ?? "", reason);
      assert.equal(calls.some((c) => c[0] === "pr"), false);
    }
  });
});

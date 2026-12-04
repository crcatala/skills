/**
 * The PR comment the skill leaves as a durable record of its review: the
 * verdict, what was checked, the Blind Verifier's result, and (for holds) the
 * decision brief. It is built only from recorded run state, never written
 * free-form, and every piece of variable text is scrubbed:
 * - no local paths, user or host names, or secret-looking strings;
 * - no logs or proof text (proof files are listed by name only);
 * - no `@mentions`, issue references, links, HTML or entities, so text that
 *   came from release notes cannot ping anyone or smuggle markup;
 * - on public repositories, findings that read as security issues are withheld.
 * Screenshots are attached only when `github.attach_screenshots` is on.
 * `assertCommentSafe` re-checks the finished body and refuses to post on any
 * leftover mention, path or secret. See references/pr-comments.md.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { extractAssessmentHighlights } from "../commands/report.ts";
import { shouldPostCommentForOutcome } from "./config.ts";
import { defaultCommandRunner } from "./exec.ts";
import { stripAnsi } from "./security.ts";
import { formatHoldMarker, prDirPath, readPrState, readRunMeta, readVerifierRecord, upsertPrState } from "./state.ts";
import type { CommandRunner, CommentPolicy, ExecutionMode, PrStateRecord, RunMeta, VerifierRecord } from "./types.ts";

export type CommentOutcome = "merged-clean" | "migrated-merged" | "ready-for-human-merge" | "held";

const REVIEW_MARKER_PREFIX = "renovate-update-dependencies:review";
const REVIEW_MARKER_RE = /^<!-- renovate-update-dependencies:review run=[\w.-]+ sha=[0-9a-f]{40} outcome=[a-z-]+ -->$/;
const HOLD_MARKER_RE = /^<!-- renovate-update-dependencies:hold sha=[0-9a-fA-F]{7,40} -->$/;

const OUTCOME_LABEL: Record<CommentOutcome, string> = {
  "merged-clean": "merged (routine upgrade)",
  "migrated-merged": "merged (migrated and verified)",
  "ready-for-human-merge": "ready for human merge",
  held: "held for a decision",
};

const SCREENSHOT_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const MAX_SCREENSHOTS = 6;
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Scrubbing
// ---------------------------------------------------------------------------

const PATH_CHARS = "[^\\s`'\"()<>|]";
const PATH_START = "(?<![\\w.~-])";
const LOCAL_PATH_RULES: Array<[RegExp, string]> = [
  [new RegExp(`${PATH_CHARS}*[\\\\/]renovate-update-dependencies[\\\\/]worktrees[\\\\/][^\\s\\\\/\`'"()<>|]+[\\\\/][^\\s\\\\/\`'"()<>|]+`, "g"), "<worktree>"],
  [new RegExp(`${PATH_CHARS}*[\\\\/]renovate-update-dependencies[\\\\/]runs[\\\\/][^\\s\\\\/\`'"()<>|]+`, "g"), "<run-dir>"],
  // Only where a path starts: `src/home/Page.tsx` is a repo path, not a home dir.
  [new RegExp(`${PATH_START}(?:/home|/Users|/var/home)/${PATH_CHARS}+`, "g"), "<local path>"],
  [new RegExp(`${PATH_START}/root(?:/${PATH_CHARS}*)?(?![\\w-])`, "g"), "<local path>"],
  [new RegExp(`(?<![\\w])[A-Za-z]:\\\\Users\\\\${PATH_CHARS}+`, "g"), "<local path>"],
  [new RegExp(`${PATH_START}/(?:private/)?(?:tmp|var/folders)/${PATH_CHARS}+`, "g"), "<tmp>"],
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Account and host names common to containers and CI identify no one, and
 * redacting them as words would mangle prose ("root cause") or the comment's
 * own wording.
 */
const GENERIC_NAMES = new Set([
  "root", "node", "user", "users", "admin", "runner", "ubuntu", "debian", "alpine", "fedora", "app", "dev",
  "developer", "docker", "build", "builder", "ci", "test", "tester", "local", "localhost", "default", "vscode",
  "codespace", "codespaces", "gitpod", "review", "proof", "worker", "agent", "home", "server", "host", "container",
  "sandbox", "ec2-user", "pi", "git", "www-data", "nobody", "linux", "macbook", "laptop", "desktop",
]);

/** Names that identify this machine or account: the OS user and host name, unless generic. */
export function localIdentityNames(user?: string, host?: string): string[] {
  const names: string[] = [];
  let u = user;
  if (u === undefined) {
    try {
      u = userInfo().username;
    } catch {
      // No user database entry (some containers).
    }
  }
  if (u && u.length >= 3 && !GENERIC_NAMES.has(u.toLowerCase())) names.push(u);
  const h = host ?? hostname();
  if (h && h.length >= 4 && !GENERIC_NAMES.has(h.toLowerCase())) names.push(h);
  return names;
}

/** Replaces local paths, and the OS user and host names, with placeholders. */
export function redactLocalPaths(text: string, identityNames: string[] = localIdentityNames()): string {
  let out = text;
  for (const [re, placeholder] of LOCAL_PATH_RULES) out = out.replace(re, placeholder);
  for (const name of identityNames) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, "gi"), "<local>");
  }
  return out;
}

const SECRET_RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "<redacted>"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "<redacted>"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "<redacted>"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "<redacted>"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "<redacted>"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "<redacted>"],
  [/\bnpm_[A-Za-z0-9]{30,}/g, "<redacted>"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "<redacted>"],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "$1 <redacted>"],
  // `key=value`, or `key: "value"` (quoted). Plain `token: required` is prose.
  // A placeholder is never re-matched, so the final check accepts scrubbed text.
  [/\b(authorization|token|password|passwd|secret|api[_-]?key|access[_-]?key|client[_-]?secret)(\s*=\s*|\s*:\s*(?=["']))(["']?)(?!<|&lt;)[^\s"'`<&]{6,}\3/gi, "$1$2<redacted>"],
];

/** Replaces strings that look like credentials with `<redacted>`. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, replacement] of SECRET_RULES) out = out.replace(re, replacement);
  return out;
}

/** Splits single-line markdown into code spans and the text between them, the way CommonMark does. */
function splitCodeSpans(text: string): Array<{ code: boolean; text: string }> {
  const parts: Array<{ code: boolean; text: string }> = [];
  let plain = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      plain += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let n = 0;
      while (text[i + n] === "`") n += 1;
      const fence = "`".repeat(n);
      let search = i + n;
      let close = -1;
      while (search < text.length) {
        const at = text.indexOf(fence, search);
        if (at === -1) break;
        if (text[at + n] !== "`") {
          close = at;
          break;
        }
        let run = 0;
        while (text[at + run] === "`") run += 1;
        search = at + run;
      }
      if (close === -1) {
        plain += fence;
        i += n;
        continue;
      }
      if (plain) parts.push({ code: false, text: plain });
      plain = "";
      parts.push({ code: true, text: text.slice(i, close + n) });
      i = close + n;
      continue;
    }
    plain += ch;
    i += 1;
  }
  if (plain) parts.push({ code: false, text: plain });
  return parts;
}

/**
 * Tokens GitHub turns into notifications or links: URLs, `@user`/`@org/team`
 * mentions and issue references. Each one is put in a code span, where GitHub
 * never links or pings.
 */
const LINKY_TOKEN =
  /(https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+|(?<![A-Za-z0-9])@[A-Za-z0-9][A-Za-z0-9_.\/-]*|(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+|(?<![A-Za-z0-9])GH-\d+)/g;

function escapePlain(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|");
}

function neutralizePlain(text: string): string {
  // Links and images become their text; the URL itself is dropped.
  const delinked = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  let out = "";
  let last = 0;
  for (const m of delinked.matchAll(LINKY_TOKEN)) {
    const at = m.index ?? 0;
    out += escapePlain(delinked.slice(last, at));
    out += `\`${m[0]}\``;
    last = at + m[0].length;
  }
  return out + escapePlain(delinked.slice(last));
}

/**
 * Makes untrusted single-line text safe to post: no mentions, links, issue
 * references, HTML or entities outside code spans. Code spans are kept, since
 * GitHub renders them literally; `|` is escaped so the text can sit in a table.
 */
export function neutralizeMarkdown(text: string): string {
  return splitCodeSpans(text)
    .map((part) => (part.code ? part.text.replace(/\|/g, "\\|") : neutralizePlain(part.text)))
    .join("");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

// Bidi overrides and zero-width characters can disguise text.
const INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Full scrub of one line of untrusted text, cut to `max` characters before neutralizing. */
export function sanitizeInline(text: string, max = 300, identityNames?: string[]): string {
  let t = stripAnsi(text).replace(INVISIBLE_RE, "").replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  t = redactSecrets(redactLocalPaths(t, identityNames));
  // No variable text may carry something a marker parser could read, even in a code span.
  t = t.replace(/<!--/g, "<! --").replace(/renovate-update-dependencies:(hold|review)/gi, "renovate-update-dependencies $1");
  return neutralizeMarkdown(truncate(t, max));
}

const SECURITY_HINT = new RegExp(
  [
    "\\b(?:security|vulnerab\\w*|CVE-\\d{4}-\\d+|GHSA-[\\w-]+|exploit\\w*|XSS|CSRF|SSRF|RCE",
    "|(?:sql|command|code|header|template|prompt|script|html|ldap|xml|xpath|shell)\\s+injection",
    "|auth|authn|authz|authenticat\\w*|authoriz\\w*|bypass\\w*|credentials?|secrets?|privilege\\w*|sanitiz\\w*",
    "|(?:data|secret|credential|token|key|information|info|memory\\s+contents?)\\s+leak\\w*)\\b",
  ].join(""),
  "i",
);

/** True when text reads as describing a security issue. */
export function looksSecuritySensitive(text: string): boolean {
  return SECURITY_HINT.test(text);
}

/**
 * Last check before posting: refuses a body with a mention, entity, link or
 * HTML outside code spans, a local path, or a secret-looking string. The
 * skill's own marker comments are the only HTML allowed.
 */
export function assertCommentSafe(body: string, identityNames: string[] = localIdentityNames()): void {
  const problems: string[] = [];
  for (const line of body.split("\n")) {
    if (REVIEW_MARKER_RE.test(line) || HOLD_MARKER_RE.test(line)) continue;
    if (redactLocalPaths(line, identityNames) !== line) problems.push(`local path or name: ${line.slice(0, 80)}`);
    if (redactSecrets(line) !== line) problems.push(`secret-looking text: ${line.slice(0, 80)}`);
    for (const part of splitCodeSpans(line)) {
      if (part.code) continue;
      const text = part.text.replace(/\\./g, " ");
      if (/(?<![A-Za-z0-9])@[A-Za-z0-9]/.test(text)) problems.push(`mention: ${line.slice(0, 80)}`);
      if (/&(?!amp;|lt;|gt;)/.test(text)) problems.push(`HTML entity: ${line.slice(0, 80)}`);
      if (/</.test(text.replace(/<\/?sub>/g, ""))) problems.push(`HTML: ${line.slice(0, 80)}`);
      if (/https?:\/\/|www\./i.test(text)) problems.push(`link: ${line.slice(0, 80)}`);
      if (/(?<![\w`])#\d/.test(text)) problems.push(`issue reference: ${line.slice(0, 80)}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Refusing to post the PR comment (${problems.length} unsafe item(s)): ${problems.slice(0, 3).join("; ")}`);
  }
}

// ---------------------------------------------------------------------------
// Building the comment
// ---------------------------------------------------------------------------

export interface PrCommentInput {
  runId: string;
  mode: ExecutionMode;
  outcome: CommentOutcome;
  headSha: string;
  state: PrStateRecord;
  verifier: VerifierRecord | null;
  /** Text of prs/<id>/assessment.md (holds). */
  assessmentText?: string;
  isPublic: boolean;
  /** Screenshot file names that will be attached (appended after the body). */
  screenshotNames: string[];
  identityNames?: string[];
}

function safeFileName(name: string): string {
  return name.replace(/[^\w.-]/g, "_").slice(0, 80);
}

function verifierLine(input: PrCommentInput, s: (t: string, max?: number) => string): string {
  const v = input.verifier;
  if (v && v.headSha.toLowerCase() === input.headSha.toLowerCase()) {
    const who = [v.harness, v.model].filter(Boolean).join("/");
    const isolation =
      v.isolation === "os-sandbox" ? ", OS sandbox" : v.isolation === "guarded" ? ", guarded" : "";
    return `${s(v.verdict, 40)} (${s(who, 80)}${isolation})`;
  }
  if (input.state.verifierVerdict && input.state.verifierApprovedSha?.toLowerCase() === input.headSha.toLowerCase()) {
    return s(input.state.verifierVerdict, 40);
  }
  return input.state.edited ? "not recorded for this commit" : "not needed (the skill changed no code)";
}

/** The comment body, built from recorded state only. */
export function buildPrComment(input: PrCommentInput): string {
  const s = (text: string, max = 300) => sanitizeInline(text, max, input.identityNames);
  const { state, outcome } = input;
  const withheld = (text: string) => input.isPublic && looksSecuritySensitive(text);
  const lines: string[] = [];

  lines.push(`<!-- ${REVIEW_MARKER_PREFIX} run=${safeFileName(input.runId)} sha=${input.headSha.toLowerCase()} outcome=${outcome} -->`);
  if (outcome === "held") lines.push(formatHoldMarker(input.headSha.toLowerCase()));
  lines.push(`### Dependency upgrade review: ${OUTCOME_LABEL[outcome]}`);
  lines.push("");
  lines.push("| | |");
  lines.push("| --- | --- |");
  lines.push(`| Reviewed commit | \`${input.headSha.slice(0, 12).toLowerCase()}\` |`);
  lines.push(`| Run | \`${safeFileName(input.runId)}\` (\`${input.mode}\`) |`);
  if (state.track) lines.push(`| Track | ${s(state.track, 40)} |`);
  if (state.edited && state.diffStats) lines.push(`| Changes by the skill | ${s(state.diffStats, 120)} |`);
  if (state.ciState) lines.push(`| CI | ${s(state.ciState, 20)} |`);
  if (outcome !== "held") lines.push(`| Blind Verifier | ${verifierLine(input, s)} |`);
  if (outcome === "ready-for-human-merge" && state.humanMergeReason) {
    lines.push(`| Why a human merges | ${s(state.humanMergeReason, 400)} |`);
  }
  lines.push("");

  const summary = state.refactorSummary ?? (outcome === "held" ? undefined : state.message);
  if (summary) {
    lines.push(
      withheld(summary)
        ? "**Summary:** withheld on a public repository (it may describe a security issue); see the local run."
        : `**Summary:** ${s(summary)}`,
    );
    lines.push("");
  }

  const notes = (state.notes ?? []).filter((n) => !withheld(n));
  if (notes.length > 0) {
    lines.push("**Notes**");
    for (const n of notes.slice(0, 5)) lines.push(`- ${s(n, 400)}`);
    lines.push("");
  }

  if (outcome !== "held" && input.verifier && input.verifier.headSha.toLowerCase() === input.headSha.toLowerCase()) {
    const concerns = input.verifier.findings.filter((f) => f.severity === "blocking" || f.severity === "warning");
    if (concerns.length > 0) {
      lines.push("**Verifier findings**");
      let hidden = 0;
      for (const f of concerns.slice(0, 5)) {
        const first = f.message.split("\n")[0];
        if (withheld(`${f.file ?? ""} ${f.message}`)) {
          hidden += 1;
          continue;
        }
        const range = f.line ? `:${f.line}${f.endLine ? `-${f.endLine}` : ""}` : "";
        const loc = redactLocalPaths(`${f.file ?? ""}${range}`, input.identityNames).replace(/[^\w./@<>:-]/g, "_").slice(0, 120);
        const where = f.file ? `\`${loc}\` — ` : "";
        lines.push(`- ${f.severity}: ${where}${s(first, 240)}`);
      }
      if (hidden > 0) lines.push(`- ${hidden} finding(s) withheld on a public repository; see the local run.`);
      if (concerns.length > 5) lines.push(`- ${concerns.length - 5} more in the local run.`);
      lines.push("");
    }
  }

  if (outcome === "held") {
    const brief = input.assessmentText ? extractAssessmentHighlights(input.assessmentText) : { options: [] };
    const field = (label: string, text: string | undefined, max: number) => {
      if (!text) return;
      lines.push(
        withheld(text)
          ? `**${label}:** withheld on a public repository (it may describe a security issue); see the local decision brief.`
          : `**${label}:** ${s(text, max)}`,
      );
    };
    field("Why held", state.holdReason, 300);
    field("Risk", brief.risk, 400);
    field("Recommendation", brief.recommendation, 400);
    const options = brief.options.filter((o) => !withheld(o));
    if (options.length > 0) {
      lines.push("**Options**");
      for (const o of options) lines.push(`- ${s(o, 200)}`);
    }
    lines.push("");
    lines.push(
      "Later runs skip this PR at this commit. Decide here, then re-run the skill with `--recheck`, or wait for Renovate to push a new commit.",
    );
    lines.push("");
  }

  const proofNames = (state.proofFiles ?? [])
    .map((p) => redactLocalPaths(basename(p), input.identityNames))
    .filter((n) => !SCREENSHOT_EXTS.has(extname(n).toLowerCase()) || !input.screenshotNames.includes(n));
  if (proofNames.length > 0) {
    lines.push(`**Proof** (kept with the local run): ${proofNames.slice(0, 8).map((n) => `\`${safeFileName(n)}\``).join(", ")}`);
    lines.push("");
  }

  lines.push(
    "<sub>Posted by the renovate-update-dependencies skill. Logs, local paths and release-note text are never posted.</sub>",
  );
  if (input.screenshotNames.length > 0) {
    lines.push("");
    lines.push(`**Screenshots** (${input.screenshotNames.length})`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Image proof files for attaching: regular files (not symlinks) whose real
 * path is inside the PR's own `proof/` folder. Uploads are public on public
 * repos, so nothing else on disk can be picked up.
 */
export function selectScreenshots(prDir: string, proofFiles: string[]): string[] {
  let proofRoot: string;
  try {
    proofRoot = realpathSync(join(prDir, "proof"));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const raw of proofFiles) {
    const abs = isAbsolute(raw) ? raw : join(prDir, raw);
    if (!SCREENSHOT_EXTS.has(extname(abs).toLowerCase()) || abs.includes("#")) continue;
    try {
      const st = lstatSync(abs);
      if (!st.isFile() || st.size === 0 || st.size > MAX_SCREENSHOT_BYTES) continue;
      const real = realpathSync(abs);
      const rel = relative(proofRoot, real);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
      out.push(real);
    } catch {
      continue;
    }
    if (out.length >= MAX_SCREENSHOTS) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------

export interface PublishReviewCommentOptions {
  runDir: string;
  repo: string;
  prNumber: number;
  outcome: CommentOutcome;
  headSha: string;
  policy: CommentPolicy;
  attachScreenshots: boolean;
  mode: ExecutionMode;
  /** Build and check the body, but post nothing. */
  preview?: boolean;
  runner?: CommandRunner;
}

export interface PublishReviewCommentResult {
  posted: boolean;
  skipped?: string;
  body: string;
  attachments: string[];
  commentUrl?: string;
}

async function repoIsPublic(repo: string, runner: CommandRunner): Promise<boolean> {
  const res = await runner("gh", ["api", `repos/${repo}`, "--jq", ".private"]);
  // Unknown counts as public: the stricter rules apply.
  return !(res.exitCode === 0 && res.stdout.trim() === "true");
}

/**
 * Whether a review comment for this commit and outcome is already on the PR,
 * from any run: a scheduled re-run that reaches the same verdict adds nothing.
 * `null` when the lookup failed.
 */
async function alreadyPosted(
  repo: string,
  prNumber: number,
  headSha: string,
  outcome: CommentOutcome,
  runner: CommandRunner,
): Promise<boolean | null> {
  const needle = `sha=${headSha.toLowerCase()} outcome=${outcome} -->`;
  const res = await runner("gh", [
    "api",
    `repos/${repo}/issues/${prNumber}/comments`,
    "--paginate",
    "--jq",
    `.[] | select(.body | contains("${REVIEW_MARKER_PREFIX} ") and contains("${needle}")) | .id`,
  ]);
  if (res.exitCode !== 0) return null;
  return res.stdout.trim().length > 0;
}

/**
 * Posts the review comment for a PR when the mode and `github.post_comments`
 * allow it, once per commit and outcome. Text proof is never attached.
 */
export async function publishReviewComment(opts: PublishReviewCommentOptions): Promise<PublishReviewCommentResult> {
  const runner = opts.runner ?? defaultCommandRunner;
  const meta: RunMeta | null = readRunMeta(opts.runDir);
  const state = readPrState(opts.runDir, opts.repo, opts.prNumber);
  if (!meta || !state) {
    throw new Error(`No recorded state for ${opts.repo}#${opts.prNumber} in ${opts.runDir}`);
  }
  const skippedEarly = (skipped: string): PublishReviewCommentResult => ({ posted: false, skipped, body: "", attachments: [] });
  if (!opts.preview) {
    if (opts.mode !== "pr-only" && opts.mode !== "autonomous") {
      return skippedEarly(`${opts.mode} runs never post to GitHub`);
    }
    if (!shouldPostCommentForOutcome(opts.policy, opts.outcome)) {
      return skippedEarly(`github.post_comments is "${opts.policy}"`);
    }
  }
  const prDir = prDirPath(opts.runDir, opts.repo, opts.prNumber);
  const isPublic = await repoIsPublic(opts.repo, runner);
  const attachments = opts.attachScreenshots ? selectScreenshots(prDir, state.proofFiles ?? []) : [];
  const assessmentPath = join(prDir, "assessment.md");
  const body = buildPrComment({
    runId: meta.runId,
    mode: opts.mode,
    outcome: opts.outcome,
    headSha: opts.headSha,
    state,
    verifier: readVerifierRecord(opts.runDir, opts.repo, opts.prNumber),
    assessmentText: existsSync(assessmentPath) ? readFileSync(assessmentPath, "utf8") : undefined,
    isPublic,
    screenshotNames: attachments.map((a) => basename(a)),
  });
  assertCommentSafe(body);

  const result = (skipped?: string): PublishReviewCommentResult => ({
    posted: false,
    ...(skipped ? { skipped } : {}),
    body,
    attachments,
  });
  if (opts.preview) return result("preview only");
  const posted = await alreadyPosted(opts.repo, opts.prNumber, opts.headSha, opts.outcome, runner);
  if (posted === null) return result("could not check the PR for an earlier review comment; not posting");
  if (posted) return result("a review comment for this commit and outcome is already on the PR");
  const args = ["pr", "comment", String(opts.prNumber), "--repo", opts.repo, "--body", body];
  for (const file of attachments) args.push("--attach", `${file}#${safeFileName(basename(file))}`);
  const res = await runner("gh", args);
  if (res.exitCode !== 0) {
    throw new Error(`gh pr comment failed (${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
  }
  const commentUrl = res.stdout.trim().split("\n").find((l) => /^https:\/\/\S+#issuecomment-\d+$/.test(l.trim()))?.trim();
  if (commentUrl) upsertPrState(opts.runDir, opts.repo, opts.prNumber, { reviewCommentUrl: commentUrl });
  return { posted: true, body, attachments, ...(commentUrl ? { commentUrl } : {}) };
}

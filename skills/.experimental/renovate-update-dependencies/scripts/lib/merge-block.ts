import { defaultCommandRunner } from "./exec.ts";
import type { BranchProtectionInfo, CommandRunner } from "./types.ts";

/**
 * Why GitHub won't merge a PR the skill verified (`mergeStateStatus=BLOCKED`),
 * in words a reader can act on: which rules on the target branch apply and,
 * for a code-owner review, which changed files need whose review. Best effort:
 * any lookup that fails just leaves that part out.
 */

interface RawRule {
  type?: string;
  parameters?: {
    required_approving_review_count?: number;
    require_code_owner_review?: boolean;
    require_last_push_approval?: boolean;
    required_review_thread_resolution?: boolean;
  };
}

const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/** One CODEOWNERS pattern as a regex over repo-relative paths (gitignore-style). */
export function codeownersPatternToRegex(pattern: string): RegExp {
  let p = pattern;
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  // A slash at the start or in the middle anchors the pattern at the root.
  const anchored = p.startsWith("/") || p.includes("/");
  p = p.replace(/^\//, "");
  // `docs/*` owns the files directly in docs/, not deeper ones (GitHub's rule).
  const shallow = !dirOnly && /(^|\/)\*$/.test(p);
  const body = p
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    // `**/` is zero or more directories; a remaining `**` is anything.
    .replace(/\*\*\//g, "\u0001")
    .replace(/\*\*/g, "\u0002")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0001/g, "(?:.*/)?")
    .replace(/\u0002/g, ".*");
  const prefix = anchored ? "^" : "^(?:.*/)?";
  // A pattern naming a directory covers everything below it.
  const suffix = dirOnly ? "/.*$" : shallow ? "$" : "(?:/.*)?$";
  return new RegExp(`${prefix}${body}${suffix}`);
}

/** CODEOWNERS rules in file order; the last match wins, and a rule without owners un-owns. */
export function parseCodeowners(text: string): Array<{ re: RegExp; owners: string[] }> {
  const rules: Array<{ re: RegExp; owners: string[] }> = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim();
    if (!line) continue;
    const [pattern, ...owners] = line.split(/\s+/);
    try {
      rules.push({ re: codeownersPatternToRegex(pattern), owners });
    } catch {
      // An unparseable pattern can't be matched; GitHub ignores it too.
    }
  }
  return rules;
}

export function ownersOf(rules: Array<{ re: RegExp; owners: string[] }>, path: string): string[] {
  let owners: string[] = [];
  for (const r of rules) if (r.re.test(path)) owners = r.owners;
  return owners;
}

function listWords(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** What the target branch's rules require before a merge, as short phrases. */
export function ruleRequirements(rules: RawRule[]): { phrases: string[]; codeOwnerReview: boolean } {
  const phrases: string[] = [];
  let codeOwnerReview = false;
  for (const rule of rules) {
    const p = rule.parameters ?? {};
    switch (rule.type) {
      case "pull_request": {
        const n = p.required_approving_review_count ?? 0;
        if (n > 0) phrases.push(n === 1 ? "an approving review" : `${n} approving reviews`);
        if (p.require_code_owner_review) {
          codeOwnerReview = true;
          phrases.push("a code-owner review");
        }
        if (p.require_last_push_approval) phrases.push("approval of the last push");
        if (p.required_review_thread_resolution) phrases.push("resolved review threads");
        break;
      }
      case "required_signatures":
        phrases.push("signed commits");
        break;
      case "merge_queue":
        phrases.push("the merge queue");
        break;
      case "required_deployments":
        phrases.push("successful deployments");
        break;
    }
  }
  return { phrases: Array.from(new Set(phrases)), codeOwnerReview };
}

/** The same phrases from classic branch protection. */
export function classicRequirements(bp: BranchProtectionInfo | undefined): { phrases: string[]; codeOwnerReview: boolean } {
  const phrases: string[] = [];
  if (!bp) return { phrases, codeOwnerReview: false };
  const n = bp.requiresApprovingReviews ? bp.requiredApprovingReviewCount : 0;
  if (n > 0) phrases.push(n === 1 ? "an approving review" : `${n} approving reviews`);
  if (bp.requiresCodeOwnerReviews) phrases.push("a code-owner review");
  if (bp.requiresCommitSignatures) phrases.push("signed commits");
  return { phrases, codeOwnerReview: Boolean(bp.requiresCodeOwnerReviews) };
}

async function ghJson<T>(runner: CommandRunner, args: string[]): Promise<T | undefined> {
  const res = await runner("gh", args);
  if (res.exitCode !== 0) return undefined;
  try {
    return JSON.parse(res.stdout) as T;
  } catch {
    return undefined;
  }
}

async function readCodeowners(repo: string, ref: string, runner: CommandRunner): Promise<string | undefined> {
  for (const path of CODEOWNERS_PATHS) {
    const res = await runner("gh", ["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`]);
    if (res.exitCode === 0 && res.stdout.trim()) return res.stdout;
  }
  return undefined;
}

/** A sentence for the report and the PR comment, or undefined when nothing could be read. */
export async function explainMergeBlock(
  repo: string,
  baseRef: string,
  prNumber: number,
  runner: CommandRunner = defaultCommandRunner,
  protection?: BranchProtectionInfo,
): Promise<string | undefined> {
  const rules = await ghJson<RawRule[]>(runner, ["api", `repos/${repo}/rules/branches/${encodeURIComponent(baseRef)}`]);
  const fromRules = ruleRequirements(Array.isArray(rules) ? rules : []);
  // Rulesets only: classic branch protection comes from the PR status query.
  const fromClassic = classicRequirements(protection);
  const phrases = Array.from(new Set([...fromRules.phrases, ...fromClassic.phrases]));
  const codeOwnerReview = fromRules.codeOwnerReview || fromClassic.codeOwnerReview;
  if (phrases.length === 0) return undefined;
  let sentence = `The \`${baseRef}\` rules require ${listWords(phrases)}`;
  if (codeOwnerReview) {
    const text = await readCodeowners(repo, baseRef, runner);
    const pages = await ghJson<Array<Array<{ filename?: string }>>>(runner, [
      "api", `repos/${repo}/pulls/${prNumber}/files?per_page=100`, "--paginate", "--slurp",
    ]);
    if (text && Array.isArray(pages)) {
      const codeowners = parseCodeowners(text);
      const owned = pages
        .flat()
        .map((f) => f.filename)
        .filter((f): f is string => typeof f === "string")
        .map((f) => ({ file: f, owners: ownersOf(codeowners, f) }))
        .filter((f) => f.owners.length > 0);
      if (owned.length > 0) {
        const owners = Array.from(new Set(owned.flatMap((f) => f.owners)));
        const more = owned.length > 1 ? ` and ${owned.length - 1} more file${owned.length > 2 ? "s" : ""}` : "";
        // Owners in code spans, so the PR comment doesn't notify them.
        sentence += `, and CODEOWNERS assigns \`${owned[0].file}\`${more} to ${listWords(owners.map((o) => `\`${o}\``))}`;
      }
    }
  }
  return `${sentence}.`;
}

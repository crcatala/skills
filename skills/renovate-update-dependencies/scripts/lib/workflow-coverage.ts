import type { CommandRunner } from "./types.ts";

/**
 * Workflow files a Renovate PR changes that never ran on it.
 *
 * A PR that changes only a deploy, release or scheduled workflow is green
 * because of the *other* workflows; the changed file first runs after merge.
 * Owner policy (dogfood D5): merge it with a note saying so, except a
 * workflow that publishes or deploys and whose change is more than a version
 * bump, which autonomous mode hands to a human.
 */
export interface WorkflowCoverage {
  path: string;
  /** Ran on the PR head (directly, or as a reusable workflow a run called). */
  ran: boolean;
  /** Why it looks like it publishes or deploys (empty: it doesn't). */
  publishSignals: string[];
  /** Every changed line is an Action ref or a `*version*:` value. */
  versionOnly: boolean;
}

export const WORKFLOW_NOTE_PREFIX = "Workflow not run on this PR: ";

const WORKFLOW_DIR = ".github/workflows/";

export function isWorkflowPath(path: string): boolean {
  return path.startsWith(WORKFLOW_DIR) && /\.ya?ml$/.test(path);
}

/** `uses: owner/action@ref  # v4.2.0` (also as a list item); group 1 is the target before `@`. */
const USES_LINE = /^\s*(?:-\s+)?uses:\s*["']?([^@\s"']+)@[\w./-]+["']?\s*(?:#.*)?$/;
/** One version token: `26`, `"3.14"`, `^1.2`, `>=22 <25`-style pieces, `lts/*`. No spaces inside a token. */
const VERSION_TOKEN = String.raw`["']?[\w.*^~<>=|/+-]+["']?`;
const VERSION_LINE = [
  // `node-version: 26`, `python-version: "3.14"`, `python-version: ["3.12", "3.14"]`
  new RegExp(String.raw`^\s*(?:-\s+)?[\w-]*version:\s*(?:${VERSION_TOKEN}|\[\s*${VERSION_TOKEN}(?:\s*,\s*${VERSION_TOKEN})*\s*\])\s*(?:#.*)?$`),
  // a version in a matrix list: `- 24` / `- "3.14"`
  /^\s*-\s*["']?v?\d+(?:\.[\dx*]+)*["']?\s*(?:#.*)?$/,
  // a pure comment line (Renovate's `# renovate:` hints)
  /^\s*#.*$/,
];

/**
 * True when every changed line only moves an Action ref or a version value.
 * A `uses:` change counts only when the same Action stays (removed and added
 * `uses:` lines pair up in order with the same target before `@`), so a
 * swapped or added Action is not a "version bump".
 */
export function isVersionOnlyPatch(patch: string | undefined): boolean {
  if (patch === undefined) return false;
  const raw = patch
    .split("\n")
    .filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"))
    .filter((l) => l.slice(1).trim() !== "");
  if (raw.length === 0) return false;
  const removedUses: string[] = [];
  const addedUses: string[] = [];
  for (const l of raw) {
    const body = l.slice(1);
    const uses = body.match(USES_LINE);
    if (uses) {
      (l.startsWith("-") ? removedUses : addedUses).push(uses[1].toLowerCase());
      continue;
    }
    if (/^\s*(?:-\s+)?uses:/.test(body)) return false;
    if (!VERSION_LINE.some((re) => re.test(body))) return false;
  }
  return removedUses.length === addedUses.length && removedUses.every((t, i) => t === addedUses[i]);
}

// Block (`contents: write` on its own line) or flow (`permissions: { contents: write }`) form.
const WRITE_PERMISSIONS = /(?:^\s*|[{,]\s*)(contents|packages|id-token|deployments|pages|attestations):\s*write\b/m;
const PUBLISH_COMMANDS =
  /\b(npm publish|pnpm publish|yarn npm publish|yarn publish|bun publish|cargo publish|gem push|twine upload|uv publish|poetry publish|docker push|wrangler (?:deploy|publish)|vercel deploy|netlify deploy|fly deploy|flyctl deploy|gh release create|firebase deploy|semantic-release|changeset publish|release-it|goreleaser)\b/;
/** Actions whose job is to publish, release or deploy (or to get cloud credentials for it). */
const PUBLISH_ACTIONS =
  /uses:\s*["']?((?:softprops\/action-gh-release|ncipollo\/release-action|docker\/build-push-action|docker\/login-action|peaceiris\/actions-gh-pages|actions\/deploy-pages|JamesIves\/github-pages-deploy-action|changesets\/action|pypa\/gh-action-pypi-publish|cloudflare\/wrangler-action|cloudflare\/pages-action|amondnet\/vercel-action|goreleaser\/goreleaser-action|aws-actions\/configure-aws-credentials|google-github-actions\/auth|azure\/login|superfly\/flyctl-actions)[^@\s"']*)/i;

/** Signs that a workflow publishes, deploys or holds credentials beyond `GITHUB_TOKEN`. */
export function publishSignals(text: string | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  const secrets = [...text.matchAll(/secrets(?:\.([A-Za-z_]\w*)|\[\s*["']([A-Za-z_]\w*)["']\s*\])/g)]
    .map((m) => m[1] ?? m[2])
    .filter((s) => s !== "GITHUB_TOKEN");
  if (secrets.length > 0) out.push(`uses secrets (${[...new Set(secrets)].slice(0, 3).join(", ")})`);
  if (/^\s*secrets:\s*inherit\b/m.test(text)) out.push("passes all secrets to a called workflow");
  if (/^\s*environment:/m.test(text)) out.push("targets a deployment environment");
  const perm = text.match(WRITE_PERMISSIONS);
  if (perm) out.push(`has \`${perm[1]}: write\``);
  if (/^\s*permissions:\s*write-all\b/m.test(text)) out.push("has `write-all` permissions");
  const cmd = text.match(PUBLISH_COMMANDS);
  if (cmd) out.push(`runs \`${cmd[1]}\``);
  const action = text.match(PUBLISH_ACTIONS);
  if (action) out.push(`uses \`${action[1]}\``);
  return out;
}

/** Workflows that publish or deploy, didn't run, and change more than a version: a human merges. */
export function workflowsNeedingHuman(coverage: WorkflowCoverage[] | undefined): WorkflowCoverage[] {
  return (coverage ?? []).filter((w) => !w.ran && w.publishSignals.length > 0 && !w.versionOnly);
}

function fileName(path: string): string {
  return path.slice(WORKFLOW_DIR.length);
}

/** The note for a PR whose changed workflows didn't all run; undefined when they did. */
export function workflowCoverageNote(coverage: WorkflowCoverage[] | undefined): string | undefined {
  const idle = (coverage ?? []).filter((w) => !w.ran);
  if (idle.length === 0) return undefined;
  const names = idle.map((w) => `\`${fileName(w.path)}\``).join(", ");
  const human = workflowsNeedingHuman(coverage);
  const tail =
    human.length > 0
      ? ` ${human.map((w) => `\`${fileName(w.path)}\``).join(", ")} publishes or deploys (${human[0].publishSignals[0]}) and the change is more than a version bump, so autonomous mode leaves the merge to a human.`
      : " Its first real run comes after merge; watch that run.";
  return `${WORKFLOW_NOTE_PREFIX}${names} changed, but ${idle.length === 1 ? "it" : "they"} didn't run on this PR, so the green checks come from other workflows.${tail}`;
}

/** `notes` with the workflow note replaced by one for `coverage`. */
export function refreshWorkflowNote(notes: string[] | undefined, coverage: WorkflowCoverage[] | undefined): string[] {
  const kept = (notes ?? []).filter((n) => !n.startsWith(WORKFLOW_NOTE_PREFIX));
  const fresh = workflowCoverageNote(coverage);
  return fresh ? [...kept, fresh] : kept;
}

/** Events whose runs use the PR head's copy of the workflow file. */
const HEAD_EVENTS = new Set(["pull_request", "push", "merge_group", "workflow_dispatch"]);

/**
 * Conclusions of runs that never executed the workflow's jobs: a file that
 * fails to start (`startup_failure`) is exactly the broken change this check
 * is for. In-progress runs (no conclusion yet) count; `ci-wait` waits on them.
 */
const NOT_RUN_CONCLUSIONS = new Set(["startup_failure", "action_required", "cancelled", "skipped", "stale"]);

export interface WorkflowRunRecord {
  path?: string;
  event?: string;
  conclusion?: string | null;
  referenced_workflows?: Array<{ path?: string; sha?: string }>;
}

/**
 * Workflow paths that ran on `headSha`, including this repo's reusable
 * workflows those runs called at that same commit. `pull_request_target`
 * runs use the base branch's file, and a reusable workflow called at another
 * ref (`@main`) is the old copy, so neither exercises the change.
 */
export function ranWorkflowPaths(runs: WorkflowRunRecord[], repo: string, headSha: string): Set<string> {
  const out = new Set<string>();
  const strip = (p: string) => p.replace(/@.*$/, "");
  for (const run of runs) {
    if (!run.event || !HEAD_EVENTS.has(run.event)) continue;
    if (run.conclusion && NOT_RUN_CONCLUSIONS.has(run.conclusion)) continue;
    if (run.path) out.add(strip(run.path));
    for (const ref of run.referenced_workflows ?? []) {
      // `owner/repo/.github/workflows/x.yml@ref`; only this repo's files at the PR head count.
      const p = ref.path ? strip(ref.path) : "";
      if (ref.sha !== headSha) continue;
      if (p.toLowerCase().startsWith(`${repo.toLowerCase()}/`)) out.add(p.slice(repo.length + 1));
    }
  }
  return out;
}

export type WorkflowCoverageOutcome = { coverage: WorkflowCoverage[] } | { error: string };

/**
 * Reads the PR's changed workflow files, the workflow runs on `headSha` and,
 * for files that didn't run, their content at `headSha`. No workflow changes:
 * an empty list after one API call.
 */
export async function fetchWorkflowCoverage(
  repo: string,
  prNumber: number,
  headSha: string,
  runner: CommandRunner,
): Promise<WorkflowCoverageOutcome> {
  const gh = async (args: string[]): Promise<string | { error: string }> => {
    let res = await runner("gh", args);
    if (res.exitCode !== 0 && /HTTP 50[0234]|timeout|EOF|connection reset/i.test(res.stderr)) res = await runner("gh", args);
    return res.exitCode === 0 ? res.stdout : { error: (res.stderr || `exit ${res.exitCode}`).trim() };
  };
  const filesOut = await gh(["api", `repos/${repo}/pulls/${prNumber}/files`, "--paginate", "--slurp"]);
  if (typeof filesOut !== "string") return { error: `Unable to list pull request files: ${filesOut.error}` };
  let files: Array<{ filename?: string; patch?: string; status?: string }>;
  try {
    const parsed = JSON.parse(filesOut) as unknown[];
    files = (parsed.length > 0 && parsed.every(Array.isArray) ? parsed.flat() : parsed) as typeof files;
  } catch (err) {
    return { error: `Unable to parse pull request files: ${(err as Error).message}` };
  }
  const changed = files.filter((f) => typeof f.filename === "string" && isWorkflowPath(f.filename) && f.status !== "removed");
  if (changed.length === 0) return { coverage: [] };

  const runsOut = await gh(["api", `repos/${repo}/actions/runs?head_sha=${headSha}&per_page=100`, "--paginate", "--slurp"]);
  if (typeof runsOut !== "string") return { error: `Unable to list workflow runs: ${runsOut.error}` };
  let ran: Set<string>;
  try {
    // `--slurp` gives one object per page; a single object is accepted too.
    const parsed = JSON.parse(runsOut) as unknown;
    const pages = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ workflow_runs?: WorkflowRunRecord[] }>;
    ran = ranWorkflowPaths(pages.flatMap((p) => p.workflow_runs ?? []), repo, headSha);
  } catch (err) {
    return { error: `Unable to parse workflow runs: ${(err as Error).message}` };
  }

  const coverage: WorkflowCoverage[] = [];
  for (const f of changed) {
    const path = f.filename!;
    if (ran.has(path)) {
      coverage.push({ path, ran: true, publishSignals: [], versionOnly: isVersionOnlyPatch(f.patch) });
      continue;
    }
    const text = await gh([
      "api",
      "-H",
      "Accept: application/vnd.github.raw+json",
      `repos/${repo}/contents/${path}?ref=${headSha}`,
    ]);
    if (typeof text !== "string") return { error: `Unable to read ${path}: ${text.error}` };
    coverage.push({ path, ran: false, publishSignals: publishSignals(text), versionOnly: isVersionOnlyPatch(f.patch) });
  }
  return { coverage };
}

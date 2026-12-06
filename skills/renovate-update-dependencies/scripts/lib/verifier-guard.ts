/**
 * Guards that hold for any Blind Verifier harness, with or without an OS
 * sandbox (see references/verifier-isolation.md):
 * - `resolveVerifierIsolation`: use the harness's read-only OS sandbox when it
 *   works, else run guarded (or refuse, under `policy.verifier_sandbox: required`).
 * - `snapshotVerifierInputs` / `describeTampering`: what the verifier judges
 *   (the worktree's commit, every visible file in it, the PR's proof files, and
 *   the git config, hooks, excludes and index that later run or get committed) must
 *   be identical before and after it runs, or its verdict is discarded.
 * The third guard, no GitHub write credentials, is `lockWrites` in
 * `invokeHarness`.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { defaultCommandRunner } from "./exec.ts";
import { checkCodexSandbox, checkHarnessReadiness, type HarnessSpec } from "./harnesses.ts";
import type { VerifierIsolation, VerifierSandboxPolicy } from "./types.ts";

export async function resolveVerifierIsolation(
  spec: HarnessSpec,
  policy: VerifierSandboxPolicy,
  env: NodeJS.ProcessEnv,
  opts: { remoteExecution?: boolean } = {},
): Promise<{ isolation: VerifierIsolation } | { error: string }> {
  let unavailable: string | null;
  if (opts.remoteExecution) {
    // `sandbox exec` talks to a remote sandbox; the read-only OS sandbox has no network.
    unavailable = "the PR's commands run in a remote sandbox, which a network-less OS sandbox cannot reach";
  } else if (spec.harness === "codex") {
    const readiness = await checkHarnessReadiness(spec, { env });
    unavailable = readiness.cliPath
      ? await checkCodexSandbox(readiness.cliPath, env)
      : (readiness.problem ?? "codex CLI not found");
  } else {
    unavailable = `${spec.harness} has no OS sandbox this skill can drive`;
  }
  if (!unavailable) return { isolation: "os-sandbox" };
  if (policy === "required") {
    return {
      error:
        `setup needed: policy.verifier_sandbox is "required", but the Blind Verifier cannot run in an OS sandbox ` +
        `(${unavailable}). See references/verifier-isolation.md.`,
    };
  }
  return { isolation: "guarded" };
}

export interface VerifierInputsSnapshot {
  head: string;
  /** Git tree of every tracked and untracked, non-ignored file in the worktree. */
  tree: string;
  /** sha256 per proof file, by path relative to the proof dir. */
  proof: Record<string, string>;
  /**
   * sha256 per git-dir file that later runs or commits in a credentialed
   * context (config, hooks, info/exclude), for the worktree's git dir and the
   * shared common dir, plus the real index's staged entries.
   */
  git: Record<string, string>;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Files in a git dir that run, configure, or hide things later. */
const GIT_DIR_GUARDED = ["config", "config.worktree", "info/exclude", "hooks"];

function hashGitDir(dir: string, label: string, out: Record<string, string>): void {
  for (const name of GIT_DIR_GUARDED) {
    const p = join(dir, name);
    if (!existsSync(p)) continue;
    if (statSync(p).isDirectory()) {
      for (const [rel, h] of Object.entries(hashDir(p))) out[`${label}/${name}/${rel}`] = h;
    } else {
      out[`${label}/${name}`] = sha256(readFileSync(p));
    }
  }
}

function hashDir(dir: string, base = dir, out: Record<string, string> = {}): Record<string, string> {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) hashDir(p, base, out);
    else if (entry.isFile()) out[relative(base, p)] = sha256(readFileSync(p));
  }
  return out;
}

/**
 * Snapshots what the verifier is judging. The worktree is captured as a git
 * tree through a temporary index, so the real index and files are untouched.
 * `exclude` lists paths inside the worktree the spawn itself writes (its log).
 */
export async function snapshotVerifierInputs(
  worktreeDir: string,
  proofDir: string | undefined,
  exclude: string[] = [],
): Promise<VerifierInputsSnapshot> {
  const git = async (args: string[], env?: Record<string, string>) => {
    const res = await defaultCommandRunner("git", args, { cwd: worktreeDir, env });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed in ${worktreeDir}: ${(res.stderr || "").trim()}`);
    }
    return res.stdout.trim();
  };
  const head = await git(["rev-parse", "HEAD"]);
  const realIndex = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const gitDir = await git(["rev-parse", "--path-format=absolute", "--git-dir"]);
  const commonDir = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const gitFiles: Record<string, string> = {};
  hashGitDir(gitDir, "git-dir", gitFiles);
  if (commonDir !== gitDir) hashGitDir(commonDir, "common-dir", gitFiles);
  // Staged entries, not the raw file: `git status` rewrites stat data in it.
  gitFiles.index = sha256(await git(["ls-files", "--stage"]));
  const tmp = mkdtempSync(join(tmpdir(), "renovate-deps-snapshot-"));
  try {
    const index = join(tmp, "index");
    if (existsSync(realIndex) && statSync(realIndex).isFile()) copyFileSync(realIndex, index);
    const env = { GIT_INDEX_FILE: index };
    const excludes = exclude
      .map((p) => (isAbsolute(p) ? relative(worktreeDir, p) : p))
      .filter((p) => p && !p.startsWith(".."))
      .map((p) => `:(exclude,literal)${p}`);
    await git(["add", "-A", "--", ".", ...excludes], env);
    const tree = await git(["write-tree"], env);
    return { head, tree, proof: proofDir ? hashDir(proofDir) : {}, git: gitFiles };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** What changed between two snapshots, or null when nothing did. */
export function describeTampering(
  before: VerifierInputsSnapshot,
  after: VerifierInputsSnapshot,
): string | null {
  const changes: string[] = [];
  if (before.head !== after.head) changes.push(`HEAD moved from ${before.head} to ${after.head}`);
  else if (before.tree !== after.tree) changes.push("files in the worktree changed");
  const proofPaths = new Set([...Object.keys(before.proof), ...Object.keys(after.proof)]);
  const proofChanged = [...proofPaths].filter((p) => before.proof[p] !== after.proof[p]).sort();
  if (proofChanged.length > 0) {
    changes.push(`proof files changed (${proofChanged.slice(0, 5).join(", ")}${proofChanged.length > 5 ? ", …" : ""})`);
  }
  const gitPaths = new Set([...Object.keys(before.git), ...Object.keys(after.git)]);
  const gitChanged = [...gitPaths].filter((p) => before.git[p] !== after.git[p]).sort();
  if (gitChanged.length > 0) {
    changes.push(`git metadata changed (${gitChanged.slice(0, 5).join(", ")}${gitChanged.length > 5 ? ", …" : ""})`);
  }
  return changes.length > 0 ? changes.join("; ") : null;
}

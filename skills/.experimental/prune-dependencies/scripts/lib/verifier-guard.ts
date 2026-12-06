/**
 * Guarded isolation for `prune-dependencies` Blind Verifiers.
 *
 * Unlike read-only verifiers, a `prune-dependencies` verifier runs inside its
 * own detached verify worktree so it can check out Commit 1, install the old
 * dependency, and run characterization or differential tests. What MUST NOT
 * change while the verifier runs is:
 * - the worker's worktree (`HEAD`, tracked/untracked files, index),
 * - git config/hooks/excludes on both the worker git-dir and shared common-dir,
 * - the candidate's `proof/` folder.
 *
 * Combined with `lockWrites` in `invokeHarness` (strips GitHub write tokens,
 * empty `GH_CONFIG_DIR`, no global git config, failing SSH), this ensures any
 * verifier tampering discards the verdict.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { defaultCommandRunner } from "./exec.ts";

export interface VerifierInputsSnapshot {
  head: string;
  tree: string;
  proof: Record<string, string>;
  git: Record<string, string>;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

const GIT_DIR_GUARDED = ["config", "config.worktree", "info/exclude", "hooks"];

function hashDir(
  dir: string,
  base = dir,
  out: Record<string, string> = {},
): Record<string, string> {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) hashDir(p, base, out);
    else if (entry.isFile()) out[relative(base, p)] = sha256(readFileSync(p));
  }
  return out;
}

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

export async function snapshotVerifierInputs(
  workerWorktreeDir: string,
  proofDir: string | undefined,
  exclude: string[] = [],
): Promise<VerifierInputsSnapshot> {
  const git = async (args: string[], env?: Record<string, string>) => {
    const res = await defaultCommandRunner("git", args, { cwd: workerWorktreeDir, env });
    if (res.exitCode !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed in ${workerWorktreeDir}: ${(res.stderr || "").trim()}`,
      );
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
  gitFiles.index = sha256(await git(["ls-files", "--stage"]));

  const tmp = mkdtempSync(join(tmpdir(), "prune-deps-snapshot-"));
  try {
    const index = join(tmp, "index");
    if (existsSync(realIndex) && statSync(realIndex).isFile()) copyFileSync(realIndex, index);
    const env = { GIT_INDEX_FILE: index };
    const excludes = exclude
      .map((p) => (isAbsolute(p) ? relative(workerWorktreeDir, p) : p))
      .filter((p) => p && !p.startsWith(".."))
      .map((p) => `:(exclude,literal)${p}`);
    await git(["add", "-A", "--", ".", ...excludes], env);
    const tree = await git(["write-tree"], env);
    return { head, tree, proof: proofDir ? hashDir(proofDir) : {}, git: gitFiles };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function describeTampering(
  before: VerifierInputsSnapshot,
  after: VerifierInputsSnapshot,
): string | null {
  const changes: string[] = [];
  if (before.head !== after.head) changes.push(`HEAD moved from ${before.head} to ${after.head}`);
  else if (before.tree !== after.tree) changes.push("files in the worker worktree changed");

  const proofPaths = new Set([...Object.keys(before.proof), ...Object.keys(after.proof)]);
  const proofChanged = [...proofPaths].filter((p) => before.proof[p] !== after.proof[p]).sort();
  if (proofChanged.length > 0) {
    changes.push(
      `proof files changed (${proofChanged.slice(0, 5).join(", ")}${proofChanged.length > 5 ? ", …" : ""})`,
    );
  }

  const gitPaths = new Set([...Object.keys(before.git), ...Object.keys(after.git)]);
  const gitChanged = [...gitPaths].filter((p) => before.git[p] !== after.git[p]).sort();
  if (gitChanged.length > 0) {
    changes.push(
      `git metadata changed (${gitChanged.slice(0, 5).join(", ")}${gitChanged.length > 5 ? ", …" : ""})`,
    );
  }
  return changes.length > 0 ? changes.join("; ") : null;
}

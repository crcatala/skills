import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { getBoolFlag, getStringFlag, parseArgs, UsageError } from "../lib/args.ts";
import { getCacheRoot, loadConfig } from "../lib/config.ts";
import { defaultCommandRunner } from "../lib/exec.ts";
import {
  cleanupWorktree,
  inspectDiffScope,
  parseGitHubRepoSlug,
  prepareAuditWorktree,
  prepareCandidateWorktree,
  prepareVerifyWorktree,
  pushVerifiedBranch,
} from "../lib/git.ts";
import { assertRepoLease } from "../lib/leases.ts";
import { isFullCommitSha } from "../lib/security.ts";
import {
  appendEvent,
  candidateSlug,
  readCandidateState,
  readRepoState,
  readRunMeta,
  readVerifierRecord,
  upsertCandidateState,
  upsertRepoState,
} from "../lib/state.ts";
import type { CandidatePhase } from "../lib/types.ts";

/** Phases a `diff-scope` run moves to `scoped` (a work pass just ended). */
const SCOPEABLE_PHASES: ReadonlySet<CandidatePhase> = new Set([
  "preparing",
  "working",
  "scoped",
  "verifying",
]);

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function printHelp(): void {
  console.log(
    [
      "Usage: cli.ts workspace <subcommand> [options]",
      "",
      "Subcommands:",
      "  audit-prepare   Bare-mirror clone/fetch + detached audit worktree at origin/<default>",
      "  prepare         Candidate worker worktree on prune-deps/<slug> (checks for existing branch)",
      "  verify-prepare  Separate detached worktree at <head-sha> for the Blind Verifier",
      "  diff-scope      Inspect commits, changed files, forbidden paths, and lifecycle scripts",
      "  push            State-backed push gate (requires draft-pr mode, lease, exact SHA, APPROVE)",
      "  cleanup         Stop leftover processes inside a worktree and remove it",
    ].join("\n"),
  );
}

export async function cliWorkspace(argv: string[]): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "--help" || sub === "-h") {
    printHelp();
    return;
  }

  switch (sub) {
    case "audit-prepare": {
      const { flags } = parseArgs(rest, {
        booleanFlags: ["help"],
        valueFlags: ["repo", "run-id", "run-dir", "base-ref", "remote-url", "cache-root"],
      });
      if (getBoolFlag(flags, "help")) {
        console.log(
          "Usage: cli.ts workspace audit-prepare --repo <o/r> --run-id <id> [--run-dir <dir>] [--base-ref <branch>] [--remote-url <url>] [--cache-root <dir>]",
        );
        return;
      }
      const repo = getStringFlag(flags, "repo");
      const runId = getStringFlag(flags, "run-id");
      if (!repo || !runId) throw new UsageError("--repo and --run-id are required");
      const cacheRoot = getStringFlag(flags, "cache-root") ?? getCacheRoot();
      const runDir = getStringFlag(flags, "run-dir");
      const discoveredBranch = runDir ? readRepoState(runDir, repo)?.defaultBranch : undefined;
      const res = await prepareAuditWorktree(repo, {
        cacheRoot,
        runId,
        baseRef: getStringFlag(flags, "base-ref") ?? discoveredBranch,
        remoteUrl: getStringFlag(flags, "remote-url"),
      });
      if (runDir) {
        upsertRepoState(runDir, repo, {
          phase: "auditing",
          defaultBranch: res.defaultBranch,
          auditHeadSha: res.headSha,
          auditWorktree: res.worktreeDir,
        });
        appendEvent(runDir, {
          ts: new Date().toISOString(),
          type: "repo-phase",
          repo,
          phase: "auditing",
          message: `Audit worktree ready at ${res.defaultBranch} (${res.headSha.slice(0, 8)})`,
        });
      }
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "prepare": {
      const { flags } = parseArgs(rest, {
        booleanFlags: ["allow-existing-branch", "help"],
        valueFlags: [
          "repo",
          "run-id",
          "run-dir",
          "slug",
          "base-ref",
          "branch",
          "remote-url",
          "cache-root",
        ],
      });
      if (getBoolFlag(flags, "help")) {
        console.log(
          "Usage: cli.ts workspace prepare --repo <o/r> --run-id <id> --slug <slug> [--run-dir <dir>] [--base-ref <branch>] [--branch <name>] [--allow-existing-branch] [--remote-url <url>] [--cache-root <dir>]",
        );
        return;
      }
      const repo = getStringFlag(flags, "repo");
      const runId = getStringFlag(flags, "run-id");
      const slug = getStringFlag(flags, "slug");
      if (!repo || !runId || !slug) throw new UsageError("--repo, --run-id, and --slug are required");

      const runDir = getStringFlag(flags, "run-dir");
      if (runDir) {
        const meta = readRunMeta(runDir);
        if (meta) assertRepoLease(runDir, repo, meta.mode);
      }

      const cacheRoot = getStringFlag(flags, "cache-root") ?? getCacheRoot();
      const res = await prepareCandidateWorktree(repo, {
        cacheRoot,
        runId,
        slug,
        baseRef: getStringFlag(flags, "base-ref"),
        branchName: getStringFlag(flags, "branch"),
        allowExistingBranch: getBoolFlag(flags, "allow-existing-branch") === true,
        remoteUrl: getStringFlag(flags, "remote-url"),
      });

      if (runDir && res.status === "ready") {
        upsertCandidateState(runDir, repo, slug, {
          phase: "preparing",
          branchName: res.branchName,
          baseSha: res.baseSha,
          worktreeDir: res.worktreeDir,
        });
        appendEvent(runDir, {
          ts: new Date().toISOString(),
          type: "candidate-phase",
          repo,
          slug: candidateSlug(slug),
          phase: "preparing",
          message: `Prepared branch ${res.branchName} off ${res.defaultBranch} (${res.baseSha.slice(0, 8)})`,
        });
      }
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "verify-prepare": {
      const { flags } = parseArgs(rest, {
        booleanFlags: ["help"],
        valueFlags: ["repo", "run-id", "run-dir", "slug", "head-sha", "cache-root"],
      });
      if (getBoolFlag(flags, "help")) {
        console.log(
          "Usage: cli.ts workspace verify-prepare --repo <o/r> --run-id <id> --slug <slug> --head-sha <40-hex> [--run-dir <dir>] [--cache-root <dir>]",
        );
        return;
      }
      const repo = getStringFlag(flags, "repo");
      const runId = getStringFlag(flags, "run-id");
      const slug = getStringFlag(flags, "slug");
      const headSha = getStringFlag(flags, "head-sha");
      if (!repo || !runId || !slug || !headSha) {
        throw new UsageError("--repo, --run-id, --slug, and --head-sha are required");
      }
      if (!isFullCommitSha(headSha)) {
        throw new UsageError(`--head-sha must be a 40-char hex commit SHA (got "${headSha}")`);
      }
      const cacheRoot = getStringFlag(flags, "cache-root") ?? getCacheRoot();
      const res = await prepareVerifyWorktree(repo, { cacheRoot, runId, slug, headSha });
      const runDir = getStringFlag(flags, "run-dir");
      if (runDir) {
        upsertCandidateState(runDir, repo, slug, {
          phase: "verifying",
          headSha: res.headSha,
          verifyWorktreeDir: res.worktreeDir,
          message: undefined,
        });
        appendEvent(runDir, {
          ts: new Date().toISOString(),
          type: "candidate-phase",
          repo,
          slug: candidateSlug(slug),
          phase: "verifying",
          message: `Verify worktree ready at ${res.headSha.slice(0, 8)}`,
        });
      }
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    case "diff-scope": {
      const { flags } = parseArgs(rest, {
        booleanFlags: ["help"],
        valueFlags: ["worktree", "base-sha", "run-dir", "repo", "slug", "config"],
      });
      if (getBoolFlag(flags, "help")) {
        console.log(
          "Usage: cli.ts workspace diff-scope --worktree <dir> --base-sha <sha> [--run-dir <dir> --repo <o/r> --slug <slug>]",
        );
        return;
      }
      const worktreeDir = getStringFlag(flags, "worktree");
      const baseSha = getStringFlag(flags, "base-sha");
      if (!worktreeDir || !baseSha) throw new UsageError("--worktree and --base-sha are required");

      const runDir = getStringFlag(flags, "run-dir");
      const repo = getStringFlag(flags, "repo");
      const slug = getStringFlag(flags, "slug");
      // Never load repo-local config from the judged worker worktree: an edited
      // `.prune-dependencies.json` inside it must not alter diff-scope policy.
      const cfg = loadConfig({
        runDir,
        configPath: getStringFlag(flags, "config"),
        repo,
      });

      if (runDir && repo && slug) {
        const existing = readCandidateState(runDir, repo, slug);
        if (existing?.baseSha && existing.baseSha.toLowerCase() !== baseSha.toLowerCase()) {
          throw new Error(
            `Refusing diff-scope: --base-sha (${baseSha}) does not match prepared baseSha (${existing.baseSha})`,
          );
        }
      }

      const scope = await inspectDiffScope({
        worktreeDir,
        baseSha,
        forbidPaths: cfg.policy.forbid_paths,
        ledgerDir: cfg.policy.ledger_dir,
      });

      if (runDir && repo && slug) {
        const before = readCandidateState(runDir, repo, slug);
        // Recording the diff scope ends a work pass: mark the candidate `scoped`
        // unless it already left Phase B's working steps.
        const enterScoped = Boolean(before && SCOPEABLE_PHASES.has(before.phase));
        const blocked = scope.forbiddenTouches.length > 0 || scope.lifecycleScriptAdditions.length > 0;
        const summary = `${scope.statsSummary}${scope.forbiddenTouches.length > 0 ? ` (FORBIDDEN: ${scope.forbiddenTouches.join(", ")})` : ""}${scope.lifecycleScriptAdditions.length > 0 ? ` (${scope.lifecycleScriptAdditions.length} lifecycle script addition(s))` : ""}`;
        upsertCandidateState(runDir, repo, slug, {
          headSha: scope.headSha,
          diffScope: scope,
          ...(enterScoped ? { phase: "scoped" as const, message: blocked ? `Diff scope needs attention: ${summary}` : undefined } : {}),
        });
        appendEvent(runDir, {
          ts: scope.recordedAt,
          type: "diff-scope",
          repo,
          slug: candidateSlug(slug),
          message: summary,
          data: { blocked },
        });
        if (enterScoped) {
          appendEvent(runDir, {
            ts: scope.recordedAt,
            type: "candidate-phase",
            repo,
            slug: candidateSlug(slug),
            phase: "scoped",
            message: blocked ? `Diff scope needs attention: ${summary}` : `Diff scope clean: ${scope.statsSummary}`,
          });
        }
      }
      console.log(JSON.stringify(scope, null, 2));
      return;
    }

    case "push": {
      const { flags } = parseArgs(rest, {
        booleanFlags: ["ledger-only", "help"],
        valueFlags: ["worktree", "slug", "branch", "expected-sha", "run-dir", "repo", "remote-url"],
      });
      if (getBoolFlag(flags, "help")) {
        console.log(
          [
            "Usage: cli.ts workspace push --worktree <dir> --run-dir <dir> --repo <o/r> --slug <slug> --expected-sha <40-hex> [--branch <name>] [--ledger-only]",
            "",
            "State-backed push gate: requires run mode === draft-pr, active repo lease, HEAD === expected-sha,",
            "zero forbidden path touches, and persisted verifier APPROVE at expected-sha (unless --ledger-only",
            "and diff-scope proves only files inside ledger_dir changed).",
          ].join("\n"),
        );
        return;
      }
      const worktreeDir = getStringFlag(flags, "worktree");
      const runDir = getStringFlag(flags, "run-dir");
      const repo = getStringFlag(flags, "repo");
      const slug = getStringFlag(flags, "slug");
      const expectedSha = getStringFlag(flags, "expected-sha");
      const ledgerOnly = getBoolFlag(flags, "ledger-only") === true;

      if (!worktreeDir || !runDir || !repo || !slug || !expectedSha) {
        throw new UsageError(
          "--worktree, --run-dir, --repo, --slug, and --expected-sha are required",
        );
      }
      if (!isFullCommitSha(expectedSha)) {
        throw new UsageError(`--expected-sha must be a 40-char hex SHA (got "${expectedSha}")`);
      }

      const meta = readRunMeta(runDir);
      if (!meta) throw new Error(`No run.json found in ${runDir}`);
      if (meta.mode !== "draft-pr") {
        throw new Error(
          `Refusing to push: run ${meta.runId} is in "${meta.mode}" mode (draft-pr mode required)`,
        );
      }
      assertRepoLease(runDir, repo, meta.mode);

      const candState = readCandidateState(runDir, repo, slug);
      if (!candState) {
        throw new Error(
          `Refusing to push: no candidate state found for ${repo}:${slug}. Run \`workspace prepare\` and \`workspace diff-scope\` first.`,
        );
      }
      if (candState.worktreeDir && canonicalDir(candState.worktreeDir) !== canonicalDir(worktreeDir)) {
        throw new Error(
          `Refusing to push: --worktree (${worktreeDir}) does not match prepared worktree (${candState.worktreeDir})`,
        );
      }

      const explicitRemoteUrl = getStringFlag(flags, "remote-url");
      if (!explicitRemoteUrl) {
        const remoteRes = await defaultCommandRunner("git", ["remote", "get-url", "origin"], {
          cwd: worktreeDir,
        });
        const remoteSlug =
          remoteRes.exitCode === 0 ? parseGitHubRepoSlug(remoteRes.stdout) : null;
        if (!remoteSlug || remoteSlug.toLowerCase() !== repo.toLowerCase()) {
          throw new Error(
            `Refusing to push: worktree origin (${remoteRes.stdout.trim() || "unknown"}) does not match leased repo ${repo}`,
          );
        }
      }

      const diffScope = candState.diffScope;
      if (!diffScope || diffScope.headSha.toLowerCase() !== expectedSha.toLowerCase()) {
        throw new Error(
          `Refusing to push: diff-scope has not been recorded for HEAD ${expectedSha}. Run \`workspace diff-scope\` first.`,
        );
      }
      if (
        candState.baseSha &&
        diffScope.baseSha.toLowerCase() !== candState.baseSha.toLowerCase()
      ) {
        throw new Error(
          `Refusing to push: diff-scope baseSha (${diffScope.baseSha}) does not match prepared baseSha (${candState.baseSha})`,
        );
      }
      if (diffScope.forbiddenTouches.length > 0) {
        throw new Error(
          `Refusing to push: forbidden paths touched (${diffScope.forbiddenTouches.join(", ")})`,
        );
      }

      if (ledgerOnly) {
        if (!diffScope.ledgerOnly) {
          throw new Error(
            "Refusing to push --ledger-only: diff touches files outside policy.ledger_dir",
          );
        }
      } else {
        const verifier = readVerifierRecord(runDir, repo, slug);
        if (!verifier) {
          throw new Error(
            `Refusing to push: no persisted verifier.json found for ${repo}:${slug}`,
          );
        }
        if (verifier.verdict !== "APPROVE") {
          throw new Error(
            `Refusing to push: verifier verdict is ${verifier.verdict}, not APPROVE`,
          );
        }
        if (verifier.headSha.toLowerCase() !== expectedSha.toLowerCase()) {
          throw new Error(
            `Refusing to push: verifier approved ${verifier.headSha}, not ${expectedSha}`,
          );
        }
      }

      const requestedBranch = getStringFlag(flags, "branch");
      const branchName =
        requestedBranch ?? candState.branchName ?? `prune-deps/${candidateSlug(slug)}`;
      if (!branchName.startsWith("prune-deps/") || branchName.length <= "prune-deps/".length) {
        throw new Error(
          `Refusing to push: destination branch must start with "prune-deps/" (got "${branchName}")`,
        );
      }
      if (candState.branchName && branchName !== candState.branchName) {
        throw new Error(
          `Refusing to push: --branch (${branchName}) does not match prepared branch (${candState.branchName})`,
        );
      }
      const pushed = await pushVerifiedBranch({
        worktreeDir,
        branchName,
        expectedSha,
        remoteUrl: explicitRemoteUrl,
      });

      appendEvent(runDir, {
        ts: new Date().toISOString(),
        type: "push",
        repo,
        slug: candidateSlug(slug),
        message: `Pushed ${branchName} at ${pushed.pushedSha.slice(0, 8)}`,
      });
      console.log(JSON.stringify(pushed, null, 2));
      return;
    }

    case "cleanup": {
      const { flags } = parseArgs(rest, {
        booleanFlags: ["help"],
        valueFlags: ["repo", "worktree", "branch", "cache-root"],
      });
      if (getBoolFlag(flags, "help")) {
        console.log(
          "Usage: cli.ts workspace cleanup --repo <o/r> --worktree <dir> [--branch <name>] [--cache-root <dir>]",
        );
        return;
      }
      const repo = getStringFlag(flags, "repo");
      const worktreeDir = getStringFlag(flags, "worktree");
      if (!repo || !worktreeDir) throw new UsageError("--repo and --worktree are required");
      const cacheRoot = getStringFlag(flags, "cache-root") ?? getCacheRoot();
      const res = await cleanupWorktree({
        repo,
        cacheRoot,
        worktreeDir,
        branchName: getStringFlag(flags, "branch"),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    default:
      throw new UsageError(`Unknown workspace subcommand: ${sub}`);
  }
}

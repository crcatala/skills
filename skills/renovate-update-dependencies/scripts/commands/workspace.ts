import {
  getBoolFlag,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { getCacheRoot, loadConfig, mostRestrictiveMode } from "../lib/config.ts";
import { assertCommandOk, defaultCommandRunner } from "../lib/exec.ts";
import {
  cleanupWorktree,
  detectRepoFromCwd,
  fetchOriginRefs,
  inspectWorktreeDiff,
  prepareWorktree,
  pushWorktreeBranch,
  rebaseWorktreeOntoBase,
  replayCommitsOnto,
  repoRootForTarget,
} from "../lib/git.ts";
import { countPriorNonBotCommits, fetchPrLiveStatus } from "../lib/github.ts";
import { assertRepoLease } from "../lib/leases.ts";
import { detectNodeFloorInDir, refreshTypesNodeNote } from "../lib/node-floor.ts";
import { defaultPrSources, matchPrSource, type PrSource } from "../lib/sources/index.ts";
import { readDiscoveryResult, readPrState, readRunMeta, upsertPrState } from "../lib/state.ts";
import { requireSandboxProvider } from "../lib/executors/index.ts";
import { sandboxDown } from "../lib/sandbox.ts";
import { TERMINAL_PR_PHASES, type ExecutionBackend, type ExecutionMode } from "../lib/types.ts";

function sourcesForPr(runDir: string, repo: string, prNumber: number, headRef?: string): readonly PrSource[] {
  const all = defaultPrSources();
  const pr = readDiscoveryResult(runDir)
    ?.repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase())
    ?.prs.find((p) => p.number === prNumber);
  const matched = matchPrSource({ author: pr?.author, headRefName: headRef ?? pr?.headRef }, all);
  return matched ? [matched] : all;
}

/**
 * Notes recomputed from the worktree's own files (its target branch, after any
 * sibling PR merged): a stale `@types/node` note would post the wrong advice.
 */
function refreshedNotes(runDir: string, repo: string, prNumber: number, worktreeDir: string): { notes: string[] } {
  const pr = readDiscoveryResult(runDir)
    ?.repos.find((r) => r.repo === repo)
    ?.prs.find((p) => p.number === prNumber);
  const existing = readPrState(runDir, repo, prNumber)?.notes ?? pr?.notes;
  return { notes: refreshTypesNodeNote(existing, pr?.updates, detectNodeFloorInDir(worktreeDir)) };
}

export async function cliWorkspace(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  const { flags } = parseArgs(rest, {
    booleanFlags: [
      "abort-on-conflict",
      "force-with-lease",
      "dry-run",
      "plan-only",
      "help",
    ],
    multiFlags: ["forbid"],
    valueFlags: [
      "repo",
      "run-id",
      "run-dir",
      "pr",
      "head-ref",
      "remote-url",
      "worktree",
      "base-ref",
      "branch",
      "base-sha",
      "mode",
      "config",
      "cache-root",
    ],
  });

  if (!action || action === "--help" || getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts workspace <prepare|rebase|refresh|push|cleanup|diff-scope> [options]",
        "",
        "Subcommands:",
        "  prepare     --repo <o/r> --run-id <id> --pr <n> --head-ref <branch> [--run-dir <dir>] [--remote-url <url>]",
        "  rebase      --worktree <path> --base-ref <branch> [--run-dir <dir> --repo <o/r> --pr <n>] [--no-abort-on-conflict]",
        "  refresh     --worktree <path> --head-ref <branch> --base-ref <branch> --run-dir <dir> --repo <o/r> --pr <n>",
        "              After Renovate pushed to the PR branch mid-run: moves the worktree onto Renovate's new head,",
        "              replays this run's commits on top and records the new diff base. Rebase after if the target moved.",
        "  push        --run-dir <dir> --repo <o/r> --pr <n> --worktree <path> --head-ref <branch> [--force-with-lease] [--mode <mode>]",
        "              Refuses to push in plan-only/dry-run modes, to mismatched/base branches, or without a matching clean diff-scope.",
        "  cleanup     --repo <o/r> --worktree <path> [--branch <name>] [--run-dir <dir> --pr <n>]",
        "              Stops processes still running in the worktree (or its .baseline copy) first.",
        "  diff-scope  --worktree <path> --base-sha <sha> [--repo <o/r>] [--run-dir <dir> --pr <n>] [--forbid <glob>]",
        "              --base-sha must be an ancestor of HEAD: after `rebase`, pass the headSha it returned.",
        "              --forbid adds to the configured policy.forbid_paths; it never replaces them.",
        "              With --run-dir, --repo, and --pr, persists diffScope and monotonic edited state into state.json.",
      ].join("\n"),
    );
    return;
  }

  const cacheRoot = getStringFlag(flags, "cache-root") ?? getCacheRoot();

  switch (action) {
    case "prepare": {
      const repo = getStringFlag(flags, "repo");
      const runId = getStringFlag(flags, "run-id");
      const prNumber = getNumberFlag(flags, "pr");
      const headRef = getStringFlag(flags, "head-ref");
      const runDir = getStringFlag(flags, "run-dir");
      if (!repo || !runId || prNumber === undefined || !headRef) {
        throw new UsageError(
          "workspace prepare requires --repo, --run-id, --pr, and --head-ref",
        );
      }
      // A repo another live writing run holds is off limits (see leases.ts).
      const prepareMeta = runDir ? readRunMeta(runDir) : null;
      if (runDir && prepareMeta) assertRepoLease(runDir, repo, prepareMeta.mode);
      let result: Awaited<ReturnType<typeof prepareWorktree>>;
      try {
        result = await prepareWorktree(repo, {
          cacheRoot,
          runId,
          prNumber,
          headRef,
          remoteUrl: getStringFlag(flags, "remote-url"),
        });
      } catch (err) {
        // A branch that is gone usually means the PR merged or closed after
        // discovery (Renovate's automerge, a human). Say so instead of git's error.
        const closed = await closedPrState(repo, prNumber);
        if (!closed) throw err;
        // A PR this run already finished (merged, held) keeps its outcome.
        if (runDir && !TERMINAL_PR_PHASES.has(readPrState(runDir, repo, prNumber)?.phase ?? "queued")) {
          upsertPrState(runDir, repo, prNumber, {
            phase: "skipped",
            message: `PR was ${closed.toLowerCase()} after discovery; nothing to prepare`,
          });
        }
        console.log(JSON.stringify({ skipped: true, prState: closed, headRef }, null, 2));
        return;
      }
      let diffBaseSha = result.headSha;
      let priorCommits = 0;
      let execution: ExecutionBackend | undefined;
      if (runDir) {
        // Where this PR's project commands run; its own config file may only keep them local.
        execution =
          prepareMeta?.mode === "plan-only"
            ? "local"
            : loadConfig({ runDir, repo, repoRoot: result.worktreeDir }).execution.backend;
        const existing = readPrState(runDir, repo, prNumber);
        // A PR that already carries non-Renovate commits (an earlier run's
        // migration, or a human's) is diffed from Renovate's last commit, so
        // diff-scope, the forbidden-path check and the Verifier cover them.
        if (existing?.hasExternalCommits) {
          const prior = await countPriorNonBotCommits(repo, prNumber, {
            sources: sourcesForPr(runDir, repo, prNumber, headRef),
          });
          if (prior.headSha !== result.headSha) {
            throw new Error(
              `PR head on GitHub (${prior.headSha}) differs from the prepared worktree (${result.headSha}); re-run workspace prepare.`,
            );
          }
          priorCommits = prior.priorCommits;
          if (priorCommits > 0) diffBaseSha = await revParse(result.worktreeDir, `HEAD~${priorCommits}`);
        }
        upsertPrState(runDir, repo, prNumber, {
          headRef: existing?.headRef ?? headRef,
          worktreeBaseSha: diffBaseSha,
          branchHeadSha: result.headSha,
          worktreeDir: result.worktreeDir,
          execution,
          headSha: result.headSha,
          priorCommits,
          ...refreshedNotes(runDir, repo, prNumber, result.worktreeDir),
        });
      }
      console.log(JSON.stringify({ ...result, diffBaseSha, priorCommits, ...(execution ? { execution } : {}) }, null, 2));
      return;
    }

    case "rebase": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const baseRef = getStringFlag(flags, "base-ref");
      const runDir = getStringFlag(flags, "run-dir");
      const repo = getStringFlag(flags, "repo");
      const prNumber = getNumberFlag(flags, "pr");
      if (!worktreeDir || !baseRef) {
        throw new UsageError("workspace rebase requires --worktree and --base-ref");
      }
      const abortOnConflict = getBoolFlag(flags, "abort-on-conflict") ?? true;
      const tracked = Boolean(runDir && repo && prNumber !== undefined);
      const state = tracked ? readPrState(runDir!, repo!, prNumber!) : null;
      // Renovate's last commit, as recorded before this rebase: the diff base
      // must land on its rebased copy, below every commit the skill (or an
      // earlier run, or a human) made, wherever and whenever they were made.
      const anchorSha = state?.worktreeBaseSha ?? state?.diffScope?.baseSha;
      const anchorId = tracked && anchorSha ? await commitIdentity(worktreeDir, anchorSha) : undefined;
      const result = await rebaseWorktreeOntoBase(worktreeDir, baseRef, {
        abortOnConflict,
      });
      let placed: { diffBaseSha: string; ownCommits: number; anchorMissing?: boolean; anchorRematched?: boolean } | undefined;
      if (result.status === "clean" && tracked) {
        if (anchorSha && anchorId !== undefined) {
          placed = await placeDiffBase(worktreeDir, baseRef, anchorSha, anchorId);
        } else {
          // No recorded base (a worktree `prepare` didn't track): only the
          // PR's earlier non-Renovate commits sit above Renovate's.
          const own = state?.priorCommits ?? 0;
          placed = { diffBaseSha: own > 0 ? await revParse(worktreeDir, `HEAD~${own}`) : result.headSha, ownCommits: own };
        }
        upsertPrState(runDir!, repo!, prNumber!, {
          worktreeBaseSha: placed.diffBaseSha,
          headSha: result.headSha,
          ...refreshedNotes(runDir!, repo!, prNumber!, worktreeDir),
        });
      }
      const recoveryHint =
        result.status === "conflict" || placed?.anchorMissing || placed?.anchorRematched
          ? "See references/orchestrator-recovery.md §2."
          : undefined;
      console.log(
        JSON.stringify(
          { ...result, ...(placed ?? {}), ...(recoveryHint ? { hint: recoveryHint } : {}) },
          null,
          2,
        ),
      );
      return;
    }

    case "refresh": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const headRef = getStringFlag(flags, "head-ref");
      const baseRef = getStringFlag(flags, "base-ref");
      const runDir = getStringFlag(flags, "run-dir");
      const repo = getStringFlag(flags, "repo");
      const prNumber = getNumberFlag(flags, "pr");
      if (!worktreeDir || !headRef || !baseRef || !runDir || !repo || prNumber === undefined) {
        throw new UsageError(
          "workspace refresh requires --worktree, --head-ref, --base-ref, --run-dir, --repo, and --pr",
        );
      }
      const state = readPrState(runDir, repo, prNumber);
      const anchor = state?.worktreeBaseSha;
      if (!anchor) throw new Error(`No recorded diff base for ${repo}#${prNumber}; run workspace prepare first.`);
      const git = async (...args: string[]) =>
        assertCommandOk("git", args, await defaultCommandRunner("git", args, { cwd: worktreeDir })).trim();
      const isAncestor = async (a: string, b: string) =>
        (await defaultCommandRunner("git", ["merge-base", "--is-ancestor", a, b], { cwd: worktreeDir })).exitCode === 0;

      // Uncommitted edits would ride along onto the new head unseen (or stop
      // the checkout with git's error), and sameTree would ignore them.
      const dirty = await git("status", "--porcelain", "--untracked-files=no");
      if (dirty) {
        throw new Error(
          `The worktree has uncommitted changes; commit or discard them before workspace refresh:\n${dirty}`,
        );
      }
      await fetchOriginRefs(worktreeDir, [headRef, baseRef]);
      const remote = await git("rev-parse", `refs/remotes/origin/${headRef}`);
      const before = await git("rev-parse", "HEAD");
      // Unchanged when GitHub still has the head this run prepared from or
      // pushed (a local rebase not pushed yet is not a move), or one HEAD has.
      if (remote === state?.branchHeadSha || (await isAncestor(remote, before))) {
        console.log(JSON.stringify({ status: "unchanged", headSha: before, diffBaseSha: anchor, remoteHeadSha: remote }, null, 2));
        return;
      }
      if (!(await isAncestor(anchor, before))) {
        throw new Error(
          `The recorded diff base ${anchor.slice(0, 7)} is not below HEAD; run workspace rebase first, then refresh.`,
        );
      }
      // This run's commits: everything above Renovate's last commit that the
      // new head doesn't already have.
      const own = (await git("rev-list", "--reverse", `${anchor}..HEAD`, "--not", remote)).split("\n").filter(Boolean);
      // Renovate's last commit on the new head, below any non-Renovate commit
      // there (GitHub-verified authors), so those stay in the diff too.
      const prior = await countPriorNonBotCommits(repo, prNumber, {
            sources: sourcesForPr(runDir, repo, prNumber, headRef),
          });
      if (prior.headSha !== remote) {
        throw new Error(
          `GitHub reports ${repo}#${prNumber} at ${prior.headSha.slice(0, 7)}, not the fetched ${remote.slice(0, 7)}; the branch moved again. Run refresh again.`,
        );
      }
      const newAnchor = prior.priorCommits > 0 ? await git("rev-parse", `${remote}~${prior.priorCommits}`) : remote;
      const oldTree = await git("rev-parse", `${before}^{tree}`);
      const replay = await replayCommitsOnto(worktreeDir, remote, own);
      if (replay.status === "conflict") {
        console.log(
          JSON.stringify(
            {
              status: "conflict",
              headSha: before,
              remoteHeadSha: remote,
              conflictFiles: replay.conflictFiles,
              ownCommits: own.length,
              note: "Nothing changed. This run's commits don't apply to Renovate's new head; redo them on it (prepare a fresh worktree) or hold.",
              hint: "See references/orchestrator-recovery.md §2.",
            },
            null,
            2,
          ),
        );
        process.exitCode = 1;
        return;
      }
      const sameTree = (await git("rev-parse", `${replay.headSha}^{tree}`)) === oldTree;
      // Commits that turned out to be on the new head already were dropped.
      const replayed = Number(await git("rev-list", "--count", `${remote}..HEAD`));
      upsertPrState(runDir, repo, prNumber, {
        worktreeBaseSha: newAnchor,
        branchHeadSha: remote,
        headSha: replay.headSha,
        priorCommits: prior.priorCommits,
        message:
          `Renovate pushed ${remote.slice(0, 7)} to ${headRef}; ` +
          (replayed ? `replayed ${replayed} commit(s) on it` : "adopted it") +
          (sameTree ? " (same files as before)" : " (files changed)"),
        ...refreshedNotes(runDir, repo, prNumber, worktreeDir),
      });
      console.log(
        JSON.stringify(
          {
            status: replayed ? "replayed" : "adopted",
            headSha: replay.headSha,
            remoteHeadSha: remote,
            diffBaseSha: newAnchor,
            ownCommits: replayed + prior.priorCommits,
            sameTree,
            ...(replayed === 0 && prior.priorCommits === 0
              ? { note: "HEAD is Renovate's own head: nothing to push. Wait for CI on it." }
              : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    case "push": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const headRef = getStringFlag(flags, "head-ref");
      const repo = getStringFlag(flags, "repo");
      const prNumber = getNumberFlag(flags, "pr");
      const runDir = getStringFlag(flags, "run-dir");
      if (!runDir || !repo || prNumber === undefined || !worktreeDir || !headRef) {
        throw new UsageError(
          "workspace push requires --run-dir, --repo, --pr, --worktree, and --head-ref",
        );
      }

      const meta = readRunMeta(runDir);
      if (!meta) {
        throw new Error(`No run.json found in run directory ${runDir}`);
      }

      // Use run.json's recorded mode by default; an explicit CLI mode flag can
      // only tighten it, never weaken it.
      const modeFlag = getBoolFlag(flags, "plan-only")
        ? "plan-only"
        : getBoolFlag(flags, "dry-run")
          ? "dry-run"
          : (getStringFlag(flags, "mode") as ExecutionMode | undefined);
      const effectiveMode = modeFlag
        ? mostRestrictiveMode(meta.mode, modeFlag)
        : meta.mode;

      if (effectiveMode === "plan-only" || effectiveMode === "dry-run") {
        console.log(
          JSON.stringify(
            {
              pushed: false,
              blocked: true,
              mode: effectiveMode,
              reason: `Execution mode is ${effectiveMode}; remote pushes are disabled.`,
            },
            null,
            2,
          ),
        );
        return;
      }

      const state = readPrState(runDir, repo, prNumber);
      if (!state) {
        throw new Error(
          `Refusing to push: no persisted PR state found in ${runDir} for ${repo}#${prNumber}.`,
        );
      }
      if (!state.headRef) {
        throw new Error(
          `Refusing to push: no recorded headRef in state.json for ${repo}#${prNumber}. Run discover --run-dir or workspace prepare --run-dir first.`,
        );
      }
      if (headRef !== state.headRef) {
        throw new Error(
          `Refusing to push: --head-ref "${headRef}" does not match recorded PR headRef "${state.headRef}".`,
        );
      }
      if (state.baseRef && headRef === state.baseRef) {
        throw new Error(
          `Refusing to push: target branch "${headRef}" matches the PR base branch "${state.baseRef}".`,
        );
      }

      const headRes = await defaultCommandRunner("git", ["rev-parse", "HEAD"], {
        cwd: worktreeDir,
      });
      const currentHeadSha = assertCommandOk(
        "git",
        ["rev-parse", "HEAD"],
        headRes,
      ).trim();

      if (!state.diffScope) {
        throw new Error(
          `Refusing to push: no diffScope recorded for ${repo}#${prNumber}. Run workspace diff-scope --run-dir first.`,
        );
      }
      if (state.diffScope.headSha !== currentHeadSha) {
        throw new Error(
          `Refusing to push: worktree HEAD (${currentHeadSha}) does not match last checked diffScope.headSha (${state.diffScope.headSha}). Re-run workspace diff-scope --run-dir.`,
        );
      }
      if (state.diffScope.forbiddenTouches.length > 0) {
        throw new Error(
          `Refusing to push: forbidden path(s) modified: ${state.diffScope.forbiddenTouches.join(", ")}`,
        );
      }
      // A pushed rebase makes Renovate stop maintaining the branch ("Edited/
      // Blocked"). pr-only leaves the PR open for a human, so it pushes only
      // real edits; autonomous pushes the rebase so CI runs on what merges.
      if (effectiveMode === "pr-only" && !state.diffScope.hasEdits) {
        console.log(
          JSON.stringify(
            {
              pushed: false,
              skipped: true,
              mode: effectiveMode,
              reason:
                "pr-only never pushes a rebase without edits: Renovate keeps maintaining the branch. Wait for CI on the PR's current head.",
              prHeadSha: state.discoveredHeadSha,
            },
            null,
            2,
          ),
        );
        return;
      }

      assertRepoLease(runDir, repo, effectiveMode);
      let pushed: Awaited<ReturnType<typeof pushWorktreeBranch>>;
      try {
        pushed = await pushWorktreeBranch(worktreeDir, headRef, {
          forceWithLease: getBoolFlag(flags, "force-with-lease") ?? false,
          expectedRemoteSha: state.branchHeadSha,
        });
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (/stale info|fetch first|non-fast-forward/.test(text)) {
          throw new Error(
            `${headRef} moved on GitHub since this worktree was prepared (usually Renovate re-pushing its branch); nothing was pushed. ` +
              `Run workspace refresh --worktree ${worktreeDir} --head-ref ${headRef} --base-ref <base> --run-dir ${runDir} --repo ${repo} --pr ${prNumber}, ` +
              "then diff-scope, the Verifier when there are edits, and push again (see references/orchestrator-recovery.md §2).\n" +
              text,
          );
        }
        throw err;
      }

      upsertPrState(runDir, repo, prNumber, {
        headSha: pushed.headSha,
        pushedSha: pushed.headSha,
        pushedTreeSha: await revParse(worktreeDir, `${pushed.headSha}^{tree}`),
        pushReplacedSha: pushed.replacedSha,
        branchHeadSha: pushed.headSha,
        message: `Pushed ${pushed.headSha.slice(0, 7)} to ${headRef}`,
      });

      console.log(JSON.stringify({ ...pushed, mode: effectiveMode }, null, 2));
      return;
    }

    case "cleanup": {
      const repo = getStringFlag(flags, "repo");
      const worktreeDir = getStringFlag(flags, "worktree");
      if (!repo || !worktreeDir) {
        throw new UsageError("workspace cleanup requires --repo and --worktree");
      }
      const { stoppedProcesses, survivedProcesses } = await cleanupWorktree(repo, worktreeDir, {
        cacheRoot,
        branchName: getStringFlag(flags, "branch"),
      });
      // The PR's remote sandbox goes with its worktree (report --finalize catches any left).
      const cleanupRunDir = getStringFlag(flags, "run-dir");
      const cleanupPr = getNumberFlag(flags, "pr");
      let sandbox: { id: string; deleted: boolean; error?: string } | undefined;
      const sb = cleanupRunDir && cleanupPr !== undefined ? readPrState(cleanupRunDir, repo, cleanupPr)?.sandbox : undefined;
      if (sb && !sb.deletedAt) {
        const next = await sandboxDown(
          { provider: requireSandboxProvider(sb.provider), run: defaultCommandRunner, runDir: cleanupRunDir!, repo, prNumber: cleanupPr! },
          sb,
        );
        sandbox = { id: sb.id, deleted: Boolean(next.deletedAt), ...(next.deleteError ? { error: next.deleteError } : {}) };
        if (!next.deletedAt) process.exitCode = 1;
      }
      console.log(
        JSON.stringify(
          {
            cleaned: true,
            worktreeDir,
            ...(stoppedProcesses.length > 0 ? { stoppedProcesses } : {}),
            ...(survivedProcesses.length > 0 ? { survivedProcesses } : {}),
            ...(sandbox ? { sandbox } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    case "diff-scope": {
      const worktreeDir = getStringFlag(flags, "worktree");
      const baseSha = getStringFlag(flags, "base-sha");
      if (!worktreeDir || !baseSha) {
        throw new UsageError(
          "workspace diff-scope requires --worktree and --base-sha",
        );
      }
      const repo = getStringFlag(flags, "repo");
      const runDir = getStringFlag(flags, "run-dir");
      const prNumber = getNumberFlag(flags, "pr");
      const explicitForbid = getListFlag(flags, "forbid");
      const detected = await detectRepoFromCwd(process.cwd());
      const cfg = loadConfig({
        configPath: getStringFlag(flags, "config"),
        runDir,
        repo,
        repoRoot: repo ? repoRootForTarget(detected, repo) : undefined,
      });
      // Extra patterns tighten the configured guard; they can never drop it.
      const forbidPaths = Array.from(
        new Set([...cfg.policy.forbid_paths, ...explicitForbid]),
      );

      if (runDir && repo && prNumber !== undefined) {
        const existing = readPrState(runDir, repo, prNumber);
        const anchoredBase =
          existing?.worktreeBaseSha ?? existing?.diffScope?.baseSha;
        if (anchoredBase && baseSha !== anchoredBase) {
          throw new Error(
            `--base-sha ${baseSha} does not match recorded base SHA ${anchoredBase} for ${repo}#${prNumber}. ` +
              "Refusing to advance diff-scope base (pass --run-dir to workspace rebase if you rebased).",
          );
        }
      }

      const result = await inspectWorktreeDiff(worktreeDir, baseSha, {
        forbidPaths,
      });

      if (runDir && repo && prNumber !== undefined) {
        const existing = readPrState(runDir, repo, prNumber);
        // `edited` is monotonic: once edits are recorded on a PR, re-running
        // diff-scope cannot clear it back to false.
        const monotonicEdited = Boolean(existing?.edited || result.hasEdits);
        upsertPrState(runDir, repo, prNumber, {
          headSha: result.headSha,
          worktreeBaseSha: existing?.worktreeBaseSha ?? baseSha,
          edited: monotonicEdited,
          // Code edits (this run's, or an earlier run's on the PR) are a migration.
          ...(monotonicEdited && existing?.track !== "hold" ? { track: "migrate" as const } : {}),
          diffScope: {
            baseSha,
            headSha: result.headSha,
            changedFiles: result.changedFiles,
            hasEdits: monotonicEdited,
            forbiddenTouches: result.forbiddenTouches,
            checkedAt: new Date().toISOString(),
          },
        });
      }

      console.log(JSON.stringify(result, null, 2));
      return;
    }

    default:
      throw new UsageError(`Unknown workspace subcommand: ${action}`);
  }
}

/** The PR's state when it is no longer open (`MERGED`, `CLOSED`), else undefined. */
async function closedPrState(repo: string, prNumber: number): Promise<string | undefined> {
  try {
    const live = await fetchPrLiveStatus(repo, prNumber);
    return live.state !== "OPEN" ? live.state : undefined;
  } catch {
    return undefined;
  }
}

async function countCommits(worktreeDir: string, range: string): Promise<number> {
  const args = ["rev-list", "--count", range];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  return Number(assertCommandOk("git", args, res).trim());
}

/**
 * A commit's identity as a rebase keeps it: author, author date and subject.
 * Rebasing (also by hand, also through a resolved conflict) rewrites the SHA
 * but not these, so they find Renovate's commit again afterwards. Matching the
 * subject (`%s`) rather than the full body (`%B`) also tolerates hooks that
 * append trailers such as `Co-authored-by:` during a manual `git rebase`.
 */
async function commitIdentity(worktreeDir: string, sha: string): Promise<string> {
  const args = ["log", "-1", "--format=%an%x00%ae%x00%ad%x00%s", "--date=raw", sha];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  if (res.exitCode !== 0) {
    throw new Error(
      `The recorded diff base ${sha} is not in this repository any more. ` +
        "Save the commits made after Renovate's with git format-patch, run workspace cleanup, prepare and rebase, then apply them with git am.",
    );
  }
  return res.stdout.replace(/\s+$/, "");
}

async function changedFiles(worktreeDir: string, from: string, to: string): Promise<string[]> {
  const args = ["diff", "--name-only", "--no-renames", from, to];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  return assertCommandOk("git", args, res).split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * Where the diff base goes after a rebase: on the rebased copy of Renovate's
 * last commit (the recorded base), found by identity. Everything above it is
 * diffed. If it is gone (the target branch already has it), the base drops to
 * the target branch, so more is diffed, never less. Renovate's commits may
 * change only the files they changed before: a fix folded into them while
 * resolving a conflict would otherwise sit below the base, unseen.
 */
async function placeDiffBase(
  worktreeDir: string,
  baseRef: string,
  anchorSha: string,
  anchorId: string,
): Promise<{ diffBaseSha: string; ownCommits: number; anchorMissing?: boolean; anchorRematched?: boolean }> {
  const upstream = `origin/${baseRef}`;
  const ancestor = await defaultCommandRunner("git", ["merge-base", "--is-ancestor", anchorSha, "HEAD"], { cwd: worktreeDir });
  let base = anchorSha;
  if (ancestor.exitCode !== 0) {
    const args = ["log", "--format=%H%x00%an%x00%ae%x00%ad%x00%s%x01", "--date=raw", `${upstream}..HEAD`];
    const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
    const commits = assertCommandOk("git", args, res)
      .split("\x01")
      .map((entry) => entry.replace(/^\s+/, ""))
      .filter(Boolean)
      .map((entry) => ({ sha: entry.slice(0, entry.indexOf("\0")), id: entry.slice(entry.indexOf("\0") + 1).replace(/\s+$/, "") }));
    // Newest first: the last match is the lowest, which diffs the most.
    let found = commits.filter((c) => c.id === anchorId).at(-1)?.sha;
    let rematched = false;
    if (!found) {
      // Renovate re-pushing its branch (its own rebase onto a moved target)
      // makes a new commit: same author and subject, new date. Match on those;
      // the file check below still refuses a match that changes other files.
      const loose = withoutDate(anchorId);
      found = commits.filter((c) => withoutDate(c.id) === loose).at(-1)?.sha;
      rematched = Boolean(found);
    }
    if (!found) {
      const diffBaseSha = await revParse(worktreeDir, upstream);
      return { diffBaseSha, ownCommits: await countCommits(worktreeDir, `${diffBaseSha}..HEAD`), anchorMissing: true };
    }
    base = found;
    const before = new Set(await changedFiles(worktreeDir, (await mergeBase(worktreeDir, anchorSha, upstream)) ?? `${anchorSha}~1`, anchorSha));
    const extra = (await changedFiles(worktreeDir, upstream, base)).filter((f) => !before.has(f));
    if (extra.length > 0) {
      throw new Error(
        `After the rebase, Renovate's commits change ${extra.map((f) => `\`${f}\``).join(", ")}, which they didn't before. ` +
          "Keep fixes out of Renovate's commits (resolve only the conflict there) and commit them on top, then run workspace rebase again.",
      );
    }
    if (rematched) {
      return { diffBaseSha: base, ownCommits: await countCommits(worktreeDir, `${base}..HEAD`), anchorRematched: true };
    }
  }
  return { diffBaseSha: base, ownCommits: await countCommits(worktreeDir, `${base}..HEAD`) };
}

/** A commit identity (`%an\0%ae\0%ad\0%s`) without its author date. */
function withoutDate(id: string): string {
  const parts = id.split("\0");
  return parts.length === 4 ? [parts[0], parts[1], parts[3]].join("\0") : id;
}

async function mergeBase(worktreeDir: string, a: string, b: string): Promise<string | undefined> {
  const res = await defaultCommandRunner("git", ["merge-base", a, b], { cwd: worktreeDir });
  return res.exitCode === 0 ? res.stdout.trim() : undefined;
}

async function revParse(worktreeDir: string, rev: string): Promise<string> {
  const args = ["rev-parse", "--verify", rev];
  const res = await defaultCommandRunner("git", args, { cwd: worktreeDir });
  return assertCommandOk("git", args, res).trim();
}

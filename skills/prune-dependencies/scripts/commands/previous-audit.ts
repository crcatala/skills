import { getBoolFlag, getStringFlag, parseArgs, UsageError } from "../lib/args.ts";
import { findPreviousAudits } from "../lib/decisions.ts";
import { redactObjectSecrets } from "../lib/security.ts";
import { readRepoState, readRunMeta } from "../lib/state.ts";

/**
 * `cli.ts previous-audit`: what the latest earlier audit of a repo decided, so
 * the auditor starts from it and explains any verdict it changes.
 */
export async function cliPreviousAudit(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["help"],
    valueFlags: ["run-dir", "repo"],
  });
  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts previous-audit --run-dir <dir> --repo <owner/repo>",
        "",
        "Prints the repo's latest earlier audit as JSON: its run id, the commit it audited,",
        "whether this run's audit worktree is at the same commit, and its shortlist, kept",
        "dependencies and prior decisions. Runs that only reused an audit (--from-audit)",
        "are skipped. Run it after `workspace audit-prepare` so the commits can be compared.",
      ].join("\n"),
    );
    return;
  }
  const runDir = getStringFlag(flags, "run-dir");
  const repo = getStringFlag(flags, "repo");
  if (!runDir || !repo) throw new UsageError("previous-audit requires --run-dir <dir> and --repo <owner/repo>");

  const meta = readRunMeta(runDir);
  const prev = findPreviousAudits(runDir, meta, [repo]).get(repo.toLowerCase());
  if (!prev) {
    console.log(JSON.stringify({ repo, found: false, note: "No earlier audit of this repo: audit it from scratch." }, null, 2));
    return;
  }
  const currentSha = readRepoState(runDir, repo)?.auditHeadSha;
  const previousSha = prev.state.auditHeadSha;
  const sameCommit = currentSha && previousSha ? currentSha === previousSha : null;
  const s = prev.state;
  console.log(
    JSON.stringify(
      redactObjectSecrets({
        repo,
        found: true,
        runId: prev.runId,
        ...(prev.startedAt ? { startedAt: prev.startedAt } : {}),
        previousHeadSha: previousSha ?? null,
        currentHeadSha: currentSha ?? null,
        sameCommit,
        note:
          sameCommit === true
            ? "Same commit as last time: keep these verdicts unless you find evidence the last audit missed or an error you can show, and say what it is in changeReason."
            : sameCommit === null
              ? "Commit unknown (a SHA is missing, e.g. a --here audit): compare the manifests and lockfiles with what this audit describes, start from its verdicts, and explain any change in changeReason."
              : "Start from these verdicts. Change one only for a reason (code or lockfile changes since previousHeadSha, new advisories, new evidence, an error you can show) and say what it is in changeReason.",
        shortlist: (Array.isArray(s.shortlist) ? s.shortlist : []).map((i) => ({
          slug: i.slug,
          packageName: i.packageName,
          ecosystem: i.ecosystem,
          ...(i.workspace ? { workspace: i.workspace } : {}),
          verdict: i.verdict,
          payoff: i.payoff,
          effort: i.effort,
          risk: i.risk,
          confidence: i.confidence,
          ...(i.summary ? { summary: i.summary } : {}),
          reason: i.reason,
        })),
        keptDeps: Array.isArray(s.keptDeps) ? s.keptDeps : [],
        previouslyDecided: Array.isArray(s.previouslyDecided) ? s.previouslyDecided : [],
      }),
      null,
      2,
    ),
  );
}

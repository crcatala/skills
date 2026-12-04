import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  getBoolFlag,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { getStateRoot } from "../lib/config.ts";
import { isFullCommitSha, parseVerifierOutput, stripAnsi } from "../lib/security.ts";
import {
  formatHoldMarker,
  isValidPrPhase,
  prDirPath,
  recordLocalHold,
  readPrState,
  readRunMeta,
  upsertPrState,
  verifierMdPath,
  writeVerifierRecord,
} from "../lib/state.ts";
import {
  VALID_PR_PHASES,
  type PrPhase,
  type PrPriority,
  type PrStateRecord,
  type PrTrack,
  type RunMeta,
  type SkipReason,
  type VerifierRecord,
  type VerifierVerdict,
} from "../lib/types.ts";

/** Phases a PR can reach before any worker runs; they don't name a model. */
const PRE_WORKER_PHASES: ReadonlySet<PrPhase> = new Set<PrPhase>(["queued", "preflight", "skipped"]);

/** Proof files read as plain text; their terminal colour codes are removed. */
const TEXT_PROOF_EXTS: ReadonlySet<string> = new Set([".txt", ".log", ".md", ".out"]);
const MAX_TEXT_PROOF_BYTES = 5 * 1024 * 1024;

/**
 * Removes terminal escape sequences from text proof files inside the PR's
 * state dir, so captured test output reads cleanly in the report and on
 * GitHub. Files outside the PR dir are never rewritten.
 */
function stripAnsiFromProofText(prDir: string, proofFiles: string[]): void {
  for (const raw of proofFiles) {
    const abs = isAbsolute(raw) ? raw : join(prDir, raw);
    const rel = relative(prDir, abs);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
    if (!TEXT_PROOF_EXTS.has(extname(abs).toLowerCase())) continue;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_TEXT_PROOF_BYTES) continue;
      const text = readFileSync(abs, "utf8");
      const clean = stripAnsi(text);
      if (clean !== text) writeFileSync(abs, clean);
    } catch {
      // A missing or unreadable proof file is reported elsewhere; never fail an emit here.
    }
  }
}

export async function cliEmit(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["edited", "record-hold", "help"],
    multiFlags: ["proof"],
    valueFlags: [
      "run-dir",
      "repo",
      "pr",
      "phase",
      "title",
      "url",
      "head-sha",
      "track",
      "priority",
      "skip-reason",
      "verifier-verdict",
      "verifier-file",
      "verifier-harness",
      "verifier-model",
      "verifier-effort",
      "ci-state",
      "harness",
      "model",
      "effort",
      "message",
      "hold-reason",
      "refactor-summary",
      "diff-stats",
      "state-root",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts emit --run-dir <path> --repo <owner/repo> --pr <number> --phase <phase> [options]",
        "",
        "Options:",
        `  --phase <phase>                One of: ${Array.from(VALID_PR_PHASES).join(", ")}`,
        "  --title <text>                 PR title",
        "  --url <url>                    PR URL",
        "  --head-sha <sha>               Current head SHA",
        "  --track <fast-path|migrate|hold>",
        "  --priority <osv|stuck-automerge|runtime|major|minor-0x|grouped|other>",
        "  --skip-reason <cooldown|action-age|already-held|automerge-green|repo-busy>",
        "  --edited                       Mark PR as having agent code/config/test edits",
        "  --verifier-verdict <APPROVE|CHANGES_REQUESTED>",
        "                                 Persist blind Verifier verdict (requires --verifier-file and --head-sha)",
        "  --verifier-file <path>         Path to Verifier markdown output containing structured VERDICT line",
        "  --verifier-harness <name>      Verifier harness name (default: native)",
        "  --verifier-model <name>        Verifier model identifier",
        "  --verifier-effort <level>      Verifier effort level",
        "  --ci-state <pending|green|failed|timeout|unknown>",
        "  --harness <name>               Worker harness name",
        "  --model <name>                 Worker model identifier",
        "  --effort <level>               Worker reasoning effort level",
        "  --refactor-summary <text>      One-line migration summary for executive reports",
        "  --diff-stats <text>            Compact diff summary (e.g. '4 files, +62/-38')",
        "  --proof <path>                 Register proof artifact path (repeatable)",
        "  --message <text>               Heartbeat / status note",
        "  --hold-reason <text>           Reason for holding (paired with --record-hold)",
        "  --record-hold                  Persist hold for (repo, pr, headSha) in local hold index",
        "  --state-root <path>            Override XDG state root",
      ].join("\n"),
    );
    return;
  }

  const runDir = getStringFlag(flags, "run-dir");
  const repo = getStringFlag(flags, "repo");
  const prNumber = getNumberFlag(flags, "pr");
  const phaseRaw = getStringFlag(flags, "phase");

  if (!runDir || !repo || prNumber === undefined || !phaseRaw) {
    throw new UsageError("emit requires --run-dir, --repo, --pr, and --phase");
  }
  if (!isValidPrPhase(phaseRaw)) {
    throw new UsageError(
      `Invalid --phase "${phaseRaw}" (expected one of: ${Array.from(VALID_PR_PHASES).join(", ")})`,
    );
  }
  const phase = phaseRaw;

  const patch: Partial<PrStateRecord> = { phase };
  const title = getStringFlag(flags, "title");
  if (title !== undefined) patch.title = title;
  const url = getStringFlag(flags, "url");
  if (url !== undefined) patch.url = url;
  const headSha = getStringFlag(flags, "head-sha");
  if (headSha !== undefined) patch.headSha = headSha;
  const track = getStringFlag(flags, "track") as PrTrack | undefined;
  if (track !== undefined) {
    // A PR with recorded edits (this run's or an earlier run's) is a migration,
    // even when this run's Worker changed nothing.
    patch.track =
      track === "fast-path" && readPrState(runDir, repo, prNumber)?.edited ? "migrate" : track;
  }
  const priority = getStringFlag(flags, "priority") as PrPriority | undefined;
  if (priority !== undefined) patch.priority = priority;
  const skipReason = getStringFlag(flags, "skip-reason") as SkipReason | undefined;
  if (skipReason !== undefined) patch.skipReason = skipReason;
  const edited = getBoolFlag(flags, "edited");
  if (edited !== undefined) patch.edited = edited;
  const ciState = getStringFlag(flags, "ci-state") as PrStateRecord["ciState"];
  if (ciState !== undefined) patch.ciState = ciState;
  // A native role without explicit settings inherits the host agent's model and
  // effort recorded in run.json, so per-PR labels name the model actually used.
  // run.json is read lazily and never fails a heartbeat.
  let runAgentsCache: RunMeta["agents"] | null | undefined;
  const runAgents = (): RunMeta["agents"] | undefined => {
    if (runAgentsCache === undefined) {
      try {
        runAgentsCache = readRunMeta(runDir)?.agents ?? null;
      } catch {
        runAgentsCache = null;
      }
    }
    return runAgentsCache ?? undefined;
  };
  const harness = getStringFlag(flags, "harness");
  if (harness !== undefined) patch.harness = harness;
  const model = getStringFlag(flags, "model");
  if (model !== undefined) patch.model = model;
  const effort = getStringFlag(flags, "effort");
  if (effort !== undefined) patch.effort = effort;
  if ((model === undefined || effort === undefined) && (harness ?? "native") === "native") {
    // Inherit only into fields the PR does not have yet, so a model or effort
    // set by an earlier emit is never replaced by the run default. The native
    // worker dispatch emits without --harness, so an unset harness counts as
    // native when the run's worker is native, once a worker has started.
    const existing = readPrState(runDir, repo, prNumber);
    const recordedHarness = harness ?? existing?.harness;
    const workerStarted = recordedHarness !== undefined || !PRE_WORKER_PHASES.has(phase);
    const worker = runAgents()?.worker;
    if (
      workerStarted &&
      (recordedHarness ?? "native") === "native" &&
      worker?.harness === "native"
    ) {
      if (model === undefined && !existing?.model && worker.model) patch.model = worker.model;
      if (effort === undefined && !existing?.effort && worker.effort) patch.effort = worker.effort;
    }
  }
  const message = getStringFlag(flags, "message");
  if (message !== undefined) patch.message = message;
  const holdReason = getStringFlag(flags, "hold-reason");
  if (holdReason !== undefined) patch.holdReason = holdReason;
  const refactorSummary = getStringFlag(flags, "refactor-summary");
  if (refactorSummary !== undefined) patch.refactorSummary = refactorSummary;
  const diffStats = getStringFlag(flags, "diff-stats");
  if (diffStats !== undefined) patch.diffStats = diffStats;
  const proofFiles = getListFlag(flags, "proof");
  if (proofFiles.length > 0) {
    patch.proofFiles = proofFiles;
    stripAnsiFromProofText(prDirPath(runDir, repo, prNumber), proofFiles);
  }

  // Validate and persist blind Verifier record when recording a verdict (native harness path).
  const verifierVerdictRaw = getStringFlag(flags, "verifier-verdict");
  const verifierFileFlag = getStringFlag(flags, "verifier-file");
  let verifierRecord: VerifierRecord | undefined;

  if (verifierVerdictRaw !== undefined || verifierFileFlag !== undefined) {
    if (!headSha || !isFullCommitSha(headSha)) {
      throw new UsageError(
        "Recording a verifier verdict requires --head-sha <full-40-char-sha>",
      );
    }
    const normalizedHeadSha = headSha.toLowerCase();
    const normalizedExpected = verifierVerdictRaw
      ? (verifierVerdictRaw
          .toUpperCase()
          .replace(/-/g, "_") as VerifierVerdict)
      : undefined;
    if (
      normalizedExpected &&
      normalizedExpected !== "APPROVE" &&
      normalizedExpected !== "CHANGES_REQUESTED"
    ) {
      throw new UsageError(
        `Invalid --verifier-verdict "${verifierVerdictRaw}" (expected APPROVE or CHANGES_REQUESTED)`,
      );
    }

    const canonicalMd = verifierMdPath(runDir, repo, prNumber);
    const sourceMd = verifierFileFlag ?? canonicalMd;
    if (!existsSync(sourceMd)) {
      throw new Error(
        `Verifier output file does not exist: ${sourceMd}. Blind Verifier approval requires a written review artifact.`,
      );
    }
    const content = readFileSync(sourceMd, "utf8");
    const parsed = parseVerifierOutput(content);
    if (!parsed.verdict) {
      throw new Error(
        `Invalid verifier output in ${sourceMd}: ${parsed.error ?? "missing VERDICT line"}`,
      );
    }
    if (normalizedExpected && parsed.verdict !== normalizedExpected) {
      throw new Error(
        `Verifier verdict mismatch: flag says ${normalizedExpected}, but ${sourceMd} states VERDICT: ${parsed.verdict}`,
      );
    }
    if (!parsed.headSha || !isFullCommitSha(parsed.headSha)) {
      throw new Error(
        `Invalid verifier output in ${sourceMd}: missing required full 40-character HEAD_SHA line.`,
      );
    }
    if (parsed.headSha.toLowerCase() !== normalizedHeadSha) {
      throw new Error(
        `Verifier HEAD_SHA mismatch: --head-sha is ${normalizedHeadSha}, but ${sourceMd} reviewed ${parsed.headSha}`,
      );
    }

    mkdirSync(prDirPath(runDir, repo, prNumber), { recursive: true });
    if (resolve(sourceMd) !== resolve(canonicalMd)) {
      copyFileSync(sourceMd, canonicalMd);
    }

    const verifierHarness = getStringFlag(flags, "verifier-harness") ?? "native";
    const runVerifier = verifierHarness === "native" ? runAgents()?.verifier : undefined;
    const nativeVerifier = runVerifier?.harness === "native" ? runVerifier : undefined;
    const verifierModel = getStringFlag(flags, "verifier-model") ?? nativeVerifier?.model;
    const verifierEffort = getStringFlag(flags, "verifier-effort") ?? nativeVerifier?.effort;

    verifierRecord = {
      verdict: parsed.verdict,
      headSha: normalizedHeadSha,
      harness: verifierHarness,
      ...(verifierModel ? { model: verifierModel } : {}),
      ...(verifierEffort ? { effort: verifierEffort } : {}),
      verifierFile: canonicalMd,
      reviewedAt: new Date().toISOString(),
      ...(parsed.summary ? { summary: parsed.summary } : {}),
      findings: parsed.findings,
    };
    writeVerifierRecord(runDir, repo, prNumber, verifierRecord);

    patch.verifierVerdict = verifierRecord.verdict;
    patch.verifierApprovedSha =
      verifierRecord.verdict === "APPROVE" ? normalizedHeadSha : null;
    patch.verifierHarness = verifierHarness;
    if (verifierModel) patch.verifierModel = verifierModel;
    if (verifierEffort) patch.verifierEffort = verifierEffort;
  }

  const updated = upsertPrState(runDir, repo, prNumber, patch);

  let holdMarker: string | undefined;
  let holdNotRecorded: string | undefined;
  if (getBoolFlag(flags, "record-hold") || phase === "held") {
    const sha = headSha ?? updated.headSha;
    // Only runs that can post the hold to GitHub persist it. A plan-only or
    // dry-run hold is a rehearsal nobody sees on the PR: persisting it would
    // make every later run skip the PR as already-held before anyone acted on
    // it. Without run.json (a run pruned while still in use) the mode is
    // unknown, so the hold is not persisted either.
    const mode = sha ? readRunMeta(runDir)?.mode : undefined;
    if (sha && !mode) {
      holdNotRecorded = "run metadata missing (run.json); hold not persisted";
    } else if (sha && mode !== "pr-only" && mode !== "autonomous") {
      holdNotRecorded = `${mode} runs never persist holds`;
    } else if (sha) {
      const stateRoot = getStringFlag(flags, "state-root") ?? getStateRoot();
      recordLocalHold(stateRoot, {
        repo,
        prNumber,
        headSha: sha,
        reason: holdReason ?? message ?? "Held for human decision",
        heldAt: updated.updatedAt,
      });
      holdMarker = formatHoldMarker(sha);
    }
  }

  console.log(
    JSON.stringify(
      {
        state: updated,
        ...(verifierRecord ? { verifier: verifierRecord } : {}),
        ...(holdMarker ? { holdMarker } : {}),
        ...(holdNotRecorded ? { holdNotRecorded } : {}),
      },
      null,
      2,
    ),
  );
}

import { existsSync, readFileSync } from "node:fs";
import {
  getBoolFlag,
  getMultiFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { isFullCommitSha, parseVerifierOutput } from "../lib/security.ts";
import {
  appendEvent,
  candidateSlug,
  isValidCandidatePhase,
  isValidRepoPhase,
  readCandidateState,
  readRunMeta,
  readVerifierRecord,
  upsertCandidateState,
  upsertRepoState,
  writeVerifierRecord,
} from "../lib/state.ts";
import type {
  AuditCandidateSummary,
  KeptDependencyItem,
  LedgerRecheckItem,
  OsvUpgradeAlert,
  PreviouslyDecidedItem,
  ProofPath,
  PruneVerdict,
  VerifierRecord,
  VerifierRoundRecord,
} from "../lib/types.ts";

export async function cliEmit(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["help"],
    multiFlags: ["proof"],
    valueFlags: [
      "run-dir",
      "repo",
      "repo-phase",
      "audit-json",
      "direct-deps",
      "candidates",
      "osv-alerts",
      "ledger-hits",
      "slug",
      "phase",
      "package",
      "ecosystem",
      "verdict",
      "proof-path",
      "head-sha",
      "pr-url",
      "pr-number",
      "metric-delta",
      "reason",
      "message",
      "verifier-file",
      "verifier-harness",
      "verifier-model",
      "verifier-effort",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage:",
        "  Repo audit update:",
        "    cli.ts emit --run-dir <dir> --repo <o/r> --repo-phase <discovered|auditing|audited|skipped|failed>",
        "                [--audit-json <shortlist.json>] [--direct-deps N] [--candidates N]",
        "                [--osv-alerts N] [--ledger-hits N] [--message <text>]",
        "",
        "  Candidate execution update:",
        "    cli.ts emit --run-dir <dir> --repo <o/r> --slug <slug> --phase <phase>",
        "                [--package <name>] [--ecosystem <eco>] [--verdict <v>] [--proof-path <p>]",
        "                [--head-sha <sha>] [--pr-url <url>] [--pr-number N] [--metric-delta <text>]",
        "                [--proof <path> ...] [--reason <text>] [--message <text>]",
        "",
        "  Persist native Blind Verifier output:",
        "    cli.ts emit --run-dir <dir> --repo <o/r> --slug <slug> --phase verifying",
        "                --head-sha <40-hex> --verifier-file <verifier.md>",
        "                [--verifier-harness native] [--verifier-model <m>] [--verifier-effort <e>]",
      ].join("\n"),
    );
    return;
  }

  const runDir = getStringFlag(flags, "run-dir");
  const repo = getStringFlag(flags, "repo");
  if (!runDir || !repo) throw new UsageError("--run-dir and --repo are required");

  const nowIso = new Date().toISOString();
  const repoPhase = getStringFlag(flags, "repo-phase");
  const slug = getStringFlag(flags, "slug");
  const message = getStringFlag(flags, "message");

  if (!repoPhase && !slug) {
    throw new UsageError("Provide either --repo-phase (repo update) or --slug (candidate update)");
  }

  if (repoPhase) {
    if (!isValidRepoPhase(repoPhase)) {
      throw new UsageError(`Invalid --repo-phase "${repoPhase}"`);
    }
    let shortlist: AuditCandidateSummary[] | undefined;
    let osvUpgrades: OsvUpgradeAlert[] | undefined;
    let ledgerRechecks: LedgerRecheckItem[] | undefined;
    let previouslyDecided: PreviouslyDecidedItem[] | undefined;
    let keptDeps: KeptDependencyItem[] | undefined;
    let suggestedGuardrails: string[] | undefined;
    let stacks: string[] | undefined;
    let methodNotes: string | undefined;
    const auditJsonPath = getStringFlag(flags, "audit-json");
    if (auditJsonPath) {
      if (!existsSync(auditJsonPath)) {
        throw new UsageError(`--audit-json file not found: ${auditJsonPath}`);
      }
      const parsed = JSON.parse(readFileSync(auditJsonPath, "utf8"));
      if (Array.isArray(parsed)) {
        shortlist = parsed as AuditCandidateSummary[];
      } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { shortlist?: unknown }).shortlist)) {
        const obj = parsed as {
          shortlist: AuditCandidateSummary[];
          osvUpgrades?: OsvUpgradeAlert[];
          ledgerRechecks?: LedgerRecheckItem[];
          previouslyDecided?: PreviouslyDecidedItem[];
          keptDeps?: KeptDependencyItem[];
          suggestedGuardrails?: string[];
          stacks?: string[];
          methodNotes?: string;
        };
        shortlist = obj.shortlist;
        if (Array.isArray(obj.osvUpgrades)) osvUpgrades = obj.osvUpgrades;
        if (Array.isArray(obj.ledgerRechecks)) ledgerRechecks = obj.ledgerRechecks;
        if (Array.isArray(obj.previouslyDecided)) previouslyDecided = obj.previouslyDecided;
        if (Array.isArray(obj.keptDeps)) keptDeps = obj.keptDeps;
        if (Array.isArray(obj.suggestedGuardrails)) suggestedGuardrails = obj.suggestedGuardrails;
        if (Array.isArray(obj.stacks)) stacks = obj.stacks;
        if (typeof obj.methodNotes === "string") methodNotes = obj.methodNotes;
      } else {
        throw new UsageError("--audit-json must be an array of candidates or { shortlist: [...] }");
      }
    }

    const directDepsCount = getNumberFlag(flags, "direct-deps");
    const candidatesCount = getNumberFlag(flags, "candidates") ?? shortlist?.length;
    const osvUpgradeAlerts = getNumberFlag(flags, "osv-alerts") ?? osvUpgrades?.length;
    const ledgerRecheckHits = getNumberFlag(flags, "ledger-hits") ?? ledgerRechecks?.length;
    const reason = getStringFlag(flags, "reason");

    const updated = upsertRepoState(runDir, repo, {
      phase: repoPhase,
      ...(directDepsCount !== undefined ? { directDepsCount } : {}),
      ...(candidatesCount !== undefined ? { candidatesCount } : {}),
      ...(shortlist ? { shortlist } : {}),
      ...(osvUpgradeAlerts !== undefined ? { osvUpgradeAlerts } : {}),
      ...(osvUpgrades ? { osvUpgrades } : {}),
      ...(ledgerRecheckHits !== undefined ? { ledgerRecheckHits } : {}),
      ...(ledgerRechecks ? { ledgerRechecks } : {}),
      ...(previouslyDecided ? { previouslyDecided } : {}),
      ...(keptDeps ? { keptDeps } : {}),
      ...(suggestedGuardrails ? { suggestedGuardrails } : {}),
      ...(stacks ? { stacks } : {}),
      ...(methodNotes ? { methodNotes } : {}),
      ...(reason && repoPhase === "failed" ? { error: reason } : {}),
    });

    if (shortlist) {
      for (const item of shortlist) {
        const norm = candidateSlug(item.slug || item.packageName);
        if (!readCandidateState(runDir, repo, norm)) {
          upsertCandidateState(runDir, repo, norm, {
            packageName: item.packageName,
            ecosystem: item.ecosystem,
            verdict: item.verdict,
            phase: "shortlisted",
            reason: item.reason,
          });
        }
      }
    }

    appendEvent(runDir, {
      ts: nowIso,
      type: "repo-phase",
      repo,
      phase: repoPhase,
      ...(message ? { message } : {}),
    });
    console.log(JSON.stringify(updated, null, 2));
    return;
  }

  // Candidate update (and optional native verifier persistence)
  const normSlug = candidateSlug(slug!);
  const phaseRaw = getStringFlag(flags, "phase");
  if (phaseRaw && !isValidCandidatePhase(phaseRaw)) {
    throw new UsageError(`Invalid --phase "${phaseRaw}"`);
  }

  const verifierFile = getStringFlag(flags, "verifier-file");
  const headSha = getStringFlag(flags, "head-sha");

  let persistedVerifier: VerifierRecord | undefined;
  if (verifierFile) {
    if (!existsSync(verifierFile)) {
      throw new UsageError(`--verifier-file not found: ${verifierFile}`);
    }
    if (!isFullCommitSha(headSha)) {
      throw new UsageError("--head-sha (40-char hex) is required with --verifier-file");
    }
    const text = readFileSync(verifierFile, "utf8");
    const parsed = parseVerifierOutput(text);
    if (parsed.error || !parsed.verdict) {
      throw new Error(parsed.error ?? "Unparseable verifier output");
    }
    if (!isFullCommitSha(parsed.headSha)) {
      throw new Error(
        "Verifier output is missing a valid 40-char HEAD_SHA line; refusing to persist verdict",
      );
    }
    if (parsed.headSha.toLowerCase() !== headSha.toLowerCase()) {
      throw new Error(
        `Verifier HEAD_SHA (${parsed.headSha}) does not match --head-sha (${headSha})`,
      );
    }

    const meta = readRunMeta(runDir);
    const prev = readVerifierRecord(runDir, repo, normSlug);
    const roundNumber = (prev?.round ?? 0) + 1;
    const harness =
      getStringFlag(flags, "verifier-harness") ?? meta?.agents?.verifier?.harness ?? "native";
    const model =
      getStringFlag(flags, "verifier-model") ??
      meta?.agents?.verifier?.model ??
      meta?.agents?.verifier?.host?.model;
    const effort =
      getStringFlag(flags, "verifier-effort") ??
      meta?.agents?.verifier?.effort ??
      meta?.agents?.verifier?.host?.effort;

    const roundEntry: VerifierRoundRecord = {
      round: roundNumber,
      verdict: parsed.verdict,
      headSha: headSha.toLowerCase(),
      ...(parsed.summary ? { summary: parsed.summary } : {}),
      findings: parsed.findings,
      harness,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      isolation: "none",
      recordedAt: nowIso,
    };

    persistedVerifier = {
      verdict: parsed.verdict,
      headSha: headSha.toLowerCase(),
      ...(parsed.summary ? { summary: parsed.summary } : {}),
      findings: parsed.findings,
      harness,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      isolation: "none",
      round: roundNumber,
      rounds: [...(prev?.rounds ?? []), roundEntry],
      verifierFile,
      recordedAt: nowIso,
    };
    writeVerifierRecord(runDir, repo, normSlug, persistedVerifier);
    appendEvent(runDir, {
      ts: nowIso,
      type: "verifier",
      repo,
      slug: normSlug,
      phase: parsed.verdict,
      message: `Round ${roundNumber}: ${parsed.verdict} at ${headSha.slice(0, 8)}${parsed.summary ? ` — ${parsed.summary}` : ""}`,
    });
  }

  const existing = readCandidateState(runDir, repo, normSlug);
  const newProofs = getMultiFlag(flags, "proof");
  const mergedProofs =
    newProofs.length > 0
      ? Array.from(new Set([...(existing?.proofPaths ?? []), ...newProofs]))
      : undefined;

  // When persisting an APPROVE verdict, promote `--phase verifying` (or omitted
  // phase) to `verified` so state matches external `cli.ts spawn`.
  const effectivePhase =
    persistedVerifier?.verdict === "APPROVE" && (!phaseRaw || phaseRaw === "verifying")
      ? "verified"
      : (phaseRaw ?? existing?.phase ?? "working");

  const updated = upsertCandidateState(runDir, repo, normSlug, {
    phase: effectivePhase as NonNullable<typeof existing>["phase"],
    ...(getStringFlag(flags, "package") ? { packageName: getStringFlag(flags, "package") } : {}),
    ...(getStringFlag(flags, "ecosystem") ? { ecosystem: getStringFlag(flags, "ecosystem") } : {}),
    ...(getStringFlag(flags, "verdict")
      ? { verdict: getStringFlag(flags, "verdict") as PruneVerdict }
      : {}),
    ...(getStringFlag(flags, "proof-path")
      ? { proofPath: getStringFlag(flags, "proof-path") as ProofPath }
      : {}),
    ...(headSha ? { headSha: headSha.toLowerCase() } : {}),
    ...(getStringFlag(flags, "pr-url") ? { prUrl: getStringFlag(flags, "pr-url") } : {}),
    ...(getNumberFlag(flags, "pr-number") !== undefined
      ? { prNumber: getNumberFlag(flags, "pr-number") }
      : {}),
    ...(getStringFlag(flags, "metric-delta")
      ? { metricDelta: getStringFlag(flags, "metric-delta") }
      : {}),
    ...(mergedProofs ? { proofPaths: mergedProofs } : {}),
    ...(getStringFlag(flags, "reason") ? { reason: getStringFlag(flags, "reason") } : {}),
  });

  if (!verifierFile || message) {
    appendEvent(runDir, {
      ts: nowIso,
      type: "candidate-phase",
      repo,
      slug: normSlug,
      phase: updated.phase,
      ...(message ? { message } : {}),
    });
  }

  console.log(JSON.stringify(updated, null, 2));
}

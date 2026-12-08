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
  phaseAfterVerdict,
  pruneStaleShortlistedCandidates,
  readCandidateState,
  readRepoState,
  readRunMeta,
  readVerifierRecord,
  upsertCandidateState,
  upsertRepoState,
  writeVerifierRecord,
} from "../lib/state.ts";
import {
  ACTIVE_REPO_AUDIT_PHASES,
  type AuditCandidateSummary,
  type KeptDependencyItem,
  type LedgerRecheckItem,
  type OsvUpgradeAlert,
  type PreviouslyDecidedItem,
  type ProofPath,
  type PruneVerdict,
  type RepoAuditPhase,
  type VerifierRecord,
  type VerifierRoundRecord,
} from "../lib/types.ts";

/** Repo phases after which no audit step may be emitted in the same run. */
const CLOSED_REPO_PHASES: ReadonlySet<RepoAuditPhase> = new Set(["audited", "repo-busy", "skipped"]);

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
      "progress",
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
        "    cli.ts emit --run-dir <dir> --repo <o/r> --repo-phase <phase>",
        "                [--audit-json <audit.json>] [--direct-deps N] [--candidates N]",
        "                [--osv-alerts N] [--ledger-hits N] [--progress DONE/TOTAL] [--message <text>]",
        "    Phases: discovered | auditing | inventorying | triaging | scanning | researching | audited | skipped | failed",
        "    Note: --audit-json accepts either a shortlist array or an object:",
        "          { shortlist, osvUpgrades?, ledgerRechecks?, previouslyDecided?, keptDeps?, suggestedGuardrails?, stacks?, methodNotes? }",
        "          It may be passed on any audit step (a partial shortlist shows up live);",
        "          on `audited`, shortlisted stubs missing from the final shortlist are dropped.",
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
    // A late audit-step emit (from a second auditor, or a retry) must not reopen
    // a finished audit or start one on a repo that was set aside.
    const current = readRepoState(runDir, repo)?.phase;
    if (current && CLOSED_REPO_PHASES.has(current) && ACTIVE_REPO_AUDIT_PHASES.has(repoPhase)) {
      throw new UsageError(
        `Refusing --repo-phase ${repoPhase}: ${repo} is already ${current}. Its audit steps are closed for this run.`,
      );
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
      const normalizeInteractions = (raw: unknown): Array<{ with: string; note: string }> =>
        (Array.isArray(raw) ? raw : [])
          .filter(
            (x): x is { with: string; note: string } =>
              !!x &&
              typeof x === "object" &&
              typeof (x as { with?: unknown }).with === "string" &&
              typeof (x as { note?: unknown }).note === "string" &&
              !!(x as { with: string }).with.trim() &&
              !!(x as { note: string }).note.trim(),
          )
          .map((x) => ({ with: x.with.trim(), note: x.note.trim() }));
      const normalizeShortlist = (raw: unknown[]): AuditCandidateSummary[] => {
        const out: AuditCandidateSummary[] = [];
        for (const entry of raw) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const rec = entry as Record<string, unknown>;
          const rawPkg =
            typeof rec.packageName === "string" && rec.packageName.trim()
              ? rec.packageName.trim()
              : typeof rec.slug === "string" && rec.slug.trim()
                ? rec.slug.trim()
                : "";
          if (!rawPkg) {
            throw new UsageError(
              "--audit-json shortlist item must include a non-empty `packageName` or `slug`",
            );
          }
          const slugVal = candidateSlug(
            typeof rec.slug === "string" && rec.slug.trim() ? rec.slug : rawPkg,
          );
          const asLevel = (v: unknown): "low" | "medium" | "high" =>
            v === "high" || v === "medium" || v === "low" ? v : "medium";
          out.push({
            slug: slugVal,
            packageName: rawPkg,
            ecosystem:
              typeof rec.ecosystem === "string" && rec.ecosystem.trim()
                ? rec.ecosystem.trim()
                : "unknown",
            ...(typeof rec.workspace === "string" && rec.workspace.trim()
              ? { workspace: rec.workspace.trim() }
              : {}),
            role: typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : "runtime",
            verdict: (typeof rec.verdict === "string" && rec.verdict.trim()
              ? rec.verdict.trim()
              : "keep") as PruneVerdict,
            payoff: asLevel(rec.payoff),
            effort: asLevel(rec.effort),
            risk: asLevel(rec.risk),
            confidence: asLevel(rec.confidence),
            reason: typeof rec.reason === "string" ? rec.reason : "",
            ...(typeof rec.summary === "string" && rec.summary.trim()
              ? { summary: rec.summary.trim() }
              : {}),
            ...(typeof rec.changeReason === "string" && rec.changeReason.trim()
              ? { changeReason: rec.changeReason.trim() }
              : {}),
            ...(normalizeInteractions(rec.interactions).length
              ? { interactions: normalizeInteractions(rec.interactions) }
              : {}),
            ...(typeof rec.exclusivePackages === "number" && Number.isFinite(rec.exclusivePackages)
              ? { exclusivePackages: rec.exclusivePackages }
              : {}),
            ...(typeof rec.runtimeClosureDelta === "number" &&
            Number.isFinite(rec.runtimeClosureDelta)
              ? { runtimeClosureDelta: rec.runtimeClosureDelta }
              : {}),
          });
        }
        return out;
      };
      const normalizeOsv = (raw: unknown[]): OsvUpgradeAlert[] =>
        raw
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)))
          .map((rec) => ({
            packageName:
              typeof rec.packageName === "string" && rec.packageName.trim()
                ? rec.packageName.trim()
                : "unknown",
            ...(typeof rec.version === "string" ? { version: rec.version } : {}),
            ...(typeof rec.ecosystem === "string" ? { ecosystem: rec.ecosystem } : {}),
            advisories: Array.isArray(rec.advisories)
              ? rec.advisories.filter((a): a is string => typeof a === "string")
              : [],
            ...(typeof rec.fixedVersion === "string" ? { fixedVersion: rec.fixedVersion } : {}),
            ...(typeof rec.handoffTo === "string" ? { handoffTo: rec.handoffTo } : {}),
            ...(typeof rec.summary === "string" ? { summary: rec.summary } : {}),
          }));
      const normalizeLedger = (raw: unknown[]): LedgerRecheckItem[] =>
        raw
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)))
          .map((rec) => ({
            packageName:
              typeof rec.packageName === "string" && rec.packageName.trim()
                ? rec.packageName.trim()
                : "unknown",
            ...(typeof rec.ecosystem === "string" ? { ecosystem: rec.ecosystem } : {}),
            ...(typeof rec.verdict === "string" ? { verdict: rec.verdict as PruneVerdict } : {}),
            ...(typeof rec.sourceVersion === "string" ? { sourceVersion: rec.sourceVersion } : {}),
            ...(typeof rec.decidedAt === "string" ? { decidedAt: rec.decidedAt } : {}),
            ...(Array.isArray(rec.advisories)
              ? { advisories: rec.advisories.filter((a): a is string => typeof a === "string") }
              : {}),
            ...(typeof rec.ledgerPath === "string" ? { ledgerPath: rec.ledgerPath } : {}),
            note: typeof rec.note === "string" ? rec.note : "",
          }));

      if (Array.isArray(parsed)) {
        shortlist = normalizeShortlist(parsed);
      } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { shortlist?: unknown }).shortlist)) {
        const obj = parsed as {
          shortlist: unknown[];
          osvUpgrades?: unknown[];
          ledgerRechecks?: unknown[];
          previouslyDecided?: PreviouslyDecidedItem[];
          keptDeps?: KeptDependencyItem[];
          suggestedGuardrails?: unknown[];
          stacks?: unknown[];
          methodNotes?: string;
        };
        shortlist = normalizeShortlist(obj.shortlist);
        if (Array.isArray(obj.osvUpgrades)) osvUpgrades = normalizeOsv(obj.osvUpgrades);
        if (Array.isArray(obj.ledgerRechecks)) ledgerRechecks = normalizeLedger(obj.ledgerRechecks);
        if (Array.isArray(obj.previouslyDecided)) {
          previouslyDecided = obj.previouslyDecided.filter(
            (x): x is PreviouslyDecidedItem =>
              Boolean(x && typeof x === "object" && typeof x.packageName === "string"),
          );
        }
        if (Array.isArray(obj.keptDeps)) {
          keptDeps = obj.keptDeps.filter(
            (x): x is KeptDependencyItem =>
              Boolean(x && typeof x === "object" && typeof x.packageName === "string"),
          );
        }
        if (Array.isArray(obj.suggestedGuardrails)) {
          suggestedGuardrails = obj.suggestedGuardrails.filter(
            (g): g is string => typeof g === "string" && g.trim().length > 0,
          );
        }
        if (Array.isArray(obj.stacks)) {
          stacks = obj.stacks.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
        }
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
    const progressRaw = getStringFlag(flags, "progress");
    let researchProgress: { done: number; total: number } | undefined;
    if (progressRaw !== undefined) {
      const m = /^(\d+)\s*\/\s*(\d+)$/.exec(progressRaw.trim());
      if (!m || Number(m[1]) > Number(m[2])) {
        throw new UsageError(`--progress must be DONE/TOTAL with DONE <= TOTAL (got "${progressRaw}")`);
      }
      researchProgress = { done: Number(m[1]), total: Number(m[2]) };
    }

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
      ...(researchProgress ? { researchProgress } : {}),
      ...(reason && repoPhase === "failed" ? { error: reason } : {}),
    });

    if (shortlist) {
      for (const item of shortlist) {
        const norm = candidateSlug(item.slug || item.packageName);
        const prior = readCandidateState(runDir, repo, norm);
        // Create the stub, or refresh it from the latest shortlist while it is
        // still only shortlisted (research may revise an earlier partial entry).
        if (!prior || prior.phase === "shortlisted") {
          upsertCandidateState(runDir, repo, norm, {
            packageName: item.packageName,
            ecosystem: item.ecosystem,
            verdict: item.verdict,
            phase: "shortlisted",
            reason: item.reason,
          });
        }
      }
      if (repoPhase === "audited") {
        pruneStaleShortlistedCandidates(
          runDir,
          repo,
          new Set(shortlist.map((item) => candidateSlug(item.slug || item.packageName))),
        );
      }
    }

    appendEvent(runDir, {
      ts: nowIso,
      type: "repo-phase",
      repo,
      phase: repoPhase,
      ...(message ? { message } : {}),
      ...(researchProgress ? { data: { progress: researchProgress } } : {}),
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

  // When persisting a verdict with `--phase verifying` (or omitted phase), move
  // the candidate to the step that follows, as `cli.ts spawn` does: APPROVE →
  // `verified`, REQUEST_CHANGES → back to `working` for the fix round.
  const verdictPhase = persistedVerifier ? phaseAfterVerdict(persistedVerifier.verdict) : undefined;
  const effectivePhase =
    verdictPhase && (!phaseRaw || phaseRaw === "verifying")
      ? verdictPhase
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
    // `message` is "what it is doing now": replace it on every phase change.
    ...(message || effectivePhase !== existing?.phase ? { message } : {}),
  });

  // A verdict-only update already logged a `verifier` event; also log the phase
  // change it caused so the monitor's step timeline stays complete.
  const autoMessage =
    persistedVerifier?.verdict === "REQUEST_CHANGES" && updated.phase === "working"
      ? `Changes requested in round ${persistedVerifier.round}; back to the worker`
      : undefined;
  if (!verifierFile || message || updated.phase !== existing?.phase) {
    appendEvent(runDir, {
      ts: nowIso,
      type: "candidate-phase",
      repo,
      slug: normSlug,
      phase: updated.phase,
      ...(message || autoMessage ? { message: message ?? autoMessage } : {}),
    });
  }

  console.log(JSON.stringify(updated, null, 2));
}

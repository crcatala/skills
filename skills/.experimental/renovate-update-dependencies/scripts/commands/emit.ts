import {
  getBoolFlag,
  getListFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
} from "../lib/args.ts";
import { getStateRoot } from "../lib/config.ts";
import {
  formatHoldMarker,
  recordLocalHold,
  upsertPrState,
} from "../lib/state.ts";
import type {
  PrPhase,
  PrPriority,
  PrStateRecord,
  PrTrack,
  SkipReason,
} from "../lib/types.ts";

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
      "verifier-approved-sha",
      "ci-state",
      "harness",
      "model",
      "message",
      "hold-reason",
      "state-root",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage: cli.ts emit --run-dir <path> --repo <owner/repo> --pr <number> --phase <phase> [options]",
        "",
        "Options:",
        "  --title <text>                 PR title",
        "  --url <url>                    PR URL",
        "  --head-sha <sha>               Current head SHA",
        "  --track <fast-path|migrate|hold>",
        "  --priority <osv|stuck-automerge|runtime|major|minor-0x|grouped|other>",
        "  --skip-reason <cooldown|action-age|already-held|automerge-green>",
        "  --edited                       Mark PR as having agent code/config/test edits",
        "  --verifier-approved-sha <sha>  Record blind Verifier approval for headSha",
        "  --ci-state <pending|green|failed|timeout|unknown>",
        "  --harness <name>               Worker/verifier harness name",
        "  --model <name>                 Model identifier",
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
  const phase = getStringFlag(flags, "phase") as PrPhase | undefined;

  if (!runDir || !repo || prNumber === undefined || !phase) {
    throw new Error("emit requires --run-dir, --repo, --pr, and --phase");
  }

  const patch: Partial<PrStateRecord> = { phase };
  const title = getStringFlag(flags, "title");
  if (title !== undefined) patch.title = title;
  const url = getStringFlag(flags, "url");
  if (url !== undefined) patch.url = url;
  const headSha = getStringFlag(flags, "head-sha");
  if (headSha !== undefined) patch.headSha = headSha;
  const track = getStringFlag(flags, "track") as PrTrack | undefined;
  if (track !== undefined) patch.track = track;
  const priority = getStringFlag(flags, "priority") as PrPriority | undefined;
  if (priority !== undefined) patch.priority = priority;
  const skipReason = getStringFlag(flags, "skip-reason") as SkipReason | undefined;
  if (skipReason !== undefined) patch.skipReason = skipReason;
  const edited = getBoolFlag(flags, "edited");
  if (edited !== undefined) patch.edited = edited;
  const verifierSha = getStringFlag(flags, "verifier-approved-sha");
  if (verifierSha !== undefined) patch.verifierApprovedSha = verifierSha;
  const ciState = getStringFlag(flags, "ci-state") as PrStateRecord["ciState"];
  if (ciState !== undefined) patch.ciState = ciState;
  const harness = getStringFlag(flags, "harness");
  if (harness !== undefined) patch.harness = harness;
  const model = getStringFlag(flags, "model");
  if (model !== undefined) patch.model = model;
  const message = getStringFlag(flags, "message");
  if (message !== undefined) patch.message = message;
  const holdReason = getStringFlag(flags, "hold-reason");
  if (holdReason !== undefined) patch.holdReason = holdReason;
  const proofFiles = getListFlag(flags, "proof");
  if (proofFiles.length > 0) patch.proofFiles = proofFiles;

  const updated = upsertPrState(runDir, repo, prNumber, patch);

  let holdMarker: string | undefined;
  if (getBoolFlag(flags, "record-hold") || phase === "held") {
    const sha = headSha ?? updated.headSha;
    if (sha) {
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
        ...(holdMarker ? { holdMarker } : {}),
      },
      null,
      2,
    ),
  );
}

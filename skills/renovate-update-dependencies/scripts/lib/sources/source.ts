import type {
  DependencyUpdateRow,
  NormalizedCheck,
  PrBodyFormat,
  PrPriority,
} from "../types.ts";

export const PRIORITY_RANK: Readonly<Record<PrPriority, number>> = {
  osv: 1,
  "stuck-automerge": 2,
  runtime: 3,
  major: 4,
  "minor-0x": 5,
  grouped: 6,
  other: 7,
};

export interface PrMatchInput {
  author?: string | null;
  headRefName?: string | null;
}

export interface BotCommitInput {
  /** GitHub-verified linked account login (never trust spoofable git display names alone). */
  login?: string | null;
  name?: string | null;
}

export interface ParsedPrUpdates {
  format: PrBodyFormat;
  rows: DependencyUpdateRow[];
  botVersion?: string;
}

export interface ClassifyPrInput {
  title: string;
  body: string;
  labels: string[];
  headRef: string;
  autoMergeEnabled: boolean;
  mergeable: string;
  effectiveFailingChecks: NormalizedCheck[];
  prioritizeOsv: boolean;
}

export interface PrClassification {
  isOsv: boolean;
  isMajor: boolean;
  isZeroX: boolean;
  isGrouped: boolean;
  isRuntime: boolean;
  priority: PrPriority;
  priorityRank: number;
  bodyFormat: PrBodyFormat;
  updates?: DependencyUpdateRow[];
  botVersion?: string;
}

/**
 * Dependency-bot PR source adapter (Renovate today; future adapters such as
 * Dependabot). Encapsulates bot-specific PR matching, commit-author checks,
 * bot gate check classification, update-table parsing, and priority rules so
 * generic GitHub transport, CI polling, rebase anchoring, and safe-merge stay
 * bot-agnostic.
 */
export interface PrSource {
  readonly id: string;
  readonly displayName: string;
  /** GitHub search / `gh pr list --author` filters used for quick owner/repo queries. */
  readonly queryAuthors: readonly string[];
  /** Check-name prefixes representing a release-age / cooldown wait gate. */
  readonly cooldownGatePrefixes: readonly string[];
  /** Check-name prefixes representing a broken artifact / lockfile update gate. */
  readonly artifactGatePrefixes: readonly string[];
  matchesPr(pr: PrMatchInput): boolean;
  isBotCommit(commit: BotCommitInput): boolean;
  isBotGateCheck(checkName: string): boolean;
  /** Optional override when a source matches cooldown gates differently from prefix matching (e.g. exact name). */
  isCooldownGateCheck?(checkName: string): boolean;
  parseUpdates(body: string): ParsedPrUpdates;
  classifyPr(input: ClassifyPrInput): PrClassification;
}

export function matchesGatePrefixes(checkName: string, prefixes: readonly string[]): boolean {
  const lower = checkName.toLowerCase();
  return prefixes.some((prefix) => {
    const p = prefix.toLowerCase();
    return lower === p || lower.startsWith(`${p}/`);
  });
}

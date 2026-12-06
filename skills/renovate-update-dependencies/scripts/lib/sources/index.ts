import type { NormalizedCheck } from "../types.ts";
import { renovateSource } from "./renovate.ts";
import {
  matchesGatePrefixes,
  type BotCommitInput,
  type PrMatchInput,
  type PrSource,
} from "./source.ts";

export {
  matchesGatePrefixes,
  PRIORITY_RANK,
  type BotCommitInput,
  type ClassifyPrInput,
  type ParsedPrUpdates,
  type PrClassification,
  type PrMatchInput,
  type PrSource,
} from "./source.ts";

const SOURCE_REGISTRY: Readonly<Record<string, PrSource>> = {
  renovate: renovateSource,
};

const DEFAULT_SOURCES: readonly PrSource[] = [renovateSource];

/** Registered PR source IDs. */
export function registeredPrSources(): string[] {
  return Object.keys(SOURCE_REGISTRY);
}

/** Active PR sources (defaults to `[renovateSource]` in v1). */
export function defaultPrSources(): readonly PrSource[] {
  return DEFAULT_SOURCES;
}

/** Resolves a list of source IDs against the registry (defaulting to `[renovateSource]`). */
export function resolvePrSources(ids?: readonly string[]): readonly PrSource[] {
  if (!ids || ids.length === 0) return DEFAULT_SOURCES;
  const resolved: PrSource[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const src = SOURCE_REGISTRY[id];
    if (!src) {
      throw new Error(
        `Unknown PR source "${id}" (available: ${registeredPrSources().join(", ") || "none"})`,
      );
    }
    if (!seen.has(src.id)) {
      seen.add(src.id);
      resolved.push(src);
    }
  }
  return resolved;
}

/** Returns the first active `PrSource` that owns `pr`, or `null`. */
export function matchPrSource(
  pr: PrMatchInput,
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): PrSource | null {
  for (const source of sources) {
    if (source.matchesPr(pr)) return source;
  }
  return null;
}

/** Deduplicated `gh` `--author` query values across the active PR sources. */
export function queryAuthorsForSources(
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const author of source.queryAuthors) {
      if (!seen.has(author)) {
        seen.add(author);
        out.push(author);
      }
    }
  }
  return out;
}

/** True when `commit` was authored by any active PR source bot. */
export function isAnyBotCommit(
  commit: BotCommitInput,
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): boolean {
  return sources.some((s) => s.isBotCommit(commit));
}

/** True when `checkName` is a bot-managed gate check for any active PR source. */
export function isAnyBotGateCheck(
  checkName: string,
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): boolean {
  return sources.some((s) => s.isBotGateCheck(checkName));
}

/** True when `checkName` is a cooldown / release-age wait gate for any active PR source. */
export function isCooldownGateCheck(
  checkName: string,
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): boolean {
  return sources.some((s) =>
    s.isCooldownGateCheck
      ? s.isCooldownGateCheck(checkName)
      : matchesGatePrefixes(checkName, s.cooldownGatePrefixes),
  );
}

/** True when `checkName` is a broken artifact / lockfile gate for any active PR source. */
export function isArtifactGateCheck(
  checkName: string,
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): boolean {
  return sources.some((s) => matchesGatePrefixes(checkName, s.artifactGatePrefixes));
}

/** First cooldown gate that is still pending or failing, if any. */
export function findPendingCooldownGate(
  gates: readonly NormalizedCheck[],
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): NormalizedCheck | undefined {
  return gates.find(
    (g) =>
      isCooldownGateCheck(g.name, sources) &&
      (g.state === "pending" || g.state === "fail"),
  );
}

/**
 * Bot gates that signal a broken update rather than a waiting period
 * (e.g. a failing `renovate/artifacts` means the lockfile or artifact update failed).
 */
export function failingArtifactGates(
  gates: readonly NormalizedCheck[],
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): NormalizedCheck[] {
  return gates.filter((g) => isArtifactGateCheck(g.name, sources) && g.state === "fail");
}

/** Display name of the source that owns `checkName` (e.g. `"Renovate"`), or `"Bot"`. */
export function sourceDisplayNameForGate(
  checkName: string,
  sources: readonly PrSource[] = DEFAULT_SOURCES,
): string {
  return sources.find((s) => s.isBotGateCheck(checkName))?.displayName ?? "Bot";
}

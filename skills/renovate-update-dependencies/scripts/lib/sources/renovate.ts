/**
 * Renovate PR source adapter (`PrSource`): PR matching, commit-author checks,
 * `renovate/*` gate rules, Markdown update-table parsing, and priority
 * classification.
 */
import type { DependencyUpdateRow, PrBodyFormat, PrPriority } from "../types.ts";
import {
  matchesGatePrefixes,
  PRIORITY_RANK,
  type BotCommitInput,
  type ClassifyPrInput,
  type ParsedPrUpdates,
  type PrClassification,
  type PrMatchInput,
  type PrSource,
} from "./source.ts";

const RENOVATE_AUTHORS = new Set([
  "renovate",
  "renovate[bot]",
  "app/renovate",
  "mend-for-github-com",
  "mend-for-github-com[bot]",
]);

const RENOVATE_COOLDOWN_GATE_PREFIXES = ["renovate/stability-days"] as const;
const RENOVATE_ARTIFACT_GATE_PREFIXES = ["renovate/artifacts"] as const;
const RENOVATE_GATE_PREFIXES = [
  ...RENOVATE_COOLDOWN_GATE_PREFIXES,
  "renovate/merge-confidence",
  ...RENOVATE_ARTIFACT_GATE_PREFIXES,
] as const;

export function isRenovatePr(input: PrMatchInput): boolean {
  const author = (input.author ?? "").toLowerCase();
  const headRef = input.headRefName ?? "";
  return RENOVATE_AUTHORS.has(author) || headRef.startsWith("renovate/");
}

export function isRenovateCommit(commit: BotCommitInput): boolean {
  // Match strictly on GitHub-verified linked account logins; git author display
  // names are user-controlled and easily spoofed.
  const login = (commit.login ?? "").toLowerCase();
  return Boolean(login && RENOVATE_AUTHORS.has(login));
}

export function isRenovateGateName(name: string): boolean {
  return matchesGatePrefixes(name, RENOVATE_GATE_PREFIXES);
}

/** Strips Markdown links/images and code ticks from a table cell. */
function plainCell(cell: string): string {
  return cell
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "")
    .trim();
}

/** Splits a table row on unescaped pipes: `^1.0.0 \|\| ^2.0.0` stays one cell. */
function splitRow(line: string): string[] | null {
  const t = line.trim();
  if (!t.startsWith("|")) return null;
  return t
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|\s*$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, "|"));
}

/** Where Renovate's release notes and other collapsed sections begin. */
const UPDATE_TABLE_END = /^\s*(?:#{1,6}\s*release notes\b|<details\b)/i;

/**
 * Parses Renovate's update table by column name, so column order, extra columns
 * (Age, Confidence, Type, Update) and the arrow style (`->` or `→`) do not
 * matter. Only the part before the release notes is searched, so a table quoted
 * in a changelog is never read as the update list. Returns null when that part
 * has no table with a `Change` column: the caller treats that as a format
 * Renovate changed, not as "no updates".
 */
export function parseRenovateUpdateTable(body: string): DependencyUpdateRow[] | null {
  const all = body.split(/\r?\n/);
  const end = all.findIndex((l) => UPDATE_TABLE_END.test(l));
  const lines = end < 0 ? all : all.slice(0, end);
  for (let i = 0; i + 1 < lines.length; i++) {
    const header = splitRow(lines[i]);
    if (!header || !/^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) || !lines[i + 1].includes("-")) continue;
    const names = header.map((h) => plainCell(h).toLowerCase());
    const changeCol = names.indexOf("change");
    if (changeCol < 0) continue;
    const packageCol = names.findIndex((n) =>
      ["package", "dependency", "action", "image", "update"].includes(n),
    );
    const updateCol = names.indexOf("update");
    const rows: DependencyUpdateRow[] = [];
    for (let j = i + 2; j < lines.length; j++) {
      const cells = splitRow(lines[j]);
      if (!cells) break;
      const change = cells[changeCol] ?? "";
      const ticks = [...change.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
      const unquote = (v: string | undefined): string | undefined =>
        v?.trim().replace(/^"([^"]+)"$|^'([^']+)'$/, "$1$2").trim();
      const [rawFrom, rawTo] =
        ticks.length >= 2
          ? ticks
          : plainCell(change).split(/\s*(?:->|→)\s*/).map((v) => v.trim());
      const from = unquote(rawFrom);
      const to = unquote(rawTo);
      const row: DependencyUpdateRow = {
        package: plainCell(cells[packageCol >= 0 ? packageCol : 0] ?? "").replace(
          /(?:\s*\((?:source|changelog|homepage)(?:,\s*(?:source|changelog|homepage))*\))+$/i,
          "",
        ),
      };
      if (from && to) Object.assign(row, { from, to });
      if (updateCol >= 0 && updateCol !== packageCol) {
        const type = plainCell(cells[updateCol] ?? "").toLowerCase();
        if (type) row.updateType = type;
      }
      rows.push(row);
    }
    return rows;
  }
  return null;
}

/**
 * `[major, minor]` of a version or range like `^0.186.1`, `~> 4.2`, `v5`,
 * `>=22.0.0`, `0.2.x`. For a widened range (`^1.0.0 || ^2.0.0`) the last
 * alternative counts, since that is the one the update adds.
 */
export function versionCore(raw: string | undefined): [number, number | undefined] | null {
  const trimmed = ((raw ?? "").split("||").at(-1) ?? "").trim();
  // Quoted Bundler constraints (`"~> 4.0"`, `"2.21.2"`, `"~> 4.0", ">= 4.0.1"`):
  // extract the first quoted segment so unquoted PEP 440 comma ranges like
  // `<3,>=2.28` are not misread as their upper bound.
  const quoted = /^"([^"]+)"(?:\s*,\s*".*")?$|^'([^']+)'(?:\s*,\s*'.*')?$/.exec(trimmed);
  const candidate = quoted ? (quoted[1] ?? quoted[2] ?? "") : trimmed;
  const m =
    /^[\s^~=<>!v]*(\d+)(?:\.(\d+|[x*]))?(?:\.(?:\d+|[x*]))*(?:[-+][\w.-]*)?(?:\s.*)?$/i.exec(
      candidate,
    );
  if (!m) return null;
  return [Number(m[1]), m[2] === undefined || !/^\d+$/.test(m[2]) ? undefined : Number(m[2])];
}

/** A commit digest (`abc1234`, or all digits like `8765432`), not a version. */
function isDigest(v: string | undefined): boolean {
  return /^[0-9a-f]{7,64}$/i.test(v ?? "");
}

/** Update types whose `Change` cell holds no comparable versions. */
const VERSIONLESS_UPDATE_TYPES = new Set(["digest", "pin", "pindigest", "lockfilemaintenance"]);

/** Renovate version recorded in the hidden `<!--renovate-debug:…-->` comment. */
export function renovateVersionFromBody(body: string): string | undefined {
  const m = /<!--renovate-debug:([A-Za-z0-9+/=]+)-->/.exec(body);
  if (!m) return undefined;
  try {
    const meta = JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as Record<string, unknown>;
    const v = meta.updatedInVer ?? meta.createdInVer;
    // Shown in terminal output and the Markdown report: accept only a plain version.
    return typeof v === "string" && /^\d[\w.+-]{0,39}$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

interface AnalyzedUpdateRow {
  type?: string;
  from: [number, number | undefined] | null;
  to: [number, number | undefined] | null;
  resolved: boolean;
}

function analyzeUpdates(body: string): {
  rawUpdates: DependencyUpdateRow[] | null;
  rows: AnalyzedUpdateRow[];
  format: PrBodyFormat;
  botVersion?: string;
} {
  const botVersion = renovateVersionFromBody(body);
  const rawUpdates = body.trim() ? parseRenovateUpdateTable(body) : null;
  const rows = (rawUpdates ?? []).map((u) => {
    const versionless =
      VERSIONLESS_UPDATE_TYPES.has(u.updateType ?? "") || (isDigest(u.from) && isDigest(u.to));
    const from = versionless ? null : versionCore(u.from);
    const to = versionless ? null : versionCore(u.to);
    return {
      type: u.updateType,
      from,
      to,
      // Understood: an explicit type, a digest, two readable versions, or a
      // row with no version change at all (lock file maintenance).
      resolved: Boolean(u.updateType) || versionless || Boolean(from && to) || (!u.from && !u.to),
    };
  });
  // An empty table, or a row whose versions could not be read, is format drift
  // too: flag it rather than rank the PR from a table we did not understand.
  const format: PrBodyFormat = !body.trim()
    ? "empty"
    : rawUpdates?.length && rows.every((r) => r.resolved)
      ? "table"
      : "unrecognized";
  return { rawUpdates, rows, format, botVersion };
}

export function parseRenovateUpdates(body: string): ParsedPrUpdates {
  const { rawUpdates, format, botVersion } = analyzeUpdates(body);
  return {
    format,
    rows: rawUpdates ?? [],
    ...(botVersion ? { botVersion } : {}),
  };
}

export function classifyRenovatePr(input: ClassifyPrInput): PrClassification {
  const lowerTitle = input.title.toLowerCase();
  const lowerBody = input.body.toLowerCase();
  const lowerLabels = input.labels.map((l) => l.toLowerCase());
  const lowerBranch = input.headRef.toLowerCase();

  const isOsv =
    lowerLabels.some((l) => l.includes("security") || l.includes("vulnerability")) ||
    lowerTitle.includes("[security]") ||
    lowerBody.includes("osv.dev") ||
    lowerBody.includes("renovate has detected a vulnerability") ||
    /\*\*vulnerability alerts?\*\*/i.test(input.body);

  const { rawUpdates: updates, rows, format: bodyFormat, botVersion } = analyzeUpdates(input.body);

  // An explicit Update type wins over comparing versions.
  const tableMajor = rows.some((r) =>
    r.type ? r.type === "major" : Boolean(r.from && r.to && r.from[0] !== r.to[0]),
  );
  const tableZeroX = rows.some(
    (r) =>
      (!r.type || r.type === "minor") &&
      r.from &&
      r.to &&
      r.from[0] === 0 &&
      r.to[0] === 0 &&
      r.from[1] !== undefined &&
      r.from[1] !== r.to[1],
  );
  // Body-text patterns are only a fallback for bodies whose table we could not
  // read; with a table they would contradict it (a 0.x patch in `->` format).
  const bodyHints = bodyFormat !== "table";

  const isMajor =
    tableMajor ||
    /\(major\)/i.test(input.title) ||
    /\bto v?\d+(?:\s+\[security\])?\s*$/i.test(input.title.trim()) ||
    /major/i.test(lowerBranch) ||
    (bodyHints && /\|\s*`?major`?\s*\|/i.test(input.body));

  const isZeroX =
    tableZeroX ||
    /to v?0\.\d+/i.test(input.title) ||
    (bodyHints && /`0\.\d+\.\d+`\s*->\s*`0\.\d+/i.test(input.body));

  const runtimeNamePattern =
    "(?:(?:docker\\.io/)?library/)?(?:ruby|node\\.?js|node|python|golang|go|rust|typescript)";
  const runtimeEcosystemNounNeg =
    "(?!\\s+(?:crates?|modules?|packages?|gems?|plugins?|sdks?|clients?|drivers?|adapters?|dependencies|deps|libraries|libs)\\b)";
  const runtimeTokenRe = new RegExp(
    `(?<![@/._a-z0-9-])${runtimeNamePattern}(?![@/._a-z0-9-])${runtimeEcosystemNounNeg}`,
    "i",
  );
  const runtimeBranchRe =
    /(?:^|\/)(?:major-)?(?:(?:docker\.io-)?library-)?(?:ruby|node\.?js|node|python|golang|go|rust|typescript)(?:[-/.]|$)/i;
  const runtimeTitlePhraseRe = new RegExp(
    `\\b(?:update|bump|upgrade)\\s+(?:dependency\\s+)?${runtimeNamePattern}(?![@/._a-z0-9-])${runtimeEcosystemNounNeg}`,
    "i",
  );
  const runtimePackageRe =
    /(?:^|\/)(?:ruby|node\.?js|node|python|golang|go|rust|typescript)$/i;
  const hasRuntimeTablePackage =
    bodyFormat === "table" && updates
      ? updates.some((u) => runtimePackageRe.test(u.package.trim()))
      : true;
  const isRuntime =
    hasRuntimeTablePackage &&
    runtimeTokenRe.test(input.title) &&
    (runtimeBranchRe.test(lowerBranch) || runtimeTitlePhraseRe.test(input.title));

  const isGrouped =
    (updates?.length ?? 0) > 1 ||
    lowerTitle.includes("non-major") ||
    lowerTitle.includes("dependencies") ||
    lowerTitle.includes("group") ||
    lowerTitle.includes("monorepo") ||
    lowerBranch.includes("-group") ||
    lowerBranch.includes("all-minor-patch");

  const isStuckAutomerge =
    input.autoMergeEnabled &&
    (input.effectiveFailingChecks.length > 0 || input.mergeable === "CONFLICTING");

  let priority: PrPriority = "other";
  if (isOsv && input.prioritizeOsv) {
    priority = "osv";
  } else if (isStuckAutomerge) {
    priority = "stuck-automerge";
  } else if (isRuntime) {
    priority = "runtime";
  } else if (isMajor) {
    priority = "major";
  } else if (isZeroX) {
    priority = "minor-0x";
  } else if (isGrouped) {
    priority = "grouped";
  }

  return {
    isOsv,
    isMajor,
    isZeroX,
    isGrouped,
    isRuntime,
    priority,
    priorityRank: PRIORITY_RANK[priority],
    bodyFormat,
    ...(updates ? { updates } : {}),
    ...(botVersion ? { botVersion } : {}),
  };
}

export const renovateSource: PrSource = {
  id: "renovate",
  displayName: "Renovate",
  queryAuthors: ["app/renovate"],
  cooldownGatePrefixes: RENOVATE_COOLDOWN_GATE_PREFIXES,
  artifactGatePrefixes: RENOVATE_ARTIFACT_GATE_PREFIXES,
  matchesPr: isRenovatePr,
  isBotCommit: isRenovateCommit,
  isBotGateCheck: isRenovateGateName,
  isCooldownGateCheck: (name) => name.toLowerCase() === "renovate/stability-days",
  parseUpdates: parseRenovateUpdates,
  classifyPr: classifyRenovatePr,
};

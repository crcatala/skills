/**
 * The report's decision layer: groups the open shortlist into the choices the
 * user has to make (one per package and verdict, across repos), sorts them into
 * tiers by payoff against effort and risk, and compares the shortlist with the
 * previous audit of the same repositories (new / still open / resolved).
 */
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { FleetShortlistItem } from "./run-view.ts";
import { listRepoStates, readRunMeta } from "./state.ts";
import type {
  PruneVerdict,
  RepoStateRecord,
  RubricLevel,
  RunMeta,
} from "./types.ts";

export type DecisionTier = "quick-win" | "worth-a-look" | "risky";

/**
 * How a shortlist item relates to the previous audit of its repository:
 * `new` was not flagged or kept before, `still-open` was flagged before, and
 * `reconsidered` was explicitly kept last time and is flagged now.
 */
export type ChangeTag = "new" | "still-open" | "reconsidered";

export const DECISION_TIERS: ReadonlyArray<{ id: DecisionTier; label: string; hint: string }> = [
  {
    id: "quick-win",
    label: "Quick wins",
    hint: "Medium or high payoff, low effort, and low risk (or medium risk with high confidence).",
  },
  {
    id: "worth-a-look",
    label: "Worth a look",
    hint: "Lower payoff, more effort, or medium risk: read the reason before picking.",
  },
  {
    id: "risky",
    label: "Risky",
    hint: "High risk or low confidence: expect the worker to stop or the verifier to push back.",
  },
];

/** What the shortlist's `Excl` and `Runtime Δ` columns mean, for legends and tooltips. */
export const METRIC_HELP = {
  excl: "Exclusive packages: installed only because of this dependency, so removing it drops them from the lockfile.",
  runtime:
    "Runtime Δ: change in what a production install (or a user installing the published package) gets, including the package itself and net of any replacement. Negative is fewer.",
} as const;

export interface DecisionGroup {
  key: string;
  tier: DecisionTier;
  verdict: PruneVerdict;
  /** Short display name: the package, or for a group of packages a name plus count. */
  label: string;
  packageName: string;
  packages: string[];
  ecosystem: string;
  repos: string[];
  /** Shortlist numbers (`FleetShortlistItem.number`), as the selection gate numbers them. */
  numbers: number[];
  candIds: string[];
  payoff: RubricLevel;
  effort: RubricLevel;
  risk: RubricLevel;
  confidence: RubricLevel;
  exclusivePackages?: number;
  runtimeClosureDelta?: number;
  summary: string;
  /**
   * How each repo's item relates to that repo's last audit. Kept per repo: one
   * card can be still open in one repo and kept last time in another.
   */
  history: RepoHistory[];
  /** Other shortlist items this one affects, numbered like the gate when they can be picked. */
  interactions?: Array<{ repo: string; label: string; number?: number; note: string }>;
}

export interface RepoHistory {
  repo: string;
  /** Unset when the repo was not compared (first audit, or no comparison). */
  change?: ChangeTag;
  /** The verdict the last audit gave, when it differs. */
  previousVerdict?: PruneVerdict;
  /** Why the last audit kept it (`reconsidered`), when it gave a reason. */
  keptReason?: string;
  /**
   * The verdict is new, reconsidered or changed although the repo is at the same
   * commit as last time: the judgment changed, not the code.
   */
  sameCommit?: boolean;
  /** The auditor's explanation of what changed (`changeReason`). */
  changeReason?: string;
  /** A same-commit change with no `changeReason`: the auditor broke the consistency rule. */
  unexplained?: boolean;
}

/** Repos whose history reads the same, so a card can say it once. */
export interface HistorySegment extends Omit<RepoHistory, "repo"> {
  repos: string[];
}

export function historySegments(history: RepoHistory[]): HistorySegment[] {
  const out: HistorySegment[] = [];
  for (const h of history) {
    const { repo, ...rest } = h;
    const sig = JSON.stringify(rest, Object.keys(rest).sort());
    const seg = out.find((x) => {
      const { repos: _r, ...other } = x;
      return JSON.stringify(other, Object.keys(other).sort()) === sig;
    });
    if (seg) seg.repos.push(repo);
    else out.push({ repos: [repo], ...rest });
  }
  return out;
}

export interface ResolvedItem {
  repo: string;
  /** Short display name (see `shortlistLabel`). */
  label: string;
  packageName: string;
  ecosystem: string;
  verdict: PruneVerdict;
  /** decided: a ledger decision; kept: now on the kept list; dropped: neither. */
  kind: "decided" | "kept" | "dropped";
  /** What became of it, from this audit's ledger and kept lists. */
  outcome: string;
  /** Kept or dropped although the repo is at the same commit as last time. */
  sameCommit?: boolean;
  /** The auditor's explanation, from the kept entry's `changeReason`. */
  changeReason?: string;
}

export interface AuditComparison {
  /**
   * The earlier audits compared with, newest first. Each repo is compared with
   * its own most recent earlier audit, so a fleet run can draw on several.
   */
  previousAudits: Array<{ runId: string; startedAt?: string; repos: string[] }>;
  /** Repos audited both now and before. Only these are compared. */
  comparedRepos: string[];
  /** Repos audited now that no earlier audit covered. */
  firstAuditRepos: string[];
  newCount: number;
  stillOpenCount: number;
  /** Items the last audit explicitly kept that this audit flags. */
  reconsideredCount: number;
  /** Compared repos audited at the same commit both times. */
  sameCommitRepos: string[];
  resolved: ResolvedItem[];
  /** Change tag per current shortlist `candId`. */
  tags: Record<string, ChangeTag>;
  /** The previous verdict of a still-open item whose verdict changed, per `candId`. */
  previousVerdicts: Record<string, PruneVerdict>;
  /** Why the last audit kept a `reconsidered` item, per `candId`. */
  keptReasons: Record<string, string>;
}

export interface DecideView {
  /** Run id to pass to `--from-audit` to pursue open items; null when nothing is open. */
  resumeRunId: string | null;
  /** Shortlist items not yet taken into Phase B. */
  open: number;
  /** Shortlist items this run already took into Phase B. */
  picked: number;
  tiers: Array<{ id: DecisionTier; label: string; hint: string; groups: DecisionGroup[] }>;
  comparison: AuditComparison | null;
  /** Explanations of the `Excl` and `Runtime Δ` figures, for legends and tooltips. */
  metricHelp: { excl: string; runtime: string };
}

const PAYOFF_RANK: Record<RubricLevel, number> = { high: 0, medium: 1, low: 2 };
const LEVEL_RANK: Record<RubricLevel, number> = { low: 0, medium: 1, high: 2 };
const LEVELS: RubricLevel[] = ["low", "medium", "high"];

/**
 * A group candidate names several packages in `packageName`, either as a plain
 * comma list (`commander, axios, ora`) or as a name with the list in
 * parentheses (`dev extra (pytest, ruff, mypy)`).
 */
function parsePackageName(packageName: string): { head: string; packages: string[] } {
  const name = String(packageName ?? "").trim();
  const split = (list: string) => list.split(",").map((p) => p.trim()).filter(Boolean);
  const m = name.match(/^([^(]*?)\s*\((.*)\)\s*$/);
  if (m && m[1] && m[2].includes(",")) return { head: m[1], packages: split(m[2]) };
  const packages = split(name);
  return { head: packages.length > 1 ? "" : name, packages };
}

function splitPackages(packageName: string): string[] {
  return parsePackageName(packageName).packages;
}

/** Identity of a shortlist item across runs: a named group by its name, a plain list by its members. */
function packageKey(ecosystem: string, packageName: string): string {
  const { head, packages } = parsePackageName(packageName);
  const id = head ? head.toLowerCase() : packages.map((p) => p.toLowerCase()).sort().join(",");
  return `${ecosystem.toLowerCase()}::${id}`;
}

/**
 * Display name for a shortlist item or candidate. A group candidate lists its
 * packages in `packageName`; name it by its group name (or slug) and count instead.
 */
export function shortlistLabel(packageName: string, slug: string): string {
  const { head, packages } = parsePackageName(packageName);
  if (packages.length <= 1) return packageName;
  const fromSlug = String(slug ?? "").replace(/[-_]+/g, " ").trim();
  const name = head || (fromSlug && fromSlug.length <= 40 ? fromSlug : packages[0]);
  return `${name} (${packages.length} packages)`;
}

// "e.g." and friends, and a capital initial ("J. Smith"), do not end a sentence.
const ABBREVIATIONS = /\b(?:e\.g|i\.e|vs|etc|approx|cf|incl)$/i;
const INITIAL = /(?:^|\s)[A-Z]$/;

/** First sentence of `text`, capped at `max` characters on a word boundary. */
export function firstSentence(text: string, max = 200): string {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  let cut = t.length;
  const re = /[.!?](?=\s)/g;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const before = t.slice(0, m.index);
    if (!ABBREVIATIONS.test(before) && !INITIAL.test(before)) {
      cut = m.index + 1;
      break;
    }
  }
  const sentence = t.slice(0, cut);
  if (sentence.length <= max) return sentence;
  const clipped = sentence.slice(0, max - 1);
  const space = clipped.lastIndexOf(" ");
  return `${(space > max * 0.6 ? clipped.slice(0, space) : clipped).replace(/[,;:\s]+$/, "")}…`;
}

export function decisionTier(r: {
  payoff: RubricLevel;
  effort: RubricLevel;
  risk: RubricLevel;
  confidence: RubricLevel;
}): DecisionTier {
  if (r.risk === "high" || r.confidence === "low") return "risky";
  const lowRisk = r.risk === "low" || (r.risk === "medium" && r.confidence === "high");
  if (r.payoff !== "low" && r.effort === "low" && lowRisk) return "quick-win";
  return "worth-a-look";
}

function isOpen(item: FleetShortlistItem): boolean {
  return !item.candidatePhase || item.candidatePhase === "shortlisted";
}

function isActionable(item: FleetShortlistItem): boolean {
  return item.verdict !== "keep" && item.verdict !== "keep-core";
}

function weight(g: DecisionGroup): number {
  return Math.max(g.exclusivePackages ?? 0, -(g.runtimeClosureDelta ?? 0));
}

export function buildDecideView(
  meta: RunMeta | null,
  shortlist: FleetShortlistItem[],
  comparison: AuditComparison | null,
): DecideView {
  // Interactions name another item in the same repo by slug or, failing that, package name.
  const bySlug = new Map<string, FleetShortlistItem>();
  const byPackage = new Map<string, FleetShortlistItem>();
  for (const item of shortlist) {
    bySlug.set(`${item.repo}\u0000${item.slug.toLowerCase()}`, item);
    const pkgKey = `${item.repo}\u0000${item.packageName.toLowerCase()}`;
    if (!byPackage.has(pkgKey)) byPackage.set(pkgKey, item);
  }
  const sameCommit = new Set(comparison?.sameCommitRepos ?? []);
  const groups = new Map<string, DecisionGroup & { deltaCount: number; items: number; written: boolean }>();
  let open = 0;
  let picked = 0;
  for (const item of shortlist) {
    // Only items from finished audits can be picked (`--from-audit` loads nothing else).
    if (!isActionable(item) || item.number === undefined) continue;
    if (!isOpen(item)) {
      picked += 1;
      continue;
    }
    open += 1;
    const key = `${packageKey(item.ecosystem, item.packageName)}::${item.verdict}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        tier: "worth-a-look",
        verdict: item.verdict,
        label: shortlistLabel(item.packageName, item.slug),
        packageName: item.packageName,
        packages: splitPackages(item.packageName),
        ecosystem: item.ecosystem,
        repos: [],
        numbers: [],
        candIds: [],
        payoff: item.payoff,
        effort: item.effort,
        risk: item.risk,
        confidence: item.confidence,
        summary: firstSentence(item.reason),
        history: [],
        deltaCount: 0,
        items: 0,
        written: false,
      };
      groups.set(key, g);
    }
    // A summary the auditor wrote beats one cut from a reason, whichever repo it is on.
    if (!g.written && item.summary?.trim()) {
      g.summary = firstSentence(item.summary, 240);
      g.written = true;
    }
    g.items += 1;
    if (!g.repos.includes(item.repo)) g.repos.push(item.repo);
    g.numbers.push(item.number);
    g.candIds.push(item.candId);
    // A group is as good as its best payoff and as hard as its hardest repo.
    if (PAYOFF_RANK[item.payoff] < PAYOFF_RANK[g.payoff]) g.payoff = item.payoff;
    g.effort = LEVELS[Math.max(LEVEL_RANK[g.effort], LEVEL_RANK[item.effort])];
    g.risk = LEVELS[Math.max(LEVEL_RANK[g.risk], LEVEL_RANK[item.risk])];
    g.confidence = LEVELS[Math.min(LEVEL_RANK[g.confidence], LEVEL_RANK[item.confidence])];
    if (typeof item.exclusivePackages === "number" && item.exclusivePackages > 0) {
      g.exclusivePackages = (g.exclusivePackages ?? 0) + item.exclusivePackages;
    }
    if (typeof item.runtimeClosureDelta === "number" && Number.isFinite(item.runtimeClosureDelta)) {
      g.runtimeClosureDelta = (g.runtimeClosureDelta ?? 0) + item.runtimeClosureDelta;
      g.deltaCount += 1;
    }
    const tag = comparison?.tags[item.candId];
    const previousVerdict = comparison?.previousVerdicts[item.candId];
    const keptReason = comparison?.keptReasons[item.candId];
    const changed = tag === "new" || tag === "reconsidered" || Boolean(previousVerdict);
    const atSameCommit = sameCommit.has(item.repo) && changed;
    const changeReason = item.changeReason?.trim() ? firstSentence(item.changeReason, 240) : undefined;
    if (tag || changeReason) {
      g.history.push({
        repo: item.repo,
        ...(tag ? { change: tag } : {}),
        ...(previousVerdict ? { previousVerdict } : {}),
        ...(keptReason ? { keptReason } : {}),
        ...(atSameCommit ? { sameCommit: true } : {}),
        ...(changeReason ? { changeReason } : {}),
        ...(atSameCommit && !changeReason ? { unexplained: true } : {}),
      });
    }
    for (const ix of Array.isArray(item.interactions) ? item.interactions : []) {
      if (!ix || typeof ix.with !== "string" || typeof ix.note !== "string" || !ix.note.trim()) continue;
      const ref = `${item.repo}\u0000${ix.with.trim().toLowerCase()}`;
      const other = bySlug.get(ref) ?? byPackage.get(ref);
      const entry = {
        repo: item.repo,
        label: other ? shortlistLabel(other.packageName, other.slug) : ix.with.trim(),
        ...(other?.number !== undefined ? { number: other.number } : {}),
        note: firstSentence(ix.note, 200),
      };
      const list = (g.interactions ??= []);
      const same = (x: typeof entry) => x.repo === entry.repo && x.number === entry.number && x.label === entry.label && x.note === entry.note;
      if (!list.some(same)) list.push(entry);
    }
  }

  const tiers = DECISION_TIERS.map((t) => ({ ...t, groups: [] as DecisionGroup[] }));
  for (const raw of groups.values()) {
    const { deltaCount, items, written: _written, ...g } = raw;
    // A summed runtime delta that misses some repos would understate the total.
    if (deltaCount !== items) delete g.runtimeClosureDelta;
    g.repos.sort();
    g.history.sort((a, b) => a.repo.localeCompare(b.repo));
    g.tier = decisionTier(g);
    tiers.find((t) => t.id === g.tier)?.groups.push(g);
  }
  for (const t of tiers) {
    t.groups.sort(
      (a, b) =>
        PAYOFF_RANK[a.payoff] - PAYOFF_RANK[b.payoff] ||
        b.repos.length - a.repos.length ||
        weight(b) - weight(a) ||
        a.numbers[0] - b.numbers[0],
    );
  }

  return {
    resumeRunId: open > 0 ? (meta?.fromAuditRunId ?? meta?.runId ?? null) : null,
    open,
    picked,
    tiers,
    comparison,
    metricHelp: { ...METRIC_HELP },
  };
}

// ── Comparison with the previous audit ──────────────────────────────────────

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_RUNS_SCANNED = 200;

interface PreviousAudit {
  runId: string;
  startedAt?: string;
  state: RepoStateRecord;
}

const previousCache = new Map<string, Map<string, PreviousAudit>>();

/**
 * For each of `repos`, its most recent earlier audit (keyed by lower-cased repo).
 * A run that reused another audit (`--from-audit`) did not audit anything itself,
 * so it is skipped, and for such a run the search starts before the audit it
 * reused. Run ids start with a sortable UTC timestamp, so name order is time order.
 */
export function findPreviousAudits(
  runDir: string,
  meta: RunMeta | null,
  repos: string[],
): Map<string, PreviousAudit> {
  const found = new Map<string, PreviousAudit>();
  if (repos.length === 0) return found;
  const root = dirname(runDir);
  const anchor = meta?.fromAuditRunId ?? meta?.runId ?? basename(runDir);
  const wanted = new Set(repos.map((r) => r.toLowerCase()));
  const cacheKey = `${root}\u0000${anchor}\u0000${[...wanted].sort().join(",")}`;
  const cached = previousCache.get(cacheKey);
  if (cached) return cached;

  try {
    const names = readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && RUN_ID_RE.test(d.name) && d.name < anchor)
      .map((d) => d.name)
      .sort()
      .reverse()
      .slice(0, MAX_RUNS_SCANNED);
    for (const name of names) {
      if (found.size === wanted.size) break;
      const dir = join(root, name);
      const prevMeta = readRunMeta(dir);
      if (!prevMeta || prevMeta.fromAuditRunId) continue;
      for (const rs of listRepoStates(dir)) {
        if (rs.phase !== "audited" || typeof rs.repo !== "string") continue;
        const key = rs.repo.toLowerCase();
        if (!wanted.has(key) || found.has(key)) continue;
        found.set(key, {
          runId: typeof prevMeta.runId === "string" ? prevMeta.runId : name,
          ...(typeof prevMeta.startedAt === "string" ? { startedAt: prevMeta.startedAt } : {}),
          state: rs,
        });
      }
    }
  } catch {
    // Unreadable run directories only mean less history.
  }
  if (previousCache.size > 32) previousCache.clear();
  previousCache.set(cacheKey, found);
  return found;
}

type ShortlistKey = { label: string; packageName: string; ecosystem: string; verdict: PruneVerdict };

/** Identity of a shortlist item across audits of one repo: package and workspace. */
function historyKey(ecosystem: string, packageName: string, workspace: unknown): string {
  const ws = typeof workspace === "string" ? workspace.trim().toLowerCase() : "";
  return `${packageKey(ecosystem, packageName)}::${ws}`;
}

function shortlistKeys(rs: RepoStateRecord): Map<string, ShortlistKey> {
  const out = new Map<string, ShortlistKey>();
  for (const item of Array.isArray(rs.shortlist) ? rs.shortlist : []) {
    if (!item || typeof item !== "object" || typeof item.packageName !== "string") continue;
    if (item.verdict === "keep" || item.verdict === "keep-core") continue;
    const ecosystem = typeof item.ecosystem === "string" && item.ecosystem.trim() ? item.ecosystem.trim() : "unknown";
    out.set(historyKey(ecosystem, item.packageName, item.workspace), {
      label: shortlistLabel(item.packageName.trim(), typeof item.slug === "string" ? item.slug : ""),
      packageName: item.packageName.trim(),
      ecosystem,
      verdict: item.verdict,
    });
  }
  return out;
}

/**
 * Keys a kept entry answers to: its whole name, and each package of a grouped
 * entry such as "kleur, picocolors" or "colors (kleur, picocolors)".
 */
function keptEntryKeys(ecosystem: string, packageName: string): string[] {
  const { head, packages } = parsePackageName(packageName);
  return [packageKey(ecosystem, packageName), ...(head ? [packageKey(ecosystem, head)] : []), ...packages.map((p) => packageKey(ecosystem, p))];
}

/** What a repo's audit kept, by package key: its kept list and any keep verdicts on its shortlist. */
function keptIndex(rs: RepoStateRecord, fallbackEcosystem: string): Map<string, { reason: string; changeReason?: string }> {
  const out = new Map<string, { reason: string; changeReason?: string }>();
  const eco = (x: { ecosystem?: unknown }) => (typeof x.ecosystem === "string" && x.ecosystem.trim() ? x.ecosystem.trim() : fallbackEcosystem);
  const add = (x: { packageName?: unknown; ecosystem?: unknown; reason?: unknown; changeReason?: unknown }) => {
    if (!x || typeof x.packageName !== "string") return;
    const entry = {
      reason: typeof x.reason === "string" ? x.reason.trim() : "",
      ...(typeof x.changeReason === "string" && x.changeReason.trim() ? { changeReason: x.changeReason.trim() } : {}),
    };
    for (const key of keptEntryKeys(eco(x), x.packageName)) if (!out.has(key)) out.set(key, entry);
  };
  for (const k of Array.isArray(rs.keptDeps) ? rs.keptDeps : []) add(k);
  for (const i of Array.isArray(rs.shortlist) ? rs.shortlist : []) {
    if (i && (i.verdict === "keep" || i.verdict === "keep-core")) add(i);
  }
  return out;
}

function resolvedOutcome(
  current: RepoStateRecord,
  ecosystem: string,
  packageName: string,
): Pick<ResolvedItem, "kind" | "outcome" | "changeReason"> {
  const key = packageKey(ecosystem, packageName);
  const named = (x: { packageName?: unknown; ecosystem?: unknown }) =>
    typeof x?.packageName === "string" &&
    packageKey(typeof x.ecosystem === "string" && x.ecosystem.trim() ? x.ecosystem.trim() : ecosystem, x.packageName) === key;
  const decided = (Array.isArray(current.previouslyDecided) ? current.previouslyDecided : []).find(named);
  if (decided) {
    const when = decided.decidedAt ? ` (${decided.decidedAt})` : "";
    return { kind: "decided", outcome: `Decided: ${decided.verdict}${when}${decided.note ? `. ${decided.note}` : ""}` };
  }
  const kept = keptIndex(current, ecosystem).get(key);
  if (kept) {
    return {
      kind: "kept",
      outcome: `Now kept${kept.reason ? `: ${kept.reason}` : ""}`,
      ...(kept.changeReason ? { changeReason: firstSentence(kept.changeReason, 240) } : {}),
    };
  }
  return { kind: "dropped", outcome: "Not in this audit's shortlist: removed, no longer a candidate, or not reached" };
}

/**
 * Compares each of this run's audited repos with that repo's most recent
 * earlier audit. Repos still being audited, or never audited before, are not compared.
 */
export function compareWithPreviousAudit(
  runDir: string,
  meta: RunMeta | null,
  repoStates: RepoStateRecord[],
  shortlist: FleetShortlistItem[],
): AuditComparison | null {
  const audited = repoStates.filter((rs) => rs?.phase === "audited" && typeof rs.repo === "string");
  const previous = findPreviousAudits(runDir, meta, audited.map((rs) => rs.repo));
  if (previous.size === 0) return null;

  const comparedRepos: string[] = [];
  const firstAuditRepos: string[] = [];
  const sameCommitRepos: string[] = [];
  const resolved: ResolvedItem[] = [];
  const prevKeysByRepo = new Map<string, Map<string, ShortlistKey>>();
  const prevStateByRepo = new Map<string, RepoStateRecord>();
  const runs = new Map<string, { runId: string; startedAt?: string; repos: string[] }>();
  for (const rs of audited) {
    const prev = previous.get(rs.repo.toLowerCase());
    if (!prev) {
      firstAuditRepos.push(rs.repo);
      continue;
    }
    comparedRepos.push(rs.repo);
    prevStateByRepo.set(rs.repo, prev.state);
    if (typeof rs.auditHeadSha === "string" && rs.auditHeadSha && rs.auditHeadSha === prev.state.auditHeadSha) {
      sameCommitRepos.push(rs.repo);
    }
    const run = runs.get(prev.runId) ?? { runId: prev.runId, ...(prev.startedAt ? { startedAt: prev.startedAt } : {}), repos: [] };
    run.repos.push(rs.repo);
    runs.set(prev.runId, run);
    const before = shortlistKeys(prev.state);
    prevKeysByRepo.set(rs.repo, before);
    const now = shortlistKeys(rs);
    const atSameCommit = sameCommitRepos.includes(rs.repo);
    for (const [key, item] of before) {
      if (now.has(key)) continue;
      const outcome = resolvedOutcome(rs, item.ecosystem, item.packageName);
      // A ledger decision is a resolution; kept or dropped at the same commit is a change of judgment.
      resolved.push({ repo: rs.repo, ...item, ...outcome, ...(atSameCommit && outcome.kind !== "decided" ? { sameCommit: true } : {}) });
    }
  }

  const tags: Record<string, ChangeTag> = {};
  const previousVerdicts: Record<string, PruneVerdict> = {};
  const keptReasons: Record<string, string> = {};
  let newCount = 0;
  let stillOpenCount = 0;
  let reconsideredCount = 0;
  for (const item of shortlist) {
    if (!isActionable(item)) continue;
    const before = prevKeysByRepo.get(item.repo);
    if (!before) continue;
    const match = before.get(historyKey(item.ecosystem, item.packageName, item.workspace));
    if (match) {
      tags[item.candId] = "still-open";
      if (match.verdict !== item.verdict) previousVerdicts[item.candId] = match.verdict;
      stillOpenCount += 1;
    } else {
      const prevState = prevStateByRepo.get(item.repo);
      const kept = prevState ? keptIndex(prevState, item.ecosystem).get(packageKey(item.ecosystem, item.packageName)) : undefined;
      if (kept) {
        tags[item.candId] = "reconsidered";
        if (kept.reason) keptReasons[item.candId] = kept.reason;
        reconsideredCount += 1;
      } else {
        tags[item.candId] = "new";
        newCount += 1;
      }
    }
  }

  return {
    previousAudits: [...runs.values()]
      .map((r) => ({ ...r, repos: r.repos.sort() }))
      .sort((a, b) => b.runId.localeCompare(a.runId)),
    comparedRepos: comparedRepos.sort(),
    firstAuditRepos: firstAuditRepos.sort(),
    newCount,
    stillOpenCount,
    reconsideredCount,
    sameCommitRepos: sameCommitRepos.sort(),
    resolved: resolved.sort((a, b) => a.repo.localeCompare(b.repo) || a.packageName.localeCompare(b.packageName)),
    tags,
    previousVerdicts,
    keptReasons,
  };
}

/** The decision view for a run directory, never throwing (the report must still render). */
export function buildRunDecisions(
  runDir: string,
  meta: RunMeta | null,
  repoStates: RepoStateRecord[],
  shortlist: FleetShortlistItem[],
): DecideView {
  let comparison: AuditComparison | null = null;
  try {
    comparison = compareWithPreviousAudit(runDir, meta, repoStates, shortlist);
  } catch {
    comparison = null;
  }
  return buildDecideView(meta, shortlist, comparison);
}

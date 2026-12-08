import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  appendEvent,
  candidateDirPath,
  candidateProofDir,
  finishRun,
  initRun,
  repoDirPath,
  setRunLeftovers,
  setRunUsage,
  upsertCandidateState,
  upsertRepoState,
  verifierMdPath,
  writeDiscoveryResult,
  writeVerifierRecord,
} from "./state.ts";
import type {
  AuditCandidateSummary,
  CandidatePhase,
  CandidateStateRecord,
  RepoAuditPhase,
  RepoStateRecord,
  VerifierRecord,
} from "./types.ts";

// 8x8 teal PNG sample so raster image rendering is exercised alongside SVGs.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR42mNgGAWjAAwAAAIAAe0k8xYAAAAASUVORK5CYII=";

function demoPtyCaptureSvg(title: string, cmd: string, lines: string[]): string {
  const rendered = lines
    .map(
      (line, idx) =>
        `  <text x="20" y="${108 + idx * 22}" fill="${line.startsWith("✓") ? "#6ee7a0" : line.startsWith("-") ? "#fca5a5" : "#e2e8f0"}" font-family="ui-monospace, monospace" font-size="12.5">${line
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")}</text>`,
    )
    .join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="320" viewBox="0 0 760 320">
  <rect width="760" height="320" rx="10" fill="#0b1017"/>
  <rect width="760" height="34" rx="10" fill="#18202c"/>
  <circle cx="20" cy="17" r="5" fill="#ef4444"/>
  <circle cx="38" cy="17" r="5" fill="#f59e0b"/>
  <circle cx="56" cy="17" r="5" fill="#22c55e"/>
  <text x="82" y="21" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="12">${title}</text>
  <text x="20" y="70" fill="#60a5fa" font-family="ui-monospace, monospace" font-size="13">$ ${cmd
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")}</text>
${rendered}
</svg>
`;
}

function demoBrowserProofSvg(title: string, route: string, status: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="400" viewBox="0 0 760 400">
  <rect width="760" height="400" rx="10" fill="#0f172a"/>
  <rect x="0" y="0" width="760" height="36" rx="10" fill="#1e293b"/>
  <circle cx="20" cy="18" r="5" fill="#ef4444"/>
  <circle cx="38" cy="18" r="5" fill="#f59e0b"/>
  <circle cx="56" cy="18" r="5" fill="#22c55e"/>
  <rect x="92" y="7" width="480" height="22" rx="5" fill="#0f172a"/>
  <text x="108" y="22" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="12">http://127.0.0.1:3000${route}</text>
  <rect x="34" y="60" width="692" height="72" rx="8" fill="#1e293b" stroke="#334155"/>
  <text x="54" y="90" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="17" font-weight="700">${title}</text>
  <text x="54" y="114" fill="#6ee7a0" font-family="ui-monospace, monospace" font-size="12">✓ ${status}</text>
  <rect x="34" y="152" width="218" height="106" rx="8" fill="#172033" stroke="#334155"/>
  <text x="52" y="182" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="12">Transitive Delta</text>
  <text x="52" y="224" fill="#6ee7a0" font-family="system-ui, sans-serif" font-size="28" font-weight="700">-6 pkgs</text>
  <rect x="271" y="152" width="218" height="106" rx="8" fill="#172033" stroke="#334155"/>
  <text x="289" y="182" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="12">Characterization Tests</text>
  <text x="289" y="224" fill="#6ee7a0" font-family="system-ui, sans-serif" font-size="28" font-weight="700">12 / 12</text>
  <rect x="508" y="152" width="218" height="106" rx="8" fill="#172033" stroke="#334155"/>
  <text x="526" y="182" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="12">Console Errors</text>
  <text x="526" y="224" fill="#6ee7a0" font-family="system-ui, sans-serif" font-size="28" font-weight="700">0</text>
  <rect x="34" y="278" width="692" height="92" rx="8" fill="#111827" stroke="#334155"/>
  <text x="52" y="306" fill="#93c5fd" font-family="ui-monospace, monospace" font-size="12">$ rm -rf node_modules &amp;&amp; pnpm install --frozen-lockfile --ignore-scripts &amp;&amp; pnpm test</text>
  <text x="52" y="330" fill="#cbd5e1" font-family="ui-monospace, monospace" font-size="12">✓ clean reinstall passed · 184 unit + 12 characterization tests green</text>
  <text x="52" y="352" fill="#6ee7a0" font-family="ui-monospace, monospace" font-size="12">✓ zero references to node-fetch remaining in lockfile</text>
</svg>
`;
}

type DemoCandStep = [CandidatePhase, number, string];

function replayCandidatePhases(
  runDir: string,
  repo: string,
  slug: string,
  at: (secAgo: number) => Date,
  steps: DemoCandStep[],
): void {
  for (const [phase, secAgo, message] of steps) {
    const ts = at(secAgo);
    upsertCandidateState(runDir, repo, slug, { phase, message }, ts);
    appendEvent(runDir, {
      ts: ts.toISOString(),
      type: "candidate-phase",
      repo,
      slug,
      phase,
      message,
    });
  }
}

/**
 * Replays one repository audit through the Phase A steps between `start` and
 * `end` (fractions of the span per step), with research progress ticks, and
 * logs the final `audited` event at `end`. The caller writes the audited state.
 */
function replayAuditSteps(
  runDir: string,
  repo: string,
  start: Date,
  end: Date,
  researchTotal: number,
  options: { stopAt?: RepoAuditPhase; researchDone?: number } = {},
): void {
  const span = end.getTime() - start.getTime();
  const at = (f: number) => new Date(start.getTime() + Math.round(span * f));
  const emit = (phase: RepoAuditPhase, ts: Date, message: string, progress?: { done: number; total: number }) => {
    upsertRepoState(runDir, repo, { phase, ...(progress ? { researchProgress: progress } : {}) }, ts);
    appendEvent(runDir, {
      ts: ts.toISOString(),
      type: "repo-phase",
      repo,
      phase,
      message,
      ...(progress ? { data: { progress } } : {}),
    });
  };
  const plan: Array<[RepoAuditPhase, number, string]> = [
    ["auditing", 0, "Audit worktree ready at main"],
    ["inventorying", 0.06, "Reading manifests and lockfiles; computing lockfile weight"],
    ["triaging", 0.3, "Classifying direct dependencies against the rubric"],
    ["scanning", 0.42, "OSV querybatch across lockfiles"],
    ["researching", 0.5, `Researching ${researchTotal} ambiguous candidates`],
  ];
  for (const [phase, f, message] of plan) {
    if (phase === "researching") {
      const done = options.stopAt === "researching" ? (options.researchDone ?? 0) : researchTotal;
      emit(phase, at(f), message, { done: 0, total: researchTotal });
      for (let i = 1; i <= done; i += 1) {
        emit(phase, at(f + ((0.96 - f) * i) / (researchTotal + 1)), `Researched candidate ${i}/${researchTotal}`, { done: i, total: researchTotal });
      }
    } else {
      emit(phase, at(f), message);
    }
    if (phase === options.stopAt) return;
  }
  appendEvent(runDir, { ts: end.toISOString(), type: "repo-phase", repo, phase: "audited", message: "Audit complete" });
}

export interface DemoStateResult {
  activeRunId: string;
  activeRunDir: string;
  historicalRunId: string;
  historicalRunDir: string;
  /** A live audit-only fleet run caught mid-Phase A (pick it in the run selector). */
  auditRunId: string;
  auditRunDir: string;
}

const WEB_APP_SHORTLIST: AuditCandidateSummary[] = [
  {
    slug: "node-fetch",
    packageName: "node-fetch",
    ecosystem: "npm",
    role: "runtime",
    verdict: "replace-native",
    payoff: "high",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: "4 call sites; Node 22 runtime floor provides global fetch; drops 6 transitive packages",
    exclusivePackages: 6,
    runtimeClosureDelta: -6,
  },
  {
    slug: "lodash",
    packageName: "lodash",
    ecosystem: "npm",
    role: "runtime",
    verdict: "inline",
    payoff: "medium",
    effort: "medium",
    risk: "medium",
    confidence: "medium",
    reason: "Only chunk, uniqBy, and mergeWith imported across 14 files; MIT licensed",
    exclusivePackages: 1,
    runtimeClosureDelta: -1,
  },
  {
    slug: "fast-glob",
    packageName: "fast-glob",
    ecosystem: "npm",
    role: "dev",
    verdict: "swap",
    payoff: "medium",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: "Used in 2 build scripts; tinyglobby drops 14 transitive packages with compatible API",
    exclusivePackages: 14,
  },
];

const CLI_TOOL_SHORTLIST: AuditCandidateSummary[] = [
  {
    slug: "chalk",
    packageName: "chalk",
    ecosystem: "npm",
    role: "runtime",
    verdict: "replace-native",
    payoff: "high",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: "Only bold/green/red/dim used; Node 22.18 util.styleText covers all 4 with zero deps",
    exclusivePackages: 1,
    runtimeClosureDelta: -1,
  },
  {
    slug: "node-fetch",
    packageName: "node-fetch",
    ecosystem: "npm",
    role: "runtime",
    verdict: "replace-native",
    payoff: "high",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: "2 call sites in src/api.ts; global fetch is built into Node 22; drops 6 exclusive packages",
    exclusivePackages: 6,
    runtimeClosureDelta: -6,
  },
  {
    slug: "lodash",
    packageName: "lodash",
    ecosystem: "npm",
    role: "runtime",
    verdict: "replace-native",
    payoff: "medium",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: "Single _.cloneDeep call site; structuredClone is native on Node 22",
    exclusivePackages: 1,
    runtimeClosureDelta: -1,
  },
];

const DATA_SYNC_SHORTLIST: AuditCandidateSummary[] = [
  {
    slug: "requests",
    packageName: "requests",
    ecosystem: "pypi",
    role: "runtime",
    verdict: "remove",
    payoff: "high",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: "Zero imports remain after last quarter's httpx migration; drops 4 exclusive wheels",
    exclusivePackages: 4,
    runtimeClosureDelta: -4,
  },
  {
    slug: "pyyaml-helper",
    packageName: "pyyaml-helper",
    ecosystem: "pypi",
    role: "runtime",
    verdict: "inline",
    payoff: "low",
    effort: "low",
    risk: "low",
    confidence: "medium",
    reason: "12-line key-normalizing wrapper over PyYAML; MIT license; unmaintained since 2023",
    exclusivePackages: 1,
    runtimeClosureDelta: -1,
  },
  {
    slug: "pytest-cov",
    packageName: "pytest-cov",
    ecosystem: "pypi",
    role: "runtime",
    verdict: "regroup",
    payoff: "medium",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: "Test-only tool accidentally declared in [project.dependencies]; move to [dependency-groups].dev",
    exclusivePackages: 2,
    runtimeClosureDelta: -2,
  },
];

const BILLING_RAILS_SHORTLIST: AuditCandidateSummary[] = [
  {
    slug: "rails-unused-frameworks",
    packageName: "rails",
    ecosystem: "rubygems",
    role: "runtime",
    verdict: "trim",
    payoff: "high",
    effort: "low",
    risk: "medium",
    confidence: "high",
    reason: "config/application.rb uses require 'rails/all' while ActionMailbox, ActionText, and ActionCable are unused",
    exclusivePackages: 9,
  },
  {
    slug: "tiny-lru-rb",
    packageName: "tiny-lru-rb",
    ecosystem: "rubygems",
    role: "runtime",
    verdict: "vendor",
    payoff: "low",
    effort: "medium",
    risk: "low",
    confidence: "medium",
    reason: "Archived upstream (MIT, 140 LOC), pinned to ruby 3.4 warning fix; safe to vendor with provenance",
    exclusivePackages: 1,
  },
];

const EDGE_PROXY_SHORTLIST: AuditCandidateSummary[] = [
  {
    slug: "github.com-pkg-errors",
    packageName: "github.com/pkg/errors",
    ecosystem: "go",
    role: "runtime",
    verdict: "replace-native",
    payoff: "medium",
    effort: "low",
    risk: "low",
    confidence: "high",
    reason: "Archived repo; 9 Wrapf/Cause call sites map directly to stdlib fmt.Errorf('%w') and errors.Is",
    exclusivePackages: 1,
    runtimeClosureDelta: -1,
  },
  {
    slug: "legacy-xml",
    packageName: "github.com/acme-thirdparty/legacy-xml",
    ecosystem: "go",
    role: "runtime",
    verdict: "swap",
    payoff: "medium",
    effort: "medium",
    risk: "medium",
    confidence: "medium",
    reason: "CGO libxml2 wrapper used only for 1 SAML metadata parser; pure-Go encoding/xml alternative drops CGO",
    exclusivePackages: 3,
    runtimeClosureDelta: -3,
  },
];

/**
 * Populates a realistic multi-repo fleet fixture inside `stateRoot` for local UI
 * previewing and TUI/dashboard/report iteration. Never touches user XDG state or GitHub.
 */
export function seedDemoState(
  stateRoot: string,
  options: { now?: Date } = {},
): DemoStateResult {
  const now = options.now ?? new Date();
  const histStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const histEnd = new Date(histStart.getTime() + 9 * 60 * 1000);
  const liveStart = new Date(now.getTime() - 32 * 60 * 1000);

  const fleetRepos = [
    "acme/web-app",
    "acme/cli-tool",
    "acme/data-sync",
    "acme/billing-rails",
    "acme/edge-proxy",
    "acme/legacy-worker",
  ];

  // ── 1. Historical finished audit-only fleet run ────────────────────────────
  const historicalRunId = "20261201-090000-demo01";
  const { runDir: historicalRunDir } = initRun({
    stateRoot,
    mode: "audit-only",
    repos: fleetRepos,
    owner: "acme",
    configSources: ["~/.config/prune-dependencies/config.json (demo)"],
    keepRuns: 20,
    runId: historicalRunId,
    now: histStart,
    skill: { id: "demo3a9f10c2", path: "skills/prune-dependencies", files: 34 },
    agents: {
      worker: {
        harness: "native",
        preflight: "native",
        host: { name: "claude-code", version: "2.1.335", model: "claude-opus-5-5", effort: "high" },
      },
      verifier: {
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        cliVersion: "codex-cli 0.173.0",
        preflight: "cached",
        probedAt: histStart.toISOString(),
        isolation: "guarded",
      },
    },
  });

  // Three audits ran in parallel (max_parallel_repos = 3), each step logged.
  const hAt = (sec: number) => new Date(histStart.getTime() + sec * 1000);
  replayAuditSteps(historicalRunDir, "acme/web-app", hAt(15), hAt(250), WEB_APP_SHORTLIST.length + 2);
  replayAuditSteps(historicalRunDir, "acme/cli-tool", hAt(20), hAt(200), CLI_TOOL_SHORTLIST.length + 1);
  replayAuditSteps(historicalRunDir, "acme/data-sync", hAt(26), hAt(310), DATA_SYNC_SHORTLIST.length + 2);
  upsertRepoState(
    historicalRunDir,
    "acme/web-app",
    {
      phase: "audited",
      defaultBranch: "main",
      directDepsCount: 48,
      candidatesCount: WEB_APP_SHORTLIST.length,
      shortlist: WEB_APP_SHORTLIST,
      osvUpgradeAlerts: 1,
      ledgerRecheckHits: 1,
      stacks: ["TypeScript (pnpm)"],
    },
    hAt(250),
  );
  upsertRepoState(
    historicalRunDir,
    "acme/cli-tool",
    {
      phase: "audited",
      defaultBranch: "main",
      directDepsCount: 19,
      candidatesCount: CLI_TOOL_SHORTLIST.length,
      shortlist: CLI_TOOL_SHORTLIST,
      osvUpgradeAlerts: 0,
      ledgerRecheckHits: 0,
      stacks: ["TypeScript (npm)"],
    },
    hAt(200),
  );
  upsertRepoState(
    historicalRunDir,
    "acme/data-sync",
    {
      phase: "audited",
      defaultBranch: "main",
      directDepsCount: 27,
      candidatesCount: DATA_SYNC_SHORTLIST.length,
      shortlist: DATA_SYNC_SHORTLIST,
      osvUpgradeAlerts: 1,
      ledgerRecheckHits: 0,
      stacks: ["Python (uv)"],
    },
    hAt(310),
  );
  finishRun(historicalRunDir, histEnd);

  // ── 2. Live audit-only fleet run, mid-Phase A ──────────────────────────────
  const auditStart = new Date(now.getTime() - 6 * 60 * 1000);
  const auditRunId = "20261205-125500-demo03";
  const ago = (sec: number) => new Date(now.getTime() - sec * 1000);
  const { runDir: auditRunDir } = initRun({
    stateRoot,
    mode: "audit-only",
    repos: fleetRepos,
    owner: "acme",
    configSources: ["~/.config/prune-dependencies/config.json (demo)"],
    keepRuns: 20,
    runId: auditRunId,
    now: auditStart,
    skill: { id: "demo3a9f10c2", path: "skills/prune-dependencies", files: 34 },
  });
  writeDiscoveryResult(auditRunDir, {
    runId: auditRunId,
    discoveredAt: ago(345).toISOString(),
    scope: { owner: "acme", repos: fleetRepos },
    repos: fleetRepos
      .filter((r) => r !== "acme/legacy-worker")
      .map((repo) => ({ repo, defaultBranch: "main", existingPrunePrs: [] })),
    skippedBusy: [{ repo: "acme/legacy-worker", reason: "Lease held by run 20261205-124000-other1 (pid 48210)" }],
    excludedRepos: [],
    warnings: [],
  });
  for (const repo of ["acme/billing-rails", "acme/edge-proxy"]) {
    upsertRepoState(auditRunDir, repo, { phase: "discovered", defaultBranch: "main" }, ago(345));
  }
  upsertRepoState(
    auditRunDir,
    "acme/legacy-worker",
    { phase: "repo-busy", busyReason: "Lease held by run 20261205-124000-other1 (pid 48210)" },
    ago(345),
  );
  replayAuditSteps(auditRunDir, "acme/web-app", ago(335), ago(110), WEB_APP_SHORTLIST.length + 1);
  upsertRepoState(
    auditRunDir,
    "acme/web-app",
    {
      phase: "audited",
      defaultBranch: "main",
      directDepsCount: 48,
      candidatesCount: WEB_APP_SHORTLIST.length,
      shortlist: WEB_APP_SHORTLIST,
      stacks: ["TypeScript (pnpm)"],
    },
    ago(110),
  );
  replayAuditSteps(auditRunDir, "acme/cli-tool", ago(325), ago(25), 4, { stopAt: "researching", researchDone: 2 });
  upsertRepoState(
    auditRunDir,
    "acme/cli-tool",
    { directDepsCount: 19, shortlist: CLI_TOOL_SHORTLIST.slice(0, 1), stacks: ["TypeScript (npm)"] },
    ago(140),
  );
  replayAuditSteps(auditRunDir, "acme/data-sync", ago(70), ago(-130), 3, { stopAt: "inventorying" });

  // ── 2. Active multi-repo draft-pr fleet run (default selected run) ─────────
  const activeRunId = "20261205-130000-demo02";
  const { runDir: activeRunDir } = initRun({
    stateRoot,
    mode: "draft-pr",
    repos: fleetRepos,
    owner: "acme",
    fromAuditRunId: historicalRunId,
    configSources: ["~/.config/prune-dependencies/config.json (demo)"],
    keepRuns: 20,
    runId: activeRunId,
    now: liveStart,
    skill: { id: "demo3a9f10c2", path: "skills/prune-dependencies", files: 34 },
    agents: {
      worker: {
        harness: "native",
        preflight: "native",
        host: { name: "claude-code", version: "2.1.335", model: "claude-opus-5-5", effort: "high" },
      },
      verifier: {
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        cliVersion: "codex-cli 0.173.0",
        preflight: "cached",
        probedAt: liveStart.toISOString(),
        isolation: "guarded",
      },
    },
  });

  writeDiscoveryResult(activeRunDir, {
    runId: activeRunId,
    discoveredAt: liveStart.toISOString(),
    scope: { owner: "acme", repos: fleetRepos },
    repos: [
      {
        repo: "acme/web-app",
        defaultBranch: "main",
        primaryLanguage: "TypeScript",
        existingPrunePrs: [
          {
            number: 390,
            url: "https://github.com/acme/web-app/pull/390",
            title: "chore(deps): remove unused left-pad helper",
            headRefName: "prune-deps/left-pad",
            state: "OPEN",
            isDraft: true,
          },
        ],
      },
      { repo: "acme/cli-tool", defaultBranch: "main", primaryLanguage: "TypeScript", existingPrunePrs: [] },
      { repo: "acme/data-sync", defaultBranch: "main", primaryLanguage: "Python", existingPrunePrs: [] },
      { repo: "acme/billing-rails", defaultBranch: "main", primaryLanguage: "Ruby", existingPrunePrs: [] },
      { repo: "acme/edge-proxy", defaultBranch: "main", primaryLanguage: "Go", existingPrunePrs: [] },
    ],
    skippedBusy: [
      { repo: "acme/legacy-worker", reason: "Lease held by run 20261205-124000-other1 (pid 48210)" },
    ],
    excludedRepos: ["acme/archived-sandbox"],
    warnings: [],
  });

  const t = (secAgo: number) => new Date(now.getTime() - secAgo * 1000);

  // Repo audit states with rich OSV handoffs, ledger re-checks, kept deps & guardrails.
  upsertRepoState(
    activeRunDir,
    "acme/web-app",
    {
      phase: "audited",
      defaultBranch: "main",
      auditHeadSha: "aa11bb22cc33dd44ee55ff6677889900aabbccdd",
      directDepsCount: 48,
      candidatesCount: WEB_APP_SHORTLIST.length,
      shortlist: WEB_APP_SHORTLIST,
      osvUpgradeAlerts: 1,
      osvUpgrades: [
        {
          packageName: "vite",
          version: "6.2.1",
          ecosystem: "npm",
          advisories: ["GHSA-demo-vite-fs-deny"],
          fixedVersion: "6.2.6",
          handoffTo: "Renovate / upgrade workflow",
          summary: "Dev-server fs.deny bypass; keep Vite and upgrade to >= 6.2.6.",
        },
      ],
      ledgerRecheckHits: 1,
      ledgerRechecks: [
        {
          packageName: "ms",
          ecosystem: "npm",
          verdict: "inline",
          sourceVersion: "2.1.2",
          decidedAt: "2026-08-14",
          advisories: ["GHSA-demo-ms-redos"],
          ledgerPath: "docs/dependency-decisions/npm--ms.md",
          note: "Inlined duration parser in src/lib/duration.ts derives from ms@2.1.2; verify input length cap against ReDoS advisory.",
        },
      ],
      previouslyDecided: [
        {
          packageName: "date-fns",
          ecosystem: "npm",
          verdict: "keep",
          decidedAt: "2026-09-01",
          revisitTriggered: false,
          note: "Revisit when Temporal lands in Node LTS.",
        },
      ],
      keptDeps: [
        { packageName: "zod", ecosystem: "npm", verdict: "keep", reason: "Used across 38 API handlers and form schemas." },
        { packageName: "jsonwebtoken", ecosystem: "npm", verdict: "keep-core", reason: "Never home-roll auth/token verification." },
      ],
      suggestedGuardrails: [
        "Add `knip --no-exit-code` report to weekly CI to catch unused exports and deps early.",
        "Enable `ignore-scripts=true` in `.npmrc` and document explicit exceptions.",
      ],
      stacks: ["TypeScript (pnpm)"],
    },
    t(1820),
  );
  writeFileSync(
    join(repoDirPath(activeRunDir, "acme/web-app"), "inventory.md"),
    "# Inventory: acme/web-app\n\n- 24 runtime dependencies, 24 dev dependencies.\n- Lockfile: `pnpm-lock.yaml` (342 total packages).\n- Top quick wins: `node-fetch` (-6 transitive), `fast-glob` (-14 transitive).\n",
    "utf8",
  );

  upsertRepoState(
    activeRunDir,
    "acme/cli-tool",
    {
      phase: "audited",
      defaultBranch: "main",
      auditHeadSha: "bb22cc33dd44ee55ff6677889900aabbccddeeff",
      directDepsCount: 19,
      candidatesCount: CLI_TOOL_SHORTLIST.length,
      shortlist: CLI_TOOL_SHORTLIST,
      osvUpgradeAlerts: 0,
      ledgerRecheckHits: 0,
      keptDeps: [
        { packageName: "commander", ecosystem: "npm", verdict: "keep", reason: "Defines 14 subcommands and shell completion." },
      ],
      suggestedGuardrails: [
        "Add a note in AGENTS.md preferring Node 22+ stdlib APIs (`fetch`, `util.styleText`, `structuredClone`).",
      ],
      stacks: ["TypeScript (npm)"],
    },
    t(1790),
  );

  upsertRepoState(
    activeRunDir,
    "acme/data-sync",
    {
      phase: "audited",
      defaultBranch: "main",
      auditHeadSha: "cc33dd44ee55ff6677889900aabbccddeeff0011",
      directDepsCount: 27,
      candidatesCount: DATA_SYNC_SHORTLIST.length,
      shortlist: DATA_SYNC_SHORTLIST,
      osvUpgradeAlerts: 1,
      osvUpgrades: [
        {
          packageName: "cryptography",
          version: "43.0.1",
          ecosystem: "pypi",
          advisories: ["GHSA-demo-pyca-x509"],
          fixedVersion: "44.0.1",
          handoffTo: "Renovate / upgrade workflow",
          summary: "Never-home-roll crypto library; upgrade via Renovate.",
        },
      ],
      ledgerRecheckHits: 0,
      keptDeps: [
        { packageName: "cryptography", ecosystem: "pypi", verdict: "keep-core", reason: "Never home-roll cryptography/TLS." },
        { packageName: "httpx", ecosystem: "pypi", verdict: "keep", reason: "Primary async HTTP client across 19 sync jobs." },
      ],
      suggestedGuardrails: ["Run `deptry .` in CI to catch unused or misgrouped Python dependencies."],
      stacks: ["Python (uv)"],
    },
    t(1740),
  );

  upsertRepoState(
    activeRunDir,
    "acme/billing-rails",
    {
      phase: "audited",
      defaultBranch: "main",
      auditHeadSha: "dd44ee55ff6677889900aabbccddeeff00112233",
      directDepsCount: 41,
      candidatesCount: BILLING_RAILS_SHORTLIST.length,
      shortlist: BILLING_RAILS_SHORTLIST,
      osvUpgradeAlerts: 1,
      osvUpgrades: [
        {
          packageName: "actionpack",
          version: "7.2.1",
          ecosystem: "rubygems",
          advisories: ["CVE-2026-DEMO-RAILS"],
          fixedVersion: "7.2.2.1",
          handoffTo: "Renovate / Bundler security update",
          summary: "Framework core security patch; upgrade outside prune-dependencies.",
        },
      ],
      ledgerRecheckHits: 1,
      ledgerRechecks: [
        {
          packageName: "money-format",
          ecosystem: "rubygems",
          verdict: "vendor",
          sourceVersion: "1.4.0",
          decidedAt: "2026-07-10",
          ledgerPath: "docs/dependency-decisions/rubygems--money-format.md",
          note: "Vendored formatter checked against OSV: 0 new advisories, revisit trigger (Rails 8.1 upgrade) not yet met.",
        },
      ],
      keptDeps: [
        { packageName: "pg", ecosystem: "rubygems", verdict: "keep-core", reason: "Never home-roll DB driver." },
        { packageName: "stripe", ecosystem: "rubygems", verdict: "keep", reason: "Core billing integration." },
      ],
      stacks: ["Ruby on Rails (Bundler)"],
    },
    t(1680),
  );

  upsertRepoState(
    activeRunDir,
    "acme/edge-proxy",
    {
      phase: "audited",
      defaultBranch: "main",
      auditHeadSha: "ee55ff6677889900aabbccddeeff001122334455",
      directDepsCount: 16,
      candidatesCount: EDGE_PROXY_SHORTLIST.length,
      shortlist: EDGE_PROXY_SHORTLIST,
      osvUpgradeAlerts: 1,
      osvUpgrades: [
        {
          packageName: "golang.org/x/net",
          version: "0.31.0",
          ecosystem: "go",
          advisories: ["GO-2026-DEMO-HTTP2"],
          fixedVersion: "0.36.0",
          handoffTo: "Renovate / go get upgrade",
          summary: "HTTP/2 header parsing DoS fix; upgrade via Renovate.",
        },
      ],
      ledgerRecheckHits: 0,
      keptDeps: [
        { packageName: "golang.org/x/crypto", ecosystem: "go", verdict: "keep-core", reason: "Never home-roll crypto/TLS." },
      ],
      suggestedGuardrails: ["Check `go mod tidy` diff in CI to prevent stale `go.mod` entries."],
      stacks: ["Go (go.mod)"],
    },
    t(1620),
  );

  upsertRepoState(
    activeRunDir,
    "acme/legacy-worker",
    {
      phase: "repo-busy",
      busyReason: "Lease held by run 20261205-124000-other1 (pid 48210)",
    },
    t(1880),
  );

  // ── Phase B Candidates ─────────────────────────────────────────────────────

  // 1. acme/web-app / node-fetch — draft-pr-opened, 2 verifier rounds (REQUEST_CHANGES -> APPROVE with warning)
  const shaNodeFetch = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  const shaNodeFetchR1 = "111122223333444455556666777788889999aaaa";
  replayCandidatePhases(activeRunDir, "acme/web-app", "node-fetch", t, [
    ["shortlisted", 1800, "Shortlisted: replace-native (high payoff, -6 transitive pkgs)"],
    ["preparing", 1500, "Created worktree on branch prune-deps/node-fetch"],
    ["working", 1470, "Commit 1: added 12 characterization tests against node-fetch@3.3.2"],
    ["working", 1290, "Commit 2: replaced node-fetch with native global fetch + AbortSignal.timeout"],
    ["scoped", 1235, "Diff scope clean: 5 files changed, 71 insertions(+), 40 deletions(-)"],
    ["verifying", 1220, "Round 1 Blind Verifier (codex/gpt-6.2-sol · guarded)"],
    ["working", 1040, "Fixing Round 1 finding: preserve FetchTimeoutError code on AbortError"],
    ["scoped", 912, "Diff scope clean: 5 files changed, 78 insertions(+), 42 deletions(-)"],
    ["verifying", 900, "Round 2 Blind Verifier (codex/gpt-6.2-sol · guarded)"],
    ["verified", 780, "Round 2 APPROVE with 1 non-blocking warning"],
  ]);
  const nfVerifier: VerifierRecord = {
    verdict: "APPROVE",
    headSha: shaNodeFetch,
    summary: "Characterization tests untouched from Commit 1; clean reinstall & timeout parity verified.",
    findings: [
      {
        file: "src/http/client.ts",
        line: 42,
        severity: "warning",
        message: "AbortSignal.timeout creates a DOMException('TimeoutError'); downstream callers checking `err.name === 'AbortError'` still work via the adapter, but consider documenting the native error cause.",
      },
      {
        file: "docs/dependency-decisions/npm--node-fetch.md",
        severity: "note",
        message: "Ledger entry omits `pr:` field as required and records Node 22 floor.",
      },
    ],
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    isolation: "guarded",
    round: 2,
    rounds: [
      {
        round: 1,
        verdict: "REQUEST_CHANGES",
        headSha: shaNodeFetchR1,
        summary: "Timeout rejection error shape diverged from node-fetch FetchError.",
        findings: [
          {
            file: "src/http/client.ts",
            line: 38,
            severity: "blocking",
            message: "Timeout threw raw DOMException instead of setting `err.code = 'ETIMEDOUT'` expected by retry middleware.",
          },
        ],
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        isolation: "guarded",
        recordedAt: t(1100).toISOString(),
      },
      {
        round: 2,
        verdict: "APPROVE",
        headSha: shaNodeFetch,
        summary: "Characterization tests untouched from Commit 1; clean reinstall & timeout parity verified.",
        findings: [
          {
            file: "src/http/client.ts",
            line: 42,
            severity: "warning",
            message: "AbortSignal.timeout creates a DOMException('TimeoutError'); downstream callers checking `err.name === 'AbortError'` still work via the adapter, but consider documenting the native error cause.",
          },
        ],
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        isolation: "guarded",
        recordedAt: t(780).toISOString(),
      },
    ],
    verifierFile: verifierMdPath(activeRunDir, "acme/web-app", "node-fetch"),
    recordedAt: t(780).toISOString(),
  };
  writeVerifierRecord(activeRunDir, "acme/web-app", "node-fetch", nfVerifier);
  upsertCandidateState(
    activeRunDir,
    "acme/web-app",
    "node-fetch",
    {
      packageName: "node-fetch",
      ecosystem: "npm",
      verdict: "replace-native",
      proofPath: "characterization",
      phase: "draft-pr-opened",
      branchName: "prune-deps/node-fetch",
      baseSha: "aa11bb22cc33dd44ee55ff6677889900aabbccdd",
      headSha: shaNodeFetch,
      prUrl: "https://github.com/acme/web-app/pull/412",
      prNumber: 412,
      metricDelta: "-1 direct, -6 transitive pkgs, -184 kB install",
      proofPaths: ["proof/web-fetch-smoke.svg", "proof/pixel.png", "proof/clean-reinstall.txt"],
      reason: "Replaced node-fetch with Node 22 native fetch + AbortSignal.timeout",
      message: "Draft PR #412 opened at verified SHA",
      harness: "native",
      model: "claude-opus-5-5",
      effort: "high",
      reviewFixRounds: 1,
      diffScope: {
        baseSha: "aa11bb22cc33dd44ee55ff6677889900aabbccdd",
        headSha: shaNodeFetch,
        commits: [
          "1010101 test(http): characterize node-fetch timeout and status handling",
          "2020202 refactor(deps): replace node-fetch with native global fetch",
          "a1b2c3d docs(deps): record node-fetch replace-native decision",
        ],
        changedFiles: [
          "package.json",
          "pnpm-lock.yaml",
          "src/http/client.ts",
          "test/http-client.characterization.test.ts",
          "docs/dependency-decisions/npm--node-fetch.md",
        ],
        forbiddenTouches: [],
        lifecycleScriptAdditions: [],
        ledgerOnly: false,
        statsSummary: "5 files changed, 78 insertions(+), 42 deletions(-)",
        recordedAt: t(910).toISOString(),
      },
      usage: {
        worker: {
          spawns: 1,
          measured: 1,
          harnesses: ["claude"],
          stats: {
            source: "claude",
            sessions: 1,
            assistantMessages: 19,
            toolCalls: 42,
            tokens: { input: 24000, output: 7200, cacheRead: 165000, cacheWrite: 18000, reasoning: 0, total: 214200 },
            models: ["claude-opus-5-5"],
            costUsd: 0.41,
            durationMs: 280000,
          },
        },
        verifier: {
          spawns: 2,
          measured: 2,
          harnesses: ["codex"],
          stats: {
            source: "codex",
            sessions: 2,
            assistantMessages: 11,
            toolCalls: 26,
            tokens: { input: 18500, output: 4900, cacheRead: 98000, cacheWrite: 0, reasoning: 3100, total: 121400 },
            models: ["gpt-6.2-sol"],
            durationMs: 145000,
          },
        },
      },
    },
    t(740),
  );
  const nfDir = candidateDirPath(activeRunDir, "acme/web-app", "node-fetch");
  const nfProofDir = candidateProofDir(activeRunDir, "acme/web-app", "node-fetch");
  mkdirSync(nfProofDir, { recursive: true });
  writeFileSync(
    join(nfProofDir, "used-surface.md"),
    "# Used Surface: `node-fetch` in `acme/web-app`\n\n- `src/http/client.ts`: `fetch(url, { method, headers, body, signal })`, `Response.ok`, `Response.json()`, `Response.text()`\n- `src/webhooks/dispatch.ts`: `fetch` POST with JSON body and 5s timeout\n- Implicit usage check: 0 config/plugin/bin references.\n",
    "utf8",
  );
  writeFileSync(
    join(nfDir, "verifier.md"),
    `VERDICT: APPROVE\nHEAD_SHA: ${shaNodeFetch}\nSUMMARY: Characterization tests untouched from Commit 1; clean reinstall & timeout parity verified.\n\n- [warning] src/http/client.ts:42 — AbortSignal.timeout creates a DOMException('TimeoutError'); downstream callers checking err.name still work via adapter.\n- [note] docs/dependency-decisions/npm--node-fetch.md — Ledger entry omits pr: field as required.\n`,
    "utf8",
  );
  writeFileSync(
    join(nfDir, "worker.log"),
    "[12:35:10Z] Prepared worktree prune-deps/node-fetch\n[12:36:40Z] Commit 1 characterization tests: 12/12 passed against node-fetch@3.3.2\n[12:38:20Z] Commit 2 replaced node-fetch with native global fetch\n[12:41:15Z] Round 1 fix: mapped TimeoutError to ETIMEDOUT wrapper\n[12:44:02Z] Clean reinstall (ignore-scripts=true): 196/196 tests passed\n",
    "utf8",
  );
  writeFileSync(
    join(nfDir, "verifier.log"),
    `[12:40:10Z] Round 1: checked out Commit 1 in detached verify worktree, 12/12 passed\n[12:41:00Z] Round 1 VERDICT: REQUEST_CHANGES (timeout error code mismatch)\n[12:46:12Z] Round 2: verified Commit 1 tests untouched, re-ran clean install & full suite\n[12:47:00Z] Round 2 VERDICT: APPROVE at ${shaNodeFetch}\n`,
    "utf8",
  );
  writeFileSync(
    join(nfProofDir, "web-fetch-smoke.svg"),
    demoBrowserProofSvg(
      "acme/web-app · node-fetch → native fetch",
      "/api/health",
      "12/12 characterization tests + 184 unit tests passed after clean reinstall",
    ),
    "utf8",
  );
  writeFileSync(join(nfProofDir, "pixel.png"), Buffer.from(SAMPLE_PNG_BASE64, "base64"));
  writeFileSync(
    join(nfProofDir, "clean-reinstall.txt"),
    "$ rm -rf node_modules && pnpm install --frozen-lockfile --ignore-scripts\nLockfile is up to date, resolution step is skipped\nPackages: -6\n$ pnpm test\nTest Files  18 passed (18)\n     Tests  196 passed (196)\n",
    "utf8",
  );

  // 2. acme/cli-tool / chalk — draft-pr-opened, PTY capture SVG proof
  const shaChalk = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3";
  replayCandidatePhases(activeRunDir, "acme/cli-tool", "chalk", t, [
    ["shortlisted", 1780, "Shortlisted: replace-native (util.styleText)"],
    ["preparing", 1360, "Created worktree on branch prune-deps/chalk"],
    ["working", 1320, "Characterized ANSI output in PTY & replaced chalk with node:util styleText"],
    ["scoped", 1132, "Diff scope clean: 6 files changed"],
    ["verifying", 1120, "Round 1 Blind Verifier (codex/gpt-6.2-sol · guarded)"],
    ["verified", 1020, "Round 1 APPROVE"],
  ]);
  writeVerifierRecord(activeRunDir, "acme/cli-tool", "chalk", {
    verdict: "APPROVE",
    headSha: shaChalk,
    summary: "PTY color output matches byte-for-byte with NO_COLOR and FORCE_COLOR.",
    findings: [],
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    isolation: "guarded",
    round: 1,
    rounds: [
      {
        round: 1,
        verdict: "APPROVE",
        headSha: shaChalk,
        summary: "PTY color output matches byte-for-byte with NO_COLOR and FORCE_COLOR.",
        findings: [],
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        isolation: "guarded",
        recordedAt: t(1020).toISOString(),
      },
    ],
    verifierFile: verifierMdPath(activeRunDir, "acme/cli-tool", "chalk"),
    recordedAt: t(1020).toISOString(),
  });
  upsertCandidateState(
    activeRunDir,
    "acme/cli-tool",
    "chalk",
    {
      packageName: "chalk",
      ecosystem: "npm",
      verdict: "replace-native",
      proofPath: "characterization",
      phase: "draft-pr-opened",
      branchName: "prune-deps/chalk",
      baseSha: "bb22cc33dd44ee55ff6677889900aabbccddeeff",
      headSha: shaChalk,
      prUrl: "https://github.com/acme/cli-tool/pull/89",
      prNumber: 89,
      metricDelta: "-1 direct runtime pkg, published runtime deps 4 -> 3",
      proofPaths: ["proof/pty-capture.svg", "proof/clean-reinstall.txt"],
      reason: "Replaced chalk with Node 22.18 native util.styleText",
      message: "Draft PR #89 opened at verified SHA",
      harness: "native",
      model: "claude-opus-5-5",
      effort: "high",
      diffScope: {
        baseSha: "bb22cc33dd44ee55ff6677889900aabbccddeeff",
        headSha: shaChalk,
        commits: [
          "3030303 test(ui): capture ANSI formatting under TTY and NO_COLOR",
          "4040404 refactor(deps): replace chalk with node:util styleText",
          "b2c3d4e docs(deps): record chalk replace-native decision",
        ],
        changedFiles: [
          "package.json",
          "package-lock.json",
          "src/format.ts",
          "test/format.characterization.test.ts",
          "docs/dependency-decisions/npm--chalk.md",
        ],
        forbiddenTouches: [],
        lifecycleScriptAdditions: [],
        ledgerOnly: false,
        statsSummary: "5 files changed, 44 insertions(+), 29 deletions(-)",
        recordedAt: t(1130).toISOString(),
      },
      usage: {
        verifier: {
          spawns: 1,
          measured: 1,
          harnesses: ["codex"],
          stats: {
            source: "codex",
            sessions: 1,
            assistantMessages: 6,
            toolCalls: 14,
            tokens: { input: 9200, output: 2400, cacheRead: 42000, cacheWrite: 0, reasoning: 1200, total: 53600 },
            models: ["gpt-6.2-sol"],
            durationMs: 72000,
          },
        },
      },
    },
    t(980),
  );
  const chalkDir = candidateDirPath(activeRunDir, "acme/cli-tool", "chalk");
  const chalkProofDir = candidateProofDir(activeRunDir, "acme/cli-tool", "chalk");
  mkdirSync(chalkProofDir, { recursive: true });
  writeFileSync(
    join(chalkProofDir, "used-surface.md"),
    "# Used Surface: `chalk` in `acme/cli-tool`\n\n- `src/format.ts`: `chalk.bold`, `chalk.green`, `chalk.red`, `chalk.dim` (7 call sites).\n",
    "utf8",
  );
  writeFileSync(
    join(chalkDir, "verifier.md"),
    `VERDICT: APPROVE\nHEAD_SHA: ${shaChalk}\nSUMMARY: PTY color output matches byte-for-byte with NO_COLOR and FORCE_COLOR.\n`,
    "utf8",
  );
  writeFileSync(
    join(chalkProofDir, "pty-capture.svg"),
    demoPtyCaptureSvg("PTY Capture · acme/cli-tool (util.styleText)", "FORCE_COLOR=1 node dist/cli.js status", [
      "acme-cli v3.4.0 · status",
      "✓ 3 checks passed (ANSI SGR codes identical to chalk@5.3.0)",
      "✓ NO_COLOR=1 strips all escape sequences cleanly",
      "✓ Published runtime dependency closure: 4 -> 3 packages",
    ]),
    "utf8",
  );
  writeFileSync(
    join(chalkProofDir, "clean-reinstall.txt"),
    "$ rm -rf node_modules && npm ci --ignore-scripts && npm test\nremoved 1 package in 1.2s\n42 tests passed (0 failed)\n",
    "utf8",
  );

  // 3. acme/data-sync / requests — dry-run-verified (removal proof path)
  const shaRequests = "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
  replayCandidatePhases(activeRunDir, "acme/data-sync", "requests", t, [
    ["shortlisted", 1730, "Shortlisted: remove (0 imports, -4 transitive wheels)"],
    ["preparing", 1200, "Created worktree on branch prune-deps/requests"],
    ["working", 1140, "Removed unused requests from pyproject.toml and regenerated uv.lock"],
    ["scoped", 992, "Diff scope clean: 3 files changed"],
    ["verifying", 980, "Round 1 Blind Verifier (codex/gpt-6.2-sol · guarded)"],
    ["verified", 880, "Round 1 APPROVE"],
  ]);
  writeVerifierRecord(activeRunDir, "acme/data-sync", "requests", {
    verdict: "APPROVE",
    headSha: shaRequests,
    summary: "Zero direct or implicit references; clean uv sync & pytest passed.",
    findings: [],
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    isolation: "guarded",
    round: 1,
    rounds: [
      {
        round: 1,
        verdict: "APPROVE",
        headSha: shaRequests,
        summary: "Zero direct or implicit references; clean uv sync & pytest passed.",
        findings: [],
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        isolation: "guarded",
        recordedAt: t(880).toISOString(),
      },
    ],
    verifierFile: verifierMdPath(activeRunDir, "acme/data-sync", "requests"),
    recordedAt: t(880).toISOString(),
  });
  upsertCandidateState(
    activeRunDir,
    "acme/data-sync",
    "requests",
    {
      packageName: "requests",
      ecosystem: "pypi",
      verdict: "remove",
      proofPath: "removal",
      phase: "dry-run-verified",
      branchName: "prune-deps/requests",
      baseSha: "cc33dd44ee55ff6677889900aabbccddeeff0011",
      headSha: shaRequests,
      metricDelta: "-1 direct, -4 transitive wheels (urllib3, charset-normalizer, idna, certifi)",
      proofPaths: ["proof/clean-reinstall.txt"],
      reason: "Unused after httpx migration; verified in dry-run (not pushed)",
      message: "Dry-run verified locally (branch kept local)",
      harness: "native",
      model: "claude-opus-5-5",
      diffScope: {
        baseSha: "cc33dd44ee55ff6677889900aabbccddeeff0011",
        headSha: shaRequests,
        commits: [
          "5050505 chore(deps): remove unused requests dependency",
          "c3d4e5f docs(deps): record requests removal decision",
        ],
        changedFiles: ["pyproject.toml", "uv.lock", "docs/dependency-decisions/pypi--requests.md"],
        forbiddenTouches: [],
        lifecycleScriptAdditions: [],
        ledgerOnly: false,
        statsSummary: "3 files changed, 18 insertions(+), 96 deletions(-)",
        recordedAt: t(990).toISOString(),
      },
    },
    t(860),
  );
  const reqDir = candidateDirPath(activeRunDir, "acme/data-sync", "requests");
  const reqProofDir = candidateProofDir(activeRunDir, "acme/data-sync", "requests");
  mkdirSync(reqProofDir, { recursive: true });
  writeFileSync(
    join(reqDir, "verifier.md"),
    `VERDICT: APPROVE\nHEAD_SHA: ${shaRequests}\nSUMMARY: Zero direct or implicit references; clean uv sync & pytest passed.\n`,
    "utf8",
  );
  writeFileSync(
    join(reqProofDir, "clean-reinstall.txt"),
    "$ uv sync --frozen --no-dev && uv run pytest\nUninstalled 5 packages in 42ms\n74 passed in 2.18s\n",
    "utf8",
  );

  // 4. acme/web-app / lodash — not-pursued (verifier REJECT)
  const shaLodash = "d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5";
  replayCandidatePhases(activeRunDir, "acme/web-app", "lodash", t, [
    ["shortlisted", 1800, "Shortlisted: inline (chunk, uniqBy, mergeWith)"],
    ["preparing", 720, "Created worktree on branch prune-deps/lodash"],
    ["working", 680, "Attempted inlining chunk, uniqBy, and mergeWith"],
    ["scoped", 492, "Diff scope clean: 7 files changed"],
    ["verifying", 480, "Round 1 Blind Verifier (codex/gpt-6.2-sol · guarded)"],
  ]);
  writeVerifierRecord(activeRunDir, "acme/web-app", "lodash", {
    verdict: "REJECT",
    headSha: shaLodash,
    summary: "Inlined mergeWith diverges on circular references and prototype-pollution guards.",
    findings: [
      {
        file: "src/lib/collections.ts",
        line: 58,
        severity: "blocking",
        message: "Recursive mergeWith does not guard `__proto__` / `constructor` keys and stack-overflows on cyclic config objects tested in Commit 1.",
      },
    ],
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    isolation: "guarded",
    round: 1,
    rounds: [
      {
        round: 1,
        verdict: "REJECT",
        headSha: shaLodash,
        summary: "Inlined mergeWith diverges on circular references and prototype-pollution guards.",
        findings: [
          {
            file: "src/lib/collections.ts",
            line: 58,
            severity: "blocking",
            message: "Recursive mergeWith does not guard `__proto__` / `constructor` keys and stack-overflows on cyclic config objects tested in Commit 1.",
          },
        ],
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        isolation: "guarded",
        recordedAt: t(400).toISOString(),
      },
    ],
    verifierFile: verifierMdPath(activeRunDir, "acme/web-app", "lodash"),
    recordedAt: t(400).toISOString(),
  });
  upsertCandidateState(
    activeRunDir,
    "acme/web-app",
    "lodash",
    {
      packageName: "lodash",
      ecosystem: "npm",
      verdict: "inline",
      proofPath: "characterization",
      phase: "not-pursued",
      branchName: "prune-deps/lodash",
      headSha: shaLodash,
      reason: "Verifier rejected: mergeWith edge cases (cycles + prototype guards) exceed safe inline scope; keep or swap to es-toolkit later.",
      message: "Not pursued after Blind Verifier REJECT",
      harness: "native",
      model: "claude-opus-5-5",
    },
    t(380),
  );
  const lodashDir = candidateDirPath(activeRunDir, "acme/web-app", "lodash");
  writeFileSync(
    join(lodashDir, "verifier.md"),
    `VERDICT: REJECT\nHEAD_SHA: ${shaLodash}\nSUMMARY: Inlined mergeWith diverges on circular references and prototype-pollution guards.\n\n- [blocking] src/lib/collections.ts:58 — Recursive mergeWith does not guard __proto__ / constructor keys.\n`,
    "utf8",
  );

  // 5. acme/data-sync / pyyaml-helper — unverified (differential proof path, no fresh verifier)
  const shaPyYaml = "e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6";
  replayCandidatePhases(activeRunDir, "acme/data-sync", "pyyaml-helper", t, [
    ["shortlisted", 1730, "Shortlisted: inline (12-line key normalizer)"],
    ["preparing", 520, "Created worktree on branch prune-deps/pyyaml-helper"],
    ["working", 490, "Ran differential harness across 200 YAML fixtures (100% parity)"],
  ]);
  upsertCandidateState(
    activeRunDir,
    "acme/data-sync",
    "pyyaml-helper",
    {
      packageName: "pyyaml-helper",
      ecosystem: "pypi",
      verdict: "inline",
      proofPath: "differential",
      phase: "unverified",
      branchName: "prune-deps/pyyaml-helper",
      headSha: shaPyYaml,
      metricDelta: "-1 direct pkg (local branch only, unverified)",
      proofPaths: ["proof/differential-harness.txt"],
      reason: "No fresh-context verifier available after codex rate limit; branch kept local (never pushed).",
      message: "Unverified — local branch only",
      harness: "native",
    },
    t(300),
  );
  const pyYamlProofDir = candidateProofDir(activeRunDir, "acme/data-sync", "pyyaml-helper");
  mkdirSync(pyYamlProofDir, { recursive: true });
  writeFileSync(
    join(pyYamlProofDir, "differential-harness.txt"),
    "$ python3 differential_check.py --fixtures 200\nChecked 200 YAML fixtures: 200 identical, 0 mismatches.\nNote: confidence lowered one level per differential proof policy.\n",
    "utf8",
  );

  // 6. acme/edge-proxy / legacy-xml — failed (CGO clean reinstall failure)
  replayCandidatePhases(activeRunDir, "acme/edge-proxy", "legacy-xml", t, [
    ["shortlisted", 1620, "Shortlisted: swap (drop CGO libxml2 wrapper)"],
    ["preparing", 450, "Created worktree on branch prune-deps/legacy-xml"],
    ["working", 420, "Swapped SAML parser to encoding/xml; running go test ./..."],
  ]);
  upsertCandidateState(
    activeRunDir,
    "acme/edge-proxy",
    "legacy-xml",
    {
      packageName: "github.com/acme-thirdparty/legacy-xml",
      ecosystem: "go",
      verdict: "swap",
      proofPath: "differential",
      phase: "failed",
      branchName: "prune-deps/legacy-xml",
      reason: "Canonical XML c14n whitespace signature test failed under stdlib encoding/xml",
      message: "Failed: SAML c14n signature verification mismatch",
      harness: "native",
    },
    t(220),
  );
  const xmlDir = candidateDirPath(activeRunDir, "acme/edge-proxy", "legacy-xml");
  writeFileSync(
    join(xmlDir, "worker.log"),
    "[12:53:10Z] Replaced legacy-xml with stdlib encoding/xml\n[12:55:20Z] FAIL TestSamlMetadataCanonicalization (expected sha256=9f8e..., got sha256=41a2...)\n[12:56:10Z] Marking failed — c14n namespace ordering requires full XML canonicalizer.\n",
    "utf8",
  );

  // 7. acme/billing-rails / rails-unused-frameworks — ACTIVE working (ticks in demo simulation!)
  replayCandidatePhases(activeRunDir, "acme/billing-rails", "rails-unused-frameworks", t, [
    ["shortlisted", 1680, "Shortlisted: trim unused Rails frameworks"],
    ["preparing", 200, "Created worktree on branch prune-deps/rails-unused-frameworks"],
    ["working", 150, "Replacing `require 'rails/all'` with explicit railties; running bundle exec rspec"],
  ]);
  upsertCandidateState(
    activeRunDir,
    "acme/billing-rails",
    "rails-unused-frameworks",
    {
      packageName: "rails",
      ecosystem: "rubygems",
      verdict: "trim",
      proofPath: "removal",
      phase: "working",
      branchName: "prune-deps/rails-unused-frameworks",
      baseSha: "dd44ee55ff6677889900aabbccddeeff00112233",
      message: "Booting Rails production env and running RSpec after trimming ActionMailbox/ActionText/ActionCable",
      harness: "native",
      model: "claude-opus-5-5",
    },
    t(40),
  );
  const railsDir = candidateDirPath(activeRunDir, "acme/billing-rails", "rails-unused-frameworks");
  writeFileSync(
    join(railsDir, "used-surface.md"),
    "# Used Surface: Rails Railties in `acme/billing-rails`\n\n- Used: `active_record`, `action_controller`, `action_mailer`, `active_job`, `active_storage`\n- Unused (0 refs in `app/`, `config/`, `db/`, `spec/`): `action_mailbox`, `action_text`, `action_cable`\n",
    "utf8",
  );
  writeFileSync(
    join(railsDir, "worker.log"),
    "[12:57:30Z] Updated config/application.rb to require explicit railties\n[12:58:12Z] Verified `bin/rails runner 'puts Rails.version'` boots cleanly\n[12:58:40Z] Running `bundle exec rspec` (412 examples)...\n",
    "utf8",
  );

  // 8. acme/edge-proxy / github.com-pkg-errors — ACTIVE verifying
  const shaPkgErrors = "f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1";
  replayCandidatePhases(activeRunDir, "acme/edge-proxy", "github.com-pkg-errors", t, [
    ["shortlisted", 1620, "Shortlisted: replace-native (fmt.Errorf / errors.Is)"],
    ["preparing", 260, "Created worktree on branch prune-deps/github.com-pkg-errors"],
    ["working", 210, "Replaced 9 Wrapf/Cause sites and ran go mod tidy + go test ./..."],
    ["scoped", 92, "Diff scope clean: 11 files changed"],
    ["verifying", 80, "Round 1 Blind Verifier running in detached verify worktree (codex/gpt-6.2-sol)"],
  ]);
  upsertCandidateState(
    activeRunDir,
    "acme/edge-proxy",
    "github.com-pkg-errors",
    {
      packageName: "github.com/pkg/errors",
      ecosystem: "go",
      verdict: "replace-native",
      proofPath: "characterization",
      phase: "verifying",
      branchName: "prune-deps/github.com-pkg-errors",
      baseSha: "ee55ff6677889900aabbccddeeff001122334455",
      headSha: shaPkgErrors,
      message: "Blind Verifier checking Commit 1 characterization tests and go.sum diff",
      harness: "native",
      model: "claude-opus-5-5",
      diffScope: {
        baseSha: "ee55ff6677889900aabbccddeeff001122334455",
        headSha: shaPkgErrors,
        commits: [
          "6060606 test(proxy): characterize error wrapping and Cause unwrapping",
          "7070707 refactor(deps): replace github.com/pkg/errors with stdlib fmt/errors",
          "f6a1b2c docs(deps): record pkg/errors replace-native decision",
        ],
        changedFiles: [
          "go.mod",
          "go.sum",
          "internal/proxy/router.go",
          "internal/proxy/router_test.go",
          "docs/dependency-decisions/go--github.com-pkg-errors.md",
        ],
        forbiddenTouches: [],
        lifecycleScriptAdditions: [],
        ledgerOnly: false,
        statsSummary: "5 files changed, 52 insertions(+), 39 deletions(-)",
        recordedAt: t(90).toISOString(),
      },
    },
    t(30),
  );
  const goDir = candidateDirPath(activeRunDir, "acme/edge-proxy", "github.com-pkg-errors");
  writeFileSync(
    join(goDir, "worker.log"),
    "[12:56:15Z] Added 9 error-unwrapping characterization tests\n[12:57:05Z] Replaced pkg/errors with fmt.Errorf('%w') and errors.Is\n[12:57:40Z] go mod tidy && go test -race ./... -> ok (0.94s)\n",
    "utf8",
  );

  // Leftover process record (1 stopped dev server) + run-level usage attribution.
  setRunLeftovers(activeRunDir, {
    checkedAt: t(60).toISOString(),
    stopped: [
      {
        pid: 41920,
        args: "pnpm vite --port 4173",
        cwd: "/tmp/prune-worktrees/acme__web-app--node-fetch",
      },
    ],
    survived: [],
  });

  setRunUsage(activeRunDir, {
    computedAt: t(15).toISOString(),
    host: {
      name: "claude-code",
      stats: {
        source: "claude",
        sessions: 1,
        subagents: 5,
        assistantMessages: 64,
        toolCalls: 148,
        tokens: {
          input: 82000,
          output: 24500,
          cacheRead: 610000,
          cacheWrite: 54000,
          reasoning: 0,
          total: 770500,
        },
        models: ["claude-opus-5-5"],
        costUsd: 1.42,
        durationMs: 1850000,
      },
    },
    spawns: {
      verifier: {
        spawns: 5,
        measured: 5,
        harnesses: ["codex"],
        stats: {
          source: "codex",
          sessions: 5,
          assistantMessages: 28,
          toolCalls: 64,
          tokens: {
            input: 44000,
            output: 11200,
            cacheRead: 215000,
            cacheWrite: 0,
            reasoning: 6800,
            total: 270200,
          },
          models: ["gpt-6.2-sol"],
          durationMs: 360000,
        },
      },
    },
  });

  return { activeRunId, activeRunDir, historicalRunId, historicalRunDir, auditRunId, auditRunDir };
}

/**
 * Periodically advances the active demo candidates so SSE live updates and
 * TUI redraws can be observed in `--demo` mode.
 */
export function startDemoSimulation(
  runDir: string,
  intervalMs = 3500,
  auditRunDir?: string,
): () => void {
  const repoStep = (repo: string, phase: RepoAuditPhase, message: string, extra: Partial<RepoStateRecord> = {}) => () => {
    if (!auditRunDir) return;
    const now = new Date();
    upsertRepoState(auditRunDir, repo, { phase, ...extra }, now);
    appendEvent(auditRunDir, {
      ts: now.toISOString(),
      type: "repo-phase",
      repo,
      phase,
      message,
      ...(extra.researchProgress ? { data: { progress: extra.researchProgress } } : {}),
    });
  };
  const auditSteps: Array<() => void> = [
    repoStep("acme/cli-tool", "researching", "Researched candidate 3/4", { researchProgress: { done: 3, total: 4 }, shortlist: CLI_TOOL_SHORTLIST.slice(0, 2) }),
    repoStep("acme/data-sync", "triaging", "Classifying direct dependencies against the rubric"),
    repoStep("acme/edge-proxy", "auditing", "Audit worktree ready at main"),
    repoStep("acme/cli-tool", "researching", "Researched candidate 4/4", { researchProgress: { done: 4, total: 4 }, shortlist: CLI_TOOL_SHORTLIST }),
    repoStep("acme/edge-proxy", "inventorying", "Reading go.mod and go.sum"),
    repoStep("acme/cli-tool", "scanning", "OSV querybatch across lockfiles"),
    repoStep("acme/data-sync", "researching", "Researching 3 ambiguous candidates", { researchProgress: { done: 0, total: 3 } }),
    repoStep("acme/cli-tool", "audited", "Audit complete", { candidatesCount: CLI_TOOL_SHORTLIST.length }),
    repoStep("acme/billing-rails", "auditing", "Audit worktree ready at main"),
  ];
  const candidateSteps: Array<() => void> = [
    () => {
      const now = new Date();
      upsertCandidateState(
        runDir,
        "acme/billing-rails",
        "rails-unused-frameworks",
        { phase: "scoped", message: "Diff scope clean: 4 files changed" },
        now,
      );
      appendEvent(runDir, {
        ts: now.toISOString(),
        type: "candidate-phase",
        repo: "acme/billing-rails",
        slug: "rails-unused-frameworks",
        phase: "scoped",
        message: "Diff scope clean: 4 files changed",
      });
    },
    () => {
      const now = new Date();
      upsertCandidateState(
        runDir,
        "acme/billing-rails",
        "rails-unused-frameworks",
        {
          phase: "verifying",
          headSha: "8899aabbccddeeff00112233445566778899aabb",
          message: "RSpec 412/412 green; running Blind Verifier (codex/gpt-6.2-sol)",
        },
        now,
      );
      appendEvent(runDir, {
        ts: now.toISOString(),
        type: "candidate-phase",
        repo: "acme/billing-rails",
        slug: "rails-unused-frameworks",
        phase: "verifying",
        message: "RSpec 412/412 green; running Blind Verifier (codex/gpt-6.2-sol)",
      });
    },
    () => {
      const now = new Date();
      const sha = "f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1";
      writeVerifierRecord(runDir, "acme/edge-proxy", "github.com-pkg-errors", {
        verdict: "APPROVE",
        headSha: sha,
        summary: "All 9 error sites match Commit 1 characterization tests; go.sum clean.",
        findings: [],
        harness: "codex",
        model: "gpt-6.2-sol",
        effort: "high",
        isolation: "guarded",
        round: 1,
        rounds: [
          {
            round: 1,
            verdict: "APPROVE",
            headSha: sha,
            summary: "All 9 error sites match Commit 1 characterization tests; go.sum clean.",
            findings: [],
            harness: "codex",
            model: "gpt-6.2-sol",
            effort: "high",
            isolation: "guarded",
            recordedAt: now.toISOString(),
          },
        ],
        recordedAt: now.toISOString(),
      });
      upsertCandidateState(
        runDir,
        "acme/edge-proxy",
        "github.com-pkg-errors",
        {
          phase: "draft-pr-opened",
          prUrl: "https://github.com/acme/edge-proxy/pull/54",
          prNumber: 54,
          metricDelta: "-1 direct Go module (archived github.com/pkg/errors)",
          message: "Draft PR #54 opened at verified SHA",
        },
        now,
      );
      appendEvent(runDir, {
        ts: now.toISOString(),
        type: "candidate-phase",
        repo: "acme/edge-proxy",
        slug: "github.com-pkg-errors",
        phase: "draft-pr-opened",
        message: "Draft PR #54 opened at verified SHA",
      });
    },
    () => {
      const now = new Date();
      upsertCandidateState(
        runDir,
        "acme/billing-rails",
        "rails-unused-frameworks",
        {
          phase: "draft-pr-opened",
          prUrl: "https://github.com/acme/billing-rails/pull/214",
          prNumber: 214,
          metricDelta: "-3 unused Rails frameworks, -42 MB boot RSS",
          message: "Draft PR #214 opened after Blind Verifier APPROVE",
        },
        now,
      );
      appendEvent(runDir, {
        ts: now.toISOString(),
        type: "candidate-phase",
        repo: "acme/billing-rails",
        slug: "rails-unused-frameworks",
        phase: "draft-pr-opened",
        message: "Draft PR #214 opened after Blind Verifier APPROVE",
      });
    },
  ];
  // Interleave both runs so whichever one is open in the dashboard keeps moving.
  const steps: Array<() => void> = [];
  for (let i = 0; i < Math.max(candidateSteps.length, auditSteps.length); i += 1) {
    if (i < auditSteps.length && auditRunDir) steps.push(auditSteps[i]);
    if (i < candidateSteps.length) steps.push(candidateSteps[i]);
  }

  let idx = 0;
  const timer = setInterval(() => {
    if (idx >= steps.length) {
      clearInterval(timer);
      return;
    }
    try {
      steps[idx++]();
    } catch {
      // Stop on error (e.g. temp dir cleaned up).
      clearInterval(timer);
    }
  }, intervalMs);
  timer.unref?.();

  return () => clearInterval(timer);
}

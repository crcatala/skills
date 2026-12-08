import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredPr, PrPhase, PrStateRecord } from "./types.ts";
import {
  appendEvent,
  finishRun,
  initRun,
  prDirPath,
  upsertPrState,
  writeDiscoveryResult,
  writeVerifierRecord,
} from "./state.ts";

// Crisp 1x1 teal PNG fallback for testing raster PNG rendering alongside SVGs.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADklEQVR42mNgGAWjAAwAAAIAAe0k8xYAAAAASUVORK5CYII=";

/** A replayed update: its phase, when, and a status note or the fields it recorded. */
type DemoStep = [PrPhase, number, (string | Partial<PrStateRecord>)?];

/**
 * Replays a PR's updates at past times so the monitor can draw its step
 * timeline. Each fact (track, proof, verdict, CI state) is recorded in the
 * phase a real run records it in, so its derived step note lands on the
 * right step; the PR's final write repeats those values without new notes.
 */
function replayPhases(
  runDir: string,
  repo: string,
  prNumber: number,
  at: (sec: number) => Date,
  steps: DemoStep[],
): void {
  for (const [phase, sec, extra] of steps) {
    const patch = typeof extra === "string" ? { message: extra } : (extra ?? {});
    upsertPrState(runDir, repo, prNumber, { ...patch, phase }, at(sec));
  }
}

/** A discovery.json PR entry with just the update rows the dashboard reads. */
function demoDiscoveredPr(repo: string, number: number, pkg: string, from: string, to: string): DiscoveredPr {
  return { repo, number, updates: [{ package: pkg, from, to }] } as unknown as DiscoveredPr;
}

function demoBrowserProofSvg(title: string, route: string, status: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="440" viewBox="0 0 760 440">
  <rect width="760" height="440" rx="10" fill="#0f172a"/>
  <rect x="0" y="0" width="760" height="38" rx="10" fill="#1e293b"/>
  <circle cx="20" cy="19" r="5" fill="#ef4444"/>
  <circle cx="38" cy="19" r="5" fill="#f59e0b"/>
  <circle cx="56" cy="19" r="5" fill="#22c55e"/>
  <rect x="96" y="8" width="480" height="22" rx="5" fill="#0f172a"/>
  <text x="110" y="23" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="12">http://127.0.0.1:3000${route}</text>
  <rect x="36" y="66" width="688" height="72" rx="8" fill="#1e293b" stroke="#334155"/>
  <text x="56" y="96" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="18" font-weight="700">${title}</text>
  <text x="56" y="120" fill="#6ee7a0" font-family="ui-monospace, monospace" font-size="12">✓ ${status}</text>
  <rect x="36" y="158" width="214" height="120" rx="8" fill="#172033" stroke="#334155"/>
  <text x="54" y="188" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="12">Console Errors</text>
  <text x="54" y="230" fill="#6ee7a0" font-family="system-ui, sans-serif" font-size="32" font-weight="700">0</text>
  <rect x="273" y="158" width="214" height="120" rx="8" fill="#172033" stroke="#334155"/>
  <text x="291" y="188" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="12">Page Exceptions</text>
  <text x="291" y="230" fill="#6ee7a0" font-family="system-ui, sans-serif" font-size="32" font-weight="700">0</text>
  <rect x="510" y="158" width="214" height="120" rx="8" fill="#172033" stroke="#334155"/>
  <text x="528" y="188" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="12">HTTP 5xx Responses</text>
  <text x="528" y="230" fill="#6ee7a0" font-family="system-ui, sans-serif" font-size="32" font-weight="700">0</text>
  <rect x="36" y="298" width="688" height="106" rx="8" fill="#111827" stroke="#334155"/>
  <text x="54" y="324" fill="#93c5fd" font-family="ui-monospace, monospace" font-size="12">$ pnpm build &amp;&amp; pnpm test:smoke</text>
  <text x="54" y="348" fill="#cbd5e1" font-family="ui-monospace, monospace" font-size="12">✓ built in 1.84s (dist/assets/index.js 142.3 kB)</text>
  <text x="54" y="370" fill="#6ee7a0" font-family="ui-monospace, monospace" font-size="12">✓ 14/14 smoke routes rendered cleanly (demo proof fixture)</text>
</svg>
`;
}

function demoTerminalProofSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="320" viewBox="0 0 760 320">
  <rect width="760" height="320" rx="10" fill="#0b1017"/>
  <rect width="760" height="32" rx="10" fill="#18202c"/>
  <text x="18" y="21" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="12">terminal-capture · acme/cli-tool smoke run</text>
  <text x="20" y="64" fill="#60a5fa" font-family="ui-monospace, monospace" font-size="13">$ node dist/cli.js --version &amp;&amp; node dist/cli.js check --format json</text>
  <text x="20" y="92" fill="#e2e8f0" font-family="ui-monospace, monospace" font-size="13">acme-cli 4.2.0 (node v22.18.0)</text>
  <text x="20" y="122" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="13">{</text>
  <text x="20" y="144" fill="#6ee7a0" font-family="ui-monospace, monospace" font-size="13">  "ok": true,</text>
  <text x="20" y="166" fill="#e2e8f0" font-family="ui-monospace, monospace" font-size="13">  "checksPassed": 18,</text>
  <text x="20" y="188" fill="#e2e8f0" font-family="ui-monospace, monospace" font-size="13">  "durationMs": 142</text>
  <text x="20" y="210" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="13">}</text>
  <text x="20" y="252" fill="#6ee7a0" font-family="ui-monospace, monospace" font-size="13">✓ Exit code 0 · All CLI end-to-end assertions passed</text>
</svg>
`;
}

export interface DemoStateResult {
  activeRunId: string;
  activeRunDir: string;
  historicalRunId: string;
  historicalRunDir: string;
}

/**
 * Populates a realistic multi-run fleet fixture inside `stateRoot` for local UI
 * previewing and TUI/dashboard iteration—never touches real user XDG state or GitHub.
 */
export function seedDemoState(
  stateRoot: string,
  options: { now?: Date } = {},
): DemoStateResult {
  const now = options.now ?? new Date();
  const histStart = new Date(now.getTime() - 4 * 60 * 60 * 1000);
  const histEnd = new Date(histStart.getTime() + 14 * 60 * 1000);
  const liveStart = new Date(now.getTime() - 40 * 60 * 1000);

  // ---------------------------------------------------------------------------
  // 1. Historical finished dry-run (so the run switcher has past runs to browse)
  // ---------------------------------------------------------------------------
  const historicalRunId = "20261202-090000-demo01";
  const { runDir: historicalRunDir } = initRun({
    stateRoot,
    mode: "dry-run",
    repos: ["acme/web-app", "acme/api-server"],
    owner: "acme",
    configSources: ["~/.config/renovate-update-dependencies/config.json (demo)"],
    keepRuns: 20,
    runId: historicalRunId,
    now: histStart,
  });

  const hist = (sec: number) => new Date(histStart.getTime() + sec * 1000);
  replayPhases(historicalRunDir, "acme/web-app", 301, hist, [
    ["queued", 20, { ciState: "green" }],
    ["preflight", 40],
    ["researching", 60, "Reading the vitest 4 migration guide"],
    ["planning", 140, { track: "migrate", message: "Pool options moved; 3 snapshot assertions need updating" }],
    ["migrating", 170, "Moving pool options to the top-level config"],
    ["migrating", 250, {
      edited: true,
      refactorSummary: "Migrated vitest pool options and updated 3 snapshot assertions",
      diffStats: "4 files changed, 29 insertions(+), 18 deletions(-)",
    }],
    ["proving", 260, "pnpm test → 184 passed"],
    ["verifying", 300, "Running blind verifier (claude/claude-fable-5-2)"],
    ["verifying", 350, { verifierVerdict: "APPROVE" }],
  ]);
  replayPhases(historicalRunDir, "acme/api-server", 118, hist, [
    ["queued", 20, { ciState: "failed" }],
    ["preflight", 370],
    ["researching", 400, "ZodError.format() shape changed"],
    ["planning", 560, "Writing decision brief"],
  ]);
  upsertPrState(
    historicalRunDir,
    "acme/web-app",
    301,
    {
      title: "chore(deps): update dependency vitest to v4 (major)",
      url: "https://github.com/acme/web-app/pull/301",
      headSha: "1111111111111111111111111111111111111111",
      priority: "major",
      phase: "dry-run-verified",
      harness: "codex",
      model: "gpt-6.2-sol",
      verifierHarness: "claude",
      verifierModel: "claude-fable-5-2",
      verifierVerdict: "APPROVE",
      ciState: "green",
      edited: true,
      refactorSummary: "Migrated vitest pool options and updated 3 snapshot assertions",
      diffStats: "4 files changed, 29 insertions(+), 18 deletions(-)",
      message: "Dry-run verified locally (would merge)",
    },
    new Date(histStart.getTime() + 6 * 60 * 1000),
  );

  upsertPrState(
    historicalRunDir,
    "acme/api-server",
    118,
    {
      title: "chore(deps): update dependency zod to v4 (major)",
      url: "https://github.com/acme/api-server/pull/118",
      headSha: "2222222222222222222222222222222222222222",
      priority: "major",
      phase: "held",
      harness: "native",
      ciState: "failed",
      holdReason: "Schema error payload shape changes public 400 API responses",
    },
    new Date(histStart.getTime() + 11 * 60 * 1000),
  );

  const histPr118Dir = prDirPath(historicalRunDir, "acme/api-server", 118);
  writeFileSync(
    join(histPr118Dir, "assessment.md"),
    [
      "# Decision Brief: acme/api-server#118 (`zod` v3 -> v4)",
      "",
      "## Exact Risk / Why Held",
      "`zod` v4 changes `ZodError.format()` and removes `.flatten()` helpers used by our public REST validation middleware. Updating directly changes error JSON keys consumed by mobile clients.",
      "",
      "## Options",
      "- **Option A (Recommended):** Add a thin compatibility adapter in `src/http/validation.ts` preserving v3 error keys, then upgrade `zod` to v4.",
      "- **Option B:** Coordinate a versioned `/v2` error schema change with the mobile team before upgrading.",
      "",
      "## Recommendation",
      "Adopt **Option A** so security/performance improvements land immediately without breaking older mobile builds.",
      "",
    ].join("\n"),
    "utf8",
  );
  finishRun(historicalRunDir, histEnd);

  // ---------------------------------------------------------------------------
  // 2. Active live multi-repo autonomous run (default selected run)
  // ---------------------------------------------------------------------------
  const activeRunId = "20261202-130000-demo02";
  const { runDir: activeRunDir } = initRun({
    stateRoot,
    mode: "autonomous",
    repos: ["acme/web-app", "acme/api-server", "acme/cli-tool"],
    owner: "acme",
    configSources: ["~/.config/renovate-update-dependencies/config.json (demo)"],
    keepRuns: 20,
    runId: activeRunId,
    now: liveStart,
  });

  writeDiscoveryResult(activeRunDir, {
    generatedAt: liveStart.toISOString(),
    scope: {
      mode: "owner",
      owner: "acme",
      repos: ["acme/web-app", "acme/api-server", "acme/cli-tool"],
    },
    totals: {
      reposScanned: 3,
      reposWithRedBase: 1,
      prsFound: 9,
      actionable: 8,
      skippedCooldown: 1,
      skippedActionAge: 0,
      skippedAlreadyHeld: 0,
      skippedAutomergeGreen: 0,
      osvCount: 1,
    },
    repos: [
      {
        repo: "acme/web-app",
        defaultBranch: "main",
        baselineFailingChecks: [],
        defaultBranchRed: false,
        branchProtection: {
          requiresApprovingReviews: false,
          requiredApprovingReviewCount: 0,
          requiresCommitSignatures: false,
          requiresStatusChecks: true,
          requiredStatusCheckContexts: ["test", "build"],
          isProtected: true,
        },
        prs: [
          demoDiscoveredPr("acme/web-app", 412, "vite", "6.3.5", "7.0.2"),
          demoDiscoveredPr("acme/web-app", 398, "eslint", "9.39.1", "10.0.0"),
          demoDiscoveredPr("acme/web-app", 415, "stripe", "17.7.0", "18.0.0"),
          demoDiscoveredPr("acme/web-app", 418, "@sveltejs/adapter-node", "5.2.12", "6.0.1"),
        ],
      },
      {
        repo: "acme/api-server",
        defaultBranch: "main",
        baselineFailingChecks: ["legacy-integration-e2e"],
        defaultBranchRed: true,
        branchProtection: {
          requiresApprovingReviews: true,
          requiredApprovingReviewCount: 1,
          requiresCommitSignatures: false,
          requiresStatusChecks: true,
          requiredStatusCheckContexts: ["unit-tests", "typecheck"],
          isProtected: true,
        },
        prs: [
          demoDiscoveredPr("acme/api-server", 205, "node", "20", "22"),
          demoDiscoveredPr("acme/api-server", 209, "drizzle-orm", "0.43.1", "0.44.2"),
        ],
      },
      {
        repo: "acme/cli-tool",
        defaultBranch: "main",
        baselineFailingChecks: [],
        defaultBranchRed: false,
        branchProtection: {
          requiresApprovingReviews: false,
          requiredApprovingReviewCount: 0,
          requiresCommitSignatures: false,
          requiresStatusChecks: true,
          requiredStatusCheckContexts: ["ci"],
          isProtected: true,
        },
        prs: [
          demoDiscoveredPr("acme/cli-tool", 88, "commander", "13.1.0", "14.0.0"),
          demoDiscoveredPr("acme/cli-tool", 91, "better-sqlite3", "11.10.0", "12.2.0"),
        ],
      },
    ],
    queue: [],
  });

  const t = (secAgo: number) => new Date(now.getTime() - secAgo * 1000);

  // Phase history per PR (seconds ago). One PR per repo at a time (the lease);
  // the final state of each PR is written further down.
  for (const [repo, n] of [
    ["acme/web-app", 412], ["acme/web-app", 398], ["acme/web-app", 415], ["acme/web-app", 418],
    ["acme/api-server", 205], ["acme/api-server", 209],
    ["acme/cli-tool", 88], ["acme/cli-tool", 91], ["acme/cli-tool", 93],
  ] as Array<[string, number]>) {
    upsertPrState(activeRunDir, repo, n, { phase: "queued" }, t(2340));
  }
  const sha398 = "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
  const sha209 = "d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5";
  const sha205 = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3";
  const sha88 = "f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1";
  // Diff scope as `workspace diff-scope` records it (it derives a step note).
  const scope = (headSha: string, changedFiles: string[], at: number) => ({
    diffScope: { baseSha: "0".repeat(40), headSha, changedFiles, hasEdits: true, forbiddenTouches: [], checkedAt: t(at).toISOString() },
  });
  replayPhases(activeRunDir, "acme/web-app", 415, t, [
    ["preflight", 2320],
    ["researching", 2290, "High-scrutiny payment package (stripe*)"],
    ["planning", 2120, { track: "hold", message: "Webhook API version is set in the Stripe dashboard; writing decision brief" }],
  ]);
  replayPhases(activeRunDir, "acme/web-app", 398, t, [
    ["preflight", 2020],
    ["researching", 1990, "Reading the ESLint v10 migration guide"],
    ["planning", 1900, { track: "migrate", message: "2 custom rules call removed context methods; codemod, then fix by hand" }],
    ["migrating", 1860, "Running official eslint codemod"],
    ["migrating", 1660, {
      edited: true,
      refactorSummary: "Removed deprecated context.getFilename() calls in 2 custom lint rules",
      diffStats: "5 files changed, 41 insertions(+), 37 deletions(-)",
      ...scope(sha398, ["eslint-rules/no-raw-sql.js", "eslint-rules/require-trace-id.js", "package.json", "pnpm-lock.yaml", "test/rules.test.js"], 1660),
    }],
    ["proving", 1620, "pnpm lint && pnpm test -> 184 passed"],
    ["proving", 1580, { proofFiles: ["proof/eslint-smoke.svg", "proof/pixel.png", "proof/lint-output.txt"] }],
    ["verifying", 1560, "Running blind verifier (claude/claude-fable-5-2)"],
    ["verifying", 1430, { verifierVerdict: "APPROVE", verifierApprovedSha: sha398, message: "Blind verifier: APPROVE — Custom rules migrated and RuleTester coverage added" }],
    ["ci-wait", 1400, { message: `Pushed ${sha398.slice(0, 7)} to renovate/eslint-10.x` }],
    ["ci-wait", 1395, { ciState: "pending", message: `CI pending on ${sha398.slice(0, 7)}; waiting for checks` }],
    ["ci-wait", 1235, { ciState: "green", message: `CI green on ${sha398.slice(0, 7)}: 2 passed (2m 40s)` }],
  ]);
  replayPhases(activeRunDir, "acme/web-app", 412, t, [
    ["preflight", 1170],
    ["researching", 1140, "Matched GHSA-demo-vite-fs to dev-server fs.deny"],
    ["planning", 900, { track: "migrate", message: "Update vite.config.ts and scripts/prerender.ts; then build, test and smoke 3 routes" }],
    ["migrating", 840, "Replacing ssrLoadModule with the environment runner"],
  ]);
  replayPhases(activeRunDir, "acme/api-server", 209, t, [
    ["preflight", 2320],
    ["researching", 2290, "Reading drizzle-orm 0.44 release notes"],
    ["planning", 2150, { track: "migrate" }],
    ["migrating", 2100, "pgTable third argument now returns an array"],
    ["migrating", 1850, {
      edited: true,
      refactorSummary: "Updated pgTable index callback signature; SQL snapshot tests match byte-for-byte",
      ...scope(sha209, ["src/db/schema.ts", "package.json", "pnpm-lock.yaml"], 1850),
    }],
    ["proving", 1800, "SQL snapshot tests: zero DDL drift"],
    ["verifying", 1700, "Running blind verifier (claude/claude-fable-5-2)"],
    ["verifying", 1530, { verifierVerdict: "APPROVE", verifierApprovedSha: sha209 }],
    ["ci-wait", 1500, { ciState: "pending", message: `CI pending on ${sha209.slice(0, 7)}; waiting for checks` }],
    ["ci-wait", 1150, { ciState: "green", message: `CI green on ${sha209.slice(0, 7)}: 3 passed (5m 50s)` }],
  ]);
  replayPhases(activeRunDir, "acme/api-server", 205, t, [
    ["preflight", 1090],
    ["researching", 1060, "Node 22 is the active LTS; checking Dockerfile, .node-version and engines"],
    ["planning", 980, { track: "migrate" }],
    ["migrating", 950, "Aligning Dockerfile, .node-version and engines.node"],
    ["migrating", 720, {
      edited: true,
      refactorSummary: "Aligned Dockerfile, .node-version, and engines.node to 22.x",
      ...scope(sha205, ["Dockerfile", ".node-version", "package.json"], 720),
    }],
    ["proving", 700, "docker build ✓ · container boots"],
    ["verifying", 560, "Running blind verifier (claude/claude-fable-5-2)"],
    ["verifying", 330, { verifierVerdict: "APPROVE", verifierApprovedSha: sha205 }],
    ["ci-wait", 300, { ciState: "pending", message: `CI pending on ${sha205.slice(0, 7)}; waiting for checks` }],
  ]);
  replayPhases(activeRunDir, "acme/cli-tool", 91, t, [
    ["preflight", 2320],
    ["researching", 2290],
    ["planning", 2200, { track: "migrate" }],
    ["migrating", 2170, "Rebuilding native bindings"],
    ["proving", 2050],
    ["verifying", 1980],
    ["ci-wait", 1880, { ciState: "failed", message: "CI failed on 7777777: build-arm64 (3m 10s); retrying (1/3)" }],
  ]);
  replayPhases(activeRunDir, "acme/cli-tool", 88, t, [
    ["preflight", 1290],
    ["researching", 1260, "No breaking change touches the 3 commands the CLI defines"],
    ["planning", 1180, { track: "fast-path" }],
    ["proving", 1150, "CLI smoke: 18 checks passed"],
    ["proving", 1080, { proofFiles: ["proof/cli-smoke.svg"] }],
    ["ci-wait", 1060, { ciState: "pending", message: `CI pending on ${sha88.slice(0, 7)}; waiting for checks` }],
    ["ci-wait", 900, { ciState: "green", message: `CI green on ${sha88.slice(0, 7)}: 1 passed (2m 40s)` }],
  ]);

  // PR 1: Active OSV security bump (migrating -> will tick live during simulation!)
  const sha412 = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  upsertPrState(
    activeRunDir,
    "acme/web-app",
    412,
    {
      title: "fix(deps): update dependency vite to v7 [security]",
      url: "https://github.com/acme/web-app/pull/412",
      headRef: "renovate/vite-7.x",
      baseRef: "main",
      headSha: sha412,
      priority: "osv",
      phase: "migrating",
      track: "migrate",
      harness: "codex",
      model: "gpt-6.2-sol",
      edited: true,
      message: "Updating custom Rollup plugin hooks for Vite 7 Environment API",
    },
    t(18),
  );
  // Its project commands run in a boat.dev sandbox (execution.backend: boat).
  const sandbox412: NonNullable<PrStateRecord["sandbox"]> = {
    provider: "boat",
    id: "bx_demo412",
    name: "rud-demo-acme-web-app-412",
    snapshot: "renovate-base",
    type: "default",
    createdAt: t(17).toISOString(),
    expiresAt: new Date(now.getTime() + 45 * 60_000).toISOString(),
    worktreeDir: "/demo/worktrees/acme__web-app__412",
  };
  upsertPrState(activeRunDir, "acme/web-app", 412, { execution: "boat", sandbox: sandbox412 }, t(17));
  upsertPrState(
    activeRunDir,
    "acme/web-app",
    412,
    {
      sandbox: {
        ...sandbox412,
        lastCommand: { command: "pnpm install --frozen-lockfile", startedAt: t(16).toISOString(), exitCode: 0, durationMs: 31_400 },
      },
    },
    t(15),
  );
  upsertPrState(
    activeRunDir,
    "acme/web-app",
    412,
    {
      sandbox: {
        ...sandbox412,
        lastCommand: { command: "pnpm install --frozen-lockfile", startedAt: t(16).toISOString(), exitCode: 0, durationMs: 31_400 },
        background: [{ command: "pnpm dev --host 127.0.0.1 --port 5173", startedAt: t(14).toISOString(), processId: 4182 }],
        running: [{ command: "pnpm test && pnpm build", startedAt: t(12).toISOString() }],
      },
    },
    t(12),
  );
  const pr412Dir = prDirPath(activeRunDir, "acme/web-app", 412);
  writeFileSync(
    join(pr412Dir, "research.md"),
    [
      "# Upstream Research: `vite` v6.3 -> v7.0 [OSV Security]",
      "",
      "## Vulnerability Alert",
      "- Resolves **GHSA-demo-vite-fs** (dev-server static path traversal in `server.fs.deny`).",
      "",
      "## Breaking Changes Affecting `acme/web-app`",
      "1. `build.target` default moved to `baseline-widely-available` (matches our `browserslist`).",
      "2. `vite.config.ts` uses `ssrLoadModule` in `scripts/prerender.ts` — replaced with `server.environments.ssr.runner.import()`.",
      "3. Sass legacy JS API removed; switched `css.preprocessorOptions.scss.api` to `modern-compiler`.",
      "",
      "## Plan",
      "- Update `vite.config.ts` and `scripts/prerender.ts`.",
      "- Run `pnpm build`, `pnpm test`, and headless smoke check on `/`, `/pricing`, and `/dashboard`.",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(pr412Dir, "worker.log"),
    [
      "[13:01:04Z] Rebased renovate/vite-7.x onto origin/main cleanly",
      "[13:01:28Z] Installed dependencies with npm_config_ignore_scripts=true",
      "[13:02:10Z] Audited 6 call sites in vite.config.ts and scripts/prerender.ts",
      "[13:03:02Z] Updated prerender script to Vite 7 Environment API",
      "[13:03:35Z] Running `pnpm test && pnpm build`...",
      "",
    ].join("\n"),
    "utf8",
  );
  mkdirSync(join(pr412Dir, "proof"), { recursive: true });
  writeFileSync(
    join(pr412Dir, "proof", "dashboard-smoke.svg"),
    demoBrowserProofSvg(
      "acme/web-app · Vite 7 SSR + Client Proof",
      "/dashboard",
      "Rendered /dashboard with Vite 7 bundle · 0 errors",
    ),
    "utf8",
  );

  // PR 2: Active Runtime update (ci-wait)
  upsertPrState(
    activeRunDir,
    "acme/api-server",
    205,
    {
      title: "chore(deps): update docker.io/library/node Docker tag to v22",
      url: "https://github.com/acme/api-server/pull/205",
      headRef: "renovate/node-22.x",
      baseRef: "main",
      headSha: sha205,
      priority: "runtime",
      phase: "ci-wait",
      track: "migrate",
      harness: "native",
      verifierHarness: "claude",
      verifierModel: "claude-fable-5-2",
      verifierVerdict: "APPROVE",
      verifierApprovedSha: sha205,
      ciState: "pending",
      edited: true,
      refactorSummary: "Aligned Dockerfile, .node-version, and engines.node to 22.x",
      message: "Waiting on GitHub CI (unit-tests green, docker-build running)",
    },
    t(42),
  );
  const pr205Dir = prDirPath(activeRunDir, "acme/api-server", 205);
  writeFileSync(
    join(pr205Dir, "verifier.md"),
    [
      "VERDICT: APPROVE",
      `HEAD_SHA: ${sha205}`,
      "",
      "## Summary",
      "Runtime floor aligns with `runtime_constraints.production_node: \"22.x\"`. No workflow files modified, no skipped tests, and local container build succeeded.",
      "",
    ].join("\n"),
    "utf8",
  );
  writeVerifierRecord(activeRunDir, "acme/api-server", 205, {
    verdict: "APPROVE",
    headSha: sha205,
    harness: "claude",
    model: "claude-fable-5-2",
    verifierFile: join(pr205Dir, "verifier.md"),
    reviewedAt: t(320).toISOString(),
    summary: "Runtime floor aligned and container build verified",
    findings: [],
  });
  writeFileSync(
    join(pr205Dir, "verifier.log"),
    "[13:02:55Z] Reviewing diff for acme/api-server#205...\n[13:03:05Z] VERDICT: APPROVE\n",
    "utf8",
  );

  // PR 3: Migrated & Merged with full artifacts + proof gallery (SVG + PNG + txt)
  upsertPrState(
    activeRunDir,
    "acme/web-app",
    398,
    {
      title: "chore(deps): update dependency eslint to v10 (major)",
      url: "https://github.com/acme/web-app/pull/398",
      headRef: "renovate/eslint-10.x",
      baseRef: "main",
      headSha: sha398,
      priority: "major",
      phase: "migrated-merged",
      track: "migrate",
      harness: "codex",
      model: "gpt-6.2-sol",
      verifierHarness: "claude",
      verifierModel: "claude-fable-5-2",
      verifierVerdict: "APPROVE",
      verifierApprovedSha: sha398,
      ciState: "green",
      edited: true,
      refactorSummary: "Removed deprecated context.getFilename() calls in 2 custom lint rules",
      diffStats: "5 files changed, 41 insertions(+), 37 deletions(-)",
      proofFiles: ["proof/eslint-smoke.svg", "proof/pixel.png", "proof/lint-output.txt"],
      message: "Squash-merged after blind verifier APPROVE and green CI",
    },
    t(1180),
  );
  const pr398Dir = prDirPath(activeRunDir, "acme/web-app", 398);
  writeFileSync(
    join(pr398Dir, "research.md"),
    [
      "# Research: `eslint` v9 -> v10",
      "",
      "- Removed legacy `context.getFilename()` and `context.getSourceCode()` methods on custom rules.",
      "- Audited `eslint-rules/*.js`: 2 custom rules updated to `context.filename` and `context.sourceCode`.",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(pr398Dir, "verifier.md"),
    [
      "VERDICT: APPROVE",
      `HEAD_SHA: ${sha398}`,
      "",
      "## Audit Checklist",
      "- All custom rule call sites migrated cleanly.",
      "- Added unit tests for both custom rules under ESLint v10 RuleTester.",
      "- Zero lint disables or weakened assertions.",
      "",
    ].join("\n"),
    "utf8",
  );
  writeVerifierRecord(activeRunDir, "acme/web-app", 398, {
    verdict: "APPROVE",
    headSha: sha398,
    harness: "claude",
    model: "claude-fable-5-2",
    verifierFile: join(pr398Dir, "verifier.md"),
    reviewedAt: t(1420).toISOString(),
    summary: "Custom rules migrated and RuleTester coverage added",
    findings: [],
  });
  writeFileSync(
    join(pr398Dir, "worker.log"),
    [
      "[13:00:40Z] Running official eslint codemod...",
      "[13:01:02Z] Updated eslint-rules/no-raw-sql.js and eslint-rules/require-trace-id.js",
      "[13:01:18Z] pnpm lint && pnpm test -> 184 passed, 0 failed",
      "[13:02:10Z] Pushed and merged cleanly",
      "",
    ].join("\n"),
    "utf8",
  );
  mkdirSync(join(pr398Dir, "proof"), { recursive: true });
  writeFileSync(
    join(pr398Dir, "proof", "eslint-smoke.svg"),
    demoBrowserProofSvg(
      "acme/web-app · ESLint v10 Verified",
      "/settings/rules",
      "pnpm lint (0 errors) · RuleTester 24/24 passing",
    ),
    "utf8",
  );
  writeFileSync(
    join(pr398Dir, "proof", "pixel.png"),
    Buffer.from(SAMPLE_PNG_BASE64, "base64"),
  );
  writeFileSync(
    join(pr398Dir, "proof", "lint-output.txt"),
    "$ pnpm lint\nChecked 148 files in 1.4s — 0 errors, 0 warnings.\n",
    "utf8",
  );

  // PR 4: Ready for Human Merge (branch protection requires 1 human review)
  upsertPrState(
    activeRunDir,
    "acme/api-server",
    209,
    {
      title: "chore(deps): update dependency drizzle-orm to v0.44",
      url: "https://github.com/acme/api-server/pull/209",
      headRef: "renovate/drizzle-orm-0.x",
      baseRef: "main",
      headSha: sha209,
      priority: "minor-0x",
      phase: "ready-for-human-merge",
      track: "migrate",
      harness: "codex",
      model: "gpt-6.2-sol",
      verifierHarness: "claude",
      verifierModel: "claude-fable-5-2",
      verifierVerdict: "APPROVE",
      verifierApprovedSha: sha209,
      requiresHumanMerge: true,
      ciState: "green",
      edited: true,
      baselineFailingChecks: ["legacy-integration-e2e"],
      refactorSummary: "Updated pgTable index callback signature; SQL snapshot tests match byte-for-byte",
      message: "Verified & CI-green; awaiting 1 required human approval",
    },
    t(1100),
  );
  const pr209Dir = prDirPath(activeRunDir, "acme/api-server", 209);
  writeFileSync(
    join(pr209Dir, "research.md"),
    "# Research: `drizzle-orm` 0.43 -> 0.44\n\n- `pgTable` third parameter changed from object return to array return.\n- Generated SQL migrations diffed cleanly with zero DDL changes.\n",
    "utf8",
  );
  writeVerifierRecord(activeRunDir, "acme/api-server", 209, {
    verdict: "APPROVE",
    headSha: sha209,
    harness: "claude",
    model: "claude-fable-5-2",
    verifierFile: join(pr209Dir, "verifier.md"),
    reviewedAt: t(1520).toISOString(),
    summary: "All schema definitions updated; zero DDL drift",
    findings: [],
  });
  writeFileSync(
    join(pr209Dir, "verifier.md"),
    `VERDICT: APPROVE\nHEAD_SHA: ${sha209}\n\nVerified SQL generation snapshots are identical before and after migration.\n`,
    "utf8",
  );

  // PR 5: Held PR with Decision Brief
  const sha415 = "e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6";
  upsertPrState(
    activeRunDir,
    "acme/web-app",
    415,
    {
      title: "chore(deps): update dependency stripe to v18 (major)",
      url: "https://github.com/acme/web-app/pull/415",
      headRef: "renovate/stripe-18.x",
      baseRef: "main",
      headSha: sha415,
      priority: "major",
      phase: "held",
      track: "hold",
      harness: "codex",
      model: "gpt-6.2-sol",
      holdReason: "Requires coordinated Stripe dashboard webhook API version upgrade (2025-10-29 -> 2026-08-15)",
    },
    t(2030),
  );
  const pr415Dir = prDirPath(activeRunDir, "acme/web-app", 415);
  writeFileSync(
    join(pr415Dir, "assessment.md"),
    [
      "# Decision Brief: acme/web-app#415 (`stripe` v17 -> v18)",
      "",
      "- **Hold Boundary:** 2 (out-of-repo infrastructure contract)",
      "- **Culprit Package (if grouped):** N/A",
      "",
      "## Exact Risk / Boundary Crossed",
      "`stripe` v18 pins API version `2026-08-15.acacia` and removes `invoice.payment_succeeded` legacy `subscription` top-level field (moved under `parent.subscription_details`). Upgrading the SDK without upgrading the Stripe Dashboard webhook endpoint version will silently break renewal webhooks in production.",
      "",
      "## Affected Call Sites",
      "- `src/billing/webhooks.ts:84` (`event.data.object.subscription`)",
      "- `src/billing/checkout.ts:142` (`stripe.invoices.retrieve`)",
      "",
      "## Options",
      "- **Option A (Recommended):** Update webhook handler to read `parent.subscription_details.subscription` with fallback, deploy first, then bump the Stripe Dashboard webhook API version and merge #415.",
      "- **Option B:** Merge #415 while explicitly pinning `apiVersion: '2025-10-29'` in the Stripe client constructor, deferring webhook schema migration.",
      "",
      "## Recommendation",
      "Choose **Option A** during a normal deploy window so staging and production webhook payloads can be verified end-to-end against Stripe CLI.",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(pr415Dir, "research.md"),
    "# Research: `stripe` v18\n\nHigh-scrutiny payment package (`stripe*`). Identified out-of-repo webhook API version contract.\n",
    "utf8",
  );

  // PR 6: Merged Cleanly (CLI tool with terminal SVG proof)
  upsertPrState(
    activeRunDir,
    "acme/cli-tool",
    88,
    {
      title: "chore(deps): update dependency commander to v14 (major)",
      url: "https://github.com/acme/cli-tool/pull/88",
      headRef: "renovate/commander-14.x",
      baseRef: "main",
      headSha: sha88,
      priority: "major",
      phase: "merged-clean",
      track: "fast-path",
      harness: "native",
      ciState: "green",
      proofFiles: ["proof/cli-smoke.svg"],
      message: "Fast-path verified via CLI smoke trace and merged cleanly",
    },
    t(880),
  );
  const pr88Dir = prDirPath(activeRunDir, "acme/cli-tool", 88);
  mkdirSync(join(pr88Dir, "proof"), { recursive: true });
  writeFileSync(join(pr88Dir, "proof", "cli-smoke.svg"), demoTerminalProofSvg(), "utf8");

  // PR 7: Failed stuck-automerge PR (with realistic error log)
  upsertPrState(
    activeRunDir,
    "acme/cli-tool",
    91,
    {
      title: "chore(deps): update dependency better-sqlite3 to v12 (major)",
      url: "https://github.com/acme/cli-tool/pull/91",
      headRef: "renovate/better-sqlite3-12.x",
      baseRef: "main",
      headSha: "7777777777777777777777777777777777777777",
      priority: "stuck-automerge",
      phase: "failed",
      harness: "codex",
      model: "gpt-6.2-sol",
      ciState: "failed",
      message: "Native prebuild missing for linux-arm64 glibc 2.39 in CI runner",
    },
    t(1300),
  );
  const pr91Dir = prDirPath(activeRunDir, "acme/cli-tool", 91);
  writeFileSync(
    join(pr91Dir, "worker.log"),
    [
      "[13:01:50Z] Checked out renovate/better-sqlite3-12.x",
      "[13:02:11Z] CI job build-arm64 failed: prebuild-install WARN install No prebuilt binaries found (target=22.18.0 runtime=node arch=arm64)",
      "[13:02:45Z] Exhausted max_ci_retries (3) — marking failed",
      "",
    ].join("\n"),
    "utf8",
  );

  // PR 8: Skipped cooldown PR
  upsertPrState(
    activeRunDir,
    "acme/cli-tool",
    93,
    {
      title: "chore(deps): update all non-major dependencies",
      url: "https://github.com/acme/cli-tool/pull/93",
      headRef: "renovate/all-minor-patch",
      baseRef: "main",
      headSha: "8888888888888888888888888888888888888888",
      priority: "grouped",
      phase: "skipped",
      skipReason: "cooldown",
      ciState: "pending",
      message: "renovate/stability-days pending (2 days remaining)",
    },
    t(2330),
  );

  // PR 9: Queued PR waiting for per-repo slot in acme/web-app
  upsertPrState(
    activeRunDir,
    "acme/web-app",
    418,
    {
      title: "chore(deps): update dependency @sveltejs/adapter-node to v6",
      url: "https://github.com/acme/web-app/pull/418",
      headRef: "renovate/sveltejs-adapter-node-6.x",
      baseRef: "main",
      headSha: "9999999999999999999999999999999999999999",
      priority: "major",
      phase: "queued",
      ciState: "green",
      message: "Waiting for per-repo lock (acme/web-app#412 active)",
    },
    t(2330),
  );

  return {
    activeRunId,
    activeRunDir,
    historicalRunId,
    historicalRunDir,
  };
}

/**
 * Periodically appends realistic live phase updates, worker/verifier log lines,
 * and SSE heartbeat events to a demo run so operators can preview live streaming.
 */
export function startDemoSimulation(
  runDir: string,
  options: { intervalMs?: number } = {},
): () => void {
  const intervalMs = Math.max(250, options.intervalMs ?? 2500);
  const sha412 = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
  const pr412Dir = prDirPath(runDir, "acme/web-app", 412);
  let step = 0;

  const steps: Array<() => void> = [
    () => {
      appendFileSync(
        join(pr412Dir, "worker.log"),
        `[${new Date().toISOString().slice(11, 19)}Z] ✓ pnpm test passed (214/214)\n`,
        "utf8",
      );
      upsertPrState(runDir, "acme/web-app", 412, {
        phase: "proving",
        message: "Running headless browser smoke flows on /, /pricing, /dashboard",
      });
    },
    () => {
      appendFileSync(
        join(pr412Dir, "worker.log"),
        `[${new Date().toISOString().slice(11, 19)}Z] ✓ Captured proof/dashboard-smoke.svg (0 console errors)\n`,
        "utf8",
      );
      upsertPrState(runDir, "acme/web-app", 412, {
        phase: "proving",
        proofFiles: ["proof/dashboard-smoke.svg"],
      });
      upsertPrState(runDir, "acme/web-app", 412, {
        phase: "verifying",
        verifierHarness: "claude",
        verifierModel: "claude-fable-5-2",
        message: "Blind Verifier auditing Vite 7 diff & proof screenshot",
      });
    },
    () => {
      writeFileSync(
        join(pr412Dir, "verifier.log"),
        `[${new Date().toISOString().slice(11, 19)}Z] Checking 3 modified files against Vite 7 migration guide...\n`,
        "utf8",
      );
      appendEvent(runDir, {
        ts: new Date().toISOString(),
        type: "pr.heartbeat",
        repo: "acme/web-app",
        prNumber: 412,
        phase: "verifying",
        message: "Verifier checking ssrLoadModule -> environment runner replacement",
      });
    },
    () => {
      writeFileSync(
        join(pr412Dir, "verifier.md"),
        [
          "VERDICT: APPROVE",
          `HEAD_SHA: ${sha412}`,
          "",
          "## Summary",
          "All Vite 7 breaking changes addressed across `vite.config.ts` and `scripts/prerender.ts`. Smoke proof confirms zero console/page errors.",
          "",
        ].join("\n"),
        "utf8",
      );
      writeVerifierRecord(runDir, "acme/web-app", 412, {
        verdict: "APPROVE",
        headSha: sha412,
        harness: "claude",
        model: "claude-fable-5-2",
        verifierFile: join(pr412Dir, "verifier.md"),
        reviewedAt: new Date().toISOString(),
        summary: "Vite 7 migration complete and verified with browser proof",
        findings: [],
      });
      appendFileSync(
        join(pr412Dir, "verifier.log"),
        `[${new Date().toISOString().slice(11, 19)}Z] VERDICT: APPROVE (${sha412.slice(0, 7)})\n`,
        "utf8",
      );
      upsertPrState(runDir, "acme/web-app", 412, {
        phase: "verifying",
        verifierVerdict: "APPROVE",
        verifierApprovedSha: sha412,
        refactorSummary: "Migrated SSR prerender hook to Vite 7 Environment API & Sass modern-compiler",
        diffStats: "3 files changed, 24 insertions(+), 15 deletions(-)",
        message: "Blind verifier: APPROVE — Vite 7 migration complete and verified with browser proof",
      });
      upsertPrState(runDir, "acme/web-app", 412, {
        phase: "ci-wait",
        message: `Pushed ${sha412.slice(0, 7)} to renovate/vite-7.x`,
      });
      upsertPrState(runDir, "acme/web-app", 412, {
        phase: "ci-wait",
        ciState: "pending",
        message: `CI pending on ${sha412.slice(0, 7)}; waiting for checks`,
      });
    },
    () => {
      upsertPrState(runDir, "acme/api-server", 205, {
        phase: "ready-for-human-merge",
        requiresHumanMerge: true,
        ciState: "green",
        message: "All CI checks green; awaiting 1 required human approval",
      });
    },
    () => {
      upsertPrState(runDir, "acme/web-app", 412, {
        phase: "ci-wait",
        ciState: "green",
        message: `CI green on ${sha412.slice(0, 7)}: 2 passed (1m 55s)`,
      });
      upsertPrState(runDir, "acme/web-app", 412, {
        phase: "migrated-merged",
        message: "Squash-merged after OSV fix verified & CI green",
      });
    },
    () => {
      upsertPrState(runDir, "acme/web-app", 418, {
        phase: "researching",
        harness: "codex",
        model: "gpt-6.2-sol",
        message: "Fetching @sveltejs/adapter-node v6 changelog and migration notes",
      });
    },
  ];

  const timer = setInterval(() => {
    if (step >= steps.length) {
      clearInterval(timer);
      return;
    }
    try {
      steps[step]();
    } catch {
      // Ignore errors if temp demo dir is being cleaned up.
    }
    step += 1;
  }, intervalMs);
  timer.unref?.();

  return () => {
    clearInterval(timer);
  };
}

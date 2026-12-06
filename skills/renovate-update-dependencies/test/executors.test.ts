import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { cliSandbox } from "../scripts/commands/sandbox.ts";
import { createDefaultConfig } from "../scripts/lib/config.ts";
import {
  BOAT_HOURLY_USD,
  createBoatProvider,
  estimateBoatCostUsd,
} from "../scripts/lib/executors/boat.ts";
import {
  configUsesRemoteExecution,
  isRemoteExecutionBackend,
  registeredSandboxProviders,
  remoteExecutionBackends,
  requireSandboxProvider,
  resolveSandboxProvider,
  sandboxProviderDisplayName,
  type RemoteSandboxInfo,
  type SandboxProvider,
} from "../scripts/lib/executors/index.ts";
import { sweepRunSandboxes } from "../scripts/lib/finalize.ts";
import {
  ensureTtl,
  formatSandboxSummary,
  formatSandboxUsage,
  hostTag,
  reapRunSandboxes,
  reapSandboxes,
  sandboxDown,
  sandboxName,
  sandboxUp,
  sandboxUsage,
  type SandboxContext,
} from "../scripts/lib/sandbox.ts";
import { initRun, readPrState, upsertPrState } from "../scripts/lib/state.ts";
import type { SandboxRecord } from "../scripts/lib/types.ts";

const tempDirs: string[] = [];
const mkTemp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "rud-executors-"));
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function createMockProvider(overrides: Partial<SandboxProvider> = {}): {
  provider: SandboxProvider;
  created: string[];
  deleted: string[];
  extended: Array<{ id: string; ttlSeconds: number }>;
  live: Map<string, RemoteSandboxInfo>;
} {
  let seq = 0;
  const created: string[] = [];
  const deleted: string[] = [];
  const extended: Array<{ id: string; ttlSeconds: number }> = [];
  const live = new Map<string, RemoteSandboxInfo>();

  const provider: SandboxProvider = {
    id: "mock-vm",
    displayName: "MockVM",
    checkReadiness: async () => ({ ok: true, checks: [{ check: "auth", ok: true, detail: "ok" }] }),
    create: async (spec) => {
      seq += 1;
      const id = `mv_${seq}`;
      created.push(id);
      live.set(id, { id, name: spec.name, state: "ready", createdAt: new Date().toISOString() });
      return { id, snapshot: "mock-base", type: "m1", ttlMinutes: 60 };
    },
    exec: async (_id, script) => {
      if (script.includes("RUD_PROBE")) {
        return { exitCode: 0, stdout: "RUD_HOST mock-node-1\nRUD_PROBE aaa aaa\n", stderr: "", timedOut: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    },
    execStream: async () => ({ exitCode: 0, signal: null }),
    execDetach: async () => ({ processId: 42 }),
    processStatus: async () => ({ running: true }),
    processKill: async () => ({ killed: true }),
    upload: async () => undefined,
    download: async () => undefined,
    extend: async (id, ttlSeconds) => {
      extended.push({ id, ttlSeconds });
      return new Date(Date.now() + ttlSeconds * 1000).toISOString();
    },
    delete: async (id) => {
      deleted.push(id);
      live.delete(id);
      return { deleted: true };
    },
    list: async () => Array.from(live.values()),
    info: async (id) => live.get(id) ?? null,
    ttlMinutes: () => 60,
    estimateCostUsd: (_type, minutes) => (minutes / 60) * 0.12,
    ...overrides,
  };
  return { provider, created, deleted, extended, live };
}

describe("executors registry", () => {
  test("resolves boat provider, rejects unknown backends, and detects remote configs", () => {
    assert.deepEqual(registeredSandboxProviders(), ["boat"]);
    assert.equal(resolveSandboxProvider("local"), null);
    assert.equal(resolveSandboxProvider(undefined), null);
    assert.equal(resolveSandboxProvider("nonexistent"), null);

    const boat = resolveSandboxProvider("boat");
    assert.ok(boat);
    assert.equal(boat.id, "boat");
    assert.equal(boat.displayName, "boat.dev");
    assert.equal(sandboxProviderDisplayName("boat"), "boat.dev");
    assert.equal(sandboxProviderDisplayName("future-vm"), "future-vm");

    assert.equal(isRemoteExecutionBackend("boat"), true);
    assert.equal(isRemoteExecutionBackend("local"), false);
    assert.equal(isRemoteExecutionBackend("unknown"), false);

    assert.throws(() => requireSandboxProvider("unknown"), /Unknown remote execution backend/);

    const cfg = createDefaultConfig();
    assert.equal(configUsesRemoteExecution(cfg), false);
    assert.deepEqual(remoteExecutionBackends(cfg), []);

    cfg.repos = { "acme/remote": { execution: { backend: "boat" } } };
    assert.deepEqual(remoteExecutionBackends(cfg, ["acme/local"]), []);
    assert.deepEqual(remoteExecutionBackends(cfg, ["acme/remote"]), ["boat"]);
    assert.equal(configUsesRemoteExecution(cfg, ["acme/remote"]), true);
  });

  test("boat provider estimates cost and validates readiness cleanly via injected client", async () => {
    assert.equal(estimateBoatCostUsd("small", 60), BOAT_HOURLY_USD.small);
    assert.equal(estimateBoatCostUsd("unknown-tier", 60), BOAT_HOURLY_USD.default);

    const cfg = createDefaultConfig();
    const provider = createBoatProvider({
      client: {
        bin: "boat",
        run: async (_cmd, args) => {
          if (args[0] === "status") {
            return { exitCode: 0, stdout: JSON.stringify({ account: { signedIn: true, plan: "pro" } }), stderr: "" };
          }
          if (args[0] === "env") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ environments: [{ name: "default", isDefault: true, safeForThirdParties: true }] }),
              stderr: "",
            };
          }
          if (args[0] === "snapshots") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ named: [{ name: cfg.execution.boat.snapshot, status: "ready" }] }),
              stderr: "",
            };
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" };
        },
      },
    });
    const ready = await provider.checkReadiness(cfg.execution);
    assert.equal(ready.ok, true);
    assert.equal(ready.checks.length, 3);
    assert.equal(provider.ttlMinutes(cfg.execution), cfg.execution.boat.ttl_minutes);
  });
});

describe("provider-agnostic sandbox lifecycle with a custom SandboxProvider", () => {
  test("sandboxUp creates, probes, replaces on corrupt probe, extends TTL, and tears down without boat.ts", async () => {
    const stateRoot = mkTemp();
    const now = new Date("2026-12-05T12:00:00Z");
    const { runDir, meta } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 10,
      now,
    });

    let probeCalls = 0;
    const mock = createMockProvider({
      exec: async (_id, script) => {
        if (script.includes("RUD_PROBE")) {
          probeCalls += 1;
          if (probeCalls === 1) {
            return { exitCode: 0, stdout: "RUD_HOST bad-host\nRUD_PROBE aaa bbb\n", stderr: "", timedOut: false };
          }
          return { exitCode: 0, stdout: "RUD_HOST good-host\nRUD_PROBE ccc ccc\n", stderr: "", timedOut: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    });
    const ctx: SandboxContext = {
      provider: mock.provider,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runDir,
      repo: "acme/app",
      prNumber: 7,
      now: () => now,
    };

    const up = await sandboxUp(ctx, {
      runId: meta.runId,
      worktreeDir: "/tmp/wt",
      execution: createDefaultConfig().execution,
    });
    assert.equal(up.created, true);
    assert.equal(up.record.provider, "mock-vm");
    assert.equal(up.record.id, "mv_2");
    assert.equal(up.record.host, "good-host");
    assert.deepEqual(mock.deleted, ["mv_1"]);
    const history = readPrState(runDir, "acme/app", 7)?.sandboxHistory ?? [];
    assert.equal(history.length, 1);
    assert.equal(history[0].id, "mv_1");
    assert.match(history[0].replacedReason ?? "", /failed its integrity check on host bad-host/);

    // Reuse live sandbox on second call.
    const reused = await sandboxUp(ctx, {
      runId: meta.runId,
      worktreeDir: "/tmp/wt",
      execution: createDefaultConfig().execution,
      existing: up.record,
    });
    assert.equal(reused.created, false);
    assert.equal(reused.record.id, "mv_2");

    // Extend TTL when close to expiry.
    const expiring: SandboxRecord = { ...up.record, expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString() };
    await ensureTtl(ctx, expiring, 60);
    assert.deepEqual(mock.extended, [{ id: "mv_2", ttlSeconds: 3600 }]);

    // Delete via sandboxDown.
    const down = await sandboxDown(ctx, up.record);
    assert.ok(down.deletedAt);
    assert.deepEqual(mock.deleted, ["mv_1", "mv_2"]);
  });

  test("reapSandboxes and reapRunSandboxes work against any SandboxProvider", async () => {
    const stateRoot = mkTemp();
    const now = new Date("2026-12-05T12:00:00Z");
    const { runDir, meta } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 10,
      now,
    });
    const tag = hostTag(stateRoot);
    const orphanName = sandboxName("20250101-000000-abcdef", "acme/app", 9, tag);
    const runName = sandboxName(meta.runId, "acme/app", 1, tag);

    const mock = createMockProvider();
    mock.live.set("mv_orphan", { id: "mv_orphan", name: orphanName, state: "ready", createdAt: now.toISOString() });
    mock.live.set("mv_run", { id: "mv_run", name: runName, state: "ready", createdAt: now.toISOString() });

    const reaped = await reapSandboxes(mock.provider, { stateRoot, now, idleMs: 60_000 });
    assert.deepEqual(reaped.map((r) => [r.id, r.deleted]), [["mv_orphan", true]]);

    // End-of-run sweep deletes only this provider's sandboxes (ignoring other providers' records).
    upsertPrState(runDir, "acme/app", 2, {
      sandbox: {
        provider: "other-provider",
        id: "other_1",
        name: "other",
        snapshot: "s",
        type: "small",
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
        worktreeDir: "/w",
      },
    });
    const swept = await reapRunSandboxes(mock.provider, runDir, stateRoot);
    assert.deepEqual(swept, { deleted: ["mv_run"], failed: [] });
  });

  test("usage formatting degrades cleanly when a provider has no list-price cost estimate", () => {
    const now = new Date("2026-12-05T12:30:00Z");
    const customRec: SandboxRecord = {
      provider: "custom-vm",
      id: "cv_1",
      name: "rud-x",
      snapshot: "img",
      type: "cpu-2",
      createdAt: "2026-12-05T12:00:00Z",
      expiresAt: "2026-12-05T13:00:00Z",
      deletedAt: "2026-12-05T12:15:00Z",
      worktreeDir: "/w",
    };
    const u = sandboxUsage(customRec, now);
    assert.equal(Math.round(u.minutes), 15);
    assert.equal(u.costUsd, undefined);
    assert.equal(formatSandboxUsage(u.minutes, u.costUsd), "15 min");
    assert.equal(formatSandboxSummary([customRec], now), "1 custom-vm sandbox, 15 min");
  });

  test("sandboxUp falls back to list() when provider omits info and deletes old VM on provider switch", async () => {
    const stateRoot = mkTemp();
    const now = new Date("2026-12-05T12:00:00Z");
    const { runDir, meta } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 10,
      now,
    });

    const providerA = createMockProvider({ id: "provider-a", displayName: "ProviderA", info: undefined });
    const ctxA: SandboxContext = {
      provider: providerA.provider,
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runDir,
      repo: "acme/app",
      prNumber: 11,
      now: () => now,
    };
    const first = await sandboxUp(ctxA, {
      runId: meta.runId,
      worktreeDir: "/tmp/wt",
      execution: createDefaultConfig().execution,
    });
    assert.equal(first.created, true);
    // Calling sandboxUp again without provider.info reuses the live VM via list() instead of leaking one.
    const reused = await sandboxUp(ctxA, {
      runId: meta.runId,
      worktreeDir: "/tmp/wt",
      execution: createDefaultConfig().execution,
      existing: first.record,
    });
    assert.equal(reused.created, false);
    assert.equal(reused.record.id, first.record.id);
    assert.equal(providerA.created.length, 1);

    // Switching to provider-b deletes the old VM on provider-a before retiring it.
    const providerB = createMockProvider({ id: "provider-b", displayName: "ProviderB" });
    const ctxB: SandboxContext = { ...ctxA, provider: providerB.provider };
    const switched = await sandboxUp(ctxB, {
      runId: meta.runId,
      worktreeDir: "/tmp/wt",
      execution: createDefaultConfig().execution,
      existing: first.record,
      resolveProvider: (id) => (id === "provider-a" ? providerA.provider : null),
    });
    assert.equal(switched.created, true);
    assert.equal(switched.record.provider, "provider-b");
    assert.deepEqual(providerA.deleted, [first.record.id]);
    const history = readPrState(runDir, "acme/app", 11)?.sandboxHistory ?? [];
    assert.equal(history.length, 1);
    assert.equal(history[0].id, first.record.id);
    assert.ok(history[0].deletedAt);
    assert.match(history[0].replacedReason ?? "", /provider changed \(provider-a -> provider-b\)/);
  });

  test("cliSandbox sync-back refuses a sandbox recorded under a different provider", async () => {
    const stateRoot = mkTemp();
    const now = new Date("2026-12-05T12:00:00Z");
    const { runDir } = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 10,
      configSnapshot: { execution: { backend: "boat" } },
      now,
    });
    upsertPrState(runDir, "acme/app", 12, {
      sandbox: {
        provider: "other-vm",
        id: "ov_99",
        name: "rud-other",
        snapshot: "img",
        type: "default",
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
        worktreeDir: "/tmp/wt",
        syncedCommit: "1111111111111111111111111111111111111111",
      },
    });
    const mock = createMockProvider({ id: "boat", displayName: "boat.dev" });
    await assert.rejects(
      () => cliSandbox(["sync-back", "--run-dir", runDir, "--repo", "acme/app", "--pr", "12"], { provider: mock.provider }),
      /belongs to provider "other-vm", not "boat"/,
    );
  });

  test("sweepRunSandboxes skips local runs and deletes live sandboxes via injected provider", async () => {
    const stateRoot = mkTemp();
    const now = new Date("2026-12-05T12:00:00Z");
    const local = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 10,
      now,
    });
    assert.equal(await sweepRunSandboxes(local.runDir), undefined);

    const remote = initRun({
      stateRoot,
      mode: "dry-run",
      repos: ["acme/app"],
      configSources: [],
      keepRuns: 10,
      now,
    });
    const mock = createMockProvider({ id: "mock-vm", displayName: "MockVM" });
    mock.live.set("mv_1", { id: "mv_1", name: "rud-live", state: "ready", createdAt: now.toISOString() });
    upsertPrState(remote.runDir, "acme/app", 1, {
      sandbox: {
        provider: "mock-vm",
        id: "mv_1",
        name: "rud-live",
        snapshot: "mock-base",
        type: "m1",
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
        worktreeDir: "/tmp/wt",
      },
    });
    const swept = await sweepRunSandboxes(remote.runDir, { provider: mock.provider });
    assert.deepEqual(swept, { deleted: ["mv_1"], failed: [] });
    assert.ok(readPrState(remote.runDir, "acme/app", 1)?.sandbox?.deletedAt);
  });
});

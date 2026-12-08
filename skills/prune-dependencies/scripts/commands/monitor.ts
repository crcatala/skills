import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getBoolFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
  UsageError,
} from "../lib/args.ts";
import { getStateRoot, loadConfig } from "../lib/config.ts";
import { isSafeSegment } from "../lib/monitor/data.ts";
import { runMonitorTui } from "../lib/monitor/tui.ts";
import {
  monitorRecordPath,
  startMonitorWebServer,
  stopRecordedWebMonitor,
  writeReadyFile,
} from "../lib/monitor/web.ts";

export async function cliMonitor(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv, {
    booleanFlags: ["web", "stop", "demo", "sim", "once", "no-color", "help"],
    valueFlags: [
      "run",
      "run-dir",
      "port",
      "state-root",
      "refresh-ms",
      "config",
      "ready-file",
    ],
  });

  if (getBoolFlag(flags, "help")) {
    console.log(
      [
        "Usage:",
        "  cli.ts monitor [--run <id> | --run-dir <path>] [--state-root <path>] [--once] [--no-color]",
        "  cli.ts monitor --web [--port <p>] [--run <id>] [--state-root <path>]",
        "  cli.ts monitor --web --demo [--port <p>] [--no-sim]",
        "  cli.ts monitor --demo [--once] [--no-sim]",
        "  cli.ts monitor --stop [--state-root <path>]",
        "",
        "Options:",
        "  --run <id>            Run ID to monitor (default: latest run in state root)",
        "  --run-dir <path>      Explicit run directory (TUI mode)",
        "  --web                 Start localhost (127.0.0.1) HTTP + SSE dashboard server",
        "  --demo                Seed an isolated temporary multi-repo fleet fixture with live updates",
        "  --no-sim              Disable periodic live updates in --demo mode",
        "  --stop                Stop a detached --web monitor recorded in state root",
        "  --port <p>            Port for --web mode (default: monitor.web_port or 0 for ephemeral)",
        "  --state-root <path>   Override XDG state root directory",
        "  --once                Render a single TUI snapshot and exit (also default on non-TTY)",
        "  --no-color            Disable ANSI colors in TUI output",
        "  --refresh-ms <ms>     Watcher poll fallback interval in milliseconds (default: 1000)",
        "  --config <path>       Explicit config JSON path",
        "  --ready-file <path>   Write JSON { url, port, pid } once --web server is listening",
      ].join("\n"),
    );
    return;
  }

  const cfg = loadConfig({ configPath: getStringFlag(flags, "config") });
  const demoMode = getBoolFlag(flags, "demo") === true;
  const simEnabled = getBoolFlag(flags, "sim") !== false;
  const explicitStateRoot = getStringFlag(flags, "state-root");
  const recordStateRoot = explicitStateRoot ?? getStateRoot();
  let stateRoot = recordStateRoot;
  let runIdFlag = getStringFlag(flags, "run");
  const runDirFlag = getStringFlag(flags, "run-dir");
  const refreshMs = getNumberFlag(flags, "refresh-ms") ?? 1000;

  if (getBoolFlag(flags, "stop")) {
    const result = await stopRecordedWebMonitor(recordStateRoot, {
      demo: demoMode,
      explicitStateRoot: Boolean(explicitStateRoot),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  let demoTempDir: string | null = null;
  let stopSim: (() => void) | null = null;
  let demoActiveRunDir: string | null = null;
  let demoAuditRunDir: string | undefined;
  let startDemoSimulationFn:
    | ((runDir: string, intervalMs?: number, auditRunDir?: string) => () => void)
    | null = null;
  if (demoMode) {
    // Lazily load demo fixtures only when --demo is requested.
    const demo = await import("../lib/demo-fixture.ts");
    demoTempDir = mkdtempSync(join(tmpdir(), "prune-deps-monitor-demo-"));
    stateRoot = demoTempDir;
    const seeded = demo.seedDemoState(demoTempDir);
    demoActiveRunDir = seeded.activeRunDir;
    demoAuditRunDir = seeded.auditRunDir;
    startDemoSimulationFn = demo.startDemoSimulation;
    if (!runIdFlag) runIdFlag = seeded.activeRunId;
  }

  const cleanupDemo = () => {
    stopSim?.();
    stopSim = null;
    if (demoTempDir) {
      try {
        rmSync(demoTempDir, { recursive: true, force: true });
      } catch {
        // Best-effort temp dir cleanup.
      }
      demoTempDir = null;
    }
  };

  try {
    if (getBoolFlag(flags, "web")) {
      if (runIdFlag && !isSafeSegment(runIdFlag)) {
        throw new UsageError(`Invalid --run "${runIdFlag}"`);
      }
      const port = getNumberFlag(flags, "port") ?? cfg.monitor.web_port;
      const handle = await startMonitorWebServer({
        stateRoot,
        port,
        defaultRunId: runIdFlag,
        demo: demoMode,
        pollIntervalMs: refreshMs,
      });

      const displayUrl = runIdFlag
        ? `${handle.url}/#run=${encodeURIComponent(runIdFlag)}`
        : handle.url;
      console.log(`Prune monitor web dashboard listening on ${displayUrl}`);
      if (demoMode) {
        console.log(
          `Demo mode: synthetic multi-repo fleet fixture in ${stateRoot}${simEnabled ? " (live simulation active; pass --no-sim for static)" : " (static snapshot)"}`,
        );
        if (simEnabled && demoActiveRunDir && startDemoSimulationFn) {
          stopSim = startDemoSimulationFn(demoActiveRunDir, undefined, demoAuditRunDir);
        }
      } else {
        console.log(`API base: ${handle.url}/api/runs (bound strictly to 127.0.0.1)`);
      }

      const readyPayload = {
        url: displayUrl,
        baseUrl: handle.url,
        host: handle.host,
        port: handle.port,
        pid: process.pid,
        nonce: handle.nonce,
        stateRoot,
        demo: demoMode,
        ...(runIdFlag ? { runId: runIdFlag } : {}),
        startedAt: new Date().toISOString(),
      };
      const stateReadyPath = monitorRecordPath(
        demoMode && !explicitStateRoot ? undefined : recordStateRoot,
        demoMode,
      );
      writeReadyFile(stateReadyPath, readyPayload);

      const readyFile = getStringFlag(flags, "ready-file");
      if (readyFile) {
        writeReadyFile(readyFile, readyPayload);
      }

      await new Promise<void>((resolve) => {
        const shutdown = () => {
          stopSim?.();
          stopSim = null;
          try {
            if (existsSync(stateReadyPath)) {
              const cur = JSON.parse(readFileSync(stateReadyPath, "utf8")) as { pid?: number };
              if (cur.pid === process.pid) {
                rmSync(stateReadyPath, { force: true });
              }
            }
          } catch {
            // Best-effort cleanup.
          }
          void handle.close().finally(resolve);
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
      return;
    }

    // TUI mode
    const isTty = Boolean(process.stdout.isTTY);
    const once = getBoolFlag(flags, "once") === true || !isTty;
    const noColor =
      getBoolFlag(flags, "no-color") === true ||
      Boolean(process.env.NO_COLOR) ||
      !isTty;
    await runMonitorTui({
      stateRoot,
      runId: runIdFlag,
      runDir: runDirFlag,
      once,
      ansi: !noColor,
      refreshMs,
      onStartLive: () => {
        if (demoMode && simEnabled && demoActiveRunDir && startDemoSimulationFn) {
          stopSim = startDemoSimulationFn(demoActiveRunDir, undefined, demoAuditRunDir);
        }
      },
    });
  } finally {
    cleanupDemo();
  }
}

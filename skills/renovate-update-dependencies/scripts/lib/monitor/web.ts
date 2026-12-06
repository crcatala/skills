/**
 * Standalone localhost (127.0.0.1) HTTP + SSE dashboard server for
 * `cli.ts monitor --web` and `--stop`.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UsageError } from "../args.ts";
import { runsDir } from "../state.ts";
import {
  ALLOWED_ARTIFACTS,
  ALLOWED_LOG_KINDS,
  buildRunDetail,
  isLoopbackHostHeader,
  isSafeSegment,
  listRuns,
  MAX_ARTIFACT_BYTES,
  MAX_LOG_BYTES,
  MAX_PROOF_BYTES,
  PROOF_MIME_BY_EXT,
  resolveContainedPath,
  RunWatcher,
} from "./data.ts";

const DASHBOARD_HTML_PATH = fileURLToPath(
  new URL("../../assets/dashboard.html", import.meta.url),
);

const DASHBOARD_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

const SVG_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headOnly = false,
): void {
  const payload = `${JSON.stringify(body, null, 2)}\n`;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (headOnly) {
    res.end();
  } else {
    res.end(payload);
  }
}

function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  headOnly = false,
): void {
  sendJson(res, status, { error: message }, headOnly);
}

function hasRawTraversal(rawPathname: string): boolean {
  if (
    rawPathname.includes("\0") ||
    /%00/i.test(rawPathname) ||
    rawPathname.includes("\\") ||
    /%5c/i.test(rawPathname) ||
    /%2f/i.test(rawPathname)
  ) {
    return true;
  }
  const parts = rawPathname.split("/");
  for (const part of parts) {
    if (!part) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return true;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return true;
    }
  }
  return false;
}

function decodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isSafeSegment(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function readTailLog(
  filePath: string,
  tailLines: number,
): { text: string; sizeBytes: number; truncated: boolean } {
  const st = statSync(filePath);
  const sizeBytes = st.size;
  const readSize = Math.min(sizeBytes, MAX_LOG_BYTES);
  const startOffset = sizeBytes - readSize;
  const buf = Buffer.alloc(readSize);
  let bytesRead = 0;
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    if (readSize > 0) {
      bytesRead = readSync(fd, buf, 0, readSize, startOffset);
    }
  } finally {
    if (fd !== null) closeSync(fd);
  }
  let text = buf.subarray(0, bytesRead).toString("utf8");
  let truncated = startOffset > 0;
  if (tailLines > 0) {
    const lines = text.split("\n");
    if (lines.length > tailLines) {
      text = lines.slice(lines.length - tailLines).join("\n");
      truncated = true;
    }
  }
  return { text, sizeBytes, truncated };
}

export interface MonitorWebServerOptions {
  stateRoot: string;
  port?: number;
  defaultRunId?: string;
  pollIntervalMs?: number;
  keepaliveMs?: number;
  dashboardHtmlPath?: string;
}

export interface MonitorWebServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export async function startMonitorWebServer(
  options: MonitorWebServerOptions,
): Promise<MonitorWebServerHandle> {
  const host = "127.0.0.1";
  const requestedPort = options.port ?? 0;
  if (
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  ) {
    throw new UsageError(
      `Invalid --port "${String(requestedPort)}" (expected integer 0..65535)`,
    );
  }

  const stateRoot = options.stateRoot;
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 500);
  const keepaliveMs = Math.max(500, options.keepaliveMs ?? 15_000);
  const htmlPath = options.dashboardHtmlPath ?? DASHBOARD_HTML_PATH;

  const activeCleanups = new Set<() => void>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? "GET").toUpperCase();
    const headOnly = method === "HEAD";
    try {
      if (method !== "GET" && method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        sendError(res, 405, `Method ${method} not allowed`);
        return;
      }

      if (!isLoopbackHostHeader(req.headers.host)) {
        sendError(res, 403, "Forbidden Host header", headOnly);
        return;
      }

      const rawUrl = req.url ?? "/";
      const qIdx = rawUrl.indexOf("?");
      const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
      const rawQuery = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1);

      if (hasRawTraversal(rawPath)) {
        sendError(res, 400, "Invalid path", headOnly);
        return;
      }

      const query = new URLSearchParams(rawQuery);
      const segments = rawPath
        .split("/")
        .filter((s) => s.length > 0);

      // 1. Dashboard HTML
      if (segments.length === 0 || (segments.length === 1 && segments[0] === "index.html")) {
        let html: string;
        try {
          html = readFileSync(htmlPath, "utf8");
        } catch {
          sendError(res, 500, "Dashboard asset not found", headOnly);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy": DASHBOARD_CSP,
        });
        if (headOnly) {
          res.end();
        } else {
          res.end(html);
        }
        return;
      }

      // 2. API routes: /api/runs...
      if (segments[0] !== "api" || segments[1] !== "runs") {
        sendError(res, 404, "Not found", headOnly);
        return;
      }

      // GET /api/runs
      if (segments.length === 2) {
        const runs = listRuns(stateRoot);
        const defaultRunId =
          options.defaultRunId && runs.some((r) => r.runId === options.defaultRunId)
            ? options.defaultRunId
            : runs[0]?.runId ?? null;
        sendJson(res, 200, { defaultRunId, runs }, headOnly);
        return;
      }

      // Validate :id and resolve run directory strictly inside runsDir(stateRoot)
      const runId = decodeSegment(segments[2]);
      if (!runId) {
        sendError(res, 400, "Invalid run ID", headOnly);
        return;
      }
      const runCheck = resolveContainedPath(runsDir(stateRoot), [runId], "dir");
      if (!runCheck.ok || !runCheck.path) {
        sendError(res, runCheck.status, runCheck.error ?? "Run not found", headOnly);
        return;
      }
      const runDir = runCheck.path;

      // GET /api/runs/:id
      if (segments.length === 3) {
        const detail = buildRunDetail(runDir, runId);
        sendJson(res, 200, detail, headOnly);
        return;
      }

      // GET /api/runs/:id/events (SSE)
      if (segments.length === 4 && segments[3] === "events") {
        if (headOnly) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-store, no-transform",
            "X-Content-Type-Options": "nosniff",
          });
          res.end();
          return;
        }

        const lastIdRaw = req.headers["last-event-id"] ?? query.get("lastEventId");
        const lastEventId =
          typeof lastIdRaw === "string" && /^\d+$/.test(lastIdRaw)
            ? Number.parseInt(lastIdRaw, 10)
            : 0;

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store, no-transform",
          Connection: "keep-alive",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.flushHeaders?.();

        const writeSse = (eventName: string, data: unknown, id?: number): void => {
          if (res.writableEnded || res.destroyed) return;
          const lines: string[] = [];
          if (id !== undefined) lines.push(`id: ${id}`);
          lines.push(`event: ${eventName}`);
          lines.push(`data: ${JSON.stringify(data)}`);
          res.write(`${lines.join("\n")}\n\n`);
        };

        const watcher = new RunWatcher({
          runDir,
          runId,
          pollIntervalMs,
          onEvent: (seq, ev) => {
            writeSse("run-event", ev, seq);
          },
          onSnapshot: (snap) => {
            writeSse("snapshot", snap);
          },
        });

        const { events, snapshot } = watcher.start();
        writeSse("snapshot", snapshot);
        for (const item of events) {
          if (item.seq > lastEventId) {
            writeSse("run-event", item.event, item.seq);
          }
        }

        const keepalive = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(": keepalive\n\n");
          }
        }, keepaliveMs);
        keepalive.unref?.();

        const cleanup = () => {
          activeCleanups.delete(cleanup);
          clearInterval(keepalive);
          watcher.close();
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        };
        activeCleanups.add(cleanup);
        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      // Per-PR endpoints: /api/runs/:id/prs/:prId/...
      if (segments.length >= 6 && segments[3] === "prs") {
        const prId = decodeSegment(segments[4]);
        if (!prId) {
          sendError(res, 400, "Invalid PR ID", headOnly);
          return;
        }
        const prsRootCheck = resolveContainedPath(runDir, ["prs"], "dir");
        if (!prsRootCheck.ok || !prsRootCheck.path) {
          sendError(
            res,
            prsRootCheck.status,
            prsRootCheck.error ?? "PRs directory not found",
            headOnly,
          );
          return;
        }
        const prDirCheck = resolveContainedPath(prsRootCheck.path, [prId], "dir");
        if (!prDirCheck.ok || !prDirCheck.path) {
          sendError(
            res,
            prDirCheck.status,
            prDirCheck.error ?? "PR directory not found",
            headOnly,
          );
          return;
        }
        const prDir = prDirCheck.path;

        // GET /api/runs/:id/prs/:prId/log?kind=worker|verifier[&tail=500][&stream=1]
        if (segments.length === 6 && segments[5] === "log") {
          const kind = query.get("kind") ?? "worker";
          if (!ALLOWED_LOG_KINDS.has(kind)) {
            sendError(res, 400, `Invalid log kind "${kind}" (expected worker or verifier)`, headOnly);
            return;
          }
          const fileName = `${kind}.log`;
          const streamMode = query.get("stream") === "1" || query.get("stream") === "true";

          if (streamMode && !headOnly) {
            const initialCheck = resolveContainedPath(prDir, [fileName], "file");
            if (!initialCheck.ok && initialCheck.status === 403) {
              sendError(res, 403, initialCheck.error ?? "Forbidden");
              return;
            }

            const lastOffsetRaw = req.headers["last-event-id"] ?? query.get("offset");
            let offset =
              typeof lastOffsetRaw === "string" && /^\d+$/.test(lastOffsetRaw)
                ? Number.parseInt(lastOffsetRaw, 10)
                : 0;
            const resumedFromClient = offset > 0;

            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-store, no-transform",
              Connection: "keep-alive",
              "X-Content-Type-Options": "nosniff",
            });
            res.flushHeaders?.();

            const pushChunk = (): void => {
              if (res.writableEnded || res.destroyed) return;
              const check = resolveContainedPath(prDir, [fileName], "file");
              if (!check.ok || !check.path) return;
              let st: ReturnType<typeof statSync>;
              try {
                st = statSync(check.path);
              } catch {
                return;
              }
              if (st.size < offset) {
                offset = 0;
                res.write(`id: 0\nevent: reset\ndata: {}\n\n`);
              }
              if (st.size === offset) return;
              // On initial connect (not resuming), cap replay to last MAX_LOG_BYTES.
              if (!resumedFromClient && offset === 0 && st.size > MAX_LOG_BYTES) {
                offset = st.size - MAX_LOG_BYTES;
              }
              const len = Math.min(st.size - offset, MAX_LOG_BYTES);
              const buf = Buffer.alloc(len);
              let read = 0;
              let fd: number | null = null;
              try {
                fd = openSync(check.path, "r");
                read = readSync(fd, buf, 0, len, offset);
              } catch {
                return;
              } finally {
                if (fd !== null) closeSync(fd);
              }
              if (read > 0) {
                offset += read;
                res.write(
                  `id: ${offset}\nevent: log\ndata: ${JSON.stringify({ chunk: buf.subarray(0, read).toString("utf8"), offset })}\n\n`,
                );
              }
            };

            pushChunk();

            let watcher: FSWatcher | null = null;
            try {
              watcher = watch(prDir, { persistent: false }, () => pushChunk());
              watcher.on("error", () => {
                watcher?.close();
                watcher = null;
              });
            } catch {
              // Polling handles fallback.
            }

            const poll = setInterval(pushChunk, pollIntervalMs);
            poll.unref?.();
            const keepalive = setInterval(() => {
              if (!res.writableEnded && !res.destroyed) {
                res.write(": keepalive\n\n");
              }
            }, keepaliveMs);
            keepalive.unref?.();

            const cleanup = () => {
              activeCleanups.delete(cleanup);
              clearInterval(poll);
              clearInterval(keepalive);
              try {
                watcher?.close();
              } catch {
                // Ignore.
              }
              if (!res.writableEnded && !res.destroyed) {
                res.end();
              }
            };
            activeCleanups.add(cleanup);
            req.on("close", cleanup);
            res.on("close", cleanup);
            return;
          }

          const logCheck = resolveContainedPath(prDir, [fileName], "file");
          if (!logCheck.ok || !logCheck.path) {
            sendError(res, logCheck.status, logCheck.error ?? "Log file not found", headOnly);
            return;
          }

          const tailRaw = query.get("tail");
          let tailLines = 500;
          if (tailRaw !== null) {
            const parsed = Number.parseInt(tailRaw, 10);
            if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10_000) {
              sendError(res, 400, "Invalid tail parameter", headOnly);
              return;
            }
            tailLines = parsed;
          }

          const { text, sizeBytes, truncated } = readTailLog(logCheck.path, tailLines);
          res.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "X-Log-Size": String(sizeBytes),
            "X-Log-Truncated": truncated ? "1" : "0",
          });
          if (headOnly) {
            res.end();
          } else {
            res.end(text);
          }
          return;
        }

        // GET /api/runs/:id/prs/:prId/artifact/:name
        if (segments.length === 7 && segments[5] === "artifact") {
          const name = decodeSegment(segments[6]);
          if (!name || !ALLOWED_ARTIFACTS.has(name)) {
            sendError(
              res,
              400,
              "Invalid artifact name (expected research.md, assessment.md, verifier.md, or verifier.json)",
              headOnly,
            );
            return;
          }

          const artCheck = resolveContainedPath(prDir, [name], "file");
          if (!artCheck.ok || !artCheck.path) {
            sendError(
              res,
              artCheck.status,
              artCheck.error ?? "Artifact not found",
              headOnly,
            );
            return;
          }

          const st = statSync(artCheck.path);
          if (st.size > MAX_ARTIFACT_BYTES) {
            sendError(res, 413, "Artifact exceeds size limit", headOnly);
            return;
          }

          const content = readFileSync(artCheck.path, "utf8");
          const contentType = name.endsWith(".json")
            ? "application/json; charset=utf-8"
            : "text/plain; charset=utf-8";
          res.writeHead(200, {
            "Content-Type": contentType,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          if (headOnly) {
            res.end();
          } else {
            res.end(content);
          }
          return;
        }

        // GET /api/runs/:id/prs/:prId/proof/:file
        if (segments.length === 7 && segments[5] === "proof") {
          const fileName = decodeSegment(segments[6]);
          if (!fileName) {
            sendError(res, 400, "Invalid proof filename", headOnly);
            return;
          }

          const proofDirCheck = resolveContainedPath(prDir, ["proof"], "dir");
          if (!proofDirCheck.ok || !proofDirCheck.path) {
            sendError(
              res,
              proofDirCheck.status,
              proofDirCheck.error ?? "Proof directory not found",
              headOnly,
            );
            return;
          }

          const fileCheck = resolveContainedPath(proofDirCheck.path, [fileName], "file");
          if (!fileCheck.ok || !fileCheck.path) {
            sendError(
              res,
              fileCheck.status,
              fileCheck.error ?? "Proof file not found",
              headOnly,
            );
            return;
          }

          const st = statSync(fileCheck.path);
          if (st.size > MAX_PROOF_BYTES) {
            sendError(res, 413, "Proof file exceeds size limit", headOnly);
            return;
          }

          const ext = extname(fileName).toLowerCase();
          const mapped = PROOF_MIME_BY_EXT[ext];
          const headers: Record<string, string> = {
            "Content-Type": mapped?.mime ?? "application/octet-stream",
            "Content-Length": String(st.size),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          };
          if (mapped?.isSvg) {
            headers["Content-Security-Policy"] = SVG_SANDBOX_CSP;
          } else if (!mapped) {
            headers["Content-Disposition"] = `attachment; filename="${fileName}"`;
            headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
          }

          res.writeHead(200, headers);
          if (headOnly) {
            res.end();
          } else {
            res.end(readFileSync(fileCheck.path));
          }
          return;
        }
      }

      sendError(res, 404, "Not found", headOnly);
    } catch {
      if (!res.headersSent) {
        sendError(res, 500, "Internal server error", headOnly);
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const url = `http://${host}:${actualPort}`;

  const close = async (): Promise<void> => {
    for (const cleanup of Array.from(activeCleanups)) {
      cleanup();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return { server, host, port: actualPort, url, close };
}

export function writeReadyFile(filePath: string, payload: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

export async function stopRecordedWebMonitor(stateRoot: string): Promise<{
  stopped: boolean;
  pid?: number;
  message: string;
}> {
  const stateReadyPath = join(stateRoot, "monitor-web.json");
  if (!existsSync(stateReadyPath)) {
    return { stopped: false, message: `No active web monitor recorded in ${stateRoot}` };
  }
  let record: { pid?: number; baseUrl?: string };
  try {
    record = JSON.parse(readFileSync(stateReadyPath, "utf8")) as {
      pid?: number;
      baseUrl?: string;
    };
  } catch {
    rmSync(stateReadyPath, { force: true });
    return { stopped: false, message: "Removed invalid monitor-web.json record" };
  }

  const pid = record.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    rmSync(stateReadyPath, { force: true });
    return { stopped: false, message: "Removed invalid PID from monitor-web.json" };
  }

  // Verify the recorded URL is actually our loopback monitor before signaling PID.
  let verifiedLoopback = false;
  if (typeof record.baseUrl === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(record.baseUrl)) {
    try {
      const resp = await fetch(`${record.baseUrl}/api/runs`, {
        signal: AbortSignal.timeout(800),
      });
      verifiedLoopback = resp.ok;
    } catch {
      verifiedLoopback = false;
    }
  }

  if (!verifiedLoopback) {
    rmSync(stateReadyPath, { force: true });
    return {
      stopped: false,
      pid,
      message: `Recorded web monitor (pid ${pid}) is no longer responding; cleaned up stale record`,
    };
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Already exited.
  }
  rmSync(stateReadyPath, { force: true });
  return { stopped: true, pid, message: `Stopped web monitor (pid ${pid})` };
}

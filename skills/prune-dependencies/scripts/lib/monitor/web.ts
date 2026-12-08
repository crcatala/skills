/**
 * Standalone localhost (127.0.0.1) HTTP + SSE dashboard server for
 * `cli.ts monitor --web` and `--stop`.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { UsageError } from "../args.ts";
import { redactSecrets } from "../security.ts";
import { runsDir } from "../state.ts";
import {
  ALLOWED_ARTIFACTS,
  ALLOWED_LOG_KINDS,
  buildRunDetail,
  findUsedSurface,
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

const CLI_SCRIPT_PATH = fileURLToPath(new URL("../../cli.ts", import.meta.url));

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
  if (headOnly) res.end();
  else res.end(payload);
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
  return { text: redactSecrets(text), sizeBytes, truncated };
}

export interface MonitorWebServerOptions {
  stateRoot: string;
  port?: number;
  defaultRunId?: string;
  demo?: boolean;
  pollIntervalMs?: number;
  keepaliveMs?: number;
  dashboardHtmlPath?: string;
}

export interface MonitorWebServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  nonce: string;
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

  const stateRoot = resolve(options.stateRoot);
  const demo = Boolean(options.demo);
  const nonce = randomBytes(16).toString("hex");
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
      const segments = rawPath.split("/").filter((s) => s.length > 0);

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
        if (headOnly) res.end();
        else res.end(html);
        return;
      }

      // 2. Cheap identity / health check (never reads run files, so unhealthy runs never break --stop)
      if (segments.length === 2 && segments[0] === "api" && segments[1] === "health") {
        sendJson(
          res,
          200,
          { ok: true, pid: process.pid, nonce, stateRoot, demo },
          headOnly,
        );
        return;
      }

      // 3. API routes: /api/runs...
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
            : (runs[0]?.runId ?? null);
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
          onEvent: (seq, ev) => writeSse("run-event", ev, seq),
          onSnapshot: (snap) => writeSse("snapshot", snap),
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

      // Per-repo inventory: GET /api/runs/:id/repos/:repoId/inventory
      if (segments.length === 6 && segments[3] === "repos" && segments[5] === "inventory") {
        const repoId = decodeSegment(segments[4]);
        if (!repoId) {
          sendError(res, 400, "Invalid repo ID", headOnly);
          return;
        }
        const reposRootCheck = resolveContainedPath(runDir, ["repos"], "dir");
        if (!reposRootCheck.ok || !reposRootCheck.path) {
          sendError(res, reposRootCheck.status, reposRootCheck.error ?? "Not found", headOnly);
          return;
        }
        const repoDirCheck = resolveContainedPath(reposRootCheck.path, [repoId], "dir");
        if (!repoDirCheck.ok || !repoDirCheck.path) {
          sendError(res, repoDirCheck.status, repoDirCheck.error ?? "Not found", headOnly);
          return;
        }
        const invCheck = resolveContainedPath(repoDirCheck.path, ["inventory.md"], "file");
        if (!invCheck.ok || !invCheck.path) {
          sendError(res, invCheck.status, invCheck.error ?? "Inventory not found", headOnly);
          return;
        }
        const st = statSync(invCheck.path);
        if (st.size > MAX_ARTIFACT_BYTES) {
          sendError(res, 413, "Inventory exceeds size limit", headOnly);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        if (headOnly) res.end();
        else res.end(redactSecrets(readFileSync(invCheck.path, "utf8")));
        return;
      }

      // Per-candidate endpoints: /api/runs/:id/candidates/:candId/...
      if (segments.length >= 6 && segments[3] === "candidates") {
        const candId = decodeSegment(segments[4]);
        if (!candId) {
          sendError(res, 400, "Invalid candidate ID", headOnly);
          return;
        }
        const candsRootCheck = resolveContainedPath(runDir, ["candidates"], "dir");
        if (!candsRootCheck.ok || !candsRootCheck.path) {
          sendError(
            res,
            candsRootCheck.status,
            candsRootCheck.error ?? "Candidates directory not found",
            headOnly,
          );
          return;
        }
        const candDirCheck = resolveContainedPath(candsRootCheck.path, [candId], "dir");
        if (!candDirCheck.ok || !candDirCheck.path) {
          sendError(
            res,
            candDirCheck.status,
            candDirCheck.error ?? "Candidate directory not found",
            headOnly,
          );
          return;
        }
        const candDir = candDirCheck.path;

        // GET /api/runs/:id/candidates/:candId/log?kind=worker|verifier[&tail=500][&stream=1]
        if (segments.length === 6 && segments[5] === "log") {
          const kind = query.get("kind") ?? "worker";
          if (!ALLOWED_LOG_KINDS.has(kind)) {
            sendError(
              res,
              400,
              `Invalid log kind "${kind}" (expected worker or verifier)`,
              headOnly,
            );
            return;
          }
          const fileName = `${kind}.log`;
          const streamMode = query.get("stream") === "1" || query.get("stream") === "true";

          if (streamMode && !headOnly) {
            const initialCheck = resolveContainedPath(candDir, [fileName], "file");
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

            const decoder = new StringDecoder("utf8");
            let pendingLine = "";

            const emitLineText = (text: string): void => {
              if (!text || res.writableEnded || res.destroyed) return;
              res.write(
                `id: ${offset}\nevent: log\ndata: ${JSON.stringify({
                  chunk: redactSecrets(text),
                  offset,
                })}\n\n`,
              );
            };

            const pushChunk = (): void => {
              if (res.writableEnded || res.destroyed) return;
              const check = resolveContainedPath(candDir, [fileName], "file");
              if (!check.ok || !check.path) return;
              let st: ReturnType<typeof statSync>;
              try {
                st = statSync(check.path);
              } catch {
                return;
              }
              if (st.size < offset) {
                offset = 0;
                pendingLine = "";
                decoder.end();
                res.write(`id: 0\nevent: reset\ndata: {}\n\n`);
              }
              if (st.size === offset) {
                if (pendingLine) {
                  const flushed = pendingLine;
                  pendingLine = "";
                  emitLineText(flushed);
                }
                return;
              }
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
                const decoded = pendingLine + decoder.write(buf.subarray(0, read));
                const lastNl = decoded.lastIndexOf("\n");
                if (lastNl >= 0) {
                  const complete = decoded.slice(0, lastNl + 1);
                  pendingLine = decoded.slice(lastNl + 1);
                  emitLineText(complete);
                } else if (offset >= st.size && decoded.length > 0) {
                  pendingLine = "";
                  emitLineText(decoded);
                } else {
                  pendingLine = decoded;
                }
              }
            };

            pushChunk();

            let watcher: FSWatcher | null = null;
            try {
              watcher = watch(candDir, { persistent: false }, () => pushChunk());
              watcher.on("error", () => {
                watcher?.close();
                watcher = null;
              });
            } catch {
              // Polling fallback handles updates.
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

          const logCheck = resolveContainedPath(candDir, [fileName], "file");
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
          if (headOnly) res.end();
          else res.end(text);
          return;
        }

        // GET /api/runs/:id/candidates/:candId/artifact/:name
        if (segments.length === 7 && segments[5] === "artifact") {
          const name = decodeSegment(segments[6]);
          if (!name || !ALLOWED_ARTIFACTS.has(name)) {
            sendError(
              res,
              400,
              "Invalid artifact name (expected used-surface.md, verifier.md, or verifier.json)",
              headOnly,
            );
            return;
          }

          const usedSurface = name === "used-surface.md" ? findUsedSurface(candDir) : null;
          const artCheck = usedSurface
            ? { ok: true, status: 200, path: usedSurface }
            : resolveContainedPath(candDir, [name], "file");
          if (!artCheck.ok || !artCheck.path) {
            sendError(res, artCheck.status, artCheck.error ?? "Artifact not found", headOnly);
            return;
          }

          const st = statSync(artCheck.path);
          if (st.size > MAX_ARTIFACT_BYTES) {
            sendError(res, 413, "Artifact exceeds size limit", headOnly);
            return;
          }

          const content = redactSecrets(readFileSync(artCheck.path, "utf8"));
          const contentType = name.endsWith(".json")
            ? "application/json; charset=utf-8"
            : "text/plain; charset=utf-8";
          res.writeHead(200, {
            "Content-Type": contentType,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          if (headOnly) res.end();
          else res.end(content);
          return;
        }

        // GET /api/runs/:id/candidates/:candId/proof/:file
        if (segments.length === 7 && segments[5] === "proof") {
          const fileName = decodeSegment(segments[6]);
          if (!fileName) {
            sendError(res, 400, "Invalid proof filename", headOnly);
            return;
          }

          const proofDirCheck = resolveContainedPath(candDir, ["proof"], "dir");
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
            sendError(res, fileCheck.status, fileCheck.error ?? "Proof file not found", headOnly);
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

          if (headOnly) {
            headers["Content-Length"] = String(st.size);
            res.writeHead(200, headers);
            res.end();
            return;
          }

          if (mapped && !mapped.isImage) {
            const body = Buffer.from(redactSecrets(readFileSync(fileCheck.path, "utf8")), "utf8");
            headers["Content-Length"] = String(body.length);
            res.writeHead(200, headers);
            res.end(body);
          } else {
            const body = readFileSync(fileCheck.path);
            headers["Content-Length"] = String(body.length);
            res.writeHead(200, headers);
            res.end(body);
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

  return { server, host, port: actualPort, url, nonce, close };
}

export function monitorRecordPath(stateRoot: string | undefined, demo: boolean): string {
  if (demo) {
    return stateRoot
      ? join(resolve(stateRoot), "monitor-web-demo.json")
      : join(tmpdir(), "prune-deps-monitor-web-demo.json");
  }
  return join(resolve(stateRoot!), "monitor-web.json");
}

export function writeReadyFile(filePath: string, payload: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

interface HealthResponse {
  ok?: boolean;
  pid?: number;
  nonce?: string;
  stateRoot?: string;
  demo?: boolean;
}

async function fetchMonitorHealth(baseUrl: string, timeoutMs = 800): Promise<HealthResponse | null> {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) return null;
  try {
    const resp = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as HealthResponse;
    return data && data.ok === true ? data : null;
  } catch {
    return null;
  }
}

async function stopMonitorRecordAt(recordPath: string): Promise<{
  stopped: boolean;
  pid?: number;
  message: string;
}> {
  if (!existsSync(recordPath)) {
    return { stopped: false, message: `No active web monitor recorded at ${recordPath}` };
  }
  let record: { pid?: number; baseUrl?: string; nonce?: string; demo?: boolean };
  try {
    record = JSON.parse(readFileSync(recordPath, "utf8")) as {
      pid?: number;
      baseUrl?: string;
      nonce?: string;
      demo?: boolean;
    };
  } catch {
    rmSync(recordPath, { force: true });
    return { stopped: false, message: `Removed invalid monitor record (${recordPath})` };
  }

  const pid = record.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    rmSync(recordPath, { force: true });
    return { stopped: false, message: "Removed invalid PID from monitor record" };
  }

  const health =
    typeof record.baseUrl === "string" ? await fetchMonitorHealth(record.baseUrl) : null;

  const identityMatches =
    health !== null &&
    health.pid === pid &&
    (record.nonce ? health.nonce === record.nonce : true);

  if (!identityMatches) {
    rmSync(recordPath, { force: true });
    return {
      stopped: false,
      pid,
      message: health
        ? `Listener at ${record.baseUrl} did not match recorded monitor identity (pid ${pid}); refused to signal and removed stale record`
        : `Recorded web monitor (pid ${pid}) is no longer responding; cleaned up stale record`,
    };
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      rmSync(recordPath, { force: true });
      return {
        stopped: false,
        pid,
        message: `Recorded web monitor (pid ${pid}) already exited; cleaned up stale record`,
      };
    }
    return {
      stopped: false,
      pid,
      message: `Failed to stop web monitor (pid ${pid}): ${(err as Error).message}`,
    };
  }
  rmSync(recordPath, { force: true });
  return {
    stopped: true,
    pid,
    message: `Stopped ${record.demo ? "demo " : ""}web monitor (pid ${pid})`,
  };
}

export async function stopRecordedWebMonitor(
  stateRoot: string,
  options: { demo?: boolean; explicitStateRoot?: boolean } = {},
): Promise<{
  stopped: boolean;
  pid?: number;
  message: string;
}> {
  if (options.demo) {
    const demoPath = monitorRecordPath(
      options.explicitStateRoot ? stateRoot : undefined,
      true,
    );
    return stopMonitorRecordAt(demoPath);
  }
  const realPath = monitorRecordPath(stateRoot, false);
  if (existsSync(realPath)) {
    return stopMonitorRecordAt(realPath);
  }
  // If no real monitor is recorded, fall back to a demo record so
  // `monitor --demo --web` followed by `monitor --stop` still cleans up.
  const demoPath = monitorRecordPath(
    options.explicitStateRoot ? stateRoot : undefined,
    true,
  );
  if (existsSync(demoPath)) {
    return stopMonitorRecordAt(demoPath);
  }
  return { stopped: false, message: `No active web monitor recorded in ${stateRoot}` };
}

export async function launchDetachedWebMonitor(options: {
  runId: string;
  runDir: string;
  stateRoot: string;
  port: number;
  configPath?: string;
}): Promise<{
  launched?: {
    url: string;
    baseUrl: string;
    port: number;
    pid: number;
    readyFile: string;
    reused?: boolean;
  };
  launchError?: string;
}> {
  const resolvedStateRoot = resolve(options.stateRoot);
  const stateReadyPath = monitorRecordPath(resolvedStateRoot, false);
  if (existsSync(stateReadyPath)) {
    try {
      const existing = JSON.parse(readFileSync(stateReadyPath, "utf8")) as {
        baseUrl?: string;
        port?: number;
        pid?: number;
        nonce?: string;
        demo?: boolean;
      };
      if (
        !existing.demo &&
        typeof existing.baseUrl === "string" &&
        typeof existing.port === "number" &&
        typeof existing.pid === "number"
      ) {
        const health = await fetchMonitorHealth(existing.baseUrl, 600);
        if (
          health &&
          health.demo === false &&
          health.pid === existing.pid &&
          health.stateRoot === resolvedStateRoot &&
          (!existing.nonce || health.nonce === existing.nonce)
        ) {
          return {
            launched: {
              url: `${existing.baseUrl}/#run=${encodeURIComponent(options.runId)}`,
              baseUrl: existing.baseUrl,
              port: existing.port,
              pid: existing.pid,
              readyFile: stateReadyPath,
              reused: true,
            },
          };
        }
      }
    } catch {
      // Stale or mismatched record; start a fresh monitor below.
    }
  }

  const readyFile = join(options.runDir, "monitor-ready.json");
  const args = [
    CLI_SCRIPT_PATH,
    "monitor",
    "--web",
    "--run",
    options.runId,
    "--state-root",
    options.stateRoot,
    "--port",
    String(options.port),
    "--ready-file",
    readyFile,
    ...(options.configPath ? ["--config", options.configPath] : []),
  ];

  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch (err) {
    return { launchError: `Failed to spawn detached monitor: ${(err as Error).message}` };
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      try {
        const ready = JSON.parse(readFileSync(readyFile, "utf8")) as {
          url?: string;
          baseUrl?: string;
          port?: number;
          pid?: number;
        };
        if (ready.url && ready.baseUrl && ready.port && ready.pid) {
          return {
            launched: {
              url: ready.url,
              baseUrl: ready.baseUrl,
              port: ready.port,
              pid: ready.pid,
              readyFile,
            },
          };
        }
      } catch {
        // Wait for atomic rename.
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { launchError: "Timed out waiting for detached web monitor to listen" };
}

import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RunHostRecord } from "./types.ts";

/**
 * Best-effort identification of the host agent running this skill
 * (`claude-code`, `codex`, `pi`, `AI_AGENT`, or `unknown`), so run metadata
 * records what actually executed native roles. Never throws.
 */
export interface DetectHostOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  declared?: { model?: string; effort?: string };
}

type Entry = Record<string, unknown>;

const TAIL_BYTES = 2 * 1024 * 1024;
const HEAD_BYTES = 256 * 1024;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const obj = (v: unknown): Entry | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Entry) : undefined;

function readWindow(file: string, where: "head" | "tail", bytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const start = where === "head" ? 0 : size - len;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    let text = buf.toString("utf8");
    if (where === "tail" && start > 0) text = text.slice(text.indexOf("\n") + 1);
    if (where === "head" && len < size) text = text.slice(0, text.lastIndexOf("\n") + 1);
    return text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function parseJsonLines(text: string): Entry[] {
  const out: Entry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (obj(e)) out.push(e);
    } catch {
      // Skip torn line.
    }
  }
  return out;
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export function claudeConfigDir(env: NodeJS.ProcessEnv, home: string): string {
  return str(env.CLAUDE_CONFIG_DIR) ?? join(home, ".claude");
}

export function findClaudeTranscript(
  sessionId: string,
  env: NodeJS.ProcessEnv,
  home: string,
): string | undefined {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return undefined;
  const projects = join(claudeConfigDir(env, home), "projects");
  for (const slug of listDir(projects)) {
    const file = join(projects, slug, `${sessionId}.jsonl`);
    if (existsSync(file)) return file;
  }
  return undefined;
}

export function codexHome(env: NodeJS.ProcessEnv, home: string): string {
  return str(env.CODEX_HOME) ?? join(home, ".codex");
}

export function findCodexRollout(
  threadId: string,
  env: NodeJS.ProcessEnv,
  home: string,
  maxDays = 45,
): string | undefined {
  if (!/^[A-Za-z0-9-]+$/.test(threadId)) return undefined;
  const suffix = `-${threadId}.jsonl`;
  const root = codexHome(env, home);
  const sessions = join(root, "sessions");
  const desc = (dir: string) =>
    listDir(dir)
      .filter((n) => /^\d+$/.test(n))
      .sort()
      .reverse();
  let days = 0;
  scan: for (const y of desc(sessions)) {
    for (const mo of desc(join(sessions, y))) {
      for (const d of desc(join(sessions, y, mo))) {
        if (++days > maxDays) break scan;
        const dir = join(sessions, y, mo, d);
        const hit = listDir(dir).find((n) => n.startsWith("rollout-") && n.endsWith(suffix));
        if (hit) return join(dir, hit);
      }
    }
  }
  const archived = join(root, "archived_sessions");
  const hit = listDir(archived).find((n) => n.startsWith("rollout-") && n.endsWith(suffix));
  return hit ? join(archived, hit) : undefined;
}

function detectClaudeCode(env: NodeJS.ProcessEnv, home: string): RunHostRecord {
  const info: RunHostRecord = { name: "claude-code" };
  const agent = str(env.AI_AGENT);
  const m = agent?.match(/^claude-code_(\d+(?:-\d+)+)/);
  if (m) info.version = m[1].replace(/-/g, ".");
  const effort = str(env.CLAUDE_EFFORT);
  if (effort) Object.assign(info, { effort, effortSource: "env" });
  const sessionId = str(env.CLAUDE_CODE_SESSION_ID);
  if (sessionId && /^[A-Za-z0-9-]+$/.test(sessionId)) {
    info.sessionId = sessionId;
    const file = findClaudeTranscript(sessionId, env, home);
    if (file) {
      info.sessionFile = file;
      const entries = parseJsonLines(readWindow(file, "tail", TAIL_BYTES));
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        const eEffort = str(e.perTurnEffort) ?? str(e.effort);
        if (eEffort) Object.assign(info, { effort: eEffort, effortSource: "session" });
        const model = str(obj(e.message)?.model);
        if (e.type === "assistant" && model && model !== "<synthetic>") {
          Object.assign(info, { model, modelSource: "session" });
          break;
        }
      }
    }
  }
  return info;
}

function detectCodex(env: NodeJS.ProcessEnv, home: string): RunHostRecord {
  const info: RunHostRecord = { name: "codex" };
  const threadId = str(env.CODEX_THREAD_ID);
  if (!threadId || !/^[A-Za-z0-9-]+$/.test(threadId)) return info;
  info.sessionId = threadId;
  const file = findCodexRollout(threadId, env, home);
  if (file) {
    info.sessionFile = file;
    for (const e of parseJsonLines(readWindow(file, "head", HEAD_BYTES))) {
      if (e.type === "session_meta") {
        const v = str(obj(e.payload)?.cli_version);
        if (v) info.version = v;
        break;
      }
    }
    for (const e of parseJsonLines(readWindow(file, "tail", TAIL_BYTES)).reverse()) {
      const p = obj(e.payload);
      if (e.type !== "turn_context" || !p) continue;
      const model = str(p.model);
      const effort = str(p.effort) ?? str(p.reasoning_effort);
      if (model) {
        Object.assign(info, { model, modelSource: "session" });
        if (effort) Object.assign(info, { effort, effortSource: "session" });
        break;
      }
    }
  }
  return info;
}

function detectPi(env: NodeJS.ProcessEnv): RunHostRecord {
  const info: RunHostRecord = { name: "pi" };
  const sessionId = str(env.PI_SESSION_ID);
  if (sessionId) info.sessionId = sessionId;
  const file = str(env.PI_SESSION_FILE);
  if (file && existsSync(file)) info.sessionFile = file;
  const envModel = str(env.PI_MODEL);
  if (envModel) {
    const provider = str(env.PI_PROVIDER);
    info.model = provider && !envModel.includes("/") ? `${provider}/${envModel}` : envModel;
  }
  const effort = str(env.PI_REASONING_LEVEL);
  if (effort) info.effort = effort;
  return info;
}

export function detectHostAgent(options: DetectHostOptions = {}): RunHostRecord {
  const env = options.env ?? process.env;
  const home = options.home ?? env.HOME ?? homedir();

  let info: RunHostRecord;
  if (env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID || str(env.AI_AGENT)?.startsWith("claude-code")) {
    info = detectClaudeCode(env, home);
  } else if (env.CODEX_THREAD_ID) {
    info = detectCodex(env, home);
  } else if (env.PI_CODING_AGENT || str(env.AI_AGENT) === "pi") {
    info = detectPi(env);
  } else if (str(env.AI_AGENT)) {
    info = { name: str(env.AI_AGENT)! };
  } else {
    info = { name: "unknown" };
  }

  if (!info.model && options.declared?.model?.trim()) {
    info.model = options.declared.model.trim();
    info.modelSource = "declared";
  }
  if (!info.effort && options.declared?.effort?.trim()) {
    info.effort = options.declared.effort.trim();
    info.effortSource = "declared";
  }
  return info;
}

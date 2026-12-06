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

function parseJsonLines(text: string): Entry[] {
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

function detectClaudeCode(env: NodeJS.ProcessEnv, home: string): RunHostRecord {
  const info: RunHostRecord = { name: "claude-code" };
  const agent = str(env.AI_AGENT);
  const m = agent?.match(/^claude-code_(\d+(?:-\d+)+)/);
  if (m) info.version = m[1].replace(/-/g, ".");
  const effort = str(env.CLAUDE_EFFORT);
  if (effort) info.effort = effort;
  const sessionId = str(env.CLAUDE_CODE_SESSION_ID);
  if (sessionId && /^[A-Za-z0-9-]+$/.test(sessionId)) {
    info.sessionId = sessionId;
    const cfgDir = str(env.CLAUDE_CONFIG_DIR) ?? join(home, ".claude");
    const projects = join(cfgDir, "projects");
    for (const slug of listDir(projects)) {
      const file = join(projects, slug, `${sessionId}.jsonl`);
      if (!existsSync(file)) continue;
      info.sessionFile = file;
      const entries = parseJsonLines(readWindow(file, "tail", TAIL_BYTES));
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        const eEffort = str(e.perTurnEffort) ?? str(e.effort);
        if (eEffort) info.effort = eEffort;
        const model = str(obj(e.message)?.model);
        if (e.type === "assistant" && model && model !== "<synthetic>") {
          info.model = model;
          break;
        }
      }
      break;
    }
  }
  return info;
}

function detectCodex(env: NodeJS.ProcessEnv, home: string): RunHostRecord {
  const info: RunHostRecord = { name: "codex" };
  const threadId = str(env.CODEX_THREAD_ID);
  if (!threadId || !/^[A-Za-z0-9-]+$/.test(threadId)) return info;
  info.sessionId = threadId;
  const root = str(env.CODEX_HOME) ?? join(home, ".codex");
  const suffix = `-${threadId}.jsonl`;
  const archived = join(root, "archived_sessions");
  const hit = listDir(archived).find((n) => n.startsWith("rollout-") && n.endsWith(suffix));
  if (hit) {
    const file = join(archived, hit);
    info.sessionFile = file;
    for (const e of parseJsonLines(readWindow(file, "head", HEAD_BYTES))) {
      if (e.type === "session_meta") {
        const v = str(obj(e.payload)?.cli_version);
        if (v) info.version = v;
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
  }
  if (!info.effort && options.declared?.effort?.trim()) {
    info.effort = options.declared.effort.trim();
  }
  return info;
}

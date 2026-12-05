import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Identifies the agent harness running this skill (the "native" harness), so a
 * run records "claude-code 2.1.335 / claude-opus-5-5 · high" instead of just
 * "native".
 *
 * Each host exposes different facts to the commands it runs:
 * - Claude Code: `CLAUDECODE=1`, `AI_AGENT=claude-code_<ver>_agent`,
 *   `CLAUDE_EFFORT`, `CLAUDE_CODE_SESSION_ID`. Model and effort are read from
 *   the session transcript (`<config>/projects/<slug>/<id>.jsonl`), falling
 *   back to `CLAUDE_EFFORT` for effort.
 * - Codex: `CODEX_THREAD_ID`. Version, model and effort are read from the
 *   rollout (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`).
 * - pi: `PI_CODING_AGENT=true`, `AI_AGENT=pi`, and when session env is exposed
 *   `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`, `PI_SESSION_FILE`.
 * - Anything else that sets `AI_AGENT` is named from it.
 *
 * Every lookup is best-effort: a missing variable, file or field leaves that
 * fact unset, and values the orchestrator declares (`--host-model`,
 * `--host-effort`) fill the gaps. Detection never throws.
 */

export type HostFactSource = "env" | "session" | "declared";

export interface HostAgentInfo {
  /** `claude-code`, `codex`, `pi`, an `AI_AGENT` name, or `unknown`. */
  name: string;
  version?: string;
  model?: string;
  effort?: string;
  sessionId?: string;
  /** The host's session transcript, when found (read again for session stats). */
  sessionFile?: string;
  modelSource?: HostFactSource;
  effortSource?: HostFactSource;
}

export interface DetectHostOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  declared?: { model?: string; effort?: string };
}

type Entry = Record<string, unknown>;

const TAIL_BYTES = 4 * 1024 * 1024;
const HEAD_BYTES = 512 * 1024;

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
    // Drop the partial line a window cut through.
    if (where === "tail" && start > 0) text = text.slice(text.indexOf("\n") + 1);
    if (where === "head" && len < size) text = text.slice(0, text.lastIndexOf("\n") + 1);
    return text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** JSONL lines from a text window, skipping torn or non-object lines. */
export function parseJsonLines(text: string): Entry[] {
  const out: Entry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (obj(e)) out.push(e);
    } catch {
      // A torn line from a file still being written: skip it.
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

// ── Claude Code ──────────────────────────────────────────────────────────────

export function claudeConfigDir(env: NodeJS.ProcessEnv, home: string): string {
  return str(env.CLAUDE_CONFIG_DIR) ?? join(home, ".claude");
}

/** `<config>/projects/<any slug>/<sessionId>.jsonl`. */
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

/**
 * The model of the latest real assistant message, and the effort of the latest
 * request (`perTurnEffort`, else `effort`, recorded on each transcript entry).
 * The transcript beats `CLAUDE_EFFORT`, which is fixed at launch: a skill's
 * `effort:` frontmatter or a mid-session `/effort` change shows only here.
 */
export function lastClaudeSettings(file: string): { model?: string; effort?: string } {
  const out: { model?: string; effort?: string } = {};
  const entries = parseJsonLines(readWindow(file, "tail", TAIL_BYTES));
  for (let i = entries.length - 1; i >= 0 && !(out.model && out.effort); i--) {
    const e = entries[i];
    if (!out.effort) out.effort = str(e.perTurnEffort) ?? str(e.effort);
    const model = str(obj(e.message)?.model);
    if (!out.model && e.type === "assistant" && model && model !== "<synthetic>") out.model = model;
  }
  return out;
}

/** The model of the latest real assistant message in a Claude Code transcript. */
export function lastClaudeModel(file: string): string | undefined {
  return lastClaudeSettings(file).model;
}

function detectClaudeCode(env: NodeJS.ProcessEnv, home: string): HostAgentInfo {
  const info: HostAgentInfo = { name: "claude-code" };
  const agent = str(env.AI_AGENT);
  const m = agent?.match(/^claude-code_(\d+(?:-\d+)+)/);
  if (m) info.version = m[1].replace(/-/g, ".");
  else {
    const exec = str(env.CLAUDE_CODE_EXECPATH)?.split(/[\\/]/).at(-1);
    if (exec && /^\d+\.\d+/.test(exec)) info.version = exec;
  }
  const effort = str(env.CLAUDE_EFFORT);
  if (effort) Object.assign(info, { effort, effortSource: "env" });
  const sessionId = str(env.CLAUDE_CODE_SESSION_ID);
  if (sessionId) {
    info.sessionId = sessionId;
    const file = findClaudeTranscript(sessionId, env, home);
    if (file) {
      info.sessionFile = file;
      const { model, effort: sessionEffort } = lastClaudeSettings(file);
      if (model) Object.assign(info, { model, modelSource: "session" });
      if (sessionEffort) Object.assign(info, { effort: sessionEffort, effortSource: "session" });
    }
  }
  return info;
}

// ── Codex ────────────────────────────────────────────────────────────────────

export function codexHome(env: NodeJS.ProcessEnv, home: string): string {
  return str(env.CODEX_HOME) ?? join(home, ".codex");
}

/**
 * `sessions/YYYY/MM/DD/rollout-<time>-<threadId>.jsonl`, newest day first
 * (looking back at most `maxDays` day folders), then `archived_sessions/`.
 */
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
        // Past the day limit, fall through to the archive rather than give up.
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

/** CLI version (from `session_meta`) and the latest model and effort (from `turn_context`). */
export function readCodexRolloutSettings(file: string): {
  version?: string;
  model?: string;
  effort?: string;
} {
  const out: { version?: string; model?: string; effort?: string } = {};
  for (const e of parseJsonLines(readWindow(file, "head", HEAD_BYTES))) {
    if (e.type === "session_meta") {
      const v = str(obj(e.payload)?.cli_version);
      if (v) out.version = v;
      break;
    }
  }
  const findSettings = (entries: Entry[]) => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const p = obj(entries[i].payload);
      if (entries[i].type !== "turn_context" || !p) continue;
      const model = str(p.model);
      const effort = str(p.effort) ?? str(p.reasoning_effort);
      if (model) return { model, effort };
    }
    return undefined;
  };
  const settings =
    findSettings(parseJsonLines(readWindow(file, "tail", TAIL_BYTES))) ??
    findSettings(parseJsonLines(readWindow(file, "head", HEAD_BYTES)));
  if (settings?.model) out.model = settings.model;
  if (settings?.effort) out.effort = settings.effort;
  return out;
}

function detectCodex(env: NodeJS.ProcessEnv, home: string): HostAgentInfo {
  const info: HostAgentInfo = { name: "codex" };
  const threadId = str(env.CODEX_THREAD_ID);
  if (!threadId) return info;
  info.sessionId = threadId;
  const file = findCodexRollout(threadId, env, home);
  if (!file) return info;
  info.sessionFile = file;
  const s = readCodexRolloutSettings(file);
  if (s.version) info.version = s.version;
  if (s.model) Object.assign(info, { model: s.model, modelSource: "session" });
  if (s.effort) Object.assign(info, { effort: s.effort, effortSource: "session" });
  return info;
}

// ── pi ───────────────────────────────────────────────────────────────────────

/** Latest `provider/model` and thinking level recorded in a pi session file. */
export function readPiSessionSettings(file: string): { model?: string; effort?: string } {
  const out: { model?: string; effort?: string } = {};
  const scan = (entries: Entry[]) => {
    for (let i = entries.length - 1; i >= 0 && !(out.model && out.effort); i--) {
      const e = entries[i];
      if (!out.effort && e.type === "thinking_level_change") out.effort = str(e.thinkingLevel);
      if (out.model) continue;
      const msg = obj(e.message);
      if (e.type === "message" && msg?.role === "assistant" && str(msg.model)) {
        const provider = str(msg.provider);
        out.model = provider ? `${provider}/${str(msg.model)}` : str(msg.model);
      } else if (e.type === "model_change" && str(e.modelId)) {
        const provider = str(e.provider);
        out.model = provider ? `${provider}/${str(e.modelId)}` : str(e.modelId);
      }
    }
  };
  scan(parseJsonLines(readWindow(file, "tail", TAIL_BYTES)));
  if (!out.model || !out.effort) scan(parseJsonLines(readWindow(file, "head", HEAD_BYTES)));
  return out;
}

function detectPi(env: NodeJS.ProcessEnv): HostAgentInfo {
  const info: HostAgentInfo = { name: "pi" };
  const sessionId = str(env.PI_SESSION_ID);
  if (sessionId) info.sessionId = sessionId;
  const file = str(env.PI_SESSION_FILE);
  if (file && existsSync(file)) info.sessionFile = file;
  const envModel = str(env.PI_MODEL);
  if (envModel) {
    const provider = str(env.PI_PROVIDER);
    info.model = provider && !envModel.includes("/") ? `${provider}/${envModel}` : envModel;
    info.modelSource = "env";
  }
  const envEffort = str(env.PI_REASONING_LEVEL);
  if (envEffort) Object.assign(info, { effort: envEffort, effortSource: "env" });
  if (info.sessionFile && (!info.model || !info.effort)) {
    const s = readPiSessionSettings(info.sessionFile);
    if (!info.model && s.model) Object.assign(info, { model: s.model, modelSource: "session" });
    if (!info.effort && s.effort) Object.assign(info, { effort: s.effort, effortSource: "session" });
  }
  return info;
}

// ── Entry point ──────────────────────────────────────────────────────────────

export function detectHostAgent(options: DetectHostOptions = {}): HostAgentInfo {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const agent = str(env.AI_AGENT);
  let info: HostAgentInfo;
  try {
    if (env.CLAUDECODE === "1" || agent?.startsWith("claude-code")) {
      info = detectClaudeCode(env, home);
    } else if (str(env.CODEX_THREAD_ID) || agent?.startsWith("codex")) {
      info = detectCodex(env, home);
    } else if (env.PI_CODING_AGENT === "true" || agent === "pi") {
      info = detectPi(env);
    } else if (agent) {
      const m = agent.match(/^([a-z][a-z0-9-]*?)(?:_(\d+(?:-\d+)+))?(?:_agent)?$/i);
      info = m
        ? { name: m[1], ...(m[2] ? { version: m[2].replace(/-/g, ".") } : {}) }
        : { name: agent };
    } else {
      info = { name: "unknown" };
    }
  } catch {
    info = { name: "unknown" };
  }
  const declaredModel = str(options.declared?.model);
  const declaredEffort = str(options.declared?.effort);
  if (!info.model && declaredModel) {
    info.model = declaredModel;
    info.modelSource = "declared";
  }
  if (!info.effort && declaredEffort) {
    info.effort = declaredEffort;
    info.effortSource = "declared";
  }
  return info;
}

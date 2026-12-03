// Shared by tests that spawn `init-run`: blank every host-agent variable that
// scripts/lib/host.ts reads, so a test never detects or reads the session of
// the agent running it.
export const NO_HOST_ENV: Record<string, string> = {
  CLAUDECODE: "",
  AI_AGENT: "",
  CLAUDE_CODE_SESSION_ID: "",
  CLAUDE_EFFORT: "",
  CLAUDE_CONFIG_DIR: "",
  CLAUDE_CODE_EXECPATH: "",
  CODEX_THREAD_ID: "",
  CODEX_HOME: "",
  PI_CODING_AGENT: "",
  PI_SESSION_ID: "",
  PI_SESSION_FILE: "",
  PI_PROVIDER: "",
  PI_MODEL: "",
  PI_REASONING_LEVEL: "",
};

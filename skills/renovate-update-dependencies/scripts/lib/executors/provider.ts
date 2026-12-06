import type { ExecutionConfig } from "../types.ts";

export interface ReadinessCheck {
  check: string;
  ok: boolean;
  detail: string;
}

export interface ReadinessResult {
  ok: boolean;
  /** One line per check, for `sandbox check` and the init-run refusal. */
  checks: ReadinessCheck[];
  error?: string;
}

export interface RemoteSandboxInfo {
  id: string;
  name: string;
  state: string;
  createdAt?: string;
  archiveAfter?: string;
  type?: string;
}

export interface CreateSandboxSpec {
  name: string;
  execution: ExecutionConfig;
}

export interface CreatedSandboxInfo {
  id: string;
  snapshot: string;
  type: string;
  ttlMinutes: number;
  archiveAfter?: string;
}

export interface DeleteSandboxResult {
  deleted: boolean;
  state?: string;
}

export interface RemoteExecOptions {
  cwd?: string;
  timeoutSeconds?: number;
}

export interface RemoteExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RemoteExecStreamOptions {
  cwd?: string;
  onStdout?: (s: string) => void;
  onStderr?: (s: string) => void;
}

export interface RemoteExecStreamResult {
  exitCode: number;
  signal?: string | null;
}

export interface RemoteExecDetachResult {
  processId: number;
  logPath?: string;
  errLogPath?: string;
}

/**
 * Provider-agnostic interface for remote VM/container execution backends
 * (boat.dev today; future backends such as Modal, Fly, Sprites, E2B, Docker).
 *
 * The host keeps the git worktree, every agent, and every safety gate; the
 * provider only manages throwaway sandboxes, file transfers, and remote
 * command execution.
 */
export interface SandboxProvider {
  readonly id: string;
  readonly displayName: string;
  checkReadiness(execution: ExecutionConfig): Promise<ReadinessResult>;
  create(spec: CreateSandboxSpec): Promise<CreatedSandboxInfo>;
  exec(id: string, script: string, opts?: RemoteExecOptions): Promise<RemoteExecResult>;
  execStream(id: string, script: string, opts?: RemoteExecStreamOptions): Promise<RemoteExecStreamResult>;
  execDetach(id: string, script: string, opts?: { cwd?: string }): Promise<RemoteExecDetachResult>;
  processStatus(id: string, pid: number): Promise<Record<string, unknown>>;
  processKill(id: string, pid: number): Promise<Record<string, unknown>>;
  upload(id: string, localPath: string, remotePath: string): Promise<void>;
  download(id: string, remotePath: string, localPath: string): Promise<void>;
  extend?(id: string, ttlSeconds: number): Promise<string | undefined>;
  delete(id: string): Promise<DeleteSandboxResult>;
  list(): Promise<RemoteSandboxInfo[]>;
  info?(id: string): Promise<RemoteSandboxInfo | null>;
  ttlMinutes(execution: ExecutionConfig): number;
  estimateCostUsd?(type: string, minutes: number): number | undefined;
}

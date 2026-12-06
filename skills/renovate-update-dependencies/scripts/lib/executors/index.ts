import type { ExecutionConfig } from "../types.ts";
import { createBoatProvider } from "./boat.ts";
import type { SandboxProvider } from "./provider.ts";

export type {
  CreateSandboxSpec,
  CreatedSandboxInfo,
  DeleteSandboxResult,
  ReadinessCheck,
  ReadinessResult,
  RemoteExecDetachResult,
  RemoteExecOptions,
  RemoteExecResult,
  RemoteExecStreamOptions,
  RemoteExecStreamResult,
  RemoteSandboxInfo,
  SandboxProvider,
} from "./provider.ts";

type ProviderFactory = (env?: NodeJS.ProcessEnv) => SandboxProvider;

const PROVIDER_REGISTRY: Readonly<Record<string, ProviderFactory>> = {
  boat: (env) => createBoatProvider({ env }),
};

/** Registered remote execution backend IDs (excluding `"local"`). */
export function registeredSandboxProviders(): string[] {
  return Object.keys(PROVIDER_REGISTRY);
}

/** Resolves a `SandboxProvider` for `backend`, or `null` for `"local"` / unknown backends. */
export function resolveSandboxProvider(
  backend: string | undefined,
  env?: NodeJS.ProcessEnv,
): SandboxProvider | null {
  if (!backend || backend === "local") return null;
  const factory = PROVIDER_REGISTRY[backend];
  return factory ? factory(env) : null;
}

/** Resolves a `SandboxProvider` for `backend`, throwing if it is not a registered remote backend. */
export function requireSandboxProvider(
  backend: string,
  env?: NodeJS.ProcessEnv,
): SandboxProvider {
  const provider = resolveSandboxProvider(backend, env);
  if (!provider) {
    throw new Error(
      `Unknown remote execution backend "${backend}" (available: ${registeredSandboxProviders().join(", ") || "none"})`,
    );
  }
  return provider;
}

/** True when `backend` maps to a registered remote sandbox provider (not `"local"`). */
export function isRemoteExecutionBackend(backend: string | undefined): boolean {
  return Boolean(backend && backend !== "local" && Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, backend));
}

/** Human-readable provider name (e.g. `"boat.dev"` for `"boat"`). */
export function sandboxProviderDisplayName(backend: string): string {
  return resolveSandboxProvider(backend)?.displayName ?? backend;
}

/**
 * Distinct remote execution backends a run would use: for its target repos when
 * known (an entry for another repo must not make a local run require a remote
 * provider), else across the default backend and all configured repos.
 */
export function remoteExecutionBackends(
  cfg: { execution: ExecutionConfig; repos: Record<string, { execution?: { backend?: string } }> },
  runRepos?: string[],
): string[] {
  const backends = new Set<string>();
  if (runRepos && runRepos.length > 0) {
    for (const r of runRepos) {
      const b = cfg.repos[r]?.execution?.backend ?? cfg.execution.backend;
      if (b && b !== "local") backends.add(b);
    }
  } else {
    if (cfg.execution.backend && cfg.execution.backend !== "local") {
      backends.add(cfg.execution.backend);
    }
    for (const r of Object.values(cfg.repos)) {
      if (r.execution?.backend && r.execution.backend !== "local") {
        backends.add(r.execution.backend);
      }
    }
  }
  return Array.from(backends);
}

/**
 * Whether a run would use remote execution: for its repos when known, else for
 * any configured repo.
 */
export function configUsesRemoteExecution(
  cfg: { execution: ExecutionConfig; repos: Record<string, { execution?: { backend?: string } }> },
  runRepos?: string[],
): boolean {
  return remoteExecutionBackends(cfg, runRepos).length > 0;
}

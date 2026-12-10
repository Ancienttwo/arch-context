import { isAbsolute } from "node:path";

export type HostLifecycleState = "Hibernated" | "Starting" | "Ready" | "Draining";

export const HOST_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_HOST_IDLE_TIMEOUT_MS = 900_000;
export const DEFAULT_MAX_OPEN_REPOS = 16;

export const ARCHCONTEXT_DAEMON_HOST_ENV = "ARCHCONTEXT_DAEMON_HOST";
export const ARCHCONTEXT_DAEMON_BOOT_TOKEN_ENV = "ARCHCONTEXT_DAEMON_BOOT_TOKEN";
export const ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV = "ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_MS";
export const ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV = "ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS";

export interface HostRequestScope {
  repositoryAnchor: string;
  workspaceRoot: string;
}

export interface DaemonConnectionMetadata {
  schemaVersion: "archcontext.daemon-connection/v1";
  pid: number;
  socketPath: string;
  stateRoot: string;
  startedAt: string;
  state: HostLifecycleState;
  protocolVersion: typeof HOST_PROTOCOL_VERSION;
  productVersion?: string;
  token: string;
  idleTimeoutMs: number;
  maxOpenRepos: number;
}

export interface HostWorktreeCursorInfo {
  workspaceRoot: string;
  repositoryAnchor: string;
  storageRepositoryId: string;
  storageWorkspaceId: string;
  lastHeadSha?: string;
  lastTreeFactsDigest?: string;
  lastAccessAt: number;
  requestCount: number;
}

export interface HostCompositionReport {
  mode: "production";
  productionSafe: true;
  adapters: {
    codeFacts: "builtin";
    codeFactsProviderFactory: "builtin";
    modelStore: "yaml";
    localStore: "sqlite";
    changeSetEngine: "default";
    externalDocumentation: "context7";
  };
  blockedProductionInjections: string[];
}

export interface HostStatusSnapshot {
  schemaVersion: "archcontext.host-status/v1";
  productVersion?: string;
  pid: number;
  state: HostLifecycleState;
  startedAt: string;
  uptimeMs: number;
  rssBytes: number;
  heapUsedBytes: number;
  socketPath: string;
  stateRoot: string;
  idleTimeoutMs: number;
  maxOpenRepos: number;
  openRepoCount: number;
  openRepoIds: string[];
  openWorkspaceStoreCount: number;
  activeWorktrees: HostWorktreeCursorInfo[];
  wasmPreloaded: boolean;
  totalRequests: number;
  totalEvictions: number;
}

export interface HostPingResult {
  ok: true;
  pid: number;
  state: HostLifecycleState;
  startedAt: string;
  socketPath: string;
  stateRoot: string;
  protocolVersion: typeof HOST_PROTOCOL_VERSION;
  productVersion?: string;
  idleTimeoutMs: number;
  maxOpenRepos: number;
  wasmPreloaded: boolean;
  rssBytes: number;
  compositionReport: HostCompositionReport;
}

export interface HostRpcRequest {
  id: string;
  method: string;
  scope?: HostRequestScope;
  params?: Record<string, unknown>;
  token?: string;
  localStorePath?: string;
}

export interface HostRpcErrorPayload {
  code: string;
  message: string;
  reasonCode?: string;
  details?: unknown;
  action?: string;
  retryable?: boolean;
}

export interface HostRpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: HostRpcErrorPayload;
}

export const HOST_PRODUCTION_COMPOSITION_REPORT: HostCompositionReport = {
  mode: "production",
  productionSafe: true,
  adapters: {
    codeFacts: "builtin",
    codeFactsProviderFactory: "builtin",
    modelStore: "yaml",
    localStore: "sqlite",
    changeSetEngine: "default",
    externalDocumentation: "context7"
  },
  blockedProductionInjections: []
};

export function createCodedError(code: string, reasonCode: string, message: string, retryable = false): Error & HostRpcErrorPayload {
  const err = new Error(message) as Error & HostRpcErrorPayload;
  err.code = code;
  err.reasonCode = reasonCode;
  err.retryable = retryable;
  return err;
}

export function assertValidHostScope(scope: unknown): asserts scope is HostRequestScope {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
    throw createCodedError("AC_SCHEMA_INVALID", "rpc-input-invalid", "Runtime RPC input invalid.");
  }
  const candidate = scope as Partial<HostRequestScope>;
  if (
    typeof candidate.repositoryAnchor !== "string"
    || candidate.repositoryAnchor.trim() === ""
    || !isAbsolute(candidate.repositoryAnchor)
    || typeof candidate.workspaceRoot !== "string"
    || candidate.workspaceRoot.trim() === ""
    || !isAbsolute(candidate.workspaceRoot)
  ) {
    throw createCodedError("AC_SCHEMA_INVALID", "rpc-input-invalid", "Runtime RPC input invalid.");
  }
}

export function serializeRpcMessage(message: HostRpcRequest | HostRpcResponse): string {
  return `${JSON.stringify(message)}\n`;
}

export function serializeErrorPayload(error: unknown): HostRpcErrorPayload {
  if (error && typeof error === "object") {
    const candidate = error as Record<string, unknown>;
    if (typeof candidate.code === "string" && typeof candidate.message === "string") {
      return {
        code: candidate.code,
        message: candidate.message,
        ...(typeof candidate.reasonCode === "string" ? { reasonCode: candidate.reasonCode } : {}),
        ...(candidate.details !== undefined ? { details: candidate.details } : {}),
        ...(typeof candidate.action === "string" ? { action: candidate.action } : {}),
        ...(typeof candidate.retryable === "boolean" ? { retryable: candidate.retryable } : {})
      };
    }
  }
  return {
    code: "AC_RUNTIME_UNAVAILABLE",
    message: error instanceof Error ? error.message : String(error)
  };
}

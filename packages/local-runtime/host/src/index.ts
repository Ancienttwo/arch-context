export {
  ARCHCONTEXT_DAEMON_BOOT_TOKEN_ENV,
  ARCHCONTEXT_DAEMON_HOST_ENV,
  ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV,
  ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV,
  DEFAULT_HOST_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_OPEN_REPOS,
  HOST_PRODUCTION_COMPOSITION_REPORT,
  HOST_PROTOCOL_VERSION,
  assertValidHostScope,
  type DaemonConnectionMetadata,
  type HostCompositionReport,
  type HostLifecycleState,
  type HostPingResult,
  type HostRequestScope,
  type HostRpcErrorPayload,
  type HostRpcRequest,
  type HostRpcResponse,
  type HostStatusSnapshot,
  type HostWorktreeCursorInfo
} from "./protocol";

export {
  claimDaemonLock,
  cleanupStaleConnectionAndSocket,
  isConnectionRecordLive,
  isLockOwnedByToken,
  readDaemonConnectionFile,
  readDaemonLockRecord,
  releaseLockIfOwned,
  removeConnectionIfOwned,
  tryAcquireBootstrapLock,
  writeDaemonConnectionAtomic,
  type DaemonLockRecord,
  type OwnedDaemonLock
} from "./lock";

export { isProcessAlive, processStartIdentity } from "../../storage/local-store-sqlite/src/process-identity";

export type { DaemonControlPaths } from "./lock-types";

export {
  SharedHostPool,
  canonicalHostPath,
  type HostPoolOptions,
  type RepoPoolEntry
} from "./pool";

export {
  SingletonHostServer,
  startSingletonHostServer,
  type SingletonHostServerOptions
} from "./server";

export {
  HostClient,
  HostRuntimeClient,
  connectSingletonHostClient,
  connectSingletonHostRuntimeClient,
  inspectSingletonDaemonStatus,
  resolveHostRequestScope,
  shutdownSingletonHost,
  type ConnectHostClientOptions,
  type SingletonHostStopResult
} from "./client";

export { runSingletonHostFromEnv } from "./daemon-entry";

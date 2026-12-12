import { ARCHCONTEXT_PRODUCT_VERSION } from "@archcontext/contracts";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, lstatSync, renameSync, rmSync, writeSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { findRepositoryRootAsync } from "../../storage/git-adapter/src/index";
import {
  daemonControlPaths,
  defaultArchContextStateRoot,
  prefetchRuntimeStatePaths
} from "../../storage/runtime-state-paths/src/index";
import {
  claimDaemonLock,
  cleanupStaleConnectionAndSocket,
  ensurePrivateDaemonDir,
  openDaemonLogForAppend,
  publishDaemonConnection,
  removeConnectionIfOwned,
  rewriteOwnConnectionRecord,
  type OwnedDaemonLock
} from "./lock";
import type { DaemonControlPaths } from "./lock-types";
import { canonicalHostPath, SharedHostPool } from "./pool";
import {
  ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV,
  ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV,
  DEFAULT_HOST_DRAIN_TIMEOUT_MS,
  DEFAULT_HOST_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_OPEN_REPOS,
  HOST_PRODUCTION_COMPOSITION_REPORT,
  HOST_PROTOCOL_VERSION,
  assertValidHostScope,
  createCodedError,
  hostPolicyDigestMatches,
  hostPolicyEnvDigest,
  serializeErrorPayload,
  serializeRpcMessage,
  type DaemonConnectionMetadata,
  type HostLifecycleState,
  type HostPingResult,
  type HostRequestScope,
  type HostRpcRequest,
  type HostRpcResponse,
  type HostStatusSnapshot
} from "./protocol";

export interface SingletonHostServerOptions {
  stateRoot?: string;
  idleTimeoutMs?: number;
  /** Longest wait for in-flight requests when draining; defaults to DEFAULT_HOST_DRAIN_TIMEOUT_MS. */
  drainTimeoutMs?: number;
  maxOpenRepos?: number;
  maxOpenWorkspaces?: number;
  preloadWasmOnStart?: boolean;
  onDrainComplete?: (reason: "idle" | "shutdown" | "lock-lost" | "signal") => void | Promise<void>;
}

type BuiltinCodeFactsModule = typeof import("../../code-facts/builtin-code-facts/src/index");
type ArchitectureDebtModule = typeof import("../runtime-daemon/src/architecture-debt");

let builtinCodeFactsPromise: Promise<BuiltinCodeFactsModule> | undefined;
let architectureDebtPromise: Promise<ArchitectureDebtModule> | undefined;

function loadBuiltinCodeFacts(): Promise<BuiltinCodeFactsModule> {
  if (!builtinCodeFactsPromise) {
    builtinCodeFactsPromise = import("../../code-facts/builtin-code-facts/src/index").catch((error) => {
      builtinCodeFactsPromise = undefined;
      throw error;
    });
  }
  return builtinCodeFactsPromise;
}

function loadArchitectureDebt(): Promise<ArchitectureDebtModule> {
  if (!architectureDebtPromise) {
    architectureDebtPromise = import("../runtime-daemon/src/architecture-debt").catch((error) => {
      architectureDebtPromise = undefined;
      throw error;
    });
  }
  return architectureDebtPromise;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export class SingletonHostServer {
  readonly stateRoot: string;
  readonly paths: DaemonControlPaths;
  readonly idleTimeoutMs: number;
  readonly drainTimeoutMs: number;
  readonly pool: SharedHostPool;
  readonly stateTransitions: HostLifecycleState[] = ["Hibernated"];

  private state: HostLifecycleState = "Hibernated";
  private readonly preloadWasmOnStart: boolean;
  private readonly onDrainComplete?: SingletonHostServerOptions["onDrainComplete"];
  private readonly daemonToken = randomUUID();
  /** This process's policy environment, the only one it serves (see HOST_POLICY_ENV_KEYS). */
  private readonly policyDigest = hostPolicyEnvDigest(this.daemonToken, process.env);
  /**
   * The name this host listens on. POSIX uses the per-user path from daemonControlPaths. A Windows
   * pipe lives in a namespace that every local user shares, so the host appends an unguessable
   * suffix and publishes the full name only through its private connection file.
   */
  readonly socketPath: string;
  private boundSocket: { dev: number; ino: number } | undefined;
  private readonly inFlightWaiters = new Set<() => void>();
  private startedAt = "";
  private startedAtMs = 0;
  private lock: OwnedDaemonLock | undefined;
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private lockWatchTimer: ReturnType<typeof setInterval> | undefined;
  private wasmPreloadTimer: ReturnType<typeof setTimeout> | undefined;
  private activeRequests = 0;
  private totalRequests = 0;
  private drainPromise: Promise<void> | undefined;

  constructor(options: SingletonHostServerOptions = {}) {
    this.stateRoot = resolve(options.stateRoot ?? defaultArchContextStateRoot().path);
    this.paths = daemonControlPaths(this.stateRoot);
    this.socketPath = process.platform === "win32"
      ? `${this.paths.daemonSocketPath}-${randomBytes(16).toString("hex")}`
      : this.paths.daemonSocketPath;
    this.idleTimeoutMs = Math.max(
      25,
      options.idleTimeoutMs ?? parsePositiveIntEnv(process.env[ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV], DEFAULT_HOST_IDLE_TIMEOUT_MS)
    );
    this.drainTimeoutMs = Math.max(0, options.drainTimeoutMs ?? DEFAULT_HOST_DRAIN_TIMEOUT_MS);
    const maxOpenRepos = options.maxOpenRepos
      ?? parsePositiveIntEnv(process.env[ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV], DEFAULT_MAX_OPEN_REPOS);
    this.pool = new SharedHostPool({
      stateRoot: this.stateRoot,
      maxOpenRepos,
      maxOpenWorkspaces: options.maxOpenWorkspaces
    });
    this.preloadWasmOnStart = options.preloadWasmOnStart !== false;
    this.onDrainComplete = options.onDrainComplete;
  }

  getState(): HostLifecycleState {
    return this.state;
  }

  getConnectionMetadata(): DaemonConnectionMetadata {
    return {
      schemaVersion: "archcontext.daemon-connection/v1",
      pid: process.pid,
      socketPath: this.socketPath,
      stateRoot: this.stateRoot,
      startedAt: this.startedAt,
      state: this.state,
      protocolVersion: HOST_PROTOCOL_VERSION,
      productVersion: ARCHCONTEXT_PRODUCT_VERSION,
      token: this.daemonToken,
      idleTimeoutMs: this.idleTimeoutMs,
      maxOpenRepos: this.pool.maxOpenRepos
    };
  }

  async start(): Promise<DaemonConnectionMetadata> {
    if (this.state !== "Hibernated") {
      throw createCodedError("AC_PRECONDITION_FAILED", "runtime-writer-owned", "archctxd is already started");
    }
    this.transition("Starting");
    this.startedAtMs = Date.now();
    this.startedAt = new Date(this.startedAtMs).toISOString();

    ensurePrivateDaemonDir(this.paths.daemonDir);
    this.lock = claimDaemonLock(this.paths);

    try {
      await cleanupStaleConnectionAndSocket(this.paths);
      const server = createServer((socket) => this.handleConnection(socket));
      this.server = server;
      await this.listenOwnedSocket(server);

      this.transition("Ready");
      const metadata = this.getConnectionMetadata();
      publishDaemonConnection(this.paths.daemonConnectionPath, metadata);
      this.log(`ready pid=${process.pid} socket=${this.socketPath} idleMs=${this.idleTimeoutMs}`);

      if (this.preloadWasmOnStart) {
        this.wasmPreloadTimer = setTimeout(() => {
          this.wasmPreloadTimer = undefined;
          if (this.state === "Ready") {
            void this.pool.ensureWasmPreloaded().catch(() => undefined);
          }
        }, 15);
        this.wasmPreloadTimer.unref();
      }

      this.resetIdleTimer();
      this.startLockWatchTimer();
      return metadata;
    } catch (error) {
      const server = this.server;
      this.server = undefined;
      server?.close();
      await this.cleanupResources();
      this.transition("Hibernated");
      throw error;
    }
  }

  /**
   * POSIX: bind a private temporary name in the socket directory, restrict it to the owner, then
   * rename it onto the published path. The runtime unlinks a listening socket's bind path when it
   * closes; binding a temporary name keeps that unlink off the published path, which this host
   * removes only while it still owns the lock. The rename fails when another user owns the
   * published name in a shared directory, so start fails closed.
   */
  private async listenOwnedSocket(server: Server): Promise<void> {
    const bindPath = process.platform === "win32"
      ? this.socketPath
      : join(dirname(this.socketPath), `.${randomBytes(4).toString("hex")}.tmp`);
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.removeListener("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(bindPath);
    });
    if (process.platform === "win32") return;
    chmodSync(bindPath, 0o600);
    renameSync(bindPath, this.socketPath);
    const stat = lstatSync(this.socketPath);
    this.boundSocket = { dev: stat.dev, ino: stat.ino };
  }

  /**
   * Drains and stops. The connection record turns `Draining` so no client attaches, the listener
   * closes, in-flight requests finish (up to the drain bound), the pool closes and stops admitting
   * stores, and only then the store list is final. `onStoresFinal` receives it before the lock is
   * released, so a `host.shutdown` caller learns every store this host opened.
   */
  async drainAndStop(
    reason: "idle" | "shutdown" | "lock-lost" | "signal" = "shutdown",
    onStoresFinal?: (stores: { localStorePaths: string[]; codeFactsStorePaths: string[] }) => void
  ): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = (async () => {
      if (this.state === "Hibernated") return;
      this.transition("Draining");
      this.log(`draining reason=${reason} activeRequests=${this.activeRequests}`);
      this.clearTimers();
      if (this.lockStillAtPath()) {
        try {
          if (!rewriteOwnConnectionRecord(this.paths.daemonConnectionPath, this.daemonToken, this.getConnectionMetadata())) {
            this.log("connection record is no longer this host's; it stays as it is");
          }
        } catch (error) {
          this.log(`connection record rewrite failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      // Stop accepting connections. Open connections stay so in-flight requests can answer; new
      // requests on them get a not-dispatched refusal.
      const server = this.server;
      this.server = undefined;
      const serverClosed = server
        ? new Promise<void>((resolveClose) => server.close(() => resolveClose()))
        : Promise.resolve();
      if (!(await this.waitForInFlightRequests(this.drainTimeoutMs))) {
        this.log(`drain timeout activeRequests=${this.activeRequests}`);
      }
      try {
        await this.pool.closeAll();
      } catch (error) {
        // The stop's residual check reports what a failed close left beside its store.
        this.log(`store close failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      onStoresFinal?.({ localStorePaths: this.pool.localStorePaths(), codeFactsStorePaths: this.pool.codeFactsStorePaths() });
      for (const socket of this.sockets) {
        try { socket.end(); } catch {}
      }
      await Promise.race([serverClosed, new Promise<void>((resolveWait) => setTimeout(resolveWait, 250))]);
      for (const socket of this.sockets) {
        try { socket.destroy(); } catch {}
      }

      await this.cleanupResources();
      this.transition("Hibernated");
      this.log(`hibernated reason=${reason}`);
      await this.onDrainComplete?.(reason);
    })();
    return this.drainPromise;
  }

  private waitForInFlightRequests(timeoutMs: number): Promise<boolean> {
    if (this.activeRequests === 0) return Promise.resolve(true);
    return new Promise((resolveWait) => {
      const settled = () => {
        clearTimeout(timer);
        this.inFlightWaiters.delete(settled);
        resolveWait(true);
      };
      const timer = setTimeout(() => {
        this.inFlightWaiters.delete(settled);
        resolveWait(false);
      }, timeoutMs);
      this.inFlightWaiters.add(settled);
    });
  }

  /** Runs while this host still holds the daemon lock; the lock is released last. */
  private async cleanupResources(): Promise<void> {
    this.clearTimers();
    try {
      await this.pool.closeAll();
    } catch (error) {
      this.log(`store close failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A file this host cannot remove stays, and the stop reports it as a leftover.
    try {
      if (this.lockStillAtPath()) {
        removeConnectionIfOwned(this.paths.daemonConnectionPath, this.daemonToken);
        this.unlinkOwnedSocket();
      }
    } catch (error) {
      this.log(`control file cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.lock?.release();
      this.lock = undefined;
    }
  }

  /**
   * Whether the daemon lock path still names the file this host locked. A path that cannot be
   * inspected proves nothing, so it counts as lost.
   */
  private lockStillAtPath(): boolean {
    try {
      return this.lock?.heldAtPath() ?? false;
    } catch (error) {
      this.log(`lock path check failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Unlink the published socket only when the path is still this host's socket. */
  private unlinkOwnedSocket(): void {
    const bound = this.boundSocket;
    this.boundSocket = undefined;
    if (!bound) return;
    let stat;
    try {
      stat = lstatSync(this.socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (stat.dev === bound.dev && stat.ino === bound.ino) rmSync(this.socketPath, { force: true });
  }

  private transition(next: HostLifecycleState): void {
    if (this.state === next) return;
    this.state = next;
    this.stateTransitions.push(next);
  }

  private clearTimers(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.lockWatchTimer) {
      clearInterval(this.lockWatchTimer);
      this.lockWatchTimer = undefined;
    }
    if (this.wasmPreloadTimer) {
      clearTimeout(this.wasmPreloadTimer);
      this.wasmPreloadTimer = undefined;
    }
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.state !== "Ready" || this.activeRequests > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.activeRequests === 0 && this.state === "Ready") {
        void this.drainAndStop("idle");
      }
    }, this.idleTimeoutMs);
  }

  private startLockWatchTimer(): void {
    const intervalMs = Math.min(Math.max(100, Math.floor(this.idleTimeoutMs / 2)), 2_000);
    this.lockWatchTimer = setInterval(() => {
      if (this.state !== "Ready") return;
      // A lock file that someone replaced lets another daemon lock the new file; this host yields.
      if (this.lock && !this.lockStillAtPath()) {
        void this.drainAndStop("lock-lost");
        return;
      }
      if (this.activeRequests === 0) {
        void this.pool.evictMissingWorktrees().catch(() => undefined);
      }
    }, intervalMs);
    this.lockWatchTimer.unref();
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    let buffer = "";

    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const newlineIndex = buffer.indexOf("\n");
        if (newlineIndex === -1) break;
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line) continue;
        void this.processRawLine(socket, line);
      }
    });

    socket.on("close", () => {
      this.sockets.delete(socket);
    });
    socket.on("error", () => {
      this.sockets.delete(socket);
    });
  }

  private async processRawLine(socket: Socket, line: string): Promise<void> {
    let req: HostRpcRequest;
    try {
      req = JSON.parse(line) as HostRpcRequest;
    } catch {
      this.writeResponse(socket, {
        id: "",
        ok: false,
        error: serializeErrorPayload(createCodedError("AC_SCHEMA_INVALID", "rpc-input-invalid", "Runtime RPC input invalid."))
      });
      return;
    }

    const requestId = typeof req?.id === "string" ? req.id : "";
    if (!req || typeof req.method !== "string") {
      this.writeResponse(socket, {
        id: requestId,
        ok: false,
        error: serializeErrorPayload(createCodedError("AC_SCHEMA_INVALID", "rpc-input-invalid", "Runtime RPC input invalid."))
      });
      return;
    }

    if (req.token !== this.daemonToken) {
      this.writeResponse(socket, {
        id: requestId,
        ok: false,
        error: serializeErrorPayload(createCodedError("AC_PRECONDITION_FAILED", "runtime-writer-owned", "Invalid daemon token"))
      });
      return;
    }

    if (this.state !== "Ready") {
      this.writeResponse(socket, {
        id: requestId,
        ok: false,
        notDispatched: true,
        error: serializeErrorPayload(createCodedError("AC_PRECONDITION_FAILED", "runtime-not-running", "archctxd is draining", true))
      });
      return;
    }

    // The reply waits for the drain, so it is not an in-flight request the drain waits for.
    if (req.method === "host.shutdown") {
      void this.drainAndStop("shutdown", (stores) => {
        this.writeResponse(socket, { id: requestId, ok: true, result: { ok: true, pid: process.pid, state: "Draining", ...stores } });
      });
      return;
    }

    this.activeRequests += 1;
    this.totalRequests += 1;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }

    try {
      const result = await this.dispatchRequest(req);
      this.writeResponse(socket, { id: requestId, ok: true, result });
    } catch (error) {
      this.writeResponse(socket, { id: requestId, ok: false, error: serializeErrorPayload(error) });
    } finally {
      this.activeRequests -= 1;
      if (this.activeRequests === 0) {
        for (const settled of [...this.inFlightWaiters]) settled();
      }
      this.resetIdleTimer();
    }
  }

  private writeResponse(socket: Socket, response: HostRpcResponse): void {
    if (socket.destroyed || !socket.writable) return;
    try {
      socket.write(serializeRpcMessage(response));
    } catch {}
  }

  private async dispatchRequest(req: HostRpcRequest): Promise<unknown> {
    if (req.method === "host.ping") {
      const result: HostPingResult = {
        ok: true,
        pid: process.pid,
        state: this.state,
        startedAt: this.startedAt,
        socketPath: this.socketPath,
        stateRoot: this.stateRoot,
        protocolVersion: HOST_PROTOCOL_VERSION,
        productVersion: ARCHCONTEXT_PRODUCT_VERSION,
        idleTimeoutMs: this.idleTimeoutMs,
        maxOpenRepos: this.pool.maxOpenRepos,
        wasmPreloaded: this.pool.isWasmPreloaded(),
        rssBytes: process.memoryUsage().rss,
        compositionReport: HOST_PRODUCTION_COMPOSITION_REPORT
      };
      return result;
    }

    if (req.method === "host.status") {
      await this.pool.evictMissingWorktrees();
      const mem = process.memoryUsage();
      const snap = this.pool.snapshot();
      const status: HostStatusSnapshot = {
        schemaVersion: "archcontext.host-status/v1",
        productVersion: ARCHCONTEXT_PRODUCT_VERSION,
        pid: process.pid,
        state: this.state,
        startedAt: this.startedAt,
        uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        socketPath: this.socketPath,
        stateRoot: this.stateRoot,
        idleTimeoutMs: this.idleTimeoutMs,
        maxOpenRepos: this.pool.maxOpenRepos,
        openRepoCount: snap.openRepoCount,
        openRepoIds: snap.openRepoIds,
        openWorkspaceStoreCount: snap.openWorkspaceStoreCount,
        activeWorktrees: snap.activeWorktrees,
        wasmPreloaded: snap.wasmPreloaded,
        totalRequests: this.totalRequests,
        totalEvictions: snap.totalEvictions
      };
      return status;
    }

    if (req.method === "host.evictWorktree") {
      assertValidHostScope(req.scope);
      const evicted = await this.pool.evictWorktree(req.scope.workspaceRoot);
      const swept = await this.pool.evictMissingWorktrees();
      return {
        evicted,
        swept,
        remainingWorktrees: this.pool.snapshot().activeWorktrees.length
      };
    }

    // All repo/worktree operations require explicit (repositoryAnchor, workspaceRoot) and run only
    // under this host's policy environment.
    assertValidHostScope(req.scope);
    if (!hostPolicyDigestMatches(this.policyDigest, req.policyDigest)) {
      throw createCodedError(
        "AC_PRECONDITION_FAILED",
        "runtime-policy-env-mismatch",
        "archctxd runs with a different policy environment than this command."
      );
    }
    const scope = req.scope;
    await this.pool.evictMissingWorktrees();
    if (!existsSync(scope.workspaceRoot) || !existsSync(scope.repositoryAnchor)) {
      await this.pool.evictWorktree(scope.workspaceRoot);
      throw createCodedError("AC_REPO_NOT_FOUND", "git-worktree-required", "This operation requires a Git worktree.");
    }
    await warmRepositoryIdentity(canonicalHostPath(scope.workspaceRoot));

    const params = req.params ?? {};

    if (req.method === "host.codeFacts.sync") {
      await this.pool.ensureWasmPreloaded();
      const repoEntry = await this.pool.acquireRepoPoolEntry(scope);
      const { syncBuiltinTreeFacts } = await loadBuiltinCodeFacts();
      const canonicalRoot = canonicalHostPath(scope.workspaceRoot);
      const result = await syncBuiltinTreeFacts(canonicalRoot, { databasePath: repoEntry.databasePath });
      this.pool.refreshRepoStore(repoEntry.storageRepositoryId);
      const cursor = this.pool.touchWorktree(scope, {
        headSha: result.manifest.commitSha,
        treeFactsDigest: result.manifest.treeFactsDigest
      });
      return {
        daemonPid: process.pid,
        storageRepositoryId: cursor.storageRepositoryId,
        storageWorkspaceId: cursor.storageWorkspaceId,
        workspaceRoot: cursor.workspaceRoot,
        headSha: result.manifest.commitSha,
        treeFactsDigest: result.manifest.treeFactsDigest,
        insertedBlobs: result.insertedBlobs,
        touchedBlobs: result.touchedBlobs,
        mappedGitOids: result.mappedGitOids
      };
    }

    if (req.method === "host.codeFacts.inspect") {
      const repoEntry = await this.pool.acquireRepoPoolEntry(scope);
      const { inspectBuiltinRepositoryCodeFactsReadiness } = await loadBuiltinCodeFacts();
      const canonicalRoot = canonicalHostPath(scope.workspaceRoot);
      const tier = params.tier === "compatibility" ? "compatibility" : "freshness";
      const readiness = inspectBuiltinRepositoryCodeFactsReadiness(canonicalRoot, {
        databasePath: repoEntry.databasePath,
        tier
      });
      this.pool.touchWorktree(scope);
      return {
        daemonPid: process.pid,
        storageRepositoryId: repoEntry.storageRepositoryId,
        ...readiness
      };
    }

    if (req.method === "host.indexSeed") {
      await this.pool.ensureWasmPreloaded();
      const repoEntry = await this.pool.acquireRepoPoolEntry(scope);
      const { runBuiltinIndexSeed } = await loadBuiltinCodeFacts();
      const canonicalRoot = canonicalHostPath(scope.workspaceRoot);
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const result = await runBuiltinIndexSeed(canonicalRoot, {
        databasePath: repoEntry.databasePath,
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      });
      this.pool.refreshRepoStore(repoEntry.storageRepositoryId);
      this.pool.touchWorktree(scope);
      return {
        daemonPid: process.pid,
        storageRepositoryId: repoEntry.storageRepositoryId,
        result
      };
    }

    if (req.method === "host.checkpointRead") {
      await this.pool.ensureWasmPreloaded();
      const repoEntry = await this.pool.acquireRepoPoolEntry(scope, { openStore: false });
      const { runArchitectureDebtCommand, runContractDriftCommand } = await loadArchitectureDebt();
      const canonicalRoot = canonicalHostPath(scope.workspaceRoot);
      const changedPaths = Array.isArray(params.changedPaths)
        ? params.changedPaths.filter((p): p is string => typeof p === "string")
        : undefined;
      const verifyGreen = params.verifyGreen === true;
      const envelope = verifyGreen
        ? runContractDriftCommand(canonicalRoot, "checkpoint", {
            changedPaths,
            databasePath: repoEntry.databasePath,
            checkProjectionFreshness: true
          })
        : runArchitectureDebtCommand(
            canonicalRoot,
            changedPaths ? { changedPaths } : {},
            { databasePath: repoEntry.databasePath }
          );
      const cursor = this.pool.touchWorktree(scope);
      return {
        daemonPid: process.pid,
        storageRepositoryId: cursor.storageRepositoryId,
        storageWorkspaceId: cursor.storageWorkspaceId,
        envelope
      };
    }

    if (req.method === "host.debtDelta") {
      await this.pool.ensureWasmPreloaded();
      const repoEntry = await this.pool.acquireRepoPoolEntry(scope, { openStore: false });
      const { runContractDriftCommand } = await loadArchitectureDebt();
      const canonicalRoot = canonicalHostPath(scope.workspaceRoot);
      const changedPaths = Array.isArray(params.changedPaths)
        ? params.changedPaths.filter((p): p is string => typeof p === "string")
        : undefined;
      const baseRef = typeof params.baseRef === "string" ? params.baseRef : undefined;
      const envelope = runContractDriftCommand(canonicalRoot, "debt", {
        changedPaths,
        ...(baseRef !== undefined ? { baseRef } : {}),
        databasePath: repoEntry.databasePath
      });
      const cursor = this.pool.touchWorktree(scope);
      return {
        daemonPid: process.pid,
        storageRepositoryId: cursor.storageRepositoryId,
        storageWorkspaceId: cursor.storageWorkspaceId,
        envelope
      };
    }

    if (req.method.startsWith("daemon.")) {
      if (typeof req.localStorePath !== "string" || !isAbsolute(req.localStorePath)) {
        throw createCodedError("AC_SCHEMA_INVALID", "rpc-input-invalid", "Runtime RPC input invalid.");
      }
      const daemonMethod = req.method.slice("daemon.".length);
      return this.dispatchDaemonMethod(daemonMethod, scope, req.localStorePath, params);
    }

    throw createCodedError("AC_SCHEMA_INVALID", "rpc-method-invalid", "Unknown runtime RPC method. Upgrade the client.");
  }

  private async dispatchDaemonMethod(
    method: string,
    scope: HostRequestScope,
    localStorePath: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    await this.pool.ensureWasmPreloaded();
    return this.pool.withWorkspaceDaemon(scope, localStorePath, async (daemon, targetRoot) => {
      switch (method) {
        case "init":
          return daemon.init(targetRoot, params.productName as string | undefined, params.options as any);
        case "sync":
          return daemon.sync(targetRoot, params.options as any);
        case "validate":
          return daemon.validate(targetRoot);
        case "context":
          return daemon.context(targetRoot, params.task as string, params.maxSymbols as number | undefined);
        case "prepare":
          return daemon.prepare(
            targetRoot,
            params.task as string,
            params.maxBytes as number | undefined,
            params.maxItems as number | undefined,
            params.taskSessionId as string | undefined
          );
        case "practiceCheckpoint":
          return daemon.practiceCheckpoint(targetRoot, params.input as any);
        case "planPracticeWaiver":
          return daemon.planPracticeWaiver(targetRoot, params.input as any);
        case "practices":
          return daemon.practices(targetRoot, params.input as any);
        case "practiceWaivers":
          return daemon.practiceWaivers(targetRoot);
        case "docs":
          return daemon.docs(targetRoot, params.input as any);
        case "readResource":
          return daemon.readResource(targetRoot, params.uri as string);
        case "planUpdate":
          return daemon.planUpdate(targetRoot, params.input as any);
        case "applyUpdate":
          return daemon.applyUpdate(targetRoot, params.input as any);
        case "docsProjection":
          return daemon.docsProjection(targetRoot, params.input as any);
        case "agentContextProjection":
          return daemon.agentContextProjection(targetRoot, params.input as any);
        case "projection":
          return daemon.projection(targetRoot, params.input as any);
        case "recommendations":
          return daemon.recommendations(targetRoot, params.input as any);
        case "refactorScan":
          return daemon.refactorScan(targetRoot, params.input as any);
        case "refactorRecord":
          return daemon.refactorRecord(targetRoot, params.input as any);
        case "refactorVerify":
          return daemon.refactorVerify(targetRoot, params.input as any);
        case "completeTask":
          return daemon.completeTask(targetRoot, params.input as any);
        case "reviewTask":
          return daemon.reviewTask(targetRoot, params.input as any);
        case "repoAdd":
          return daemon.repoAdd(targetRoot, params.name as string | undefined);
        case "repoList":
          return daemon.repoList();
        case "repoRemove":
          return daemon.repoRemove(params.repositoryId as string);
        case "landscapeStatus":
          return daemon.landscapeStatus();
        case "contextLandscape":
          return daemon.contextLandscape(params.task as string, params.maxSymbols as number | undefined);
        case "explorerProjectionV2":
          return daemon.explorerProjectionV2(targetRoot, params.query as any);
        case "explorerProjectionDelta":
          return daemon.explorerProjectionDelta(targetRoot, params.query as any);
        case "explorerStatus":
          return daemon.explorerStatus();
        case "explorerServiceContract":
          return daemon.explorerServiceContract(params.tokenTtlSeconds as number | undefined);
        case "startExplorer":
          return daemon.startExplorer(targetRoot, params.options as any);
        case "stopExplorer":
          return daemon.stopExplorer();
        case "revokeExplorerToken":
          return daemon.revokeExplorerToken();
        case "runtimeStatus": {
          const envelope = await daemon.runtimeStatus(params.omitRoot === true ? undefined : targetRoot);
          if (envelope.ok && envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)) {
            const snap = this.pool.snapshot();
            return {
              ...envelope,
              data: {
                ...(envelope.data as Record<string, unknown>),
                mode: "singleton-daemon",
                daemonPid: process.pid,
                host: {
                  pid: process.pid,
                  state: this.state,
                  mode: "singleton-daemon",
                  socketPath: this.socketPath,
                  openRepoCount: snap.openRepoCount,
                  totalWorktrees: snap.activeWorktrees.length,
                  rssBytes: process.memoryUsage().rss
                }
              }
            };
          }
          return envelope;
        }
        case "egressReport":
          return daemon.egressReport(targetRoot);
        default:
          throw createCodedError("AC_SCHEMA_INVALID", "rpc-method-invalid", "Unknown runtime RPC method. Upgrade the client.");
      }
    });
  }

  /** Best effort: a log that cannot be written, or a symlink at its path, is skipped. */
  private log(message: string): void {
    let fd: number | undefined;
    try {
      fd = openDaemonLogForAppend(this.paths.daemonLogPath);
      writeSync(fd, `${new Date().toISOString()} [${this.state}] ${message}\n`, undefined, "utf8");
    } catch {
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

export async function startSingletonHostServer(options: SingletonHostServerOptions = {}): Promise<SingletonHostServer> {
  const server = new SingletonHostServer(options);
  await server.start();
  return server;
}

/**
 * The handlers run synchronous commands that resolve the worktree's repository root and state paths
 * through Git and cache them for the process. Resolving them first, off the event loop, lets the Git
 * processes of concurrent requests overlap. A failure is left to the command, which reports it.
 */
async function warmRepositoryIdentity(workspaceRoot: string): Promise<void> {
  try {
    await prefetchRuntimeStatePaths(await findRepositoryRootAsync(workspaceRoot));
  } catch {
    // The command's own synchronous lookup fails with its typed error.
  }
}

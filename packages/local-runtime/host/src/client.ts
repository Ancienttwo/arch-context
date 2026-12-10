import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FailureError, type JsonEnvelope } from "@archcontext/contracts";
import type { PracticeCatalogCommandInput } from "@archcontext/core/practice-catalog";
import type { CompleteTaskInput } from "@archcontext/core/review-engine";
import type { GitChangeSource } from "../../storage/git-adapter/src/index";
import type {
  ExplorerServerOptions,
  LocalRuntimeClient,
  RuntimeAgentContextProjectionInput,
  RuntimeApplyUpdateInput,
  RuntimeCompleteTaskInput,
  RuntimeDocsInput,
  RuntimeDocsProjectionInput,
  RuntimeInitOptions,
  RuntimePlanUpdateInput,
  RuntimePracticeCheckpointInput,
  RuntimePracticeWaiverInput,
  RuntimeProjectionInvocation,
  RuntimeRecommendationInput,
  RuntimeRefactorRecordInput,
  RuntimeRefactorScanInput,
  RuntimeRefactorVerifyInput,
  RuntimeSyncOptions
} from "../runtime-daemon/src/runtime-types";
import {
  ARCHCONTEXT_STATE_DIR_ENV,
  daemonControlPaths,
  defaultArchContextStateRoot,
  runtimeStatePaths
} from "../../storage/runtime-state-paths/src/index";
import {
  cleanupStaleConnectionAndSocket,
  ensurePrivateDaemonDir,
  isConnectionRecordLive,
  isProcessAlive,
  readDaemonConnectionFile,
  tryAcquireBootstrapLock,
  type OwnedDaemonLock
} from "./lock";
import {
  ARCHCONTEXT_DAEMON_BOOT_TOKEN_ENV,
  ARCHCONTEXT_DAEMON_HOST_ENV,
  ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV,
  ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV,
  HOST_PRODUCTION_COMPOSITION_REPORT,
  hostPolicyEnvDigest,
  serializeRpcMessage,
  type DaemonConnectionMetadata,
  type HostCompositionReport,
  type HostPingResult,
  type HostRequestScope,
  type HostRpcErrorPayload,
  type HostRpcRequest,
  type HostRpcResponse,
  type HostStatusSnapshot
} from "./protocol";

function deserializeErrorPayload(payload: HostRpcErrorPayload): Error {
  if (payload.reasonCode) {
    try {
      return new FailureError(
        payload.code as any,
        payload.reasonCode,
        payload.details ?? {},
        {
          ...(payload.action !== undefined ? { action: payload.action as any } : {}),
          ...(payload.retryable !== undefined ? { retryable: payload.retryable } : {})
        }
      );
    } catch {
      // Fall through when payload carries a non-catalog transport error.
    }
  }
  const error = new Error(payload.message) as Error & {
    code?: string;
    reasonCode?: string;
    details?: unknown;
    action?: string;
    retryable?: boolean;
  };
  error.code = payload.code;
  if (payload.reasonCode !== undefined) error.reasonCode = payload.reasonCode;
  if (payload.details !== undefined) error.details = payload.details;
  if (payload.action !== undefined) error.action = payload.action;
  if (payload.retryable !== undefined) error.retryable = payload.retryable;
  return error;
}

/**
 * The request never reached dispatch: the socket was closed before the write, or the host refused
 * it while draining. Only this error lets a client send the same request again.
 */
class RequestNotDispatchedError extends Error {}

function runtimeNotRunning(): FailureError {
  return new FailureError("AC_PRECONDITION_FAILED", "runtime-not-running");
}

export interface ConnectHostClientOptions {
  stateRoot?: string;
  env?: Record<string, string | undefined>;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxOpenRepos?: number;
  spawnCommand?: { command: string; args: string[] };
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 4;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

interface HostDaemonTarget {
  scope: HostRequestScope;
  localStorePath: string;
}

function resolveHostDaemonTarget(cwd: string, env: Record<string, string | undefined>): HostDaemonTarget {
  const paths = runtimeStatePaths(cwd, env);
  return {
    scope: { repositoryAnchor: paths.repositoryAnchor, workspaceRoot: paths.workspaceAnchor },
    localStorePath: resolve(paths.localStorePath)
  };
}

export function resolveHostRequestScope(
  cwd: string,
  env: Record<string, string | undefined> = process.env
): HostRequestScope {
  return resolveHostDaemonTarget(cwd, env).scope;
}

function resolveDaemonSpawnCommand(): { command: string; args: string[]; extraEnv: Record<string, string> } {
  const selfPath = fileURLToPath(import.meta.url);
  const selfDir = dirname(selfPath);
  const daemonEntryTs = join(selfDir, "daemon-entry.ts");
  if (existsSync(daemonEntryTs)) {
    const preloadArgs: string[] = [];
    if (process.platform === "darwin" && process.versions.bun) {
      const darwinPreload = join(selfDir, "../../../surfaces/cli/bin/bun-darwin-sqlite.ts");
      if (existsSync(darwinPreload)) {
        preloadArgs.push("--preload", darwinPreload);
      }
    }
    return {
      command: process.execPath,
      args: [...preloadArgs, daemonEntryTs],
      extraEnv: { [ARCHCONTEXT_DAEMON_HOST_ENV]: "1" }
    };
  }
  return {
    command: process.execPath,
    args: [selfPath],
    extraEnv: { [ARCHCONTEXT_DAEMON_HOST_ENV]: "1" }
  };
}

class SocketRpcConnection {
  private readonly pending = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  private buffer = "";
  private closed = false;

  constructor(
    private readonly socket: Socket,
    readonly metadata: DaemonConnectionMetadata
  ) {
    socket.setNoDelay?.(true);
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (err) => this.failAll(err));
    socket.on("close", () => this.failAll(new Error("Host daemon connection closed")));
  }

  isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let resp: HostRpcResponse;
      try {
        resp = JSON.parse(line) as HostRpcResponse;
      } catch {
        continue;
      }
      const waiter = this.pending.get(resp.id);
      if (!waiter) continue;
      this.pending.delete(resp.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (resp.ok) {
        waiter.resolve(resp.result);
      } else if (resp.notDispatched === true) {
        waiter.reject(new RequestNotDispatchedError("archctxd refused the request before dispatch"));
      } else {
        waiter.reject(resp.error ? deserializeErrorPayload(resp.error) : runtimeNotRunning());
      }
    }
  }

  private failAll(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  call(req: Omit<HostRpcRequest, "id" | "token">, timeoutMs: number): Promise<unknown> {
    if (!this.isOpen()) {
      return Promise.reject(new RequestNotDispatchedError("Host daemon socket is closed"));
    }
    const id = randomUUID();
    const payload: HostRpcRequest = {
      ...req,
      id,
      token: this.metadata.token
    };
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new FailureError("RPC_TIMEOUT", "rpc-timeout", {
          method: req.method,
          timeoutMs,
          elapsedMs: timeoutMs,
          mutationOutcome: "unknown"
        }));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        this.socket.write(serializeRpcMessage(payload));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        rejectPromise(new RequestNotDispatchedError(err instanceof Error ? err.message : String(err)));
      }
    });
  }

  close(): void {
    this.closed = true;
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(new Error("HostClient closed"));
    }
    try { this.socket.destroy(); } catch {}
  }
}

/**
 * POSIX: connect only to a socket that this user owns. Another local user can create a name in a
 * shared directory, so a socket owned by anyone else fails closed instead of receiving the token.
 */
function assertOwnSocket(socketPath: string): void {
  if (process.platform === "win32") return;
  const stat = lstatSync(socketPath);
  if (!stat.isSocket() || stat.uid !== process.getuid!()) {
    throw new Error(`archctxd socket ${socketPath} is not a socket owned by this user`);
  }
}

async function openAndPingSocket(
  metadata: DaemonConnectionMetadata,
  timeoutMs: number
): Promise<{ conn: SocketRpcConnection; ping: HostPingResult }> {
  assertOwnSocket(metadata.socketPath);
  const socket = await new Promise<Socket>((resolveConnect, rejectConnect) => {
    const timer = setTimeout(() => {
      s.destroy();
      rejectConnect(new Error(`Timed out connecting to ${metadata.socketPath}`));
    }, Math.min(timeoutMs, 1_500));
    const s = createConnection(metadata.socketPath);
    const onConnect = () => {
      clearTimeout(timer);
      s.removeListener("error", onError);
      resolveConnect(s);
    };
    const onError = (err: Error) => {
      clearTimeout(timer);
      s.removeListener("connect", onConnect);
      s.destroy();
      rejectConnect(err);
    };
    s.once("connect", onConnect);
    s.once("error", onError);
  });

  const conn = new SocketRpcConnection(socket, metadata);
  try {
    const ping = await conn.call({ method: "host.ping" }, Math.min(timeoutMs, 2_000)) as HostPingResult;
    if (!ping || ping.ok !== true || ping.state === "Draining") {
      throw new Error("Host daemon is draining or unhealthy");
    }
    return { conn, ping };
  } catch (error) {
    conn.close();
    throw error;
  }
}

export class HostClient {
  readonly stateRoot: string;
  private readonly env: Record<string, string | undefined>;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly idleTimeoutMs?: number;
  private readonly maxOpenRepos?: number;
  private readonly spawnCommand?: { command: string; args: string[] };
  private connection: SocketRpcConnection | undefined;
  private readonly retiredConnections = new Set<SocketRpcConnection>();
  private lastPing: HostPingResult | undefined;
  private connectPromise: Promise<{ conn: SocketRpcConnection; ping: HostPingResult }> | undefined;

  constructor(options: ConnectHostClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.stateRoot = resolve(options.stateRoot ?? defaultArchContextStateRoot(this.env).path);
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.maxOpenRepos = options.maxOpenRepos;
    this.spawnCommand = options.spawnCommand;
  }

  getDaemonPid(): number | undefined {
    return this.lastPing?.pid ?? this.connection?.metadata.pid;
  }

  getCompositionReport(): HostCompositionReport {
    return this.lastPing?.compositionReport ?? HOST_PRODUCTION_COMPOSITION_REPORT;
  }

  async connect(): Promise<HostPingResult> {
    const { ping } = await this.ensureConnected();
    return ping;
  }

  /**
   * Sends one request. It is sent again on a new connection only when the first attempt was not
   * dispatched; a request that may have reached dispatch is never repeated, because it can be a
   * mutation.
   */
  async request<T = unknown>(
    method: string,
    scope?: HostRequestScope,
    params?: Record<string, unknown>,
    options: { localStorePath?: string; timeoutMs?: number } = {}
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { conn } = await this.ensureConnected();
      try {
        return await conn.call(
          {
            method,
            ...(scope !== undefined ? { scope } : {}),
            ...(params !== undefined ? { params } : {}),
            ...(options.localStorePath !== undefined ? { localStorePath: options.localStorePath } : {}),
            policyDigest: hostPolicyEnvDigest(conn.metadata.token, this.env)
          },
          timeoutMs
        ) as T;
      } catch (error) {
        if (!(error instanceof RequestNotDispatchedError)) throw error;
        this.retireConnection(conn);
        if (attempt === 0) await sleepMs(10);
      }
    }
    throw runtimeNotRunning();
  }

  status(): Promise<HostStatusSnapshot> {
    return this.request<HostStatusSnapshot>("host.status");
  }

  checkpointRead(
    scope: HostRequestScope,
    options: { changedPaths?: readonly string[]; verifyGreen?: boolean } = {}
  ): Promise<{ daemonPid: number; storageRepositoryId: string; storageWorkspaceId: string; envelope: JsonEnvelope }> {
    return this.request("host.checkpointRead", scope, {
      ...(options.changedPaths ? { changedPaths: [...options.changedPaths] } : {}),
      ...(options.verifyGreen ? { verifyGreen: true } : {})
    });
  }

  debtDelta(
    scope: HostRequestScope,
    options: { changedPaths?: readonly string[]; baseRef?: string } = {}
  ): Promise<{ daemonPid: number; storageRepositoryId: string; storageWorkspaceId: string; envelope: JsonEnvelope }> {
    return this.request("host.debtDelta", scope, {
      ...(options.changedPaths ? { changedPaths: [...options.changedPaths] } : {}),
      ...(options.baseRef !== undefined ? { baseRef: options.baseRef } : {})
    });
  }

  evictWorktree(scope: HostRequestScope): Promise<{ evicted: boolean; swept: number; remainingWorktrees: number }> {
    return this.request("host.evictWorktree", scope);
  }

  async shutdown(): Promise<void> {
    const paths = daemonControlPaths(this.stateRoot);
    const meta = readDaemonConnectionFile(paths.daemonConnectionPath);
    if (!meta || !isConnectionRecordLive(meta)) {
      this.close();
      return;
    }
    try {
      await this.request("host.shutdown");
    } catch {
      // May close socket immediately during drain.
    } finally {
      this.close();
    }
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && isConnectionRecordLive(meta)) {
      await sleepMs(10);
    }
  }

  close(): void {
    for (const retired of this.retiredConnections) retired.close();
    this.retiredConnections.clear();
    if (this.connection) {
      this.connection.close();
      this.connection = undefined;
    }
  }

  /**
   * Stop sending new requests on `conn` (its host is draining) without closing it: requests already
   * dispatched on it still get their answers. The host closes it when the drain ends.
   */
  private retireConnection(conn: SocketRpcConnection): void {
    if (this.connection !== conn) return;
    this.connection = undefined;
    this.lastPing = undefined;
    if (conn.isOpen()) this.retiredConnections.add(conn);
  }

  private async ensureConnected(): Promise<{ conn: SocketRpcConnection; ping: HostPingResult }> {
    if (this.connection?.isOpen() && this.lastPing) {
      return { conn: this.connection, ping: this.lastPing };
    }
    if (!this.connectPromise) {
      this.connectPromise = this.connectOrSpawnInternal().finally(() => {
        this.connectPromise = undefined;
      });
    }
    return this.connectPromise;
  }

  private async connectOrSpawnInternal(): Promise<{ conn: SocketRpcConnection; ping: HostPingResult }> {
    const paths = daemonControlPaths(this.stateRoot);
    const deadline = Date.now() + this.connectTimeoutMs;

    // Fast path: live connection file and connectable socket.
    const fastMeta = readDaemonConnectionFile(paths.daemonConnectionPath);
    if (fastMeta && isProcessAlive(fastMeta.pid) && fastMeta.state !== "Draining") {
      try {
        const res = await openAndPingSocket(fastMeta, Math.max(500, deadline - Date.now()));
        this.connection = res.conn;
        this.lastPing = res.ping;
        return res;
      } catch {
        // Fall through to atomic lock / recovery / spawn.
      }
    }

    let bootstrapLock: OwnedDaemonLock | undefined;
    let spawnedExitError: string | undefined;

    while (Date.now() < deadline) {
      const existing = readDaemonConnectionFile(paths.daemonConnectionPath);
      if (existing && isProcessAlive(existing.pid) && existing.state !== "Draining") {
        try {
          const res = await openAndPingSocket(existing, Math.max(500, deadline - Date.now()));
          this.connection = res.conn;
          this.lastPing = res.ping;
          bootstrapLock?.release();
          return res;
        } catch {
          // Daemon may still be finishing listen/drain; retry below.
        }
      }

      if (!bootstrapLock) {
        const acquired = tryAcquireBootstrapLock(paths, this.stateRoot);
        if (acquired.acquired) {
          const ownedLock = acquired.lock;
          bootstrapLock = ownedLock;
          // Double-check under lock before spawning.
          const raceMeta = readDaemonConnectionFile(paths.daemonConnectionPath);
          if (raceMeta && isProcessAlive(raceMeta.pid) && raceMeta.state !== "Draining") {
            try {
              const res = await openAndPingSocket(raceMeta, Math.max(500, deadline - Date.now()));
              this.connection = res.conn;
              this.lastPing = res.ping;
              ownedLock.release();
              bootstrapLock = undefined;
              return res;
            } catch {
              // Stale or dead socket; clean up while holding bootstrap lock.
            }
          }
          cleanupStaleConnectionAndSocket(paths);
          spawnedExitError = undefined;
          const spawnError = this.spawnDaemonChild(paths, ownedLock.token, (reason) => {
            spawnedExitError = reason;
          });
          if (spawnError) {
            ownedLock.release();
            bootstrapLock = undefined;
            throw spawnError;
          }
        }
      }

      if (spawnedExitError !== undefined) {
        bootstrapLock?.release();
        bootstrapLock = undefined;
        // Another daemon may have won the race if exit was runtime-writer-owned; verify once.
        const fallbackMeta = readDaemonConnectionFile(paths.daemonConnectionPath);
        if (fallbackMeta && isProcessAlive(fallbackMeta.pid) && fallbackMeta.state !== "Draining") {
          try {
            const res = await openAndPingSocket(fallbackMeta, 1_000);
            this.connection = res.conn;
            this.lastPing = res.ping;
            return res;
          } catch {}
        }
        throw new Error(`Singleton archctxd host failed during startup: ${spawnedExitError}`);
      }

      await sleepMs(POLL_INTERVAL_MS);
    }

    bootstrapLock?.release();
    throw runtimeNotRunning();
  }

  private spawnDaemonChild(
    paths: ReturnType<typeof daemonControlPaths>,
    bootToken: string,
    onEarlyExit: (reason: string) => void
  ): Error | undefined {
    ensurePrivateDaemonDir(paths.daemonDir);
    const spec = this.spawnCommand
      ? { ...this.spawnCommand, extraEnv: { [ARCHCONTEXT_DAEMON_HOST_ENV]: "1" } }
      : resolveDaemonSpawnCommand();
    const childEnv: Record<string, string | undefined> = {
      ...this.env,
      ...spec.extraEnv,
      [ARCHCONTEXT_STATE_DIR_ENV]: this.stateRoot,
      [ARCHCONTEXT_DAEMON_BOOT_TOKEN_ENV]: bootToken,
      ...(this.idleTimeoutMs !== undefined ? { [ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV]: String(this.idleTimeoutMs) } : {}),
      ...(this.maxOpenRepos !== undefined ? { [ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV]: String(this.maxOpenRepos) } : {})
    };

    let logFd: number | undefined;
    try {
      logFd = openSync(paths.daemonLogPath, "a", 0o600);
      const child = spawn(spec.command, spec.args, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: childEnv as NodeJS.ProcessEnv,
        windowsHide: true
      });
      child.once("error", (err) => {
        onEarlyExit(err.message);
      });
      child.once("exit", (code, signal) => {
        if (code !== 0) {
          onEarlyExit(`exit code=${code ?? "null"} signal=${signal ?? "null"} (${readLogTail(paths.daemonLogPath)})`);
        }
      });
      child.unref();
      return undefined;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    } finally {
      if (logFd !== undefined) {
        try { closeSync(logFd); } catch {}
      }
    }
  }
}

function readLogTail(logPath: string): string {
  try {
    const raw = readFileSync(logPath, "utf8");
    return raw.trim().split("\n").slice(-5).join(" | ");
  } catch {
    return "no daemon log";
  }
}

export class HostRuntimeClient implements LocalRuntimeClient {
  private readonly target: HostDaemonTarget;

  constructor(
    private readonly client: HostClient,
    private readonly cwd: string,
    private readonly env: Record<string, string | undefined> = process.env
  ) {
    this.target = resolveHostDaemonTarget(cwd, env);
  }

  private targetFor(root: string | undefined): HostDaemonTarget {
    if (root === undefined || resolve(root) === resolve(this.cwd)) return this.target;
    return resolveHostDaemonTarget(root, this.env);
  }

  /** The host runs `method` on the scope's workspace root; the caller resolves the local store. */
  private callDaemon<T = JsonEnvelope>(root: string | undefined, method: string, params: Record<string, unknown> = {}): Promise<T> {
    const target = this.targetFor(root);
    return this.client.request<T>(`daemon.${method}`, target.scope, params, { localStorePath: target.localStorePath });
  }

  compositionReport(): HostCompositionReport {
    return this.client.getCompositionReport();
  }

  getDaemonPid(): number | undefined {
    return this.client.getDaemonPid();
  }

  init(root: string, productName?: string, options?: RuntimeInitOptions): Promise<JsonEnvelope> {
    return this.callDaemon(root, "init", { productName, options });
  }

  sync(root: string, options?: RuntimeSyncOptions): Promise<JsonEnvelope> {
    return this.callDaemon(root, "sync", { options });
  }

  validate(root: string): Promise<JsonEnvelope> {
    return this.callDaemon(root, "validate");
  }

  context(root: string, task: string, maxSymbols?: number): Promise<JsonEnvelope> {
    return this.callDaemon(root, "context", { task, maxSymbols });
  }

  prepare(root: string, task: string, maxBytes?: number, maxItems?: number, taskSessionId?: string): Promise<JsonEnvelope> {
    return this.callDaemon(root, "prepare", { task, maxBytes, maxItems, taskSessionId });
  }

  practiceCheckpoint(root: string, input: RuntimePracticeCheckpointInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "practiceCheckpoint", { input });
  }

  planPracticeWaiver(root: string, input: RuntimePracticeWaiverInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "planPracticeWaiver", { input });
  }

  practices(root: string, input: PracticeCatalogCommandInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "practices", { input });
  }

  practiceWaivers(root: string): Promise<JsonEnvelope> {
    return this.callDaemon(root, "practiceWaivers");
  }

  docs(root: string, input: RuntimeDocsInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "docs", { input });
  }

  readResource(root: string, uri: string): Promise<JsonEnvelope> {
    return this.callDaemon(root, "readResource", { uri });
  }

  planUpdate(root: string, input: RuntimePlanUpdateInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "planUpdate", { input });
  }

  applyUpdate(root: string, input: RuntimeApplyUpdateInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "applyUpdate", { input });
  }

  docsProjection(root: string, input: RuntimeDocsProjectionInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "docsProjection", { input });
  }

  agentContextProjection(root: string, input: RuntimeAgentContextProjectionInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "agentContextProjection", { input });
  }

  projection(root: string, input: RuntimeProjectionInvocation): Promise<JsonEnvelope> {
    return this.callDaemon(root, "projection", { input });
  }

  recommendations(root: string, input: RuntimeRecommendationInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "recommendations", { input });
  }

  refactorScan(root: string, input?: RuntimeRefactorScanInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "refactorScan", { input });
  }

  refactorRecord(root: string, input: RuntimeRefactorRecordInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "refactorRecord", { input });
  }

  refactorVerify(root: string, input: RuntimeRefactorVerifyInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "refactorVerify", { input });
  }

  completeTask(root: string, input?: RuntimeCompleteTaskInput): Promise<JsonEnvelope> {
    return this.callDaemon(root, "completeTask", { input });
  }

  reviewTask(
    root: string,
    input?: {
      taskSessionId?: string;
      task?: string;
      posture?: CompleteTaskInput["posture"];
      headSha?: string;
      changedPaths?: string[];
      changeSource?: GitChangeSource;
      cleanupRequired?: number;
      cleanupCompleted?: number;
    }
  ): Promise<JsonEnvelope> {
    return this.callDaemon(root, "reviewTask", { input });
  }

  repoAdd(root: string, name?: string): Promise<JsonEnvelope> {
    return this.callDaemon(root, "repoAdd", { name });
  }

  repoList(): Promise<JsonEnvelope> {
    return this.callDaemon(undefined, "repoList");
  }

  repoRemove(repositoryId: string): Promise<JsonEnvelope> {
    return this.callDaemon(undefined, "repoRemove", { repositoryId });
  }

  landscapeStatus(): Promise<JsonEnvelope> {
    return this.callDaemon(undefined, "landscapeStatus");
  }

  contextLandscape(task: string, maxSymbols?: number): Promise<JsonEnvelope> {
    return this.callDaemon(undefined, "contextLandscape", { task, maxSymbols });
  }

  explorerProjectionV2(root: string, query: import("@archcontext/contracts").ExplorerProjectionQueryV2): Promise<JsonEnvelope> {
    return this.callDaemon(root, "explorerProjectionV2", { query });
  }

  explorerProjectionDelta(root: string, query: import("@archcontext/contracts").ExplorerDeltaQueryV2): Promise<JsonEnvelope> {
    return this.callDaemon(root, "explorerProjectionDelta", { query });
  }

  explorerStatus(): Promise<JsonEnvelope> {
    return this.callDaemon(undefined, "explorerStatus");
  }

  explorerServiceContract(tokenTtlSeconds?: number): Promise<JsonEnvelope> {
    return this.callDaemon(undefined, "explorerServiceContract", { tokenTtlSeconds });
  }

  startExplorer(root: string, options?: ExplorerServerOptions): Promise<JsonEnvelope> {
    return this.callDaemon(root, "startExplorer", { options });
  }

  stopExplorer(): Promise<JsonEnvelope> {
    return this.callDaemon(undefined, "stopExplorer");
  }

  revokeExplorerToken(): Promise<JsonEnvelope> {
    return this.callDaemon(undefined, "revokeExplorerToken");
  }

  runtimeStatus(root?: string): Promise<JsonEnvelope> {
    return this.callDaemon(root, "runtimeStatus", root === undefined ? { omitRoot: true } : {});
  }

  egressReport(root: string): Promise<unknown> {
    return this.callDaemon<unknown>(root, "egressReport");
  }

  async stop(): Promise<void> {
    this.client.close();
  }
}

export async function connectSingletonHostClient(options: ConnectHostClientOptions = {}): Promise<HostClient> {
  const client = new HostClient(options);
  await client.connect();
  return client;
}

export async function connectSingletonHostRuntimeClient(
  cwd: string,
  options: ConnectHostClientOptions = {}
): Promise<HostRuntimeClient> {
  const client = await connectSingletonHostClient(options);
  return new HostRuntimeClient(client, cwd, options.env ?? process.env);
}

export async function shutdownSingletonHost(
  stateRootOrOptions?: string | ConnectHostClientOptions
): Promise<void> {
  const options: ConnectHostClientOptions = typeof stateRootOrOptions === "string"
    ? { stateRoot: stateRootOrOptions }
    : (stateRootOrOptions ?? {});
  const env = options.env ?? process.env;
  const stateRoot = resolve(options.stateRoot ?? defaultArchContextStateRoot(env).path);
  const paths = daemonControlPaths(stateRoot);
  const meta = readDaemonConnectionFile(paths.daemonConnectionPath);
  if (!meta || !isConnectionRecordLive(meta)) return;
  const client = new HostClient(options);
  await client.shutdown();
}

export function inspectSingletonDaemonStatus(
  stateRootOrEnv?: string | Record<string, string | undefined>
): { running: boolean; pid?: number; state?: string; socketPath?: string } {
  const stateRoot = typeof stateRootOrEnv === "string"
    ? resolve(stateRootOrEnv)
    : defaultArchContextStateRoot(stateRootOrEnv ?? process.env).path;
  const paths = daemonControlPaths(stateRoot);
  const meta = readDaemonConnectionFile(paths.daemonConnectionPath);
  if (!meta || !isConnectionRecordLive(meta)) {
    return { running: false, socketPath: paths.daemonSocketPath };
  }
  return {
    running: meta.state !== "Draining",
    pid: meta.pid,
    state: meta.state,
    socketPath: meta.socketPath
  };
}

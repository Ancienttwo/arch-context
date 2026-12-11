import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ARCHCONTEXT_PRODUCT_VERSION, FailureError, type JsonEnvelope } from "@archcontext/contracts";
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
  localCacheStorePaths,
  runtimeStatePaths
} from "../../storage/runtime-state-paths/src/index";
import {
  cleanupStaleConnectionAndSocket,
  ensurePrivateDaemonDir,
  isConnectionRecordLive,
  readDaemonConnectionFile,
  readDaemonLockRecord,
  tryAcquireBootstrapLock,
  type OwnedDaemonLock
} from "./lock";
import { localStoreResidualFiles } from "../../storage/local-store-sqlite/src/index";
import { isProcessAlive } from "../../storage/local-store-sqlite/src/process-identity";
import {
  ARCHCONTEXT_DAEMON_BOOT_TOKEN_ENV,
  ARCHCONTEXT_DAEMON_HOST_ENV,
  ARCHCONTEXT_DAEMON_IDLE_TIMEOUT_ENV,
  ARCHCONTEXT_DAEMON_MAX_OPEN_REPOS_ENV,
  DEFAULT_HOST_DRAIN_TIMEOUT_MS,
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

const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function parseSemver(version: string): { core: [number, number, number]; prerelease: string[] } | undefined {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split(".")
  };
}

/** Semantic Versioning 2.0.0 precedence: negative when `left` is older, positive when newer. */
export function compareProductVersions(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) throw new Error(`Not a semantic version: ${a ? right : left}`);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index]! - b.core[index]!;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return b.prerelease.length - a.prerelease.length;
  }
  for (let index = 0; index < Math.min(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index]!;
    const y = b.prerelease[index]!;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) - Number(y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

/**
 * Order of a live daemon against this client. A daemon from before 0.21.0 reports no
 * `productVersion` and is older. A version that is not semver fails closed: the client
 * cannot prove the daemon is older, so it must not shut it down.
 */
function daemonVersionOrder(daemonVersion: string | undefined): number {
  if (daemonVersion === undefined) return -1;
  if (!parseSemver(daemonVersion)) {
    throw new FailureError("AC_RUNTIME_VERSION_UNSUPPORTED", "runtime-version-unsupported", {}, { retryable: false });
  }
  return compareProductVersions(daemonVersion, ARCHCONTEXT_PRODUCT_VERSION);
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

  async shutdown(): Promise<SingletonHostStopResult> {
    this.close();
    return stopStateRootDaemon(this.stateRoot, DEFAULT_HOST_STOP_TIMEOUT_MS);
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
      const res = await this.attachDaemon(paths, fastMeta, deadline);
      if (res) return res;
    }

    let bootstrapLock: OwnedDaemonLock | undefined;
    let spawnedExitError: string | undefined;

    while (Date.now() < deadline) {
      const existing = readDaemonConnectionFile(paths.daemonConnectionPath);
      if (existing && isProcessAlive(existing.pid) && existing.state !== "Draining") {
        let res: { conn: SocketRpcConnection; ping: HostPingResult } | undefined;
        try {
          res = await this.attachDaemon(paths, existing, deadline);
        } catch (error) {
          bootstrapLock?.release();
          throw error;
        }
        if (res) {
          bootstrapLock?.release();
          return res;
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
            let res: { conn: SocketRpcConnection; ping: HostPingResult } | undefined;
            try {
              res = await this.attachDaemon(paths, raceMeta, deadline);
            } catch (error) {
              ownedLock.release();
              throw error;
            }
            if (res) {
              ownedLock.release();
              bootstrapLock = undefined;
              return res;
            }
            // Stale or dead socket; clean up while holding bootstrap lock.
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
          const res = await this.attachDaemon(paths, fallbackMeta, Math.min(deadline, Date.now() + 1_000));
          if (res) return res;
        }
        throw new Error(`Singleton archctxd host failed during startup: ${spawnedExitError}`);
      }

      await sleepMs(POLL_INTERVAL_MS);
    }

    bootstrapLock?.release();
    throw runtimeNotRunning();
  }

  /**
   * Attach to a live daemon of the same product version. A daemon older than this client is
   * shut down, and the client waits until it gives up the daemon lock, so the next spawn can
   * claim it. A newer daemon is never shut down: a global and a repo-local archctx share one
   * per-user state root, and the older client must not evict the newer daemon.
   * Returns undefined when the caller should continue with recovery or spawn.
   */
  private async attachDaemon(
    paths: ReturnType<typeof daemonControlPaths>,
    meta: DaemonConnectionMetadata,
    deadline: number
  ): Promise<{ conn: SocketRpcConnection; ping: HostPingResult } | undefined> {
    let res: { conn: SocketRpcConnection; ping: HostPingResult };
    try {
      res = await openAndPingSocket(meta, Math.max(500, deadline - Date.now()));
    } catch {
      // Daemon may still be finishing listen/drain.
      return undefined;
    }
    let order: number;
    try {
      order = daemonVersionOrder(res.ping.productVersion);
    } catch (error) {
      res.conn.close();
      throw error;
    }
    if (order === 0) {
      this.connection = res.conn;
      this.lastPing = res.ping;
      return res;
    }
    if (order > 0) {
      res.conn.close();
      throw new FailureError("AC_RUNTIME_VERSION_UNSUPPORTED", "daemon-version-newer");
    }
    try {
      await res.conn.call({ method: "host.shutdown" }, Math.min(1_500, Math.max(500, deadline - Date.now())));
    } catch {
      // The daemon may close the socket as it starts to drain.
    } finally {
      res.conn.close();
    }
    await waitForDaemonLockRelease(paths, meta, deadline);
    return undefined;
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

async function waitForDaemonLockRelease(
  paths: ReturnType<typeof daemonControlPaths>,
  daemon: Pick<DaemonConnectionMetadata, "pid" | "startIdentity">,
  deadline: number
): Promise<void> {
  while (Date.now() < deadline) {
    const holder = readDaemonLockRecord(paths.daemonLockPath);
    if (holder?.pid !== daemon.pid || holder.startIdentity !== daemon.startIdentity || !isConnectionRecordLive(daemon)) return;
    await sleepMs(POLL_INTERVAL_MS);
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

/**
 * How a stop of one state root ended. `stopped`: the daemon drained, closed its stores and released
 * the state root, and no cache store file of an unclean close remains. `unclean`: the daemon is
 * gone, but files of an unclean exit remain (`leftovers`); the stop removes none of them.
 * `timeout`: it still held the state root at the deadline. `not-running`: no live daemon held the
 * state root, and nothing was started.
 */
export type SingletonHostStopResult =
  | { outcome: "not-running" }
  | { outcome: "stopped" | "timeout"; pid: number }
  | { outcome: "unclean"; pid: number; leftovers: string[] };

/** The host drain bound plus time to close stores, release the lock and exit. */
const DEFAULT_HOST_STOP_TIMEOUT_MS = DEFAULT_HOST_DRAIN_TIMEOUT_MS + 5_000;
const HOST_EXIT_GRACE_MS = 3_000;

function daemonHoldsLock(
  paths: ReturnType<typeof daemonControlPaths>,
  daemon: Pick<DaemonConnectionMetadata, "pid" | "startIdentity">
): boolean {
  const holder = readDaemonLockRecord(paths.daemonLockPath);
  return holder?.pid === daemon.pid && holder.startIdentity === daemon.startIdentity && isConnectionRecordLive(daemon);
}

/** Sends host.shutdown to the daemon of `stateRoot` and waits until it releases the state root. */
async function stopStateRootDaemon(stateRoot: string, timeoutMs: number): Promise<SingletonHostStopResult> {
  const paths = daemonControlPaths(stateRoot);
  const meta = readDaemonConnectionFile(paths.daemonConnectionPath);
  let daemon: Pick<DaemonConnectionMetadata, "pid" | "startIdentity"> | undefined;
  // The stores the daemon opened, as its shutdown reply lists them.
  let openedStores: string[] = [];
  if (meta && isConnectionRecordLive(meta)) {
    daemon = meta;
    try {
      const { conn } = await openAndPingSocket(meta, 2_000);
      try {
        openedStores = shutdownReplyStores(await conn.call({ method: "host.shutdown" }, 2_000));
      } finally {
        conn.close();
      }
    } catch {
      // The host may close the socket as it starts to drain, or be draining already.
    }
  } else {
    // A draining daemon removes its connection file first but holds the lock until its stores close.
    const lock = readDaemonLockRecord(paths.daemonLockPath);
    if (lock?.kind === "daemon" && isConnectionRecordLive(lock)) daemon = lock;
  }
  if (!daemon) return { outcome: "not-running" };
  const deadline = Date.now() + timeoutMs;
  await waitForDaemonLockRelease(paths, daemon, deadline);
  if (daemonHoldsLock(paths, daemon)) return { outcome: "timeout", pid: daemon.pid };
  const exitDeadline = Math.min(deadline, Date.now() + HOST_EXIT_GRACE_MS);
  while (Date.now() < exitDeadline && isConnectionRecordLive(daemon)) {
    await sleepMs(10);
  }
  const leftovers = uncleanStopLeftovers(paths, daemon, stateRoot, openedStores);
  return leftovers.length > 0 ? { outcome: "unclean", pid: daemon.pid, leftovers } : { outcome: "stopped", pid: daemon.pid };
}

/** The absolute store paths of a `host.shutdown` reply; a reply without a valid list names none. */
function shutdownReplyStores(reply: unknown): string[] {
  const listed = (reply as { localStorePaths?: unknown } | null)?.localStorePaths;
  if (!Array.isArray(listed)) return [];
  return listed.filter((path): path is string => typeof path === "string" && isAbsolute(path));
}

/**
 * Files that prove the stopped daemon did not finish its graceful path: its own lock or connection
 * record, which the graceful path removes, and residual files of the cache stores it opened (its
 * shutdown reply) or that live in the state root.
 */
function uncleanStopLeftovers(
  paths: ReturnType<typeof daemonControlPaths>,
  daemon: Pick<DaemonConnectionMetadata, "pid" | "startIdentity">,
  stateRoot: string,
  openedStores: readonly string[]
): string[] {
  const leftovers: string[] = [];
  const lock = readDaemonLockRecord(paths.daemonLockPath);
  if (lock?.pid === daemon.pid && lock.startIdentity === daemon.startIdentity) leftovers.push(paths.daemonLockPath);
  const connection = readDaemonConnectionFile(paths.daemonConnectionPath);
  if (connection?.pid === daemon.pid && connection.startIdentity === daemon.startIdentity) leftovers.push(paths.daemonConnectionPath);
  const stores = new Set([...localCacheStorePaths(stateRoot), ...openedStores]);
  for (const storePath of [...stores].sort()) leftovers.push(...localStoreResidualFiles(storePath));
  return leftovers;
}

/** Stops the singleton daemon of one state root. It never starts a daemon. */
export async function shutdownSingletonHost(
  stateRootOrOptions?: string | ConnectHostClientOptions
): Promise<SingletonHostStopResult> {
  const options: ConnectHostClientOptions = typeof stateRootOrOptions === "string"
    ? { stateRoot: stateRootOrOptions }
    : (stateRootOrOptions ?? {});
  const env = options.env ?? process.env;
  const stateRoot = resolve(options.stateRoot ?? defaultArchContextStateRoot(env).path);
  return stopStateRootDaemon(stateRoot, DEFAULT_HOST_STOP_TIMEOUT_MS);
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

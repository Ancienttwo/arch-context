import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { createCodedError, type DaemonConnectionMetadata } from "./protocol";
import { acquireOsLock, isOsLockHeld, type OsLock } from "../../storage/local-store-sqlite/src/os-lock";
import type { DaemonControlPaths } from "./lock-types";

export type { OsLock as OwnedDaemonLock } from "../../storage/local-store-sqlite/src/os-lock";

export function ensurePrivateDaemonDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { chmodSync(dir, 0o700); } catch {}
  }
}

/** The daemon of a state root runs exactly while a process holds this OS lock. */
export function isDaemonLockHeld(paths: Pick<DaemonControlPaths, "daemonLockPath">): boolean {
  return isOsLockHeld(paths.daemonLockPath);
}

/** Takes the state root's daemon lock, or fails with `runtime-writer-owned` while another daemon holds it. */
export function claimDaemonLock(paths: Pick<DaemonControlPaths, "daemonDir" | "daemonLockPath">): OsLock {
  ensurePrivateDaemonDir(paths.daemonDir);
  const lock = acquireOsLock(paths.daemonLockPath);
  if (!lock) throw createCodedError("AC_PRECONDITION_FAILED", "runtime-writer-owned", "another archctxd holds the daemon lock of this state root");
  return lock;
}

/** The connection record; anything that is not a regular file of the current shape is no record. */
export function readDaemonConnectionFile(connectionPath: string): DaemonConnectionMetadata | undefined {
  let raw: string;
  try {
    if (!lstatSync(connectionPath).isFile()) return undefined;
    raw = readFileSync(connectionPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: Partial<DaemonConnectionMetadata>;
  try {
    parsed = JSON.parse(raw) as Partial<DaemonConnectionMetadata>;
  } catch {
    return undefined;
  }
  if (
    parsed === null
    || typeof parsed !== "object"
    || parsed.schemaVersion !== "archcontext.daemon-connection/v1"
    || typeof parsed.pid !== "number"
    || typeof parsed.socketPath !== "string"
    || typeof parsed.stateRoot !== "string"
    || typeof parsed.token !== "string"
  ) {
    return undefined;
  }
  return parsed as DaemonConnectionMetadata;
}

function writeStagedRecord(connectionPath: string, metadata: DaemonConnectionMetadata): string {
  ensurePrivateDaemonDir(dirname(connectionPath));
  const tmpPath = `${connectionPath}.tmp.${process.pid}.${randomUUID()}`;
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(metadata, null, 2)}\n`, undefined, "utf8");
  } finally {
    closeSync(fd);
  }
  return tmpPath;
}

/** Publishes the record of a starting daemon; a file already at the path makes the start fail. */
export function publishDaemonConnection(connectionPath: string, metadata: DaemonConnectionMetadata): void {
  const tmpPath = writeStagedRecord(connectionPath, metadata);
  try {
    linkSync(tmpPath, connectionPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

/**
 * Replaces this daemon's own record. Returns false, and touches nothing, when the path no longer
 * holds a regular file with this daemon's token (for example, someone put a symlink there).
 */
export function rewriteOwnConnectionRecord(connectionPath: string, token: string, metadata: DaemonConnectionMetadata): boolean {
  if (!holdsOwnRecord(connectionPath, token)) return false;
  const tmpPath = writeStagedRecord(connectionPath, metadata);
  try {
    renameSync(tmpPath, connectionPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  return true;
}

/** Removed only by the holder of the daemon lock, and only its own record. */
export function removeConnectionIfOwned(connectionPath: string, token: string): void {
  if (holdsOwnRecord(connectionPath, token)) rmSync(connectionPath, { force: true });
}

/** Whether the path is a regular file, not a symlink, that holds the record with this token. */
function holdsOwnRecord(connectionPath: string, token: string): boolean {
  return readDaemonConnectionFile(connectionPath)?.token === token;
}

/**
 * Whether a process accepts connections at `socketPath`, whatever its version and whether or not it
 * holds the daemon lock. A daemon that answers is alive. A missing or refusing endpoint is not.
 */
export function socketAnswers(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolveAnswer, rejectAnswer) => {
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => {
      socket.destroy();
      resolveAnswer(true);
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolveAnswer(true);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT" || error.code === "ENOTSOCK") resolveAnswer(false);
      // A reset or a full backlog comes from a listener that exists, maybe while it closes: alive.
      else if (error.code === "ECONNRESET" || error.code === "EAGAIN") resolveAnswer(true);
      else rejectAnswer(error);
    });
  });
}

function controlFileUnrecognized(path: string, what: string): Error {
  return createCodedError("AC_PRECONDITION_FAILED", "daemon-control-file-unrecognized", `archctxd will not remove ${path}: ${what}. Inspect it and remove it yourself.`);
}

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Runs while this process holds the daemon lock. A connection record is removed only when it is a
 * valid archctx record and the socket it names does not answer; a POSIX socket path is removed only
 * when it is a socket that does not answer. A daemon that answers without this lock (an earlier
 * archctx) keeps its files, and the start fails. Anything else at either path stays and fails the
 * start with `daemon-control-file-unrecognized`.
 */
export async function cleanupStaleConnectionAndSocket(
  paths: Pick<DaemonControlPaths, "daemonConnectionPath" | "daemonSocketPath">,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  const recordStat = lstatOrUndefined(paths.daemonConnectionPath);
  let record: DaemonConnectionMetadata | undefined;
  if (recordStat) {
    if (!recordStat.isFile()) throw controlFileUnrecognized(paths.daemonConnectionPath, "it is not a regular file");
    record = readDaemonConnectionFile(paths.daemonConnectionPath);
    if (!record) throw controlFileUnrecognized(paths.daemonConnectionPath, "it is not an archctx daemon connection record");
    if (await socketAnswers(record.socketPath)) throw daemonStillAnswers(record.socketPath);
  }
  if (platform !== "win32") {
    const socketStat = lstatOrUndefined(paths.daemonSocketPath);
    if (socketStat) {
      if (!socketStat.isSocket()) throw controlFileUnrecognized(paths.daemonSocketPath, "it is not a socket");
      if (await socketAnswers(paths.daemonSocketPath)) throw daemonStillAnswers(paths.daemonSocketPath);
      rmSync(paths.daemonSocketPath, { force: true });
    }
  }
  if (record) rmSync(paths.daemonConnectionPath, { force: true });
}

function daemonStillAnswers(socketPath: string): Error {
  return createCodedError("AC_PRECONDITION_FAILED", "daemon-foreign-running", `another archctx daemon still answers at ${socketPath} without this state root's daemon lock`);
}

/** Opens the daemon log for appending; a symlink at the path is refused, never followed. */
export function openDaemonLogForAppend(logPath: string): number {
  if (process.platform !== "win32") {
    return openSync(logPath, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
  }
  const stat = lstatOrUndefined(logPath);
  if (stat && !stat.isFile()) throw controlFileUnrecognized(logPath, "it is not a regular file");
  return openSync(logPath, "a", 0o600);
}

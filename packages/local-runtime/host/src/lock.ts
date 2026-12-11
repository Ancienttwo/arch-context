import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync, type Stats } from "node:fs";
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

/** Written only by the holder of the daemon lock. */
export function writeDaemonConnectionAtomic(connectionPath: string, metadata: DaemonConnectionMetadata): void {
  ensurePrivateDaemonDir(dirname(connectionPath));
  const tmpPath = `${connectionPath}.tmp.${process.pid}.${randomUUID()}`;
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(metadata, null, 2)}\n`, undefined, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, connectionPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

/** Removed only by the holder of the daemon lock, and only its own record. */
export function removeConnectionIfOwned(connectionPath: string, token: string): void {
  if (readDaemonConnectionFile(connectionPath)?.token === token) rmSync(connectionPath, { force: true });
}

/**
 * Runs only while this process holds the daemon lock, so a connection record or socket left at
 * the published paths belongs to an earlier daemon that is gone. Only a regular file or a socket
 * is removed; a symlink or a directory stays and fails the start.
 */
export function cleanupStaleConnectionAndSocket(
  paths: Pick<DaemonControlPaths, "daemonConnectionPath" | "daemonSocketPath">,
  platform: NodeJS.Platform = process.platform
): void {
  removeStaleFile(paths.daemonConnectionPath, (stat) => stat.isFile());
  if (platform !== "win32") removeStaleFile(paths.daemonSocketPath, (stat) => stat.isSocket() || stat.isFile());
}

function removeStaleFile(path: string, removable: (stat: Stats) => boolean): void {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!removable(stat)) {
    throw createCodedError("AC_PRECONDITION_FAILED", "runtime-writer-owned", `archctxd will not remove ${path}: it is not a file or socket`);
  }
  rmSync(path, { force: true });
}

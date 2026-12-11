import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync
} from "node:fs";
import { dirname } from "node:path";
import type { DaemonControlPaths } from "./lock-types";
import { createCodedError, type DaemonConnectionMetadata } from "./protocol";

export function ensurePrivateDaemonDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { chmodSync(dir, 0o700); } catch {}
  }
}

export type DaemonLockRecord =
  | {
      kind: "bootstrap";
      pid: number;
      spawnerPid: number;
      /** `processStartIdentity(spawnerPid)` when the lock was taken. */
      startIdentity: string;
      token: string;
      stateRoot: string;
      socketPath: string;
      acquiredAt: string;
    }
  | {
      kind: "daemon";
      pid: number;
      /** `processStartIdentity(pid)` when the lock was taken. */
      startIdentity: string;
      token: string;
      stateRoot: string;
      socketPath: string;
      acquiredAt: string;
    };

export interface OwnedDaemonLock {
  token: string;
  lockPath: string;
  release(): void;
}

const STALE_UNREADABLE_MS = 5_000;

function readProcStat(pid: number): string {
  return readFileSync(`/proc/${pid}/stat`, "utf8");
}

export function isProcessAlive(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  readStat: (pid: number) => string = readProcStat
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    // On Linux an exited child that its parent has not reaped still answers kill(pid, 0).
    if (platform === "linux") {
      try {
        const stat = readStat(pid);
        const closeParen = stat.lastIndexOf(")");
        if (closeParen !== -1) {
          const state = stat.slice(closeParen + 1).trimStart()[0];
          if (state === "Z" || state === "X") return false;
        }
      } catch {}
    }
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

let linuxBootId: string | undefined;

/**
 * An opaque value that names one process instance: the PID plus its start time (and boot ID on
 * Linux). A PID that the OS reuses after a crash or reboot gets a different value. Returns
 * undefined when no process has this PID. Throws when the platform probe cannot run, so a lock
 * owner is never judged without evidence.
 */
export function processStartIdentity(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (platform === "linux") {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    // Field 22 (starttime); fields after the last ")" start at field 3.
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (!startTicks || !/^\d+$/.test(startTicks)) throw new Error(`archctxd cannot read the start time of process ${pid}`);
    linuxBootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `linux:${linuxBootId}:${startTicks}`;
  }
  const probe = platform === "win32"
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], { encoding: "utf8", windowsHide: true, timeout: 10_000 })
    : spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { LC_ALL: "C" }, timeout: 10_000 });
  if (probe.error) throw new Error(`archctxd cannot probe the start time of process ${pid}: ${probe.error.message}`);
  const startTime = probe.stdout.trim().replace(/\s+/g, " ");
  if (probe.status !== 0 || startTime === "") return undefined;
  return `${platform === "win32" ? "win32" : "ps"}:${startTime}`;
}

/** True only while the process recorded as (pid, startIdentity) still runs; a reused PID is not live. */
export function isRecordedProcessLive(pid: number, startIdentity: string): boolean {
  if (!isProcessAlive(pid)) return false;
  return processStartIdentity(pid) === startIdentity;
}

let ownIdentity: string | undefined;

/** This process's own start identity, probed once. */
export function ownStartIdentity(): string {
  ownIdentity ??= processStartIdentity(process.pid);
  if (ownIdentity === undefined) throw new Error("archctxd cannot read its own process start time");
  return ownIdentity;
}

/** The daemon that published this connection record still runs (same PID and start identity). */
export function isConnectionRecordLive(record: Pick<DaemonConnectionMetadata, "pid" | "startIdentity">): boolean {
  return isRecordedProcessLive(record.pid, record.startIdentity);
}

export function readDaemonConnectionFile(connectionPath: string): DaemonConnectionMetadata | undefined {
  try {
    const stat = lstatSync(connectionPath);
    if (!stat.isFile()) return undefined;
    const parsed = JSON.parse(readFileSync(connectionPath, "utf8")) as Partial<DaemonConnectionMetadata>;
    if (
      parsed.schemaVersion !== "archcontext.daemon-connection/v1"
      || typeof parsed.pid !== "number"
      || typeof parsed.socketPath !== "string"
      || typeof parsed.stateRoot !== "string"
      || typeof parsed.token !== "string"
      || typeof parsed.startIdentity !== "string"
    ) {
      return undefined;
    }
    return parsed as DaemonConnectionMetadata;
  } catch {
    return undefined;
  }
}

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
    if (process.platform !== "win32") {
      try { chmodSync(connectionPath, 0o600); } catch {}
    }
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw error;
  }
}

export function removeConnectionIfOwned(connectionPath: string, token: string): void {
  try {
    const existing = readDaemonConnectionFile(connectionPath);
    if (existing && existing.token === token) {
      rmSync(connectionPath, { force: true });
    }
  } catch {}
}

export function readDaemonLockRecord(lockPath: string): DaemonLockRecord | undefined {
  try {
    const stat = lstatSync(lockPath);
    if (!stat.isFile()) return undefined;
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<DaemonLockRecord>;
    if (typeof parsed.token !== "string" || typeof parsed.pid !== "number" || typeof parsed.startIdentity !== "string") return undefined;
    if (parsed.kind === "bootstrap" || parsed.kind === "daemon") {
      return parsed as DaemonLockRecord;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function isLockOwnedByToken(lockPath: string, token: string): boolean {
  const record = readDaemonLockRecord(lockPath);
  return record !== undefined && record.token === token;
}

export function releaseLockIfOwned(lockPath: string, token: string): void {
  try {
    if (isLockOwnedByToken(lockPath, token)) {
      rmSync(lockPath, { force: true });
    }
  } catch {}
}

function createLockExclusive(lockPath: string, record: DaemonLockRecord): void {
  ensurePrivateDaemonDir(dirname(lockPath));
  const fd = openSync(lockPath, "wx", 0o600);
  let written = false;
  try {
    writeSync(fd, JSON.stringify(record), undefined, "utf8");
    written = true;
  } finally {
    closeSync(fd);
    if (!written) {
      try { rmSync(lockPath, { force: true }); } catch {}
    }
  }
}

function inspectLockState(
  paths: Pick<DaemonControlPaths, "daemonLockPath" | "daemonConnectionPath">
): { status: "missing" } | { status: "live"; record?: DaemonLockRecord } | { status: "pending" } | { status: "stale" } {
  let stat;
  try {
    stat = lstatSync(paths.daemonLockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "pending" };
  }
  if (stat.isSymbolicLink()) {
    return stat.mtimeMs < Date.now() - STALE_UNREADABLE_MS ? { status: "stale" } : { status: "pending" };
  }
  const record = readDaemonLockRecord(paths.daemonLockPath);
  if (record) {
    if (record.kind === "daemon") {
      return isRecordedProcessLive(record.pid, record.startIdentity) ? { status: "live", record } : { status: "stale" };
    }
    // Bootstrap lock: alive if the spawner is alive OR a live daemon already published archctxd.json.
    if (isRecordedProcessLive(record.spawnerPid, record.startIdentity)) {
      return { status: "live", record };
    }
    const conn = readDaemonConnectionFile(paths.daemonConnectionPath);
    if (conn && isConnectionRecordLive(conn)) {
      return { status: "live", record };
    }
    return { status: "stale" };
  }
  return stat.mtimeMs < Date.now() - STALE_UNREADABLE_MS ? { status: "stale" } : { status: "pending" };
}

function tryReapStaleLockAndCreate(
  paths: Pick<DaemonControlPaths, "daemonLockPath" | "daemonConnectionPath">,
  newRecord: DaemonLockRecord
): boolean {
  const reapPath = `${paths.daemonLockPath}.reap`;
  const reapToken = randomUUID();
  const reapPayload = JSON.stringify({
    pid: process.pid,
    token: reapToken,
    acquiredAt: new Date().toISOString()
  });
  try {
    const fd = openSync(reapPath, "wx", 0o600);
    try {
      writeSync(fd, reapPayload, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const reapStat = lstatSync(reapPath);
        const reapData = JSON.parse(readFileSync(reapPath, "utf8")) as { pid?: number };
        if ((typeof reapData.pid === "number" && !isProcessAlive(reapData.pid)) || reapStat.mtimeMs < Date.now() - STALE_UNREADABLE_MS) {
          rmSync(reapPath, { force: true });
        }
      } catch {}
    }
    return false;
  }

  try {
    const current = inspectLockState(paths);
    if (current.status === "live" || current.status === "pending") {
      return false;
    }
    if (current.status === "stale") {
      rmSync(paths.daemonLockPath, { force: true });
    }
    try {
      createLockExclusive(paths.daemonLockPath, newRecord);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    try {
      const parsed = JSON.parse(readFileSync(reapPath, "utf8")) as { token?: string };
      if (parsed.token === reapToken) rmSync(reapPath, { force: true });
    } catch {}
  }
}

export function tryAcquireBootstrapLock(
  paths: Pick<DaemonControlPaths, "daemonLockPath" | "daemonConnectionPath" | "daemonSocketPath">,
  stateRoot: string
): { acquired: true; lock: OwnedDaemonLock } | { acquired: false; holder?: DaemonLockRecord } {
  const token = randomUUID();
  const record: DaemonLockRecord = {
    kind: "bootstrap",
    pid: process.pid,
    spawnerPid: process.pid,
    startIdentity: ownStartIdentity(),
    token,
    stateRoot,
    socketPath: paths.daemonSocketPath,
    acquiredAt: new Date().toISOString()
  };
  try {
    createLockExclusive(paths.daemonLockPath, record);
    return {
      acquired: true,
      lock: {
        token,
        lockPath: paths.daemonLockPath,
        release: () => releaseLockIfOwned(paths.daemonLockPath, token)
      }
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const inspection = inspectLockState(paths);
    if (inspection.status === "stale" && tryReapStaleLockAndCreate(paths, record)) {
      return {
        acquired: true,
        lock: {
          token,
          lockPath: paths.daemonLockPath,
          release: () => releaseLockIfOwned(paths.daemonLockPath, token)
        }
      };
    }
    return {
      acquired: false,
      holder: inspection.status === "live" ? inspection.record : undefined
    };
  }
}

export function claimDaemonLock(
  paths: Pick<DaemonControlPaths, "daemonLockPath" | "daemonConnectionPath" | "daemonSocketPath">,
  stateRoot: string,
  options: { bootToken?: string } = {}
): OwnedDaemonLock {
  ensurePrivateDaemonDir(dirname(paths.daemonLockPath));
  const daemonToken = randomUUID();
  const daemonRecord: DaemonLockRecord = {
    kind: "daemon",
    pid: process.pid,
    startIdentity: ownStartIdentity(),
    token: daemonToken,
    stateRoot,
    socketPath: paths.daemonSocketPath,
    acquiredAt: new Date().toISOString()
  };

  if (options.bootToken) {
    const existing = readDaemonLockRecord(paths.daemonLockPath);
    if (existing?.kind === "bootstrap" && existing.token === options.bootToken) {
      const tmpClaim = `${paths.daemonLockPath}.claim.${process.pid}.${randomUUID()}`;
      writeFileSync(tmpClaim, JSON.stringify(daemonRecord), { encoding: "utf8", mode: 0o600 });
      try {
        // Re-verify bootstrap token immediately before replacing.
        const current = readDaemonLockRecord(paths.daemonLockPath);
        if (current?.kind === "bootstrap" && current.token === options.bootToken) {
          renameSync(tmpClaim, paths.daemonLockPath);
          if (process.platform !== "win32") {
            try { chmodSync(paths.daemonLockPath, 0o600); } catch {}
          }
          return {
            token: daemonToken,
            lockPath: paths.daemonLockPath,
            release: () => releaseLockIfOwned(paths.daemonLockPath, daemonToken)
          };
        }
      } finally {
        try { rmSync(tmpClaim, { force: true }); } catch {}
      }
    }
  }

  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      createLockExclusive(paths.daemonLockPath, daemonRecord);
      return {
        token: daemonToken,
        lockPath: paths.daemonLockPath,
        release: () => releaseLockIfOwned(paths.daemonLockPath, daemonToken)
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const inspection = inspectLockState(paths);
      if (inspection.status === "stale" && tryReapStaleLockAndCreate(paths, daemonRecord)) {
        return {
          token: daemonToken,
          lockPath: paths.daemonLockPath,
          release: () => releaseLockIfOwned(paths.daemonLockPath, daemonToken)
        };
      }
      if (inspection.status === "live") {
        throw createCodedError("AC_PRECONDITION_FAILED", "runtime-writer-owned", "archctxd lock is owned by another live process");
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  throw createCodedError("AC_PRECONDITION_FAILED", "runtime-writer-owned", "archctxd lock is owned by another live process");
}

export function cleanupStaleConnectionAndSocket(
  paths: Pick<DaemonControlPaths, "daemonConnectionPath" | "daemonSocketPath">,
  platform: NodeJS.Platform = process.platform
): void {
  const existing = readDaemonConnectionFile(paths.daemonConnectionPath);
  if (existing && existing.pid !== process.pid && isConnectionRecordLive(existing) && existing.state !== "Draining") {
    return;
  }
  try { rmSync(paths.daemonConnectionPath, { force: true }); } catch {}
  if (platform !== "win32" && existsSync(paths.daemonSocketPath)) {
    try {
      const stat = lstatSync(paths.daemonSocketPath);
      if (stat.isSocket() || stat.isFile() || stat.isSymbolicLink()) {
        rmSync(paths.daemonSocketPath, { force: true });
      }
    } catch {}
  }
}

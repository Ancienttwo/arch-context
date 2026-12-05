import { FailureError } from "@archcontext/contracts";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export interface AdvisoryWriterLock {
  release(): void;
}

export interface WriterLockOps {
  pid: number;
  ensurePrivateDir(dir: string): void;
  openSync(path: string, flags: string, mode: number): number;
  writeSync(fd: number, data: string, position: number | null | undefined, encoding: BufferEncoding): number;
  closeSync(fd: number): void;
  readFileSync(path: string, encoding: BufferEncoding): string;
  lstatSync(path: string): { mtimeMs: number; isSymbolicLink(): boolean };
  rmSync(path: string, options: { force: boolean }): void;
  isProcessAlive(pid: number): boolean;
  sleepSync(ms: number): void;
  now(): number;
  random(): number;
  randomUUID(): string;
}

export interface AcquireAdvisoryWriterLockOptions {
  lockPath: string;
  databasePath: string;
  maxAttempts: number;
  retryMs?: number;
  staleUnreadableAfterMs?: number;
  ops?: Partial<WriterLockOps>;
}

type LockInspection =
  | { status: "missing" }
  | { status: "live"; pid: number }
  | { status: "pending" }
  | { status: "stale" };

export function ensurePrivateDir(dir: string): void {
  const target = resolve(dir);
  const firstCreated = mkdirSync(target, { recursive: true, mode: 0o700 });
  if (firstCreated === undefined || process.platform === "win32") return;
  const boundary = resolve(firstCreated);
  const rel = relative(boundary, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
  for (let current = target; ; ) {
    try { chmodSync(current, 0o700); } catch {}
    if (current === boundary) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const DEFAULT_WRITER_LOCK_OPS: WriterLockOps = {
  get pid() { return process.pid; },
  ensurePrivateDir,
  openSync: (path, flags, mode) => openSync(path, flags, mode),
  writeSync: (fd, data, position, encoding) => writeSync(fd, data, position, encoding),
  closeSync: (fd) => closeSync(fd),
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  lstatSync: (path) => lstatSync(path),
  rmSync: (path, options) => rmSync(path, options),
  isProcessAlive,
  sleepSync,
  now: () => Date.now(),
  random: () => Math.random(),
  randomUUID: () => randomUUID()
};

function createLockFile(lockPath: string, payload: string, ops: WriterLockOps): void {
  const fd = ops.openSync(lockPath, "wx", 0o600);
  let written = false;
  try {
    ops.writeSync(fd, payload, undefined, "utf8");
    written = true;
  } finally {
    ops.closeSync(fd);
    if (!written) {
      try { ops.rmSync(lockPath, { force: true }); } catch {}
    }
  }
}

function releaseOwnedLockFile(path: string, token: string, ops: WriterLockOps): void {
  try {
    const parsed = JSON.parse(ops.readFileSync(path, "utf8")) as { token?: unknown };
    if (parsed.token === token) ops.rmSync(path, { force: true });
  } catch {}
}

function inspectLockFile(path: string, ops: WriterLockOps, staleUnreadableAfterMs: number): LockInspection {
  let stat: { mtimeMs: number; isSymbolicLink(): boolean };
  try {
    stat = ops.lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "pending" };
  }
  if (!stat.isSymbolicLink()) {
    try {
      const parsed = JSON.parse(ops.readFileSync(path, "utf8")) as { pid?: unknown };
      if (typeof parsed.pid === "number") {
        return ops.isProcessAlive(parsed.pid) ? { status: "live", pid: parsed.pid } : { status: "stale" };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    }
  }
  return stat.mtimeMs < ops.now() - staleUnreadableAfterMs ? { status: "stale" } : { status: "pending" };
}

function tryReapStaleLock(
  lockPath: string,
  reapPath: string,
  databasePath: string,
  payload: string,
  ops: WriterLockOps,
  staleUnreadableAfterMs: number
): { kind: "acquired" } | { kind: "contended" } | { kind: "cleanup-failed"; error: unknown } {
  const reapToken = ops.randomUUID();
  const reapPayload = JSON.stringify({
    pid: ops.pid,
    databasePath,
    acquiredAt: new Date(ops.now()).toISOString(),
    token: reapToken
  });
  try {
    createLockFile(reapPath, reapPayload, ops);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      return { kind: "cleanup-failed", error };
    }
    const reapState = inspectLockFile(reapPath, ops, staleUnreadableAfterMs);
    if (reapState.status === "stale") {
      try {
        ops.rmSync(reapPath, { force: true });
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
          return { kind: "cleanup-failed", error: cleanupError };
        }
      }
    }
    return { kind: "contended" };
  }

  try {
    // Re-check liveness while holding the reap guard so concurrent recovery never unlinks a new live owner.
    const current = inspectLockFile(lockPath, ops, staleUnreadableAfterMs);
    if (current.status === "live" || current.status === "pending") {
      return { kind: "contended" };
    }
    if (current.status === "stale") {
      try {
        ops.rmSync(lockPath, { force: true });
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
          return { kind: "cleanup-failed", error: cleanupError };
        }
      }
    }
    try {
      createLockFile(lockPath, payload, ops);
      return { kind: "acquired" };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return { kind: "contended" };
      throw error;
    }
  } finally {
    releaseOwnedLockFile(reapPath, reapToken, ops);
  }
}

/** Acquires an exclusive advisory lock file via atomic O_CREAT|O_EXCL (`wx`) with bounded stale recovery. */
export function acquireAdvisoryWriterLock(options: AcquireAdvisoryWriterLockOptions): AdvisoryWriterLock {
  const { lockPath, databasePath } = options;
  const maxAttempts = Math.max(1, options.maxAttempts);
  const retryMs = options.retryMs ?? 20;
  const staleUnreadableAfterMs = options.staleUnreadableAfterMs ?? 5_000;
  const ops: WriterLockOps = options.ops ? { ...DEFAULT_WRITER_LOCK_OPS, ...options.ops } : DEFAULT_WRITER_LOCK_OPS;
  ops.ensurePrivateDir(dirname(lockPath));
  const token = ops.randomUUID();
  const payload = JSON.stringify({
    pid: ops.pid,
    databasePath,
    acquiredAt: new Date(ops.now()).toISOString(),
    token
  });
  const reapPath = `${lockPath}.reap`;
  let lastCleanupError: unknown;
  for (let attempt = 1; ; attempt += 1) {
    try {
      createLockFile(lockPath, payload, ops);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const inspection = inspectLockFile(lockPath, ops, staleUnreadableAfterMs);
      if (inspection.status === "stale") {
        const reap = tryReapStaleLock(lockPath, reapPath, databasePath, payload, ops, staleUnreadableAfterMs);
        if (reap.kind === "acquired") break;
        lastCleanupError = reap.kind === "cleanup-failed" ? reap.error : undefined;
      } else {
        lastCleanupError = undefined;
      }
      if (attempt >= maxAttempts) {
        if (lastCleanupError !== undefined) {
          throw new FailureError(
            "AC_PRECONDITION_FAILED",
            "runtime-writer-lock-stale-cleanup-failed",
            {},
            {},
            { cause: lastCleanupError }
          );
        }
        throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-owned");
      }
      ops.sleepSync(retryMs + Math.floor(ops.random() * retryMs));
    }
  }
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      releaseOwnedLockFile(lockPath, token, ops);
    }
  };
}

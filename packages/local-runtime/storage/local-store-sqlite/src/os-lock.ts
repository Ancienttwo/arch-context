import { FailureError } from "@archcontext/contracts";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const runtimeRequire = createRequire(import.meta.url);

/**
 * The default wait of an acquirer. A holder that still runs keeps the lock; the wait only rides out
 * another process's momentary read probe (`isOsLockHeld`), so it stays short.
 */
const DEFAULT_ACQUIRE_WAIT_MS = 250;

/**
 * Errors of link(2) on a filesystem without hard links (FAT, exFAT, some SMB shares). Node 24 on
 * exFAT reports EISDIR (nodejs/node#65817); link() of a regular file has no other EISDIR case.
 */
const NO_HARD_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EISDIR"]);

interface LockConnection {
  exec(sql: string): void;
  close(): void;
}

function openLockDatabase(path: string, readOnly: boolean): LockConnection {
  if (process.versions.bun) {
    const { Database } = runtimeRequire("bun:sqlite");
    const db = new Database(path, readOnly ? { readonly: true } : { readwrite: true, create: false });
    return { exec: (sql) => db.exec(sql), close: () => db.close() };
  }
  if (process.versions.node) {
    const { DatabaseSync } = runtimeRequire("node:sqlite");
    const db = new DatabaseSync(path, { readOnly });
    return { exec: (sql) => db.exec(sql), close: () => db.close() };
  }
  throw new Error("Unsupported SQLite runtime: archctx requires Bun or Node.");
}

function isBusy(error: unknown): boolean {
  const { code, errcode, message } = error as { code?: unknown; errcode?: unknown; message?: unknown };
  return code === "SQLITE_BUSY" || errcode === 5 || (typeof message === "string" && /\bdatabase is locked\b/.test(message));
}

function isNotADatabase(error: unknown): boolean {
  const { code, errcode, message } = error as { code?: unknown; errcode?: unknown; message?: unknown };
  return code === "SQLITE_NOTADB" || errcode === 26 || (typeof message === "string" && /\bfile is not a database\b/.test(message));
}

function invalidLockFile(lockPath: string, cause?: unknown): FailureError {
  return new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-lock-unrecognized", { lockPath }, {}, cause === undefined ? undefined : { cause });
}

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

/**
 * The lock file exists as a regular file. A missing one is published atomically as a complete,
 * empty SQLite database (written in a private staging file, then link()ed), so no reader ever sees a
 * partial file and no lock acquisition ever writes to it.
 */
export function ensureLockFile(lockPath: string, link: (existing: string, target: string) => void = linkSync): void {
  try {
    if (!lstatSync(lockPath).isFile()) throw invalidLockFile(lockPath);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  ensurePrivateDir(dirname(lockPath));
  const staged = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const db = openStagingDatabase(staged);
    try {
      db.exec("PRAGMA user_version = 1;");
    } finally {
      db.close();
    }
    if (process.platform !== "win32") chmodSync(staged, 0o600);
    try {
      link(staged, lockPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") return;
      if (NO_HARD_LINK_CODES.has(code)) {
        throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-lock-filesystem-unsupported", { lockPath }, {}, { cause: error });
      }
      throw error;
    }
  } finally {
    rmSync(staged, { force: true });
  }
}

function openStagingDatabase(path: string): LockConnection {
  if (process.versions.bun) {
    const { Database } = runtimeRequire("bun:sqlite");
    const db = new Database(path, { create: true });
    return { exec: (sql) => db.exec(sql), close: () => db.close() };
  }
  const { DatabaseSync } = runtimeRequire("node:sqlite");
  const db = new DatabaseSync(path);
  return { exec: (sql) => db.exec(sql), close: () => db.close() };
}

/**
 * An exclusive lock that the operating system holds for this process: SQLite's own file lock
 * (fcntl on POSIX, LockFileEx on Windows) on a small lock database, kept in EXCLUSIVE locking mode
 * for the life of the connection. The kernel releases it when the process exits, however it exits.
 */
export interface OsLock {
  readonly path: string;
  /** Whether the lock path still names the file this lock holds. */
  heldAtPath(): boolean;
  /** Closes the lock connection, which releases the lock. Idempotent; a close error is thrown. */
  release(): void;
}

/** Processes keep their locks alive through these references; a collected connection would unlock. */
const HELD = new Set<LockConnection>();

/**
 * Takes the exclusive OS lock at `lockPath`, waiting up to `waitMs` for a holder to let go. Returns
 * undefined when another holder still has it, in this process or another. The lock file is never written after it is published and never deleted, so
 * every acquirer locks the same file.
 */
export function acquireOsLock(lockPath: string, options: { waitMs?: number } = {}): OsLock | undefined {
  const path = resolve(lockPath);
  const waitMs = Math.max(0, Math.floor(options.waitMs ?? DEFAULT_ACQUIRE_WAIT_MS));
  ensureLockFile(path);
  const db = openLockDatabase(path, false);
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}; PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE; COMMIT;`);
  } catch (error) {
    db.close();
    if (isBusy(error)) return undefined;
    if (isNotADatabase(error)) throw invalidLockFile(path, error);
    throw error;
  }
  let identity: { dev: bigint; ino: bigint };
  try {
    const stat = lstatSync(path, { bigint: true });
    identity = { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    db.close();
    throw error;
  }
  HELD.add(db);
  let released = false;
  return {
    path,
    heldAtPath() {
      if (released) return false;
      try {
        const stat = lstatSync(path, { bigint: true });
        return stat.isFile() && stat.dev === identity.dev && stat.ino === identity.ino;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    },
    release() {
      if (released) return;
      db.close();
      released = true;
      HELD.delete(db);
    }
  };
}

/**
 * Whether a holder has the OS lock at `lockPath`. The probe takes a shared lock for an instant and
 * never creates the lock file; a missing file has no holder.
 */
export function isOsLockHeld(lockPath: string): boolean {
  const path = resolve(lockPath);
  try {
    if (!lstatSync(path).isFile()) throw invalidLockFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const db = openLockDatabase(path, true);
  try {
    db.exec("PRAGMA busy_timeout = 0; SELECT count(*) FROM sqlite_master;");
    return false;
  } catch (error) {
    if (isBusy(error)) return true;
    if (isNotADatabase(error)) throw invalidLockFile(path, error);
    throw error;
  } finally {
    db.close();
  }
}

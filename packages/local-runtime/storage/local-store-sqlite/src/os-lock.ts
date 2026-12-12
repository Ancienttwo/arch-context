import { FailureError } from "@archcontext/contracts";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { daemonControlPaths, defaultArchContextStateRoot } from "../../runtime-state-paths/src/index";

const runtimeRequire = createRequire(import.meta.url);

/**
 * The default wait of an acquirer. A holder that still runs keeps the lock; the wait only rides out
 * another process's momentary read probe (`isOsLockHeld`), so it stays short.
 */
const DEFAULT_ACQUIRE_WAIT_MS = 250;

/** Every archctx lock database ends with this suffix and carries the marker below. */
export const LOCK_FILE_SUFFIX = ".lockdb";
const LOCK_APPLICATION_ID = 0x4143544c; // "ACTL"
const LOCK_USER_VERSION = 1;
const SQLITE_HEADER_BYTES = 100;
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "latin1");

/**
 * Errors of link(2) on a filesystem without hard links (FAT, exFAT, some SMB shares). Node 24 on
 * exFAT reports EISDIR (nodejs/node#65817); link() of a regular file has no other EISDIR case.
 */
const NO_HARD_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EISDIR"]);

interface LockConnection {
  exec(sql: string): void;
  close(): void;
}

/** Opens an existing lock database; neither mode creates the file. */
function openLockDatabase(path: string, readOnly: boolean): LockConnection {
  if (process.versions.bun) {
    const { Database } = runtimeRequire("bun:sqlite");
    const db = new Database(path, readOnly ? { readonly: true } : { readwrite: true, create: false });
    return { exec: (sql) => db.exec(sql), close: () => db.close() };
  }
  if (process.versions.node) {
    const { DatabaseSync } = runtimeRequire("node:sqlite");
    const db = readOnly
      ? new DatabaseSync(path, { readOnly: true })
      : new DatabaseSync(new URL(`${pathToFileURL(path).href}?mode=rw`));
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
 * The real path of the nearest existing ancestor directory plus the rest of the path. The file
 * itself is never resolved: Bun's realpath opens the file on macOS, and closing that descriptor
 * would drop this process's POSIX locks on it.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const rest = [basename(absolute)];
  for (let current = dirname(absolute); ; ) {
    try {
      return join(realpathSync(current), ...rest.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(current);
    if (parent === current) return absolute;
    rest.push(basename(current));
    current = parent;
  }
}

function isWithin(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The OS lock database of an archctx SQLite store (local cache or code facts). Never deleted. */
export function storeWriterLockPath(databasePath: string): string {
  return `${databasePath}.writer${LOCK_FILE_SUFFIX}`;
}

/**
 * A store path never names an archctx lock database or a file in the daemon directory of the
 * current state root. Opening such a file as a store would open and close plain descriptors on a
 * file whose POSIX lock this process may hold, and closing any descriptor of a file drops every
 * `fcntl` lock this process has on it.
 */
export function assertStoreFileAdmissible(databasePath: string, env: Record<string, string | undefined> = process.env): void {
  const candidate = canonicalPath(databasePath);
  const daemonDir = canonicalPath(daemonControlPaths(defaultArchContextStateRoot(env).path).daemonDir);
  if (basename(candidate).endsWith(LOCK_FILE_SUFFIX) || isWithin(candidate, daemonDir)) {
    throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
  }
}

/**
 * The lock file exists as a regular file. A missing one is published atomically as a complete,
 * empty, marked SQLite database (written in a private staging file, then link()ed), so no reader
 * ever sees a partial file and no lock acquisition ever writes to it.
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
      db.exec(`PRAGMA application_id = ${LOCK_APPLICATION_ID}; PRAGMA user_version = ${LOCK_USER_VERSION};`);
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

function fileKey(stat: { dev: bigint; ino: bigint }): string {
  return `${stat.dev}:${stat.ino}`;
}

/** The lock file's identity; anything but a regular file is refused, a missing one is undefined. */
function lockFileKey(lockPath: string): string | undefined {
  try {
    const stat = lstatSync(lockPath, { bigint: true });
    if (!stat.isFile()) throw invalidLockFile(lockPath);
    return fileKey(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The file is an archctx lock database: no `-wal`, `-shm` or `-journal` beside it (a lock database
 * never has one), a rollback-journal SQLite header, and the lock marker. Runs before SQLite opens the
 * file, so a foreign database at the lock path is never opened, checkpointed or rewritten. The
 * header is read through a plain descriptor; callers run it only when this process holds no lock on
 * the file, because closing that descriptor would drop such a lock.
 */
function assertLockFileShape(lockPath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      lstatSync(`${lockPath}${suffix}`);
      throw invalidLockFile(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const header = Buffer.alloc(SQLITE_HEADER_BYTES);
  const fd = openSync(lockPath, "r");
  let bytesRead: number;
  try {
    bytesRead = readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0);
  } finally {
    closeSync(fd);
  }
  const marked = bytesRead === SQLITE_HEADER_BYTES
    && header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)
    && header[18] === 1 && header[19] === 1
    && header.readUInt32BE(60) === LOCK_USER_VERSION
    && header.readUInt32BE(68) === LOCK_APPLICATION_ID;
  if (!marked) throw invalidLockFile(lockPath);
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

/**
 * The lock files this process holds, by device and inode, each with its connection. The reference
 * keeps a connection from being collected (which would unlock it), and an acquisition in this
 * process of a file it already holds is answered here without opening the file again.
 */
const HELD = new Map<string, LockConnection>();

/**
 * Takes the exclusive OS lock at `lockPath`, waiting up to `waitMs` for a holder to let go. Returns
 * undefined when another holder still has it, in this process or another. The lock file is never
 * written after it is published and never deleted, so every acquirer locks the same file.
 */
export function acquireOsLock(lockPath: string, options: { waitMs?: number } = {}): OsLock | undefined {
  const path = resolve(lockPath);
  const waitMs = Math.max(0, Math.floor(options.waitMs ?? DEFAULT_ACQUIRE_WAIT_MS));
  ensureLockFile(path);
  const key = lockFileKey(path);
  if (key === undefined) throw invalidLockFile(path);
  if (HELD.has(key)) return undefined;
  assertLockFileShape(path);
  const db = openLockDatabase(path, false);
  try {
    // EXCLUSIVE locking mode is set only once the transaction holds the lock: set before BEGIN, a
    // waiting connection keeps its SHARED lock, and two acquirers of a free lock both time out.
    db.exec(`PRAGMA busy_timeout = ${waitMs}; BEGIN EXCLUSIVE; PRAGMA locking_mode = EXCLUSIVE; COMMIT;`);
  } catch (error) {
    db.close();
    if (isBusy(error)) return undefined;
    if (isNotADatabase(error)) throw invalidLockFile(path, error);
    throw error;
  }
  let lockedKey: string | undefined;
  try {
    lockedKey = lockFileKey(path);
  } catch (error) {
    db.close();
    throw error;
  }
  if (lockedKey !== key) {
    // The path was replaced while it was being opened; the lock is on a file nobody else locks.
    db.close();
    throw invalidLockFile(path);
  }
  HELD.set(key, db);
  let released = false;
  return {
    path,
    heldAtPath() {
      if (released) return false;
      return lockFileKey(path) === key;
    },
    release() {
      if (released) return;
      db.close();
      released = true;
      HELD.delete(key);
    }
  };
}

/**
 * Whether a holder has the OS lock at `lockPath`. The probe takes a shared lock for an instant and
 * never creates the lock file; a missing file has no holder.
 */
export function isOsLockHeld(lockPath: string): boolean {
  const path = resolve(lockPath);
  const key = lockFileKey(path);
  if (key === undefined) return false;
  if (HELD.has(key)) return true;
  assertLockFileShape(path);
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

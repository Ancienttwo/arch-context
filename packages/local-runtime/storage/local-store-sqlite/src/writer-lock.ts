import { FailureError } from "@archcontext/contracts";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isRecordedProcessLive, ownStartIdentity } from "./process-identity";

export const STORE_WRITER_LOCK_SCHEMA_VERSION = "archcontext.store-writer-lock/v1" as const;

/** A file's device and inode numbers, as decimal strings so 64-bit values keep every digit. */
export interface StoreFileIdentity {
  dev: string;
  ino: string;
}

/** The files of the guarded SQLite store, recorded by the holder once its connection is open. */
export interface StoreFileIdentities {
  database: StoreFileIdentity;
  wal: StoreFileIdentity | null;
  shm: StoreFileIdentity | null;
}

/**
 * The record inside a writer lock. The holder is the process instance (pid, startIdentity). The
 * lock guards exactly the store at storePath; storeFiles binds that store's files once it is open.
 */
export interface StoreWriterLockRecord {
  schemaVersion: typeof STORE_WRITER_LOCK_SCHEMA_VERSION;
  pid: number;
  startIdentity: string;
  token: string;
  acquiredAt: string;
  storePath: string;
  storeFiles: StoreFileIdentities | null;
}

export interface AdvisoryWriterLock {
  /** The record of the dead holder whose lock this acquisition removed, if there was one. */
  readonly recovered: StoreWriterLockRecord | undefined;
  /** Records the guarded store's files in the held lock. Fails when this process no longer holds it. */
  bindStoreFiles(files: StoreFileIdentities): void;
  release(): void;
}

export interface WriterLockOps {
  pid: number;
  startIdentity(): string;
  isRecordedProcessLive(pid: number, startIdentity: string): boolean;
  ensurePrivateDir(dir: string): void;
  /** Creates `path` with the complete payload, or throws EEXIST. Readers never see a partial file. */
  publishExclusive(path: string, payload: string): void;
  /** Atomically replaces `path` with the payload. */
  replace(path: string, payload: string): void;
  readFileSync(path: string, encoding: BufferEncoding): string;
  lstatSync(path: string): { isFile(): boolean };
  rmSync(path: string, options: { force: boolean }): void;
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
  /**
   * Called under the `.reap` guard before a dead holder's lock is removed. Throwing refuses the
   * recovery and leaves the dead lock in place.
   */
  admitDeadHolder?: (record: StoreWriterLockRecord) => void;
  ops?: Partial<WriterLockOps>;
}

type LockInspection =
  | { status: "missing" }
  | { status: "live"; record: StoreWriterLockRecord }
  | { status: "dead"; record: StoreWriterLockRecord }
  | { status: "unrecognized" };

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

/** The store path a lock names: the real path of the parent directory plus the file name. */
export function canonicalStorePath(databasePath: string): string {
  const absolute = resolve(databasePath);
  return join(realpathSync(dirname(absolute)), basename(absolute));
}

/** The device and inode of `path` without following a symlink, or null when it is absent. */
export function storeFileIdentity(path: string): StoreFileIdentity | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    return { dev: stat.dev.toString(), ino: stat.ino.toString() };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function stagingPath(path: string): string {
  return `${path}.${process.pid}.${randomUUID()}.tmp`;
}

function publishExclusive(path: string, payload: string): void {
  const staged = stagingPath(path);
  writeFileSync(staged, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    linkSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

function replace(path: string, payload: string): void {
  const staged = stagingPath(path);
  writeFileSync(staged, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}

const DEFAULT_WRITER_LOCK_OPS: WriterLockOps = {
  get pid() { return process.pid; },
  startIdentity: ownStartIdentity,
  isRecordedProcessLive,
  ensurePrivateDir,
  publishExclusive,
  replace,
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  lstatSync: (path) => lstatSync(path),
  rmSync: (path, options) => rmSync(path, options),
  sleepSync,
  now: () => Date.now(),
  random: () => Math.random(),
  randomUUID: () => randomUUID()
};

function isFileIdentity(value: unknown): value is StoreFileIdentity {
  if (value === null || typeof value !== "object") return false;
  const { dev, ino } = value as Record<string, unknown>;
  return Object.keys(value).length === 2 && typeof dev === "string" && /^\d+$/.test(dev) && typeof ino === "string" && /^\d+$/.test(ino);
}

function isStoreFiles(value: unknown): value is StoreFileIdentities | null {
  if (value === null) return true;
  if (typeof value !== "object") return false;
  const { database, wal, shm } = value as Record<string, unknown>;
  return Object.keys(value).length === 3
    && isFileIdentity(database)
    && (wal === null || isFileIdentity(wal))
    && (shm === null || isFileIdentity(shm));
}

/** Parses a lock record that guards exactly `storePath`; anything else is not a lock this code wrote for it. */
function parseLockRecord(raw: string, storePath: string): StoreWriterLockRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const keys = ["schemaVersion", "pid", "startIdentity", "token", "acquiredAt", "storePath", "storeFiles"];
  if (Object.keys(record).length !== keys.length || !keys.every((key) => Object.hasOwn(record, key))) return undefined;
  if (
    record.schemaVersion !== STORE_WRITER_LOCK_SCHEMA_VERSION
    || typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0
    || typeof record.startIdentity !== "string" || record.startIdentity === ""
    || typeof record.token !== "string" || record.token === ""
    || typeof record.acquiredAt !== "string"
    || record.storePath !== storePath
    || !isStoreFiles(record.storeFiles)
  ) {
    return undefined;
  }
  return record as unknown as StoreWriterLockRecord;
}

function inspectLockFile(path: string, storePath: string, ops: WriterLockOps): LockInspection {
  let raw: string;
  try {
    if (!ops.lstatSync(path).isFile()) return { status: "unrecognized" };
    raw = ops.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "unrecognized" };
  }
  const record = parseLockRecord(raw, storePath);
  if (!record) return { status: "unrecognized" };
  return ops.isRecordedProcessLive(record.pid, record.startIdentity) ? { status: "live", record } : { status: "dead", record };
}

function unrecognizedLock(lockPath: string): FailureError {
  return new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-lock-unrecognized", { lockPath });
}

function removeOwnedFile(path: string, storePath: string, token: string, ops: WriterLockOps): void {
  try {
    const record = parseLockRecord(ops.readFileSync(path, "utf8"), storePath);
    if (record?.token === token) ops.rmSync(path, { force: true });
  } catch {}
}

/** Removes a file whose recorded holder is dead; returns the error when removal failed. */
function removeDeadFile(path: string, ops: WriterLockOps): unknown {
  try {
    ops.rmSync(path, { force: true });
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : error;
  }
}

type ReapOutcome =
  | { kind: "acquired"; recovered: StoreWriterLockRecord | undefined }
  | { kind: "contended" }
  | { kind: "unrecognized"; path: string }
  | { kind: "cleanup-failed"; error: unknown };

/**
 * Removes a dead holder's lock and takes it, under the `.reap` guard so two recoveries never race.
 * Only a record this code can parse, for this store, whose holder is not running, is removed.
 */
function tryReapDeadLock(
  lockPath: string,
  storePath: string,
  guardRecord: StoreWriterLockRecord,
  payload: string,
  admitDeadHolder: ((record: StoreWriterLockRecord) => void) | undefined,
  ops: WriterLockOps
): ReapOutcome {
  const guardPath = `${lockPath}.reap`;
  const guardToken = ops.randomUUID();
  try {
    ops.publishExclusive(guardPath, JSON.stringify({ ...guardRecord, token: guardToken }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return { kind: "cleanup-failed", error };
    const guard = inspectLockFile(guardPath, storePath, ops);
    if (guard.status === "unrecognized") return { kind: "unrecognized", path: guardPath };
    if (guard.status === "dead") {
      const cleanupError = removeDeadFile(guardPath, ops);
      if (cleanupError !== undefined) return { kind: "cleanup-failed", error: cleanupError };
    }
    return { kind: "contended" };
  }

  try {
    // Re-inspect under the guard: a live holder that took the lock meanwhile keeps it.
    const current = inspectLockFile(lockPath, storePath, ops);
    if (current.status === "unrecognized") return { kind: "unrecognized", path: lockPath };
    if (current.status === "live") return { kind: "contended" };
    let recovered: StoreWriterLockRecord | undefined;
    if (current.status === "dead") {
      admitDeadHolder?.(current.record);
      const cleanupError = removeDeadFile(lockPath, ops);
      if (cleanupError !== undefined) return { kind: "cleanup-failed", error: cleanupError };
      recovered = current.record;
    }
    try {
      ops.publishExclusive(lockPath, payload);
      return { kind: "acquired", recovered };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return { kind: "contended" };
      throw error;
    }
  } finally {
    removeOwnedFile(guardPath, storePath, guardToken, ops);
  }
}

/**
 * Takes the exclusive writer lock of one store. The lock file appears atomically with its complete
 * record, which names the holder process instance and the store. A lock whose holder still runs
 * (same pid and start identity) is contended. A lock whose holder is provably gone is removed under
 * the `.reap` guard, and its record is returned as `recovered`. Any other file at the lock path is
 * refused and left unchanged.
 */
export function acquireAdvisoryWriterLock(options: AcquireAdvisoryWriterLockOptions): AdvisoryWriterLock {
  const { lockPath, databasePath } = options;
  const maxAttempts = Math.max(1, options.maxAttempts);
  const retryMs = options.retryMs ?? 20;
  const ops: WriterLockOps = options.ops ? { ...DEFAULT_WRITER_LOCK_OPS, ...options.ops } : DEFAULT_WRITER_LOCK_OPS;
  ops.ensurePrivateDir(dirname(lockPath));
  const storePath = canonicalStorePath(databasePath);
  const record: StoreWriterLockRecord = {
    schemaVersion: STORE_WRITER_LOCK_SCHEMA_VERSION,
    pid: ops.pid,
    startIdentity: ops.startIdentity(),
    token: ops.randomUUID(),
    acquiredAt: new Date(ops.now()).toISOString(),
    storePath,
    storeFiles: null
  };
  const payload = JSON.stringify(record);
  let recovered: StoreWriterLockRecord | undefined;
  for (let attempt = 1; ; attempt += 1) {
    try {
      ops.publishExclusive(lockPath, payload);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const inspection = inspectLockFile(lockPath, storePath, ops);
    if (inspection.status === "unrecognized") throw unrecognizedLock(lockPath);
    let cleanupError: unknown;
    if (inspection.status === "dead") {
      const reap = tryReapDeadLock(lockPath, storePath, record, payload, options.admitDeadHolder, ops);
      if (reap.kind === "acquired") {
        recovered = reap.recovered;
        break;
      }
      if (reap.kind === "unrecognized") throw unrecognizedLock(reap.path);
      if (reap.kind === "cleanup-failed") cleanupError = reap.error;
    }
    if (attempt >= maxAttempts) {
      if (cleanupError !== undefined) {
        throw new FailureError(
          "AC_PRECONDITION_FAILED",
          "runtime-writer-lock-stale-cleanup-failed",
          {},
          {},
          { cause: cleanupError }
        );
      }
      throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-owned");
    }
    ops.sleepSync(retryMs + Math.floor(ops.random() * retryMs));
  }
  let released = false;
  return {
    recovered,
    bindStoreFiles(files) {
      const current = released ? undefined : parseLockRecord(ops.readFileSync(lockPath, "utf8"), storePath);
      if (current?.token !== record.token) throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-owned");
      ops.replace(lockPath, JSON.stringify({ ...record, storeFiles: files }));
    },
    release() {
      if (released) return;
      released = true;
      removeOwnedFile(lockPath, storePath, record.token, ops);
    }
  };
}

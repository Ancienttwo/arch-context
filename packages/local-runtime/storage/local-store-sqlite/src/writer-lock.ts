import { FailureError } from "@archcontext/contracts";
import { randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ownStartIdentity, recordedProcessState, type RecordedProcessState } from "./process-identity";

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
 * lock guards exactly the store at storePath. storeFiles binds that store's files: the holder's
 * own files once its connection is open, or, after a recovery that is not yet admitted, the
 * files of the dead holder it took over.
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
  /** The record of the dead holder this acquisition took over, if there was one. */
  readonly recovered: StoreWriterLockRecord | undefined;
  /**
   * Records the guarded store's own files in the held lock, which ends a recovery. Fails when this
   * process no longer holds the lock.
   */
  bindStoreFiles(files: StoreFileIdentities): void;
  /**
   * Gives the lock up. For a lock with admitDeadHolder, a recovery of a dead holder that had bound
   * its files is undone until bindStoreFiles: the dead holder's record goes back in place byte for
   * byte, so its residual files keep their provenance. When that restore fails, it throws
   * `runtime-writer-lock-release-failed` and the lock stays held, so a later call can retry.
   */
  release(): void;
}

export interface WriterLockOps {
  pid: number;
  startIdentity(): string;
  recordedProcessState(pid: number, startIdentity: string): RecordedProcessState;
  ensurePrivateDir(dir: string): void;
  /** Creates `path` with the complete payload, or throws EEXIST. Readers never see a partial file. */
  publishExclusive(path: string, payload: string): void;
  /** Atomically replaces `path` with the payload. */
  replace(path: string, payload: string): void;
  readFileSync(path: string, encoding: BufferEncoding): string;
  lstatSync(path: string): { isFile(): boolean };
  rmSync(path: string, options: { force: boolean }): void;
  renameSync(from: string, to: string): void;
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
   * Called under the `.reap` guard before a dead holder's lock is taken over. Throwing refuses the
   * recovery and leaves the dead lock in place.
   */
  admitDeadHolder?: (record: StoreWriterLockRecord) => void;
  ops?: Partial<WriterLockOps>;
}

type LockInspection =
  | { status: "missing" }
  | { status: "live"; record: StoreWriterLockRecord; raw: string }
  | { status: "dead"; record: StoreWriterLockRecord; raw: string }
  | { status: "unknown"; record: StoreWriterLockRecord; raw: string }
  | { status: "unrecognized" };

/**
 * Errors of link(2) on a filesystem without hard links (FAT, exFAT, some SMB shares). Node 24 on
 * exFAT reports EISDIR (nodejs/node#65817); link() of a regular file has no other EISDIR case.
 */
const NO_HARD_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EISDIR"]);
const STAGING_SUFFIX = /^\.(\d+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
/** `<guard>.<pid>.<uuid>.stale`: a live guard that a dead-guard removal moved aside. */
const ASIDE_SUFFIX = /^\.(\d+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.stale$/;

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

/** `<path>.<pid>.<uuid>.tmp`: the scheme that lets a later holder prove a staging file is this lock's. */
function stagingPath(path: string): string {
  return `${path}.${process.pid}.${randomUUID()}.tmp`;
}

/** Creates `path` with the complete payload through link(2), or throws EEXIST. */
export function publishExclusive(path: string, payload: string, link: (existing: string, target: string) => void = linkSync): void {
  const staged = stagingPath(path);
  writeFileSync(staged, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    link(staged, path);
  } catch (error) {
    if (NO_HARD_LINK_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
      throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-lock-filesystem-unsupported", { lockPath: path }, {}, { cause: error });
    }
    throw error;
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
  recordedProcessState,
  ensurePrivateDir,
  publishExclusive: (path, payload) => publishExclusive(path, payload),
  replace,
  readFileSync: (path, encoding) => readFileSync(path, encoding),
  lstatSync: (path) => lstatSync(path),
  rmSync: (path, options) => rmSync(path, options),
  renameSync: (from, to) => renameSync(from, to),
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
  const state = ops.recordedProcessState(record.pid, record.startIdentity);
  if (state === "dead") return { status: "dead", record, raw };
  return state === "live" ? { status: "live", record, raw } : { status: "unknown", record, raw };
}

/** The state of the writer lock at `lockPath` for the store at `databasePath`, read without a change. */
export function storeWriterLockState(lockPath: string, databasePath: string): LockInspection["status"] {
  let storePath: string;
  try {
    storePath = canonicalStorePath(databasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  return inspectLockFile(resolve(lockPath), storePath, DEFAULT_WRITER_LOCK_OPS).status;
}

function unrecognizedLock(lockPath: string): FailureError {
  return new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-lock-unrecognized", { lockPath });
}

function unverifiedHolder(lockPath: string): FailureError {
  return new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-holder-unverified", { lockPath });
}

function removeOwnedFile(path: string, storePath: string, token: string, ops: WriterLockOps): void {
  try {
    const record = parseLockRecord(ops.readFileSync(path, "utf8"), storePath);
    if (record?.token === token) ops.rmSync(path, { force: true });
  } catch {}
}

type ReapOutcome =
  | { kind: "acquired"; recovered: StoreWriterLockRecord; recoveredRaw: string }
  | { kind: "contended" }
  | { kind: "refused"; error: FailureError }
  | { kind: "cleanup-failed"; error: unknown };

function readRaw(path: string, ops: WriterLockOps): string | undefined {
  try {
    return ops.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Removes the dead guard judged from `deadRaw`, and only that guard: it is renamed aside, its
 * bytes are compared, and only the same dead guard is unlinked. A guard that changed in the
 * meantime belongs to a live recovery; it stays aside and is not put back, because putting it back
 * could revive a guard whose owner already gave it up. That owner sees the loss before its
 * takeover and retries; the staging sweep removes the aside file once its holder is dead.
 */
function removeDeadGuard(guardPath: string, deadRaw: string, ops: WriterLockOps): ReapOutcome {
  const aside = `${guardPath}.${ops.pid}.${ops.randomUUID()}.stale`;
  try {
    ops.renameSync(guardPath, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "contended" };
    return { kind: "cleanup-failed", error };
  }
  if (readRaw(aside, ops) !== deadRaw) return { kind: "contended" };
  try {
    ops.rmSync(aside, { force: true });
  } catch (error) {
    return { kind: "cleanup-failed", error };
  }
  return { kind: "contended" };
}

/**
 * Takes over a dead holder's lock under the `.reap` guard, so two recoveries never race. Right
 * before the takeover the guard must still be this caller's and the lock must still be the exact
 * dead record judged; otherwise the takeover is abandoned and acquisition retries. The takeover
 * replaces the dead record in one rename; the lock path is never empty, so no opener can slip in.
 * The new record keeps the dead holder's storeFiles until the store is admitted.
 */
function tryTakeOverDeadLock(
  lockPath: string,
  storePath: string,
  record: StoreWriterLockRecord,
  admitDeadHolder: ((record: StoreWriterLockRecord) => void) | undefined,
  ops: WriterLockOps
): ReapOutcome {
  const guardPath = `${lockPath}.reap`;
  const guardToken = ops.randomUUID();
  const guardRaw = JSON.stringify({ ...record, token: guardToken });
  try {
    ops.publishExclusive(guardPath, guardRaw);
  } catch (error) {
    if (error instanceof FailureError) return { kind: "refused", error };
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return { kind: "cleanup-failed", error };
    const guard = inspectLockFile(guardPath, storePath, ops);
    if (guard.status === "unrecognized") return { kind: "refused", error: unrecognizedLock(guardPath) };
    if (guard.status === "unknown") return { kind: "refused", error: unverifiedHolder(guardPath) };
    if (guard.status === "dead") return removeDeadGuard(guardPath, guard.raw, ops);
    return { kind: "contended" };
  }

  try {
    const current = inspectLockFile(lockPath, storePath, ops);
    if (current.status === "unrecognized") return { kind: "refused", error: unrecognizedLock(lockPath) };
    if (current.status === "unknown") return { kind: "refused", error: unverifiedHolder(lockPath) };
    if (current.status !== "dead") return { kind: "contended" };
    if (admitDeadHolder) admitDeadHolder(current.record);
    if (readRaw(guardPath, ops) !== guardRaw || readRaw(lockPath, ops) !== current.raw) return { kind: "contended" };
    // A store that admits residual files keeps the dead holder's bindings until it binds its own.
    const storeFiles = admitDeadHolder ? current.record.storeFiles : null;
    try {
      ops.replace(lockPath, JSON.stringify({ ...record, storeFiles }));
    } catch (error) {
      return { kind: "cleanup-failed", error };
    }
    return { kind: "acquired", recovered: current.record, recoveredRaw: current.raw };
  } finally {
    removeOwnedFile(guardPath, storePath, guardToken, ops);
  }
}

/**
 * Removes staging files that a crash left beside the lock: `<lock>[.reap].<pid>.<uuid>.tmp` whose
 * complete record names this store and the same pid, which is provably dead, and set-aside guards
 * whose holder is provably dead. Any other file stays.
 */
function sweepStagingFiles(lockPath: string, storePath: string, ops: WriterLockOps): void {
  const dir = dirname(lockPath);
  const stems = [basename(lockPath), `${basename(lockPath)}.reap`];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const guardStem = `${basename(lockPath)}.reap`;
  for (const entry of entries) {
    if (entry.startsWith(`${guardStem}.`) && ASIDE_SUFFIX.test(entry.slice(guardStem.length))) {
      const path = join(dir, entry);
      if (inspectLockFile(path, storePath, ops).status === "dead") {
        try { ops.rmSync(path, { force: true }); } catch {}
      }
      continue;
    }
    const stem = stems.find((candidate) => entry.startsWith(`${candidate}.`) && STAGING_SUFFIX.test(entry.slice(candidate.length)));
    if (!stem) continue;
    const filePid = Number(STAGING_SUFFIX.exec(entry.slice(stem.length))![1]);
    if (filePid === ops.pid) continue;
    const path = join(dir, entry);
    const inspection = inspectLockFile(path, storePath, ops);
    if (inspection.status === "dead" && inspection.record.pid === filePid) {
      try { ops.rmSync(path, { force: true }); } catch {}
    }
  }
}

/**
 * Takes the exclusive writer lock of one store. The lock file appears atomically with its complete
 * record, which names the holder process instance and the store. A lock whose holder still runs
 * (same pid and start identity) is contended. A lock whose holder is provably gone is taken over
 * under the `.reap` guard, and its record is returned as `recovered`. A holder whose state cannot
 * be proven, and any other file at the lock path, are refused and left unchanged.
 */
export function acquireAdvisoryWriterLock(options: AcquireAdvisoryWriterLockOptions): AdvisoryWriterLock {
  const lockPath = resolve(options.lockPath);
  const guardPath = `${lockPath}.reap`;
  const maxAttempts = Math.max(1, options.maxAttempts);
  const retryMs = options.retryMs ?? 20;
  const ops: WriterLockOps = options.ops ? { ...DEFAULT_WRITER_LOCK_OPS, ...options.ops } : DEFAULT_WRITER_LOCK_OPS;
  ops.ensurePrivateDir(dirname(lockPath));
  const storePath = canonicalStorePath(options.databasePath);
  // The own start identity is probed before the first attempt, never inside a contended window.
  const record: StoreWriterLockRecord = {
    schemaVersion: STORE_WRITER_LOCK_SCHEMA_VERSION,
    pid: ops.pid,
    startIdentity: ops.startIdentity(),
    token: ops.randomUUID(),
    acquiredAt: new Date(ops.now()).toISOString(),
    storePath,
    storeFiles: null
  };
  let recovered: StoreWriterLockRecord | undefined;
  let recoveredRaw: string | undefined;
  for (let attempt = 1; ; attempt += 1) {
    let cleanupError: unknown;
    // Every acquisition honours the guard: while a recovery runs, nobody else takes the lock.
    const guard = inspectLockFile(guardPath, storePath, ops);
    if (guard.status === "unrecognized") throw unrecognizedLock(guardPath);
    if (guard.status === "unknown") throw unverifiedHolder(guardPath);
    if (guard.status !== "live") {
      try {
        ops.publishExclusive(lockPath, JSON.stringify(record));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const inspection = inspectLockFile(lockPath, storePath, ops);
      if (inspection.status === "unrecognized") throw unrecognizedLock(lockPath);
      if (inspection.status === "unknown") throw unverifiedHolder(lockPath);
      if (inspection.status === "dead") {
        const takeover = tryTakeOverDeadLock(lockPath, storePath, record, options.admitDeadHolder, ops);
        if (takeover.kind === "acquired") {
          recovered = takeover.recovered;
          recoveredRaw = takeover.recoveredRaw;
          break;
        }
        if (takeover.kind === "refused") throw takeover.error;
        if (takeover.kind === "cleanup-failed") cleanupError = takeover.error;
      }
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
  sweepStagingFiles(lockPath, storePath, ops);
  let released = false;
  let bound = false;
  return {
    recovered,
    bindStoreFiles(files) {
      const current = released ? undefined : parseLockRecord(ops.readFileSync(lockPath, "utf8"), storePath);
      if (current?.token !== record.token) throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-owned");
      ops.replace(lockPath, JSON.stringify({ ...record, storeFiles: files }));
      bound = true;
    },
    release() {
      if (released) return;
      if (recoveredRaw === undefined || recovered?.storeFiles == null || bound || !options.admitDeadHolder) {
        released = true;
        removeOwnedFile(lockPath, storePath, record.token, ops);
        return;
      }
      // A failed restore keeps this handle held, so the same process can call release() again.
      try {
        const current = readRaw(lockPath, ops);
        if (current !== undefined && parseLockRecord(current, storePath)?.token === record.token) ops.replace(lockPath, recoveredRaw);
      } catch (error) {
        throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-lock-release-failed", { lockPath }, {}, { cause: error });
      }
      released = true;
    }
  };
}

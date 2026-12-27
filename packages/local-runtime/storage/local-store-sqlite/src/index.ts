import { digestJson, FailureError, type ArchitectureDebtReportV1, type ExternalDocumentationCacheEntry, type ExternalDocumentationProvider, type Json, type LocalStorePort } from "@archcontext/contracts";
import type { CrossRepoRelation, Landscape } from "@archcontext/core/architecture-domain";
import { chmodSync, closeSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ARCHCONTEXT_LOCAL_STORE_PATH_ENV, runtimeStatePaths } from "../../runtime-state-paths/src/index";
import { acquireOsLock, assertStoreFileAdmissible, ensurePrivateDir, isOsLockHeld, storeWriterLockPath, type OsLock } from "./os-lock";
import { SELECT_USER_SCHEMA_OBJECTS } from "./schema-objects";
export { ARCHCONTEXT_STATE_DIR_ENV, ARCHCONTEXT_LOCAL_STORE_PATH_ENV, defaultArchContextStateRoot, runtimeStatePaths, type RuntimeStatePaths } from "../../runtime-state-paths/src/index";

const runtimeRequire = createRequire(import.meta.url);
const LOCAL_CACHE_SCHEMA_VERSION = 200;
const ARCHCONTEXT_SQLITE_APPLICATION_ID = 0x41435458; // "ACTX"
const SQLITE_MAGIC_HEADER = "SQLite format 3\0";

const V2_CACHE_TABLE_COLUMNS: Record<string, readonly string[]> = {
  architecture_debt_base_cache: ["cache_key|TEXT|0|1|0", "report_json|TEXT|1|0|0", "updated_at|TEXT|1|0|0"],
  external_docs_cache: [
    "provider|TEXT|1|1|0",
    "library_id|TEXT|1|2|0",
    "version|TEXT|1|3|0",
    "query_digest|TEXT|1|4|0",
    "content_digest|TEXT|1|0|0",
    "resource_json|TEXT|1|0|0",
    "retrieved_at|TEXT|1|0|0",
    "expires_at|TEXT|1|0|0"
  ],
  kv_cache: ["namespace|TEXT|1|1|0", "cache_key|TEXT|1|2|0", "value_json|TEXT|1|0|0", "updated_at|TEXT|1|0|0"]
};

const V2_CACHE_TABLE_SQL: Readonly<Record<string, string>> = {
  architecture_debt_base_cache:
    "CREATE TABLE architecture_debt_base_cache(cache_key TEXT PRIMARY KEY,report_json TEXT NOT NULL,updated_at TEXT NOT NULL)",
  external_docs_cache:
    "CREATE TABLE external_docs_cache(provider TEXT NOT NULL,library_id TEXT NOT NULL,version TEXT NOT NULL,query_digest TEXT NOT NULL,content_digest TEXT NOT NULL,resource_json TEXT NOT NULL,retrieved_at TEXT NOT NULL,expires_at TEXT NOT NULL,PRIMARY KEY(provider,library_id,version,query_digest))",
  kv_cache:
    "CREATE TABLE kv_cache(namespace TEXT NOT NULL,cache_key TEXT NOT NULL,value_json TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(namespace,cache_key))"
};

const V2_CACHE_TABLES = new Set(Object.keys(V2_CACHE_TABLE_COLUMNS));

export const LOCAL_STORE_WRITER_OWNED_ERROR = "local-store-writer-owned";
export const SQLITE_PRAGMAS = ["PRAGMA journal_mode = WAL;", "PRAGMA synchronous = NORMAL;", "PRAGMA busy_timeout = 5000;"] as const;

export interface ArchitectureDebtBaseCacheKey {
  repositoryId: string;
  baseSha: string;
  archcontextTreeOid: string | null;
  codeFactsVersion: string;
  engineVersion: string;
  measurementProfile: "edit-time" | "complete";
}

export interface PersistedRepositorySession {
  repositoryId: string;
  root: string;
  headSha: string;
  worktreeDigest: string;
  updatedAt: string;
}

export type LocalStoreWriterOwnership = OsLock;

export interface RuntimeLocalStore extends LocalStorePort {
  readArchitectureDebtBase(key: ArchitectureDebtBaseCacheKey): Promise<ArchitectureDebtReportV1 | undefined>;
  saveArchitectureDebtBase(key: ArchitectureDebtBaseCacheKey, report: ArchitectureDebtReportV1): Promise<void>;
  saveRepositorySession(session: PersistedRepositorySession): Promise<void>;
  listRepositorySessions(): Promise<PersistedRepositorySession[]>;
  commitRepositoryRemoval(repositoryId: string, landscape?: Landscape): Promise<boolean>;
  saveLandscape(landscape: Landscape): Promise<void>;
  readLandscape(landscapeId: string): Promise<Landscape | undefined>;
  saveCrossRepoRelation(relation: CrossRepoRelation): Promise<void>;
  listCrossRepoRelations(landscape?: Landscape): Promise<CrossRepoRelation[]>;
  saveExternalDocumentation(entry: ExternalDocumentationCacheEntry): Promise<void>;
  readExternalDocumentation(input: { provider: ExternalDocumentationProvider; libraryId: string; version: string; queryDigest: string }): Promise<ExternalDocumentationCacheEntry | undefined>;
  readExternalDocumentationByContentDigest(input: { provider: ExternalDocumentationProvider; contentDigest: string }): Promise<ExternalDocumentationCacheEntry | undefined>;
  listExternalDocumentation(provider?: ExternalDocumentationProvider): Promise<ExternalDocumentationCacheEntry[]>;
  purgeExternalDocumentation(input: { provider?: ExternalDocumentationProvider; libraryId?: string; all?: boolean }): Promise<number>;
  readCacheEntry<T = unknown>(namespace: string, cacheKey: string): Promise<T | undefined>;
  writeCacheEntry(namespace: string, cacheKey: string, value: unknown): Promise<void>;
  deleteCacheEntry(namespace: string, cacheKey: string): Promise<void>;
  listCacheEntries<T = unknown>(namespace: string): Promise<Array<{ cacheKey: string; value: T; updatedAt: string }>>;
  acquireWriterOwnership?(): void;
  close(): void;
}

export function defaultLocalStorePath(root = process.cwd()): string {
  return runtimeStatePaths(root).localStorePath;
}

/** The OS lock database of a store. It is never deleted, so every writer locks the same file. */
export function localStoreWriterOwnershipPath(databasePath: string): string {
  return storeWriterLockPath(databasePath);
}

/**
 * The sidecars a writer of this archctx store (local cache or code facts; both lock
 * `storeWriterLockPath`) leaves only when it did not close cleanly. Empty while a holder has the
 * store's OS lock, because its sidecars are in use, not left over.
 */
export function localStoreResidualFiles(databasePath: string): string[] {
  if (isLocalStoreWriterOwned(databasePath)) return [];
  return [`${databasePath}-wal`, `${databasePath}-shm`, `${databasePath}-journal`]
    .filter((path) => {
      try {
        lstatSync(path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    });
}

/** Whether a process holds the store's OS writer lock. */
export function isLocalStoreWriterOwned(databasePath: string): boolean {
  return isOsLockHeld(localStoreWriterOwnershipPath(databasePath));
}

/** Takes the store's exclusive OS writer lock, or fails with `runtime-writer-owned` while another holder has it. */
export function acquireLocalStoreWriterOwnership(databasePath: string): LocalStoreWriterOwnership {
  assertStoreFileAdmissible(databasePath);
  const lock = acquireOsLock(localStoreWriterOwnershipPath(databasePath));
  if (!lock) throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-owned");
  return lock;
}

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function openSqliteDatabaseSync(databasePath: string): SqliteDatabase {
  if (databasePath !== ":memory:") ensurePrivateDir(dirname(databasePath));
  if (process.versions.bun) {
    const bunSqlite = runtimeRequire("bun:sqlite");
    const db = new bunSqlite.Database(databasePath);
    // Bun on macOS links the system SQLite, which keeps -wal and -shm after the last close.
    if (databasePath !== ":memory:") db.fileControl(bunSqlite.constants.SQLITE_FCNTL_PERSIST_WAL, 0);
    return { exec: (s) => db.exec(s), prepare: (s) => db.query(s), close: () => { db.clearQueryCache(); db.close(); } };
  }
  if (process.versions.node) {
    const nodeSqlite = runtimeRequire("node:sqlite");
    const db = new nodeSqlite.DatabaseSync(databasePath);
    return { exec: (s) => db.exec(s), prepare: (s) => db.prepare(s), close: () => db.close() };
  }
  throw new Error("Unsupported SQLite runtime: archctx requires Bun or Node.");
}

type LocalStoreProbeKind = "empty" | "proven-v2" | "unproven";

function quoteSqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function ownEntry<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function normalizeSqliteDdl(sql: unknown): string {
  return String(sql ?? "")
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .trim();
}

function isVirtualTableSql(sql: unknown): boolean {
  return typeof sql === "string" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(sql);
}

function tableMatchesColumns(db: SqliteDatabase, tableName: string, expectedColumns: readonly string[]): boolean {
  const columns = db.prepare(`PRAGMA table_xinfo(${quoteSqlIdentifier(tableName)})`).all();
  if (columns.length !== expectedColumns.length) return false;
  return columns.every((col, index) => {
    const signature = `${String(col.name)}|${String(col.type)}|${Number(col.notnull)}|${Number(col.pk)}|${Number(col.hidden)}`;
    return signature === expectedColumns[index];
  });
}

function classifyLocalStoreDatabase(db: SqliteDatabase): {
  kind: LocalStoreProbeKind;
  applicationId: number;
} {
  const appRow = db.prepare("PRAGMA application_id").get();
  const applicationId = Number(appRow?.application_id ?? 0);
  const versionRow = db.prepare("PRAGMA user_version").get();
  const userVersion = Number(versionRow?.user_version ?? 0);
  const masterRows = db
    .prepare(
      `${SELECT_USER_SCHEMA_OBJECTS} AND type IN ('table', 'view', 'trigger', 'index') AND (type != 'index' OR sql IS NOT NULL)`
    )
    .all();

  if (masterRows.length === 0) {
    return {
      kind: userVersion === 0 && applicationId === 0 ? "empty" : "unproven",
      applicationId
    };
  }

  const validHeader = userVersion === LOCAL_CACHE_SCHEMA_VERSION
    && (applicationId === 0 || applicationId === ARCHCONTEXT_SQLITE_APPLICATION_ID);
  if (!validHeader || masterRows.length !== V2_CACHE_TABLES.size) {
    return { kind: "unproven", applicationId };
  }

  const seenTables = new Set<string>();
  for (const row of masterRows) {
    if (String(row.type) !== "table" || isVirtualTableSql(row.sql)) {
      return { kind: "unproven", applicationId };
    }
    const name = String(row.name);
    if (!V2_CACHE_TABLES.has(name) || seenTables.has(name)) {
      return { kind: "unproven", applicationId };
    }
    seenTables.add(name);
    const expectedSql = ownEntry(V2_CACHE_TABLE_SQL, name);
    const expectedCols = ownEntry(V2_CACHE_TABLE_COLUMNS, name);
    if (
      expectedSql === undefined
      || expectedCols === undefined
      || normalizeSqliteDdl(row.sql) !== expectedSql
      || !tableMatchesColumns(db, name, expectedCols)
    ) {
      return { kind: "unproven", applicationId };
    }
  }

  return { kind: "proven-v2", applicationId };
}

function unprovenFile(): FailureError {
  return new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
}

/** Whether a sidecar is present; anything but a regular file is refused. */
function sidecarPresent(path: string): boolean {
  try {
    if (!lstatSync(path).isFile()) throw unprovenFile();
    return true;
  } catch (error) {
    if (error instanceof FailureError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Runs while this process holds the store's OS lock. The lock is free only after the last writer
 * closed or died, so a residual `-wal`/`-shm` beside the database is that writer's, and SQLite
 * recovery replays it. A `-journal` is refused, and so is any sidecar without a database.
 * The header read and the staged copy open plain descriptors on the store files. That is safe here
 * only because the writer lock is exclusive in this process too, so no SQLite connection of this
 * process has the store open yet; closing a descriptor would otherwise drop its POSIX locks.
 */
function assertProvenOrAbsentLocalStore(databasePath: string): "absent" | "proven-v2" {
  let stat;
  try {
    stat = lstatSync(databasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    for (const suffix of ["-wal", "-shm", "-journal"] as const) {
      if (sidecarPresent(`${databasePath}${suffix}`)) throw unprovenFile();
    }
    return "absent";
  }
  if (!stat.isFile() || stat.size < SQLITE_MAGIC_HEADER.length) {
    throw unprovenFile();
  }
  const header = Buffer.alloc(SQLITE_MAGIC_HEADER.length);
  const fd = openSync(databasePath, "r");
  try {
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    if (bytesRead < header.length || header.toString("ascii") !== SQLITE_MAGIC_HEADER) throw unprovenFile();
  } finally {
    closeSync(fd);
  }
  if (sidecarPresent(`${databasePath}-journal`)) throw unprovenFile();
  sidecarPresent(`${databasePath}-shm`);
  const hasWal = sidecarPresent(`${databasePath}-wal`);

  // A residual WAL is replayed into a staged copy first, so the real files change only when the
  // replayed store is a proven v2 cache.
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "archctx-store-probe-"));
  let probeDb: SqliteDatabase | undefined;
  try {
    const stagedDb = join(scratch, "store.sqlite");
    copyFileSync(databasePath, stagedDb, fsConstants.COPYFILE_FICLONE);
    if (hasWal) copyFileSync(`${databasePath}-wal`, `${stagedDb}-wal`, fsConstants.COPYFILE_FICLONE);
    let classified: ReturnType<typeof classifyLocalStoreDatabase>;
    try {
      probeDb = openSqliteDatabaseSync(stagedDb);
      probeDb.exec("PRAGMA query_only = ON;");
      classified = classifyLocalStoreDatabase(probeDb);
    } catch (error) {
      // The staged copy is not a readable SQLite store.
      throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file", {}, {}, { cause: error });
    }
    if (classified.kind !== "proven-v2") throw unprovenFile();
    return "proven-v2";
  } finally {
    probeDb?.close();
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

function debtCacheKey(key: ArchitectureDebtBaseCacheKey): string {
  return digestJson({ ...key } as unknown as Json);
}

const DOCS_COLS = "provider, library_id, version, query_digest, content_digest, resource_json, retrieved_at, expires_at";

function docsRowToEntry(row: Record<string, unknown>): ExternalDocumentationCacheEntry {
  return {
    provider: row.provider as ExternalDocumentationProvider,
    libraryId: String(row.library_id),
    version: String(row.version),
    queryDigest: String(row.query_digest),
    contentDigest: String(row.content_digest),
    resource: JSON.parse(String(row.resource_json)),
    retrievedAt: String(row.retrieved_at),
    expiresAt: String(row.expires_at)
  };
}

/** Discardable local SQLite cache: three tables, WAL + busy_timeout=5000, BEGIN IMMEDIATE writes. */
export class SqliteLocalStore implements RuntimeLocalStore {
  private db?: SqliteDatabase;
  private writerOwnership?: LocalStoreWriterOwnership;

  constructor(private readonly databasePath = defaultLocalStorePath()) {}

  acquireWriterOwnership(): void {
    if (this.databasePath === ":memory:" || this.writerOwnership) return;
    this.writerOwnership = acquireLocalStoreWriterOwnership(this.databasePath);
  }

  /** Every file-backed connection runs under this store's OS writer lock. */
  private connection(): SqliteDatabase {
    if (this.db) return this.db;
    if (this.databasePath === ":memory:") {
      const db = openSqliteDatabaseSync(this.databasePath);
      this.initSchema(db, true);
      this.db = db;
      return db;
    }
    const acquiredHere = this.writerOwnership === undefined;
    this.acquireWriterOwnership();
    const ownership = this.writerOwnership!;
    let db: SqliteDatabase | undefined;
    try {
      const probeState = assertProvenOrAbsentLocalStore(this.databasePath);
      db = openSqliteDatabaseSync(this.databasePath);
      this.initSchema(db, probeState === "absent");
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      try { db?.close(); } catch (closeError) { cleanupErrors.push(closeError); }
      if (acquiredHere) {
        try {
          ownership.release();
          this.writerOwnership = undefined;
        } catch (releaseError) {
          cleanupErrors.push(releaseError);
        }
      }
      if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], "the local store open failed, and so did its cleanup");
      throw error;
    }
    if (process.platform !== "win32" && existsSync(this.databasePath)) {
      try { chmodSync(this.databasePath, 0o600); } catch {}
    }
    this.db = db;
    return db;
  }

  private initSchema(db: SqliteDatabase, allowEmpty: boolean): void {
    db.exec("PRAGMA busy_timeout = 5000;");
    const initial = classifyLocalStoreDatabase(db);
    if (initial.kind === "unproven" || (initial.kind === "empty" && !allowEmpty)) {
      throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
    }
    for (const pragma of SQLITE_PRAGMAS) db.exec(pragma);
    if (initial.kind === "proven-v2" && initial.applicationId === ARCHCONTEXT_SQLITE_APPLICATION_ID) {
      return;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = classifyLocalStoreDatabase(db);
      if (current.kind === "unproven" || (current.kind === "empty" && !allowEmpty)) {
        throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
      }
      if (current.kind === "proven-v2") {
        if (current.applicationId !== ARCHCONTEXT_SQLITE_APPLICATION_ID) {
          db.exec(`PRAGMA application_id = ${ARCHCONTEXT_SQLITE_APPLICATION_ID};`);
        }
        db.exec("COMMIT");
        return;
      }
      db.exec(`
        ${Object.values(V2_CACHE_TABLE_SQL).join(";\n        ")};
        PRAGMA application_id = ${ARCHCONTEXT_SQLITE_APPLICATION_ID};
        PRAGMA user_version = ${LOCAL_CACHE_SCHEMA_VERSION};
      `);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  private writeTx<T>(fn: (db: SqliteDatabase) => T): T {
    const db = this.connection();
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn(db);
      db.exec("COMMIT");
      return value;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  async migrate(): Promise<void> { this.connection(); }

  async readCacheEntry<T = unknown>(namespace: string, cacheKey: string): Promise<T | undefined> {
    const row = this.connection().prepare("SELECT value_json FROM kv_cache WHERE namespace = ? AND cache_key = ?").get(namespace, cacheKey);
    return row ? JSON.parse(String(row.value_json)) as T : undefined;
  }

  async writeCacheEntry(namespace: string, cacheKey: string, value: unknown): Promise<void> {
    const updatedAt = new Date().toISOString();
    const json = JSON.stringify(value);
    this.writeTx((db) => db.prepare("INSERT OR REPLACE INTO kv_cache (namespace, cache_key, value_json, updated_at) VALUES (?, ?, ?, ?)").run(namespace, cacheKey, json, updatedAt));
  }

  async deleteCacheEntry(namespace: string, cacheKey: string): Promise<void> {
    this.writeTx((db) => db.prepare("DELETE FROM kv_cache WHERE namespace = ? AND cache_key = ?").run(namespace, cacheKey));
  }

  async listCacheEntries<T = unknown>(namespace: string): Promise<Array<{ cacheKey: string; value: T; updatedAt: string }>> {
    const rows = this.connection().prepare("SELECT cache_key, value_json, updated_at FROM kv_cache WHERE namespace = ? ORDER BY cache_key ASC").all(namespace);
    return rows.map((row) => ({ cacheKey: String(row.cache_key), value: JSON.parse(String(row.value_json)) as T, updatedAt: String(row.updated_at) }));
  }

  async readArchitectureDebtBase(key: ArchitectureDebtBaseCacheKey): Promise<ArchitectureDebtReportV1 | undefined> {
    const row = this.connection().prepare("SELECT report_json FROM architecture_debt_base_cache WHERE cache_key = ?").get(debtCacheKey(key));
    return row ? JSON.parse(String(row.report_json)) as ArchitectureDebtReportV1 : undefined;
  }

  async saveArchitectureDebtBase(key: ArchitectureDebtBaseCacheKey, report: ArchitectureDebtReportV1): Promise<void> {
    const json = JSON.stringify(report);
    const updatedAt = new Date().toISOString();
    this.writeTx((db) => db.prepare("INSERT OR REPLACE INTO architecture_debt_base_cache (cache_key, report_json, updated_at) VALUES (?, ?, ?)").run(debtCacheKey(key), json, updatedAt));
  }

  async saveTaskState(taskSessionId: string, state: unknown): Promise<void> { await this.writeCacheEntry("task_state", taskSessionId, state); }
  async readTaskState(taskSessionId: string): Promise<unknown | undefined> { return this.readCacheEntry("task_state", taskSessionId); }
  async saveReviewResult(reviewId: string, result: unknown): Promise<void> { await this.writeCacheEntry("review_result", reviewId, result); }
  async saveRepositorySession(session: PersistedRepositorySession): Promise<void> { await this.writeCacheEntry("repository_session", session.repositoryId, session); }
  async listRepositorySessions(): Promise<PersistedRepositorySession[]> { return (await this.listCacheEntries<PersistedRepositorySession>("repository_session")).map((e) => e.value); }
  async saveLandscape(landscape: Landscape): Promise<void> { await this.writeCacheEntry("landscape", landscape.id, landscape); }
  async readLandscape(landscapeId: string): Promise<Landscape | undefined> { return this.readCacheEntry<Landscape>("landscape", landscapeId); }
  async saveCrossRepoRelation(relation: CrossRepoRelation): Promise<void> { await this.writeCacheEntry("cross_repo_relation", relation.id, relation); }

  async commitRepositoryRemoval(repositoryId: string, landscape?: Landscape): Promise<boolean> {
    return this.writeTx((db) => {
      const existing = db.prepare("SELECT 1 AS present FROM kv_cache WHERE namespace = 'repository_session' AND cache_key = ?").get(repositoryId);
      db.prepare("DELETE FROM kv_cache WHERE namespace = 'repository_session' AND cache_key = ?").run(repositoryId);
      if (landscape) {
        db.prepare("INSERT OR REPLACE INTO kv_cache (namespace, cache_key, value_json, updated_at) VALUES ('landscape', ?, ?, ?)")
          .run(landscape.id, JSON.stringify(landscape), new Date().toISOString());
      }
      return existing !== undefined;
    });
  }

  async listCrossRepoRelations(landscape?: Landscape): Promise<CrossRepoRelation[]> {
    const all = (await this.listCacheEntries<CrossRepoRelation>("cross_repo_relation")).map((entry) => entry.value);
    if (!landscape) return all;
    const allowed = new Set(landscape.relations);
    return all.filter((relation) => allowed.has(relation.id));
  }

  async saveExternalDocumentation(entry: ExternalDocumentationCacheEntry): Promise<void> {
    this.writeTx((db) => db.prepare(`INSERT OR REPLACE INTO external_docs_cache (${DOCS_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(entry.provider, entry.libraryId, entry.version, entry.queryDigest, entry.contentDigest, JSON.stringify(entry.resource), entry.retrievedAt, entry.expiresAt));
  }

  async readExternalDocumentation(input: { provider: ExternalDocumentationProvider; libraryId: string; version: string; queryDigest: string }): Promise<ExternalDocumentationCacheEntry | undefined> {
    const row = this.connection().prepare(`SELECT ${DOCS_COLS} FROM external_docs_cache WHERE provider = ? AND library_id = ? AND version = ? AND query_digest = ?`)
      .get(input.provider, input.libraryId, input.version, input.queryDigest);
    return row ? docsRowToEntry(row) : undefined;
  }

  async readExternalDocumentationByContentDigest(input: { provider: ExternalDocumentationProvider; contentDigest: string }): Promise<ExternalDocumentationCacheEntry | undefined> {
    const row = this.connection().prepare(`SELECT ${DOCS_COLS} FROM external_docs_cache WHERE provider = ? AND content_digest = ? ORDER BY retrieved_at DESC, library_id ASC LIMIT 1`)
      .get(input.provider, input.contentDigest);
    return row ? docsRowToEntry(row) : undefined;
  }

  async listExternalDocumentation(provider?: ExternalDocumentationProvider): Promise<ExternalDocumentationCacheEntry[]> {
    const rows = provider
      ? this.connection().prepare(`SELECT ${DOCS_COLS} FROM external_docs_cache WHERE provider = ? ORDER BY retrieved_at DESC, library_id ASC`).all(provider)
      : this.connection().prepare(`SELECT ${DOCS_COLS} FROM external_docs_cache ORDER BY retrieved_at DESC, provider ASC, library_id ASC`).all();
    return rows.map(docsRowToEntry);
  }

  async purgeExternalDocumentation(input: { provider?: ExternalDocumentationProvider; libraryId?: string; all?: boolean }): Promise<number> {
    const clause = input.all ? "" : input.provider && input.libraryId ? " WHERE provider = ? AND library_id = ?" : input.provider ? " WHERE provider = ?" : undefined;
    if (clause === undefined) return 0;
    const params = input.all ? [] : input.libraryId ? [input.provider, input.libraryId] : [input.provider];
    return this.writeTx((db) => {
      const count = Number(db.prepare(`SELECT COUNT(*) AS count FROM external_docs_cache${clause}`).get(...params)?.count ?? 0);
      db.prepare(`DELETE FROM external_docs_cache${clause}`).run(...params);
      return count;
    });
  }

  close(): void {
    try { this.db?.close(); } finally {
      this.db = undefined;
      // The lock is released after the connection closed, so a clean close leaves no sidecar.
      this.writerOwnership?.release();
      this.writerOwnership = undefined;
    }
  }
}

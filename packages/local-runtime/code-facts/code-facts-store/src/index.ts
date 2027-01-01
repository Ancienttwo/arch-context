import {
  FailureError,
  type CodeFactsDeclarationKindV1,
  type CodeFactsLanguageV1,
  type CodeFactsOccurrenceKindV1,
  type ExtractedBlobFactsV1,
  type ExtractedDeclarationFactV1,
  type ExtractedImportFactV1,
  type ExtractedOccurrenceFactV1,
  type GitOidMappingV1
} from "@archcontext/contracts";
import { lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { acquireOsLock, assertStoreFileAdmissible, ensurePrivateDir, storeWriterLockPath } from "../../../storage/local-store-sqlite/src/os-lock";
import { SELECT_USER_SCHEMA_OBJECTS } from "../../../storage/local-store-sqlite/src/schema-objects";
import { runtimeStatePaths } from "../../../storage/runtime-state-paths/src/index";

const runtimeRequire = createRequire(import.meta.url);

export const ARCHCONTEXT_CODE_FACTS_STORE_PATH_ENV = "ARCHCONTEXT_CODE_FACTS_STORE_PATH";
export const ARCHCONTEXT_CODE_FACTS_APPLICATION_ID = 0x41434346; // "ACCF"
export const CODE_FACTS_STORE_SCHEMA_VERSION = 100;
export const DEFAULT_BLOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;

/** A code-facts writer waits this long for the writer before it, as the earlier retry loop did. */
const LOCK_WAIT_MS = 1_000;
const SQL_IN_CHUNK_SIZE = 150;
const SQLITE_HEADER_BYTES = 100;

const EXPECTED_TABLE_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  engine_meta: ["key|TEXT|1|1|0", "value|TEXT|1|0|0"],
  git_oid_map: [
    "git_oid|TEXT|1|1|0",
    "blob_sha256|TEXT|1|0|0",
    "byte_length|INTEGER|1|0|0",
    "utf8_valid|INTEGER|1|0|0"
  ],
  blob_facts: [
    "blob_sha256|TEXT|1|1|0",
    "language|TEXT|1|2|0",
    "extractor_version|INTEGER|1|3|0",
    "byte_length|INTEGER|1|0|0",
    "line_count|INTEGER|1|0|0",
    "oversize|INTEGER|1|0|0",
    "parse_errors|INTEGER|1|0|0",
    "last_seen_at|INTEGER|1|0|0"
  ],
  blob_declarations: [
    "blob_sha256|TEXT|1|1|0",
    "language|TEXT|1|2|0",
    "extractor_version|INTEGER|1|3|0",
    "decl_ord|INTEGER|1|4|0",
    "parent_decl_ord|INTEGER|0|0|0",
    "name|TEXT|1|0|0",
    "qualified_name|TEXT|1|0|0",
    "kind|TEXT|1|0|0",
    "start_line|INTEGER|1|0|0",
    "end_line|INTEGER|1|0|0",
    "start_col|INTEGER|1|0|0",
    "end_col|INTEGER|1|0|0",
    "is_exported|INTEGER|1|0|0"
  ],
  blob_imports: [
    "blob_sha256|TEXT|1|1|0",
    "language|TEXT|1|2|0",
    "extractor_version|INTEGER|1|3|0",
    "imp_ord|INTEGER|1|4|0",
    "specifier|TEXT|1|0|0",
    "imported_name|TEXT|0|0|0",
    "local_name|TEXT|0|0|0",
    "is_reexport|INTEGER|1|0|0",
    "is_namespace|INTEGER|1|0|0",
    "is_type_only|INTEGER|1|0|0",
    "line|INTEGER|1|0|0"
  ],
  blob_occurrences: [
    "blob_sha256|TEXT|1|1|0",
    "language|TEXT|1|2|0",
    "extractor_version|INTEGER|1|3|0",
    "occ_ord|INTEGER|1|4|0",
    "enclosing_decl_ord|INTEGER|0|0|0",
    "callee_name|TEXT|1|0|0",
    "receiver_name|TEXT|0|0|0",
    "kind|TEXT|1|0|0",
    "line|INTEGER|1|0|0",
    "col|INTEGER|1|0|0"
  ]
});

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS engine_meta (
  key TEXT NOT NULL PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS git_oid_map (
  git_oid TEXT NOT NULL PRIMARY KEY,
  blob_sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  utf8_valid INTEGER NOT NULL CHECK (utf8_valid IN (0, 1))
) STRICT;

CREATE INDEX IF NOT EXISTS idx_git_oid_map_blob ON git_oid_map(blob_sha256);

CREATE TABLE IF NOT EXISTS blob_facts (
  blob_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  byte_length INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  oversize INTEGER NOT NULL CHECK (oversize IN (0, 1)),
  parse_errors INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (blob_sha256, language, extractor_version)
) STRICT;

CREATE TABLE IF NOT EXISTS blob_declarations (
  blob_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  decl_ord INTEGER NOT NULL,
  parent_decl_ord INTEGER,
  name TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  start_col INTEGER NOT NULL,
  end_col INTEGER NOT NULL,
  is_exported INTEGER NOT NULL CHECK (is_exported IN (0, 1)),
  PRIMARY KEY (blob_sha256, language, extractor_version, decl_ord),
  FOREIGN KEY (blob_sha256, language, extractor_version)
    REFERENCES blob_facts(blob_sha256, language, extractor_version) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS idx_blob_decl_name
  ON blob_declarations(name, language, extractor_version);

CREATE TABLE IF NOT EXISTS blob_imports (
  blob_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  imp_ord INTEGER NOT NULL,
  specifier TEXT NOT NULL,
  imported_name TEXT,
  local_name TEXT,
  is_reexport INTEGER NOT NULL CHECK (is_reexport IN (0, 1)),
  is_namespace INTEGER NOT NULL CHECK (is_namespace IN (0, 1)),
  is_type_only INTEGER NOT NULL CHECK (is_type_only IN (0, 1)),
  line INTEGER NOT NULL,
  PRIMARY KEY (blob_sha256, language, extractor_version, imp_ord),
  FOREIGN KEY (blob_sha256, language, extractor_version)
    REFERENCES blob_facts(blob_sha256, language, extractor_version) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS blob_occurrences (
  blob_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  extractor_version INTEGER NOT NULL,
  occ_ord INTEGER NOT NULL,
  enclosing_decl_ord INTEGER,
  callee_name TEXT NOT NULL,
  receiver_name TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('calls', 'references')),
  line INTEGER NOT NULL,
  col INTEGER NOT NULL,
  PRIMARY KEY (blob_sha256, language, extractor_version, occ_ord),
  FOREIGN KEY (blob_sha256, language, extractor_version)
    REFERENCES blob_facts(blob_sha256, language, extractor_version) ON DELETE CASCADE
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS blob_decl_fts USING fts5(
  blob_sha256 UNINDEXED,
  language UNINDEXED,
  extractor_version UNINDEXED,
  decl_ord UNINDEXED,
  name_tokens,
  qualified_tokens,
  tokenize = 'unicode61'
);
`;

export interface BlobFactKeyV1 {
  blobSha256: string;
  language: CodeFactsLanguageV1;
  extractorVersion: number;
}

export interface TreeBlobEntryV1 {
  path: string;
  blobSha256: string;
  language: CodeFactsLanguageV1;
}

export interface PathBoundDeclarationFactV1 extends ExtractedDeclarationFactV1 {
  path: string;
  blobSha256: string;
  language: CodeFactsLanguageV1;
}

export interface PathBoundImportFactV1 extends ExtractedImportFactV1 {
  path: string;
  blobSha256: string;
  language: CodeFactsLanguageV1;
}

export interface PathBoundOccurrenceFactV1 extends ExtractedOccurrenceFactV1 {
  path: string;
  blobSha256: string;
  language: CodeFactsLanguageV1;
}

export interface DeclarationSearchHitV1 extends ExtractedDeclarationFactV1 {
  blobSha256: string;
  language: CodeFactsLanguageV1;
  score: number;
}

export interface CodeFactsWriterLock {
  release(): void;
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

/**
 * Resolves the repository-scoped `code-facts.sqlite` path under the ADR-0037 OS user-data
 * directory (`repositories/<storageRepositoryId>/code-facts.sqlite`), shared across the primary
 * checkout and every linked Git worktree with zero files inside any worktree.
 */
export function defaultCodeFactsStorePath(
  root = process.cwd(),
  env: Record<string, string | undefined> = process.env
): string {
  const override = env[ARCHCONTEXT_CODE_FACTS_STORE_PATH_ENV];
  if (override && override.trim() !== "") return resolve(override);
  return join(runtimeStatePaths(root, env).repositoryStateDir, "code-facts.sqlite");
}

/** The OS lock database of the code-facts writer. It is never deleted, so every writer locks the same file. */
export function codeFactsWriterLockPath(databasePath: string): string {
  return storeWriterLockPath(databasePath);
}

/**
 * After this process closed its connections to the store: a read-only connection cannot remove the
 * `-wal`/`-shm` it created, so a short read-write connection under the writer lock lets SQLite
 * checkpoint and remove them on its close. A writer that holds the lock keeps its files; another
 * process that still has the store open keeps them too.
 */
export function settleCodeFactsSidecars(databasePath: string): void {
  const resolved = resolve(databasePath);
  if (!inspectDatabaseFile(resolved).exists) return;
  // A -journal is a hot journal that SQLite would roll back on open; the stop reports it instead.
  if (inspectDatabaseFile(`${resolved}-journal`).exists) return;
  if (![`${resolved}-wal`, `${resolved}-shm`].some((path) => inspectDatabaseFile(path).exists)) return;
  assertStoreFileAdmissible(resolved);
  const lock = acquireOsLock(codeFactsWriterLockPath(resolved), { waitMs: 0 });
  if (!lock) return;
  try {
    const db = openRawSqlite(resolved, false);
    try {
      db.exec("PRAGMA busy_timeout = 0; SELECT count(*) FROM sqlite_master;");
    } finally {
      db.close();
    }
  } finally {
    lock.release();
  }
}

/** Takes the exclusive OS writer lock, or fails with `runtime-writer-owned` while another writer keeps it. */
export function acquireCodeFactsWriterLock(databasePath: string): CodeFactsWriterLock {
  assertStoreFileAdmissible(databasePath);
  const lock = acquireOsLock(codeFactsWriterLockPath(databasePath), { waitMs: LOCK_WAIT_MS });
  if (!lock) throw new FailureError("AC_PRECONDITION_FAILED", "runtime-writer-owned");
  return lock;
}

/**
 * The store file's type and size, from lstat only. This process may hold SQLite connections to the
 * store, and closing any plain descriptor of it would drop their POSIX locks, so the content is
 * judged only through SQLite (`classifyDatabase`).
 */
function inspectDatabaseFile(databasePath: string): { exists: boolean; size: number } {
  if (databasePath === ":memory:") return { exists: false, size: 0 };
  let stat;
  try {
    stat = lstatSync(databasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, size: 0 };
    throw error;
  }
  if (!stat.isFile() || (stat.size > 0 && stat.size < SQLITE_HEADER_BYTES)) {
    throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
  }
  return { exists: true, size: stat.size };
}

function openRawSqlite(databasePath: string, readOnly: boolean): SqliteDatabase {
  if (!readOnly && databasePath !== ":memory:") ensurePrivateDir(dirname(databasePath));
  if (process.versions.bun) {
    const bunSqlite = runtimeRequire("bun:sqlite");
    const db = readOnly
      ? new bunSqlite.Database(databasePath, { readonly: true })
      : new bunSqlite.Database(databasePath);
    // Bun on macOS links the system SQLite, which keeps -wal and -shm after the last close.
    if (!readOnly && databasePath !== ":memory:") db.fileControl(bunSqlite.constants.SQLITE_FCNTL_PERSIST_WAL, 0);
    return {
      exec: (sql: string) => db.exec(sql),
      prepare: (sql: string) => db.query(sql),
      close: () => {
        db.clearQueryCache();
        db.close();
      }
    };
  }
  if (process.versions.node) {
    const nodeSqlite = runtimeRequire("node:sqlite");
    const db = new nodeSqlite.DatabaseSync(databasePath, readOnly ? { readOnly: true } : {});
    return {
      exec: (sql: string) => db.exec(sql),
      prepare: (sql: string) => db.prepare(sql),
      close: () => db.close()
    };
  }
  throw new Error("Unsupported SQLite runtime: archctx requires Bun or Node.");
}

function classifyDatabase(db: SqliteDatabase): "empty" | "proven" | "unproven" {
  try {
    const appId = Number(db.prepare("PRAGMA application_id").get()?.application_id ?? 0);
    const userVersion = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const objects = db
      .prepare(
        `${SELECT_USER_SCHEMA_OBJECTS} AND type IN ('table', 'view', 'trigger') AND name NOT IN (SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow')`
      )
      .all();

    if (objects.length === 0) {
      return appId === 0 && userVersion === 0 ? "empty" : "unproven";
    }
    if (appId !== ARCHCONTEXT_CODE_FACTS_APPLICATION_ID || userVersion !== CODE_FACTS_STORE_SCHEMA_VERSION) {
      return "unproven";
    }

    const expectedRegular = Object.keys(EXPECTED_TABLE_COLUMNS);
    const seenRegular = new Set<string>();
    let sawFts = false;
    for (const obj of objects) {
      const type = String(obj.type);
      const name = String(obj.name);
      if (type !== "table") return "unproven";
      if (name === "blob_decl_fts") {
        if (sawFts || !/^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(String(obj.sql ?? ""))) return "unproven";
        sawFts = true;
        continue;
      }
      const expectedCols = EXPECTED_TABLE_COLUMNS[name];
      if (!expectedCols || seenRegular.has(name)) return "unproven";
      const cols = db.prepare(`PRAGMA table_xinfo("${name}")`).all();
      if (cols.length !== expectedCols.length) return "unproven";
      for (let i = 0; i < expectedCols.length; i += 1) {
        const col = cols[i]!;
        const sig = `${String(col.name)}|${String(col.type)}|${Number(col.notnull)}|${Number(col.pk)}|${Number(col.hidden)}`;
        if (sig !== expectedCols[i]) return "unproven";
      }
      seenRegular.add(name);
    }
    return seenRegular.size === expectedRegular.length && sawFts ? "proven" : "unproven";
  } catch {
    return "unproven";
  }
}

function identifierSegments(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

function splitCamelAndSeparators(value: string): string[] {
  const split = value
    .replace(/([\p{Ll}\p{N}]\p{M}*)(?=[\p{Lu}\p{Lt}])/gu, "$1 ")
    .replace(/([\p{Lu}\p{Lt}]\p{M}*)(?=[\p{Lu}\p{Lt}]\p{M}*\p{Ll})/gu, "$1 ");
  return identifierSegments(split);
}

export function tokenizeIdentifierForFts(value: string): string {
  return [...new Set([...identifierSegments(value), ...splitCamelAndSeparators(value)])].join(" ");
}

function queryTerms(query: string): string[] {
  return [...new Set(splitCamelAndSeparators(query))].slice(0, 12);
}

/** Equates what unicode61 equates: accents, and case variants such as σ and ς that only share a capital. */
function foldLikeFts(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
}

/**
 * FTS5 unicode61 ends a token at a combining mark outside the accent block, so it also matches names
 * that differ in those marks. Check each match against the mark-preserving tokens.
 */
function matchesQueryTerms(qualifiedName: string, foldedTerms: readonly string[]): boolean {
  const tokens = foldLikeFts(tokenizeIdentifierForFts(qualifiedName)).split(" ");
  return foldedTerms.every((term) => tokens.some((token) => token.startsWith(term)));
}

function chunkArray<T>(items: readonly T[], size = SQL_IN_CHUNK_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function parseAllowedBlobPairs(allowedBlobs: ReadonlySet<string>): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const entry of allowedBlobs) {
    const sep = entry.indexOf("|");
    if (sep <= 0 || sep === entry.length - 1) continue;
    pairs.push([entry.slice(0, sep), entry.slice(sep + 1)]);
  }
  return pairs;
}

/**
 * Content-addressed SQLite store for ADR-0059 code facts (`code-facts.sqlite`).
 * Supports writer initialization/batch upserts under advisory writer locks and zero-copy
 * concurrent read-only handles in both Node (`>=22.22`) and Bun (`1.4.x`).
 */
export class CodeFactsBlobStore {
  #closed = false;
  #db: SqliteDatabase;
  readonly #readOnly: boolean;
  readonly databasePath: string;

  private constructor(databasePath: string, db: SqliteDatabase, readOnly: boolean) {
    this.databasePath = databasePath;
    this.#db = db;
    this.#readOnly = readOnly;
  }

  /** Opens or initializes a proven writable `CodeFactsBlobStore` under the writer lock. */
  static openWritable(databasePath: string): CodeFactsBlobStore {
    const resolved = databasePath === ":memory:" ? ":memory:" : resolve(databasePath);
    inspectDatabaseFile(resolved);
    const lock = resolved === ":memory:" ? undefined : acquireCodeFactsWriterLock(resolved);
    let db: SqliteDatabase | undefined;
    try {
      const fileState = inspectDatabaseFile(resolved);
      const existedNonEmpty = fileState.exists && fileState.size > 0;
      db = openRawSqlite(resolved, false);
      db.exec("PRAGMA busy_timeout = 5000;");
      const state = classifyDatabase(db);
      if (state === "unproven") {
        db.close();
        db = undefined;
        throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
      }
      if (resolved !== ":memory:") {
        db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      }
      db.exec("PRAGMA foreign_keys = ON;");
      if (state === "empty" && !existedNonEmpty) {
        db.exec("BEGIN IMMEDIATE;");
        try {
          db.exec(SCHEMA_DDL);
          db.exec(`PRAGMA application_id = ${ARCHCONTEXT_CODE_FACTS_APPLICATION_ID};`);
          db.exec(`PRAGMA user_version = ${CODE_FACTS_STORE_SCHEMA_VERSION};`);
          db.prepare("INSERT OR REPLACE INTO engine_meta (key, value) VALUES (?, ?)").run(
            "schema_version",
            String(CODE_FACTS_STORE_SCHEMA_VERSION)
          );
          db.exec("COMMIT;");
        } catch (error) {
          try { db.exec("ROLLBACK;"); } catch { /* Ignore rollback error. */ }
          throw error;
        }
      } else if (state !== "proven") {
        db.close();
        db = undefined;
        throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
      }
      const store = new CodeFactsBlobStore(resolved, db, false);
      db = undefined;
      return store;
    } finally {
      db?.close();
      lock?.release();
    }
  }

  /**
   * Opens an existing `code-facts.sqlite` in-process and strictly read-only without copying files.
   * Returns `undefined` when the database file does not exist yet; throws `FailureError` when the
   * file is a symlink or fails provenance verification.
   */
  static openReadOnly(databasePath: string): CodeFactsBlobStore | undefined {
    const resolved = resolve(databasePath);
    assertStoreFileAdmissible(resolved);
    const fileState = inspectDatabaseFile(resolved);
    if (!fileState.exists) return undefined;
    if (fileState.size === 0) {
      throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
    }
    let db: SqliteDatabase | undefined;
    try {
      db = openRawSqlite(resolved, true);
      db.exec("PRAGMA foreign_keys = ON;");
      const state = classifyDatabase(db);
      if (state !== "proven") {
        db.close();
        db = undefined;
        throw new FailureError("AC_PRECONDITION_FAILED", "local-store-unproven-file");
      }
      const store = new CodeFactsBlobStore(resolved, db, true);
      db = undefined;
      return store;
    } catch (error) {
      db?.close();
      if (error instanceof FailureError) throw error;
      throw new FailureError("AC_CODE_FACTS_UNAVAILABLE", "index-open-failed");
    }
  }

  get isReadOnly(): boolean {
    return this.#readOnly;
  }

  readEngineMeta(key: string): string | undefined {
    const db = this.assertOpen();
    const row = db.prepare("SELECT value FROM engine_meta WHERE key = ?").get(key);
    return typeof row?.value === "string" ? row.value : undefined;
  }

  writeEngineMeta(key: string, value: string): void {
    this.withWriteTransaction((db) => {
      db.prepare("INSERT OR REPLACE INTO engine_meta (key, value) VALUES (?, ?)").run(key, value);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  /**
   * Closes the `node:sqlite` handle while holding the OS writer lock so an in-process native
   * `rusqlite` writer never shares an open WAL file descriptor across two libsqlite3 instances.
   */
  withSuspendedConnection<T>(fn: () => T): T {
    this.assertOpen();
    if (this.#readOnly) throw new Error("CodeFactsBlobStore is opened read-only");
    if (this.databasePath === ":memory:") throw new Error("Cannot suspend an in-memory CodeFactsBlobStore");
    const lock = acquireCodeFactsWriterLock(this.databasePath);
    try {
      this.#db.close();
      try {
        return fn();
      } finally {
        this.#db = openRawSqlite(this.databasePath, false);
        this.#db.exec("PRAGMA foreign_keys = ON;");
      }
    } finally {
      lock.release();
    }
  }

  private assertOpen(): SqliteDatabase {
    if (this.#closed) throw new Error("CodeFactsBlobStore is closed");
    return this.#db;
  }

  private withWriteTransaction<T>(fn: (db: SqliteDatabase) => T): T {
    const db = this.assertOpen();
    if (this.#readOnly) throw new Error("CodeFactsBlobStore is opened read-only");
    const lock = this.databasePath === ":memory:" ? undefined : acquireCodeFactsWriterLock(this.databasePath);
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        const result = fn(db);
        db.exec("COMMIT;");
        return result;
      } catch (error) {
        try { db.exec("ROLLBACK;"); } catch { /* Ignore rollback error. */ }
        throw error;
      }
    } finally {
      lock?.release();
    }
  }

  lookupGitOids(gitOids: readonly string[]): Map<string, GitOidMappingV1> {
    const db = this.assertOpen();
    const unique = [...new Set(gitOids)];
    const out = new Map<string, GitOidMappingV1>();
    for (const chunk of chunkArray(unique)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(`SELECT git_oid, blob_sha256, byte_length, utf8_valid FROM git_oid_map WHERE git_oid IN (${placeholders})`)
        .all(...chunk);
      for (const row of rows) {
        const entry: GitOidMappingV1 = {
          gitOid: String(row.git_oid),
          blobSha256: String(row.blob_sha256),
          byteLength: Number(row.byte_length),
          utf8Valid: Number(row.utf8_valid) === 1
        };
        out.set(entry.gitOid, entry);
      }
    }
    return out;
  }

  putGitOidMappings(entries: readonly GitOidMappingV1[]): number {
    if (entries.length === 0) return 0;
    return this.withWriteTransaction((db) => {
      const stmt = db.prepare(
        "INSERT OR REPLACE INTO git_oid_map (git_oid, blob_sha256, byte_length, utf8_valid) VALUES (?, ?, ?, ?)"
      );
      for (const entry of entries) {
        stmt.run(entry.gitOid, entry.blobSha256, entry.byteLength, entry.utf8Valid ? 1 : 0);
      }
      return entries.length;
    });
  }

  missingBlobKeys(keys: readonly BlobFactKeyV1[]): BlobFactKeyV1[] {
    const db = this.assertOpen();
    if (keys.length === 0) return [];
    const deduped = new Map<string, BlobFactKeyV1>();
    for (const key of keys) {
      deduped.set(`${key.blobSha256}|${key.language}|${key.extractorVersion}`, key);
    }
    const check = db.prepare(
      "SELECT 1 AS present FROM blob_facts WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?"
    );
    const missing: BlobFactKeyV1[] = [];
    for (const key of deduped.values()) {
      if (!check.get(key.blobSha256, key.language, key.extractorVersion)) {
        missing.push(key);
      }
    }
    return missing;
  }

  touchBlobs(keys: readonly BlobFactKeyV1[], nowMs = Date.now()): number {
    if (keys.length === 0) return 0;
    return this.withWriteTransaction((db) => {
      const stmt = db.prepare(
        "UPDATE blob_facts SET last_seen_at = ? WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?"
      );
      let updated = 0;
      for (const key of keys) {
        stmt.run(nowMs, key.blobSha256, key.language, key.extractorVersion);
        updated += 1;
      }
      return updated;
    });
  }

  upsertBlobFactsBatch(
    batch: readonly ExtractedBlobFactsV1[],
    nowMs = Date.now()
  ): { inserted: number; touched: number } {
    if (batch.length === 0) return { inserted: 0, touched: 0 };
    return this.withWriteTransaction((db) => {
      const existsStmt = db.prepare(
        "SELECT 1 AS present FROM blob_facts WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?"
      );
      const touchStmt = db.prepare(
        "UPDATE blob_facts SET last_seen_at = ? WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?"
      );
      const insertBlobStmt = db.prepare(
        `INSERT INTO blob_facts (
          blob_sha256, language, extractor_version, byte_length, line_count, oversize, parse_errors, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const insertDeclStmt = db.prepare(
        `INSERT INTO blob_declarations (
          blob_sha256, language, extractor_version, decl_ord, parent_decl_ord,
          name, qualified_name, kind, start_line, end_line, start_col, end_col, is_exported
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const insertFtsStmt = db.prepare(
        `INSERT INTO blob_decl_fts (
          blob_sha256, language, extractor_version, decl_ord, name_tokens, qualified_tokens
        ) VALUES (?, ?, ?, ?, ?, ?)`
      );
      const insertImpStmt = db.prepare(
        `INSERT INTO blob_imports (
          blob_sha256, language, extractor_version, imp_ord, specifier,
          imported_name, local_name, is_reexport, is_namespace, is_type_only, line
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const insertOccStmt = db.prepare(
        `INSERT INTO blob_occurrences (
          blob_sha256, language, extractor_version, occ_ord, enclosing_decl_ord,
          callee_name, receiver_name, kind, line, col
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      let inserted = 0;
      let touched = 0;
      const seenInBatch = new Set<string>();
      for (const item of batch) {
        const compositeKey = `${item.blobSha256}|${item.language}|${item.extractorVersion}`;
        if (seenInBatch.has(compositeKey)) continue;
        seenInBatch.add(compositeKey);

        if (existsStmt.get(item.blobSha256, item.language, item.extractorVersion)) {
          touchStmt.run(nowMs, item.blobSha256, item.language, item.extractorVersion);
          touched += 1;
          continue;
        }

        insertBlobStmt.run(
          item.blobSha256,
          item.language,
          item.extractorVersion,
          item.byteLength,
          item.lineCount,
          item.oversize ? 1 : 0,
          item.parseErrors,
          nowMs
        );
        for (const decl of item.declarations) {
          insertDeclStmt.run(
            item.blobSha256,
            item.language,
            item.extractorVersion,
            decl.declOrd,
            decl.parentDeclOrd,
            decl.name,
            decl.qualifiedName,
            decl.kind,
            decl.startLine,
            decl.endLine,
            decl.startCol,
            decl.endCol,
            decl.isExported ? 1 : 0
          );
          insertFtsStmt.run(
            item.blobSha256,
            item.language,
            String(item.extractorVersion),
            String(decl.declOrd),
            tokenizeIdentifierForFts(decl.name),
            tokenizeIdentifierForFts(decl.qualifiedName)
          );
        }
        for (const imp of item.imports) {
          insertImpStmt.run(
            item.blobSha256,
            item.language,
            item.extractorVersion,
            imp.impOrd,
            imp.specifier,
            imp.importedName,
            imp.localName,
            imp.isReexport ? 1 : 0,
            imp.isNamespace ? 1 : 0,
            imp.isTypeOnly ? 1 : 0,
            imp.line
          );
        }
        for (const occ of item.occurrences) {
          insertOccStmt.run(
            item.blobSha256,
            item.language,
            item.extractorVersion,
            occ.occOrd,
            occ.enclosingDeclOrd,
            occ.calleeName,
            occ.receiverName,
            occ.kind,
            occ.line,
            occ.col
          );
        }
        inserted += 1;
      }
      return { inserted, touched };
    });
  }

  readBlobFacts(key: BlobFactKeyV1): ExtractedBlobFactsV1 | undefined {
    const db = this.assertOpen();
    const header = db
      .prepare(
        `SELECT byte_length, line_count, oversize, parse_errors
         FROM blob_facts
         WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?`
      )
      .get(key.blobSha256, key.language, key.extractorVersion);
    if (!header) return undefined;

    const declRows = db
      .prepare(
        `SELECT decl_ord, parent_decl_ord, name, qualified_name, kind,
                start_line, end_line, start_col, end_col, is_exported
         FROM blob_declarations
         WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?
         ORDER BY decl_ord ASC`
      )
      .all(key.blobSha256, key.language, key.extractorVersion);

    const impRows = db
      .prepare(
        `SELECT imp_ord, specifier, imported_name, local_name,
                is_reexport, is_namespace, is_type_only, line
         FROM blob_imports
         WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?
         ORDER BY imp_ord ASC`
      )
      .all(key.blobSha256, key.language, key.extractorVersion);

    const occRows = db
      .prepare(
        `SELECT occ_ord, enclosing_decl_ord, callee_name, receiver_name, kind, line, col
         FROM blob_occurrences
         WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?
         ORDER BY occ_ord ASC`
      )
      .all(key.blobSha256, key.language, key.extractorVersion);

    return {
      blobSha256: key.blobSha256,
      language: key.language,
      extractorVersion: key.extractorVersion,
      byteLength: Number(header.byte_length),
      lineCount: Number(header.line_count),
      oversize: Number(header.oversize) === 1,
      parseErrors: Number(header.parse_errors),
      declarations: declRows.map(mapDeclarationRow),
      imports: impRows.map(mapImportRow),
      occurrences: occRows.map(mapOccurrenceRow)
    };
  }

  /** Selective read skipping declarations and occurrences for import-only queries. */
  readBlobImportsOnly(key: BlobFactKeyV1): {
    readonly blobSha256: string;
    readonly language: CodeFactsLanguageV1;
    readonly oversize: boolean;
    readonly imports: ExtractedImportFactV1[];
  } | undefined {
    const db = this.assertOpen();
    const header = db
      .prepare(
        `SELECT oversize
         FROM blob_facts
         WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?`
      )
      .get(key.blobSha256, key.language, key.extractorVersion);
    if (!header) return undefined;
    const impRows = db
      .prepare(
        `SELECT imp_ord, specifier, imported_name, local_name,
                is_reexport, is_namespace, is_type_only, line
         FROM blob_imports
         WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?
         ORDER BY imp_ord ASC`
      )
      .all(key.blobSha256, key.language, key.extractorVersion);
    return {
      blobSha256: key.blobSha256,
      language: key.language,
      oversize: Number(header.oversize) === 1,
      imports: impRows.map(mapImportRow)
    };
  }

  /** Selective read skipping imports and occurrences for declaration-only queries. */
  readBlobDeclarationsOnly(key: BlobFactKeyV1): {
    readonly blobSha256: string;
    readonly language: CodeFactsLanguageV1;
    readonly oversize: boolean;
    readonly declarations: ExtractedDeclarationFactV1[];
  } | undefined {
    const db = this.assertOpen();
    const header = db
      .prepare(
        `SELECT oversize
         FROM blob_facts
         WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?`
      )
      .get(key.blobSha256, key.language, key.extractorVersion);
    if (!header) return undefined;
    const declRows = db
      .prepare(
        `SELECT decl_ord, parent_decl_ord, name, qualified_name, kind,
                start_line, end_line, start_col, end_col, is_exported
         FROM blob_declarations
         WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?
         ORDER BY decl_ord ASC`
      )
      .all(key.blobSha256, key.language, key.extractorVersion);
    return {
      blobSha256: key.blobSha256,
      language: key.language,
      oversize: Number(header.oversize) === 1,
      declarations: declRows.map(mapDeclarationRow)
    };
  }

  readTreeDeclarations(
    entries: readonly TreeBlobEntryV1[],
    extractorVersion: number
  ): PathBoundDeclarationFactV1[] {
    const db = this.assertOpen();
    if (entries.length === 0) return [];
    const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const uniqueHashes = [...new Set(sorted.map((entry) => entry.blobSha256))];
    const byBlobLang = new Map<string, ExtractedDeclarationFactV1[]>();

    for (const chunk of chunkArray(uniqueHashes)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT blob_sha256, language, decl_ord, parent_decl_ord, name, qualified_name, kind,
                  start_line, end_line, start_col, end_col, is_exported
           FROM blob_declarations
           WHERE extractor_version = ? AND blob_sha256 IN (${placeholders})
           ORDER BY blob_sha256 ASC, language ASC, decl_ord ASC`
        )
        .all(extractorVersion, ...chunk);
      for (const row of rows) {
        const k = `${String(row.blob_sha256)}|${String(row.language)}`;
        let list = byBlobLang.get(k);
        if (!list) {
          list = [];
          byBlobLang.set(k, list);
        }
        list.push(mapDeclarationRow(row));
      }
    }

    const out: PathBoundDeclarationFactV1[] = [];
    for (const entry of sorted) {
      const list = byBlobLang.get(`${entry.blobSha256}|${entry.language}`) ?? [];
      for (const decl of list) {
        out.push({
          ...decl,
          path: entry.path,
          blobSha256: entry.blobSha256,
          language: entry.language
        });
      }
    }
    return out;
  }

  readTreeImports(
    entries: readonly TreeBlobEntryV1[],
    extractorVersion: number
  ): PathBoundImportFactV1[] {
    const db = this.assertOpen();
    if (entries.length === 0) return [];
    const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const uniqueHashes = [...new Set(sorted.map((entry) => entry.blobSha256))];
    const byBlobLang = new Map<string, ExtractedImportFactV1[]>();

    for (const chunk of chunkArray(uniqueHashes)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT blob_sha256, language, imp_ord, specifier, imported_name, local_name,
                  is_reexport, is_namespace, is_type_only, line
           FROM blob_imports
           WHERE extractor_version = ? AND blob_sha256 IN (${placeholders})
           ORDER BY blob_sha256 ASC, language ASC, imp_ord ASC`
        )
        .all(extractorVersion, ...chunk);
      for (const row of rows) {
        const k = `${String(row.blob_sha256)}|${String(row.language)}`;
        let list = byBlobLang.get(k);
        if (!list) {
          list = [];
          byBlobLang.set(k, list);
        }
        list.push(mapImportRow(row));
      }
    }

    const out: PathBoundImportFactV1[] = [];
    for (const entry of sorted) {
      const list = byBlobLang.get(`${entry.blobSha256}|${entry.language}`) ?? [];
      for (const imp of list) {
        out.push({
          ...imp,
          path: entry.path,
          blobSha256: entry.blobSha256,
          language: entry.language
        });
      }
    }
    return out;
  }

  readTreeOccurrences(
    entries: readonly TreeBlobEntryV1[],
    extractorVersion: number
  ): PathBoundOccurrenceFactV1[] {
    const db = this.assertOpen();
    if (entries.length === 0) return [];
    const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const uniqueHashes = [...new Set(sorted.map((entry) => entry.blobSha256))];
    const byBlobLang = new Map<string, ExtractedOccurrenceFactV1[]>();

    for (const chunk of chunkArray(uniqueHashes)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT blob_sha256, language, occ_ord, enclosing_decl_ord, callee_name, receiver_name, kind, line, col
           FROM blob_occurrences
           WHERE extractor_version = ? AND blob_sha256 IN (${placeholders})
           ORDER BY blob_sha256 ASC, language ASC, occ_ord ASC`
        )
        .all(extractorVersion, ...chunk);
      for (const row of rows) {
        const k = `${String(row.blob_sha256)}|${String(row.language)}`;
        let list = byBlobLang.get(k);
        if (!list) {
          list = [];
          byBlobLang.set(k, list);
        }
        list.push(mapOccurrenceRow(row));
      }
    }

    const out: PathBoundOccurrenceFactV1[] = [];
    for (const entry of sorted) {
      const list = byBlobLang.get(`${entry.blobSha256}|${entry.language}`) ?? [];
      for (const occ of list) {
        out.push({
          ...occ,
          path: entry.path,
          blobSha256: entry.blobSha256,
          language: entry.language
        });
      }
    }
    return out;
  }

  searchDeclarations(
    query: string,
    options: {
      extractorVersion: number;
      allowedBlobs?: ReadonlySet<string>;
      kinds?: readonly CodeFactsDeclarationKindV1[];
      limit?: number;
    }
  ): DeclarationSearchHitV1[] {
    const db = this.assertOpen();
    const terms = queryTerms(query);
    if (terms.length === 0) return [];
    const matchExpr = `qualified_tokens : (${terms.map((term) => `"${term}"*`).join(" AND ")})`;
    const foldedTerms = terms.map(foldLikeFts);
    const limit = Math.max(1, Math.min(options.limit ?? 25, 500));
    const uniqueKinds = options.kinds && options.kinds.length > 0 ? [...new Set(options.kinds)] : undefined;
    const loweredQuery = query.trim().toLowerCase();

    const kindClause = uniqueKinds
      ? ` AND d.kind IN (${uniqueKinds.map(() => "?").join(",")})`
      : "";
    // No SQL ORDER BY or LIMIT: SQLite lower() folds ASCII only, so it cannot rank Unicode names.
    const baseSelect = `SELECT d.blob_sha256, d.language, d.decl_ord, d.name, d.qualified_name,
                bm25(blob_decl_fts) AS rank_score
         FROM blob_decl_fts
         JOIN blob_declarations d
           ON d.blob_sha256 = blob_decl_fts.blob_sha256
          AND d.language = blob_decl_fts.language
          AND d.extractor_version = CAST(blob_decl_fts.extractor_version AS INTEGER)
          AND d.decl_ord = CAST(blob_decl_fts.decl_ord AS INTEGER)
         WHERE blob_decl_fts MATCH ?
           AND d.extractor_version = ?${kindClause}`;
    const baseParams: unknown[] = [matchExpr, options.extractorVersion, ...(uniqueKinds ?? [])];

    const matches: Array<{ blobSha256: string; language: string; declOrd: number; name: string; qualifiedName: string; score: number }> = [];
    const collect = (rows: Record<string, unknown>[]): void => {
      for (const row of rows) {
        const name = String(row.name);
        const lowerName = name.toLowerCase();
        const exactBonus = lowerName === loweredQuery ? 100 : lowerName.startsWith(loweredQuery) ? 25 : 0;
        matches.push({
          blobSha256: String(row.blob_sha256),
          language: String(row.language),
          declOrd: Number(row.decl_ord),
          name,
          qualifiedName: String(row.qualified_name),
          score: exactBonus + Math.max(0, -Number(row.rank_score ?? 0))
        });
      }
    };
    if (options.allowedBlobs !== undefined) {
      for (const chunk of chunkArray(parseAllowedBlobPairs(options.allowedBlobs))) {
        const valueTuples = chunk.map(() => "(?, ?)").join(",");
        collect(
          db
            .prepare(`${baseSelect} AND (d.blob_sha256, d.language) IN (VALUES ${valueTuples})`)
            .all(...baseParams, ...chunk.flat())
        );
      }
    } else {
      collect(db.prepare(baseSelect).all(...baseParams));
    }

    matches.sort(
      (a, b) =>
        b.score - a.score
        || a.name.localeCompare(b.name)
        || a.blobSha256.localeCompare(b.blobSha256)
        || a.declOrd - b.declOrd
    );

    const selectDeclaration = db.prepare(
      `SELECT decl_ord, parent_decl_ord, name, qualified_name, kind, start_line, end_line, start_col, end_col, is_exported
       FROM blob_declarations
       WHERE blob_sha256 = ? AND language = ? AND extractor_version = ? AND decl_ord = ?`
    );
    const hits: DeclarationSearchHitV1[] = [];
    for (const { blobSha256, language, declOrd, qualifiedName, score } of matches) {
      if (hits.length === limit) break;
      if (!matchesQueryTerms(qualifiedName, foldedTerms)) continue;
      const row = selectDeclaration.get(blobSha256, language, options.extractorVersion, declOrd);
      if (row) hits.push({ ...mapDeclarationRow(row), blobSha256, language: language as CodeFactsLanguageV1, score });
    }
    return hits;
  }

  pruneExpiredBlobs(options: {
    activeExtractorVersion: number;
    maxAgeMs?: number;
    nowMs?: number;
    retainBlobHashes?: ReadonlySet<string>;
  }): { deletedBlobs: number } {
    const nowMs = options.nowMs ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_BLOB_RETENTION_MS;
    const cutoff = nowMs - maxAgeMs;

    return this.withWriteTransaction((db) => {
      const candidates = db
        .prepare(
          `SELECT blob_sha256, language, extractor_version
           FROM blob_facts
           WHERE extractor_version != ? OR last_seen_at <= ?`
        )
        .all(options.activeExtractorVersion, cutoff);

      const deleteBlob = db.prepare(
        "DELETE FROM blob_facts WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?"
      );
      const deleteFts = db.prepare(
        "DELETE FROM blob_decl_fts WHERE blob_sha256 = ? AND language = ? AND extractor_version = ?"
      );

      let deletedBlobs = 0;
      for (const row of candidates) {
        const blobSha256 = String(row.blob_sha256);
        const language = String(row.language);
        const version = Number(row.extractor_version);
        if (version === options.activeExtractorVersion && options.retainBlobHashes?.has(blobSha256)) {
          continue;
        }
        deleteFts.run(blobSha256, language, String(version));
        deleteBlob.run(blobSha256, language, version);
        deletedBlobs += 1;
      }
      return { deletedBlobs };
    });
  }
}

function mapDeclarationRow(row: Record<string, unknown>): ExtractedDeclarationFactV1 {
  return {
    declOrd: Number(row.decl_ord),
    parentDeclOrd: row.parent_decl_ord === null || row.parent_decl_ord === undefined ? null : Number(row.parent_decl_ord),
    name: String(row.name),
    qualifiedName: String(row.qualified_name),
    kind: String(row.kind) as CodeFactsDeclarationKindV1,
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
    startCol: Number(row.start_col),
    endCol: Number(row.end_col),
    isExported: Number(row.is_exported) === 1
  };
}

function mapImportRow(row: Record<string, unknown>): ExtractedImportFactV1 {
  return {
    impOrd: Number(row.imp_ord),
    specifier: String(row.specifier),
    importedName: row.imported_name === null || row.imported_name === undefined ? null : String(row.imported_name),
    localName: row.local_name === null || row.local_name === undefined ? null : String(row.local_name),
    isReexport: Number(row.is_reexport) === 1,
    isNamespace: Number(row.is_namespace) === 1,
    isTypeOnly: Number(row.is_type_only) === 1,
    line: Number(row.line)
  };
}

function mapOccurrenceRow(row: Record<string, unknown>): ExtractedOccurrenceFactV1 {
  return {
    occOrd: Number(row.occ_ord),
    enclosingDeclOrd:
      row.enclosing_decl_ord === null || row.enclosing_decl_ord === undefined
        ? null
        : Number(row.enclosing_decl_ord),
    calleeName: String(row.callee_name),
    receiverName: row.receiver_name === null || row.receiver_name === undefined ? null : String(row.receiver_name),
    kind: String(row.kind) as CodeFactsOccurrenceKindV1,
    line: Number(row.line),
    col: Number(row.col)
  };
}

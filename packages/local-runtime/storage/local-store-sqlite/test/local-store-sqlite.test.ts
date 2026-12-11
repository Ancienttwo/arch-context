import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { digestJson, FailureError, type ArchitectureDebtReportV1 } from "@archcontext/contracts";
import { createLandscape } from "@archcontext/core/architecture-domain";
import { acquireLocalStoreWriterOwnership, localStoreWriterOwnershipPath, SqliteLocalStore, type ArchitectureDebtBaseCacheKey } from "../src/index";
import { createProcessIdentity, OWN_PROBE_RETRY_MS, ownStartIdentity, type ProcessProbeOps } from "../src/process-identity";
import { acquireAdvisoryWriterLock, canonicalStorePath, publishExclusive as publishLockFileExclusive, STORE_WRITER_LOCK_SCHEMA_VERSION, type StoreWriterLockRecord } from "../src/writer-lock";

const tempDirs: string[] = [];
const openStores: SqliteLocalStore[] = [];

afterEach(() => {
  for (const store of openStores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDb(name = "runtime.sqlite"): string {
  const dir = mkdtempSync(join(tmpdir(), "archctx-sqlite-cache-"));
  tempDirs.push(dir);
  return join(dir, name);
}

/** A conforming lock record for `dbPath` whose holder (pid 99999999) does not exist. */
function deadLockRecord(dbPath: string, overrides: Partial<StoreWriterLockRecord> = {}): StoreWriterLockRecord {
  return {
    schemaVersion: STORE_WRITER_LOCK_SCHEMA_VERSION,
    pid: 99999999,
    startIdentity: "ps:Thu Jan  1 00:00:00 1970",
    token: "stale",
    acquiredAt: "2026-12-01T00:00:00.000Z",
    storePath: canonicalStorePath(dbPath),
    storeFiles: null,
    ...overrides
  };
}

/** A conforming lock record for `dbPath` held by this live process. */
function holderRecord(dbPath: string, overrides: Partial<StoreWriterLockRecord> = {}): StoreWriterLockRecord {
  return deadLockRecord(dbPath, { pid: process.pid, startIdentity: ownStartIdentity(), ...overrides });
}

function publishExclusive(path: string, payload: string): void {
  const staged = `${path}.test.tmp`;
  writeFileSync(staged, payload, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    linkSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

function replaceFile(path: string, payload: string): void {
  const staged = `${path}.test-replace.tmp`;
  writeFileSync(staged, payload, { encoding: "utf8", mode: 0o600 });
  renameSync(staged, path);
}

const STORE_MODULE = join(import.meta.dir, "../src/index.ts");

/**
 * Runs a writer in a child process that writes `entries` and then dies by SIGKILL, so its lock,
 * -wal and -shm stay behind exactly as a crashed archctxd leaves them.
 */
function crashWriter(dbPath: string, entries: Record<string, unknown>): void {
  const marker = `${dbPath}.written`;
  const script = `
    const { writeFileSync } = await import("node:fs");
    const { SqliteLocalStore } = await import(${JSON.stringify(STORE_MODULE)});
    const store = new SqliteLocalStore(${JSON.stringify(dbPath)});
    for (const [key, value] of Object.entries(${JSON.stringify(entries)})) await store.writeCacheEntry("ns", key, value);
    writeFileSync(${JSON.stringify(marker)}, "");
    process.kill(process.pid, "SIGKILL");
  `;
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  // Windows has no signals: TerminateProcess ends the child with a non-zero exit code instead.
  if (process.platform === "win32") expect(result.status === null || result.status === 0).toBe(false);
  else expect(result.signal).toBe("SIGKILL");
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
}

function storeFileBytes(dbPath: string): Record<string, Buffer | undefined> {
  const out: Record<string, Buffer | undefined> = {};
  for (const suffix of ["", "-wal", "-shm", "-journal", ".cache.lock"]) {
    const path = `${dbPath}${suffix}`;
    out[suffix || "db"] = existsSync(path) ? readFileSync(path) : undefined;
  }
  return out;
}

async function expectUnprovenRefusal(dbPath: string): Promise<void> {
  const before = storeFileBytes(dbPath);
  const entriesBefore = readdirSync(dirname(dbPath)).sort();
  const store = new SqliteLocalStore(dbPath);
  openStores.push(store);
  await expect(store.readCacheEntry("ns", "any")).rejects.toMatchObject({
    code: "AC_PRECONDITION_FAILED",
    reasonCode: "local-store-unproven-file"
  });
  store.close();
  expect(storeFileBytes(dbPath)).toEqual(before);
  expect(readdirSync(dirname(dbPath)).sort()).toEqual(entriesBefore);
}

describe("@archcontext/local-runtime/local-store-sqlite discardable cache", () => {
  test("creates only the 3 cache tables with application_id=0x41435458, user_version=200 and busy_timeout=5000", async () => {
    const dbPath = makeTempDb();
    const store = new SqliteLocalStore(dbPath);
    openStores.push(store);
    await store.migrate();
    store.close();

    const raw = new Database(dbPath, { readonly: true });
    try {
      const tables = raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).toEqual(["architecture_debt_base_cache", "external_docs_cache", "kv_cache"]);
      expect((raw.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(200);
      expect((raw.query("PRAGMA application_id").get() as { application_id: number }).application_id).toBe(0x41435458);
    } finally {
      raw.close();
    }
  });

  test("preserves proven v2 caches (stamping application_id) and fails closed on legacy or unproven stores without DROP", async () => {
    // 1. Existing 0.18.0-0.18.3 v2 cache (user_version=200, application_id=0, exact 3 v2 tables) preserves data and stamps application_id
    const v2LegacyAppIdPath = makeTempDb("v2-zero-appid.sqlite");
    const v2Zero = new Database(v2LegacyAppIdPath);
    v2Zero.exec(`
      CREATE TABLE architecture_debt_base_cache (cache_key TEXT PRIMARY KEY, report_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE external_docs_cache (
        provider TEXT NOT NULL, library_id TEXT NOT NULL, version TEXT NOT NULL, query_digest TEXT NOT NULL,
        content_digest TEXT NOT NULL, resource_json TEXT NOT NULL, retrieved_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        PRIMARY KEY (provider, library_id, version, query_digest)
      );
      CREATE TABLE kv_cache (
        namespace TEXT NOT NULL, cache_key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (namespace, cache_key)
      );
      INSERT INTO kv_cache (namespace, cache_key, value_json, updated_at) VALUES ('ns', 'keep', '{"preserved":1}', '2026-11-23T00:00:00.000Z');
      PRAGMA user_version = 200;
    `);
    v2Zero.close();
    const v2Store = new SqliteLocalStore(v2LegacyAppIdPath);
    openStores.push(v2Store);
    expect(await v2Store.readCacheEntry("ns", "keep")).toEqual({ preserved: 1 });
    v2Store.close();
    const v2Check = new Database(v2LegacyAppIdPath, { readonly: true });
    try {
      expect((v2Check.query("PRAGMA application_id").get() as { application_id: number }).application_id).toBe(0x41435458);
      expect(v2Check.query("SELECT type, name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).toEqual([
        { type: "table", name: "architecture_debt_base_cache" },
        { type: "table", name: "external_docs_cache" },
        { type: "table", name: "kv_cache" }
      ]);
    } finally {
      v2Check.close();
    }

    // 2. Negative: overlapping table names (schema_migrations, snapshots, waivers, kv_cache) with non-ArchContext schema & active WAL sidecars
    const overlappingPath = makeTempDb("overlapping.sqlite");
    const overlappingDb = new Database(overlappingPath);
    try {
      overlappingDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE snapshots (id INTEGER PRIMARY KEY, payload BLOB NOT NULL);
        CREATE TABLE waivers (id INTEGER PRIMARY KEY, ticket TEXT NOT NULL);
        CREATE TABLE kv_cache (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES (1, 'foreign_v1');
        INSERT INTO waivers VALUES (42, 'SEC-42');
      `);
      const walPath = `${overlappingPath}-wal`;
      const shmPath = `${overlappingPath}-shm`;
      const dbBytesBefore = readFileSync(overlappingPath);
      const walBytesBefore = readFileSync(walPath);
      const shmBytesBefore = readFileSync(shmPath);
      expect(walBytesBefore.length).toBeGreaterThan(0);
      expect(shmBytesBefore.length).toBeGreaterThan(0);

      const overlappingStore = new SqliteLocalStore(overlappingPath);
      openStores.push(overlappingStore);
      await expect(overlappingStore.writeCacheEntry("ns", "clobber", { blocked: true })).rejects.toMatchObject({
        code: "AC_PRECONDITION_FAILED",
        reasonCode: "local-store-unproven-file"
      });
      expect(readFileSync(overlappingPath)).toEqual(dbBytesBefore);
      expect(readFileSync(walPath)).toEqual(walBytesBefore);
      expect(readFileSync(shmPath)).toEqual(shmBytesBefore);
      expect(readdirSync(dirname(overlappingPath)).sort()).toEqual(["overlapping.sqlite", "overlapping.sqlite-shm", "overlapping.sqlite-wal"]);
    } finally {
      overlappingDb.close();
    }

    // 3. Negative: authentic legacy v1 stores, generated-column/index extensions (r4664702098), and altered/corrupt v2 files all fail closed unchanged
    const v2BaseSql = `
      CREATE TABLE architecture_debt_base_cache (cache_key TEXT PRIMARY KEY, report_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE external_docs_cache (
        provider TEXT NOT NULL, library_id TEXT NOT NULL, version TEXT NOT NULL, query_digest TEXT NOT NULL,
        content_digest TEXT NOT NULL, resource_json TEXT NOT NULL, retrieved_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        PRIMARY KEY (provider, library_id, version, query_digest)
      );
      CREATE TABLE kv_cache (
        namespace TEXT NOT NULL, cache_key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (namespace, cache_key)
      );
      PRAGMA user_version = 200;
    `;
    const legacyCoreSql = `
      CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE repository_sessions (repository_id TEXT PRIMARY KEY, root TEXT NOT NULL, head_sha TEXT NOT NULL, worktree_digest TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE snapshots (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, head_sha TEXT NOT NULL, worktree_digest TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, committed_at TEXT);
      CREATE TABLE task_states (task_session_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE observed_evidence (id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, head_sha TEXT NOT NULL, selector_json TEXT NOT NULL, summary TEXT NOT NULL, confidence TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE review_results (review_id TEXT PRIMARY KEY, task_session_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO schema_migrations (id, applied_at) VALUES ('0001_runtime_state', '2026-11-20T00:00:00.000Z');
    `;
    const waiversTableSql = `
      CREATE TABLE waivers (
        waiver_id TEXT PRIMARY KEY,
        repository_id TEXT NOT NULL,
        storage_repository_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        storage_workspace_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        waiver_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT
      );
    `;
    const unmodifiableCases: Array<{ name: string; sql?: string; rawText?: string }> = [
      {
        name: "v0171-legacy-full.sqlite",
        sql: `${legacyCoreSql}
          ${waiversTableSql}
          CREATE VIRTUAL TABLE architecture_ledger_fts USING fts5(kind, summary, rationale, title, evidence_summary, content='');
          CREATE VIEW recent_architecture_changes_view AS SELECT id FROM snapshots;
          INSERT INTO waivers VALUES ('wv1', 'r1', 'sr1', 'w1', 'sw1', 'ev1', 'module', 'm1', '{}', '2026-11-20T00:00:00.000Z', NULL);`
      },
      {
        name: "v0171-legacy-generated-col-index.sqlite",
        sql: `${legacyCoreSql}
          CREATE TABLE waivers (
            waiver_id TEXT PRIMARY KEY, repository_id TEXT NOT NULL, storage_repository_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL, storage_workspace_id TEXT NOT NULL, event_id TEXT NOT NULL,
            target_kind TEXT NOT NULL, target_id TEXT NOT NULL, waiver_json TEXT NOT NULL,
            created_at TEXT NOT NULL, expires_at TEXT,
            local_reporting TEXT GENERATED ALWAYS AS (waiver_id || ':' || target_id) STORED
          );
          CREATE INDEX custom_reporting_idx ON waivers(local_reporting);
          INSERT INTO waivers (waiver_id, repository_id, storage_repository_id, workspace_id, storage_workspace_id, event_id, target_kind, target_id, waiver_json, created_at, expires_at)
            VALUES ('wv1', 'r1', 'sr1', 'w1', 'sw1', 'ev1', 'module', 'm1', '{}', '2026-11-20T00:00:00.000Z', NULL);`
      },
      {
        name: "v0171-legacy-debt-cache.sqlite",
        sql: `CREATE TABLE architecture_debt_base_cache (
          repository_id TEXT NOT NULL, base_sha TEXT NOT NULL, archcontext_tree_oid TEXT NOT NULL,
          codegraph_version TEXT NOT NULL, engine_version TEXT NOT NULL, measurement_profile TEXT NOT NULL,
          report_json TEXT NOT NULL,
          PRIMARY KEY (repository_id, base_sha, archcontext_tree_oid, codegraph_version, engine_version, measurement_profile)
        );`
      },
      {
        name: "v2-generated-col.sqlite",
        sql: `
          CREATE TABLE architecture_debt_base_cache (cache_key TEXT PRIMARY KEY, report_json TEXT NOT NULL, updated_at TEXT NOT NULL);
          CREATE TABLE external_docs_cache (
            provider TEXT NOT NULL, library_id TEXT NOT NULL, version TEXT NOT NULL, query_digest TEXT NOT NULL,
            content_digest TEXT NOT NULL, resource_json TEXT NOT NULL, retrieved_at TEXT NOT NULL, expires_at TEXT NOT NULL,
            PRIMARY KEY (provider, library_id, version, query_digest)
          );
          CREATE TABLE kv_cache (
            namespace TEXT NOT NULL, cache_key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL,
            extra_gen TEXT GENERATED ALWAYS AS (namespace || ':' || cache_key) STORED,
            PRIMARY KEY (namespace, cache_key)
          );
          PRAGMA user_version = 200;`
      },
      {
        name: "v2-custom-index.sqlite",
        sql: `${v2BaseSql} CREATE INDEX custom_kv_idx ON kv_cache(updated_at);`
      },
      {
        name: "v2-view.sqlite",
        sql: `${v2BaseSql} CREATE VIEW recent_architecture_changes_view AS SELECT 1;`
      },
      {
        name: "v2-trigger.sqlite",
        sql: `${v2BaseSql} CREATE TRIGGER v2_custom_trigger AFTER INSERT ON kv_cache BEGIN SELECT 1; END;`
      },
      {
        name: "v2-extra-check.sqlite",
        sql: `
          CREATE TABLE architecture_debt_base_cache (cache_key TEXT PRIMARY KEY, report_json TEXT NOT NULL, updated_at TEXT NOT NULL);
          CREATE TABLE external_docs_cache (
            provider TEXT NOT NULL, library_id TEXT NOT NULL, version TEXT NOT NULL, query_digest TEXT NOT NULL,
            content_digest TEXT NOT NULL, resource_json TEXT NOT NULL, retrieved_at TEXT NOT NULL, expires_at TEXT NOT NULL,
            PRIMARY KEY (provider, library_id, version, query_digest)
          );
          CREATE TABLE kv_cache (
            namespace TEXT NOT NULL CHECK(length(namespace) > 0), cache_key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL,
            PRIMARY KEY (namespace, cache_key)
          );
          PRAGMA user_version = 200;`
      },
      {
        name: "spoofed-v200.sqlite",
        sql: "CREATE TABLE architecture_debt_base_cache (cache_key TEXT PRIMARY KEY, report_json TEXT NOT NULL, updated_at TEXT NOT NULL); CREATE TABLE external_docs_cache (id TEXT PRIMARY KEY); CREATE TABLE kv_cache (k TEXT PRIMARY KEY, v TEXT NOT NULL); PRAGMA user_version = 200;"
      },
      {
        name: "foreign-appid.sqlite",
        sql: "CREATE TABLE kv_cache (namespace TEXT NOT NULL, cache_key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (namespace, cache_key)); PRAGMA application_id = 123456;"
      },
      {
        name: "corrupt.sqlite",
        rawText: "not-a-sqlite-database\n"
      }
    ];
    for (const testCase of unmodifiableCases) {
      const targetPath = makeTempDb(testCase.name);
      if (testCase.rawText !== undefined) {
        writeFileSync(targetPath, testCase.rawText, "utf8");
      } else {
        const rawDb = new Database(targetPath);
        rawDb.exec(testCase.sql!);
        rawDb.close();
      }
      const bytesBefore = readFileSync(targetPath);
      const storeAttempt = new SqliteLocalStore(targetPath);
      openStores.push(storeAttempt);
      await expect(storeAttempt.writeCacheEntry("ns", "blocked", { blocked: true })).rejects.toMatchObject({
        code: "AC_PRECONDITION_FAILED",
        reasonCode: "local-store-unproven-file"
      });
      expect(readFileSync(targetPath)).toEqual(bytesBefore);
      expect(readdirSync(dirname(targetPath)).sort()).toEqual([testCase.name]);
    }
  });

  test("persists debt base, external docs, landscape sessions, and kv entries", async () => {
    const dbPath = makeTempDb("cache.sqlite");
    const store = new SqliteLocalStore(dbPath);
    openStores.push(store);
    const key: ArchitectureDebtBaseCacheKey = {
      repositoryId: "repo.1",
      baseSha: "abc123",
      archcontextTreeOid: null,
      codeFactsVersion: "builtin-v3",
      engineVersion: "0.17.1/2",
      measurementProfile: "edit-time"
    };
    const report = { schemaVersion: "archcontext.architecture-debt/v1", checks: [], items: [], digest: digestJson({ ok: true }), coverage: "complete", coverageReasonCodes: [] } as unknown as ArchitectureDebtReportV1;
    await store.saveArchitectureDebtBase(key, report);
    expect(await store.readArchitectureDebtBase(key)).toEqual(report);

    const contentDigest = digestJson({ content: "hooks" });
    await store.saveExternalDocumentation({
      provider: "context7",
      libraryId: "/facebook/react",
      version: "18.2.0",
      queryDigest: digestJson({ q: "hooks" }),
      contentDigest,
      resource: {
        schemaVersion: "archcontext.external-document/v1",
        uri: `context7:///facebook/react/${contentDigest}`,
        provider: "context7",
        libraryId: "/facebook/react",
        queryDigest: digestJson({ q: "hooks" }),
        contentDigest,
        retrievedAt: "2026-11-22T00:00:00.000Z",
        expiresAt: "2026-11-23T00:00:00.000Z",
        trust: "external-unverified",
        enforcement: "advisory-only",
        byteCount: 0,
        snippets: [],
        cacheStatus: "fresh",
        warning: "untrusted-documentation-data"
      },
      retrievedAt: "2026-11-22T00:00:00.000Z",
      expiresAt: "2026-11-23T00:00:00.000Z"
    });
    expect(await store.listExternalDocumentation("context7")).toHaveLength(1);
    expect(await store.purgeExternalDocumentation({ provider: "context7", libraryId: "/facebook/react" })).toBe(1);

    const landscape = createLandscape({ id: "local", name: "Local", repositories: [] });
    await store.saveLandscape(landscape);
    await store.saveRepositorySession({ repositoryId: "repo.1", root: "/tmp/repo", headSha: "abc", worktreeDigest: digestJson({}), updatedAt: "2026-11-22T00:00:00.000Z" });
    expect(await store.commitRepositoryRemoval("repo.1", landscape)).toBe(true);
    expect(await store.listRepositorySessions()).toEqual([]);
    expect(await store.readLandscape(landscape.id)).toEqual(landscape);
  });

  test("acquireLocalStoreWriterOwnership uses O_EXCL lock with stale-PID recovery and ignores legacy .writer.lock", () => {
    const dbPath = makeTempDb("locked.sqlite");
    writeFileSync(`${dbPath}.writer.lock`, "", "utf8");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const first = acquireLocalStoreWriterOwnership(dbPath);
    expect(existsSync(lockPath)).toBe(true);
    expect(() => acquireLocalStoreWriterOwnership(dbPath)).toThrow();
    first.release();
    expect(existsSync(lockPath)).toBe(false);

    writeFileSync(lockPath, JSON.stringify(deadLockRecord(dbPath)), "utf8");
    const recovered = acquireLocalStoreWriterOwnership(dbPath);
    const body = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
    expect(body.pid).toBe(process.pid);
    expect(recovered.recovered).toMatchObject({ pid: 99999999, token: "stale" });
    recovered.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  test("preserves existing parent directory mode while tightening newly created directories (#660)", async () => {
    if (process.platform === "win32") return;
    const baseDir = mkdtempSync(join(tmpdir(), "archctx-sqlite-dirmode-"));
    tempDirs.push(baseDir);

    // 1. Pre-existing 0775 parent directory keeps its mode when creating a custom SQLite store and lock.
    const sharedDir = join(baseDir, "shared");
    mkdirSync(sharedDir, { mode: 0o775 });
    chmodSync(sharedDir, 0o775);
    const customDbPath = join(sharedDir, "custom.sqlite");
    const store = new SqliteLocalStore(customDbPath);
    openStores.push(store);
    store.acquireWriterOwnership();
    expect(statSync(sharedDir).mode & 0o777).toBe(0o775);
    expect(statSync(localStoreWriterOwnershipPath(customDbPath)).mode & 0o777).toBe(0o600);
    await store.writeCacheEntry("ns", "k", { ok: true });
    store.close();
    expect(statSync(sharedDir).mode & 0o777).toBe(0o775);
    expect(statSync(customDbPath).mode & 0o777).toBe(0o600);

    // 2. Pre-existing 0775 parent directory also keeps its mode when an incompatible file is refused.
    const refusedDir = join(baseDir, "shared-refused");
    mkdirSync(refusedDir, { mode: 0o775 });
    chmodSync(refusedDir, 0o775);
    const foreignPath = join(refusedDir, "foreign.sqlite");
    writeFileSync(foreignPath, "not-sqlite", "utf8");
    const refusedStore = new SqliteLocalStore(foreignPath);
    openStores.push(refusedStore);
    refusedStore.acquireWriterOwnership();
    await expect(refusedStore.migrate()).rejects.toMatchObject({
      code: "AC_PRECONDITION_FAILED",
      reasonCode: "local-store-unproven-file"
    });
    refusedStore.close();
    expect(statSync(refusedDir).mode & 0o777).toBe(0o775);

    // 3. Newly created nested directories under a 0775 parent get 0700 without altering the existing parent.
    const nestedParent = join(sharedDir, "created-root", "nested-leaf");
    const nestedDbPath = join(nestedParent, "local-cache-v2.sqlite");
    const nestedStore = new SqliteLocalStore(nestedDbPath);
    openStores.push(nestedStore);
    nestedStore.acquireWriterOwnership();
    await nestedStore.migrate();
    nestedStore.close();
    expect(statSync(sharedDir).mode & 0o777).toBe(0o775);
    expect(statSync(join(sharedDir, "created-root")).mode & 0o777).toBe(0o700);
    expect(statSync(nestedParent).mode & 0o777).toBe(0o700);
  });

  test("bounds stale-lock cleanup failures with backoff, preserves cause, and prevents concurrent stale takeover revocation (#661)", () => {
    const dbPath = makeTempDb("stale-fail.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const reapPath = `${lockPath}.reap`;

    // 1. A persistent takeover failure counts toward maxAttempts with backoff and surfaces a classifiable error + cause.
    writeFileSync(lockPath, JSON.stringify(deadLockRecord(dbPath)), "utf8");
    const simulatedError = Object.assign(new Error("permission denied"), { code: "EACCES" });
    let rmAttempts = 0;
    const sleeps: number[] = [];
    let caught: unknown;
    try {
      acquireAdvisoryWriterLock({
        lockPath,
        databasePath: dbPath,
        maxAttempts: 4,
        retryMs: 15,
        ops: {
          replace(path, payload) {
            if (path === lockPath) {
              rmAttempts += 1;
              throw simulatedError;
            }
            replaceFile(path, payload);
          },
          sleepSync(ms) { sleeps.push(ms); },
          random: () => 0.5
        }
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FailureError);
    expect(caught).toMatchObject({
      code: "AC_PRECONDITION_FAILED",
      reasonCode: "runtime-writer-lock-stale-cleanup-failed",
      cause: simulatedError
    });
    expect(rmAttempts).toBe(4);
    expect(sleeps).toEqual([22, 22, 22]);
    expect(existsSync(reapPath)).toBe(false);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: 99999999, token: "stale" });

    // 2. A transient takeover failure backs off and recovers once the takeover succeeds.
    let transientFailures = 0;
    const transientSleeps: number[] = [];
    const recovered = acquireAdvisoryWriterLock({
      lockPath,
      databasePath: dbPath,
      maxAttempts: 4,
      retryMs: 10,
      ops: {
        replace(path, payload) {
          if (path === lockPath && transientFailures < 2) {
            transientFailures += 1;
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          }
          replaceFile(path, payload);
        },
        sleepSync(ms) { transientSleeps.push(ms); },
        random: () => 0
      }
    });
    expect(transientFailures).toBe(2);
    expect(transientSleeps).toEqual([10, 10]);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid });
    recovered.release();
    expect(existsSync(lockPath)).toBe(false);

    // 3. Concurrent stale recovery: contender B sees stale lock before contender A wins, then must not unlink A's live lock.
    writeFileSync(lockPath, JSON.stringify(deadLockRecord(dbPath)), "utf8");
    let firstOwnership: { release(): void } | undefined;
    let injectedFirstRecovery = false;
    let contenderRmCalls = 0;
    let contenderReplaceCalls = 0;
    let contenderError: unknown;
    try {
      acquireAdvisoryWriterLock({
        lockPath,
        databasePath: dbPath,
        maxAttempts: 2,
        retryMs: 5,
        ops: {
          publishExclusive(path, payload) {
            if (path === reapPath && !injectedFirstRecovery) {
              injectedFirstRecovery = true;
              firstOwnership = acquireLocalStoreWriterOwnership(dbPath);
            }
            publishExclusive(path, payload);
          },
          rmSync(path, options) {
            if (path === lockPath) contenderRmCalls += 1;
            rmSync(path, options);
          },
          replace(path, payload) {
            if (path === lockPath) contenderReplaceCalls += 1;
            replaceFile(path, payload);
          },
          sleepSync() {}
        }
      });
    } catch (error) {
      contenderError = error;
    }
    expect(firstOwnership).toBeDefined();
    expect(contenderRmCalls).toBe(0);
    // A takeover writes the lock with replace(); the contender must not write A's live lock.
    expect(contenderReplaceCalls).toBe(0);
    expect(contenderError).toBeInstanceOf(FailureError);
    expect(contenderError).toMatchObject({
      code: "AC_PRECONDITION_FAILED",
      reasonCode: "runtime-writer-owned"
    });
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid });
    firstOwnership!.release();
    expect(existsSync(lockPath)).toBe(false);

    // 4. Real filesystem: a directory at the lock path, however old, is refused without any removal attempt.
    const blockedDbPath = makeTempDb("dir-lock.sqlite");
    const blockedLockPath = localStoreWriterOwnershipPath(blockedDbPath);
    mkdirSync(blockedLockPath);
    const sentinel = join(blockedLockPath, "keep.txt");
    writeFileSync(sentinel, "do-not-delete", "utf8");
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(blockedLockPath, oldTime, oldTime);
    let realFsError: unknown;
    try {
      acquireLocalStoreWriterOwnership(blockedDbPath);
    } catch (error) {
      realFsError = error;
    }
    expect(realFsError).toBeInstanceOf(FailureError);
    expect(realFsError).toMatchObject({
      code: "AC_PRECONDITION_FAILED",
      reasonCode: "runtime-writer-lock-unrecognized",
      details: { lockPath: blockedLockPath }
    });
    expect(readFileSync(sentinel, "utf8")).toBe("do-not-delete");
    expect(existsSync(`${blockedLockPath}.reap`)).toBe(false);
  });

  test("refuses an unrecognised .cache.lock, or one naming another store, and leaves it in place", () => {
    const dbPath = makeTempDb("foreign-lock.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const otherDbPath = makeTempDb("other.sqlite");
    const oldTime = new Date(Date.now() - 60_000);
    const foreignBodies = [
      "",
      "not json",
      // The 0.21.0 record has no holder start identity, so a dead pid in it proves nothing.
      JSON.stringify({ pid: 99999999, databasePath: dbPath, acquiredAt: "2026-12-01T00:00:00.000Z", token: "stale" }),
      JSON.stringify({ ...deadLockRecord(dbPath), schemaVersion: "archcontext.store-writer-lock/v0" }),
      JSON.stringify({ ...deadLockRecord(dbPath), extra: true }),
      JSON.stringify(deadLockRecord(otherDbPath))
    ];
    for (const body of foreignBodies) {
      writeFileSync(lockPath, body, "utf8");
      utimesSync(lockPath, oldTime, oldTime);
      let caught: unknown;
      try {
        acquireLocalStoreWriterOwnership(dbPath);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: "AC_PRECONDITION_FAILED",
        reasonCode: "runtime-writer-lock-unrecognized",
        retryable: false,
        details: { lockPath }
      });
      expect(readFileSync(lockPath, "utf8")).toBe(body);
      expect(readdirSync(dirname(dbPath)).sort()).toEqual(["foreign-lock.sqlite.cache.lock"]);
    }
  });

  test("a pid recycled to a live, unrelated process is not treated as the holder", async () => {
    const dbPath = makeTempDb("recycled.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const unrelated = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      expect(unrelated.pid).toBeGreaterThan(0);
      writeFileSync(lockPath, JSON.stringify(deadLockRecord(dbPath, { pid: unrelated.pid! })), "utf8");
      const ownership = acquireLocalStoreWriterOwnership(dbPath);
      expect(ownership.recovered).toMatchObject({ pid: unrelated.pid, token: "stale" });
      expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, storePath: canonicalStorePath(dbPath) });
      ownership.release();
      expect(existsSync(lockPath)).toBe(false);
      expect(unrelated.exitCode).toBeNull();
    } finally {
      unrelated.kill("SIGKILL");
    }
  });

  test("a concurrent writer gets runtime-writer-owned and the holder keeps working", async () => {
    const dbPath = makeTempDb("concurrent.sqlite");
    const holder = new SqliteLocalStore(dbPath);
    openStores.push(holder);
    await holder.writeCacheEntry("ns", "holder", { ok: true });
    const lockBefore = readFileSync(localStoreWriterOwnershipPath(dbPath), "utf8");
    const contender = new SqliteLocalStore(dbPath);
    openStores.push(contender);
    await expect(contender.writeCacheEntry("ns", "contender", { ok: false })).rejects.toMatchObject({
      code: "AC_PRECONDITION_FAILED",
      reasonCode: "runtime-writer-owned"
    });
    expect(readFileSync(localStoreWriterOwnershipPath(dbPath), "utf8")).toBe(lockBefore);
    expect(await holder.readCacheEntry("ns", "holder")).toEqual({ ok: true });
    expect(await holder.readCacheEntry("ns", "contender")).toBeUndefined();
  });

  test("a clean close leaves no -wal or -shm beside the store and records its files in the lock while open", async () => {
    const dbPath = makeTempDb("clean.sqlite");
    const store = new SqliteLocalStore(dbPath);
    openStores.push(store);
    await store.writeCacheEntry("ns", "k", { ok: true });
    const lock = JSON.parse(readFileSync(localStoreWriterOwnershipPath(dbPath), "utf8")) as StoreWriterLockRecord;
    expect(lock).toMatchObject({ schemaVersion: STORE_WRITER_LOCK_SCHEMA_VERSION, pid: process.pid, storePath: canonicalStorePath(dbPath) });
    expect(lock.storeFiles?.database.ino).toBe(statSync(dbPath, { bigint: true }).ino.toString());
    expect(lock.storeFiles?.wal?.ino).toBe(statSync(`${dbPath}-wal`, { bigint: true }).ino.toString());
    expect(lock.storeFiles?.shm?.ino).toBe(statSync(`${dbPath}-shm`, { bigint: true }).ino.toString());
    store.close();
    expect(readdirSync(dirname(dbPath))).toEqual(["clean.sqlite"]);
  });

  test("admits and replays the residual WAL of a crashed writer that recorded it", async () => {
    const dbPath = makeTempDb("crashed.sqlite");
    crashWriter(dbPath, { first: { n: 1 }, second: { n: 2 } });
    const lock = JSON.parse(readFileSync(localStoreWriterOwnershipPath(dbPath), "utf8")) as StoreWriterLockRecord;
    expect(lock.storeFiles?.wal).not.toBeNull();
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
    expect(existsSync(`${dbPath}-shm`)).toBe(true);

    const store = new SqliteLocalStore(dbPath);
    openStores.push(store);
    expect(await store.readCacheEntry("ns", "first")).toEqual({ n: 1 });
    expect(await store.readCacheEntry("ns", "second")).toEqual({ n: 2 });
    expect(JSON.parse(readFileSync(localStoreWriterOwnershipPath(dbPath), "utf8"))).toMatchObject({ pid: process.pid });
    store.close();
    expect(readdirSync(dirname(dbPath))).toEqual(["crashed.sqlite"]);
  });

  test("a recovery whose staged probe fails keeps the crashed writer's provenance for the next open", async () => {
    const dbPath = makeTempDb("probe-fail.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    crashWriter(dbPath, { kept: { n: 7 } });
    const deadLock = readFileSync(lockPath, "utf8");
    const before = storeFileBytes(dbPath);

    // The staged probe copies the store into the temp directory; a missing one makes it fail.
    const tempKeys = ["TMPDIR", "TEMP", "TMP"] as const;
    const savedTemp = tempKeys.map((key) => process.env[key]);
    const missingTemp = join(dirname(dbPath), "missing-temp");
    for (const key of tempKeys) process.env[key] = missingTemp;
    const failing = new SqliteLocalStore(dbPath);
    openStores.push(failing);
    let caught: unknown;
    try {
      await failing.readCacheEntry("ns", "kept");
    } catch (error) {
      caught = error;
    } finally {
      tempKeys.forEach((key, index) => {
        if (savedTemp[index] === undefined) delete process.env[key];
        else process.env[key] = savedTemp[index];
      });
    }
    expect(caught).toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "local-store-unproven-file" });
    expect(readFileSync(lockPath, "utf8")).toBe(deadLock);
    expect(storeFileBytes(dbPath)).toEqual(before);

    const store = new SqliteLocalStore(dbPath);
    openStores.push(store);
    expect(await store.readCacheEntry("ns", "kept")).toEqual({ n: 7 });
    store.close();
    expect(readdirSync(dirname(dbPath))).toEqual(["probe-fail.sqlite"]);
  });

  test("a takeover keeps the dead holder's files in the new record until the store binds its own", () => {
    const dbPath = makeTempDb("inherit.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const storeFiles = { database: { dev: "1", ino: "2" }, wal: null, shm: null };
    const deadLock = JSON.stringify(deadLockRecord(dbPath, { storeFiles }));
    writeFileSync(lockPath, deadLock, "utf8");
    const ownership = acquireAdvisoryWriterLock({ lockPath, databasePath: dbPath, maxAttempts: 1, admitDeadHolder: () => {} });
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, storeFiles });
    ownership.release();
    expect(readFileSync(lockPath, "utf8")).toBe(deadLock);

    const bound = acquireAdvisoryWriterLock({ lockPath, databasePath: dbPath, maxAttempts: 1, admitDeadHolder: () => {} });
    const own = { database: { dev: "3", ino: "4" }, wal: null, shm: null };
    bound.bindStoreFiles(own);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, storeFiles: own });
    bound.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  test("a failed restore on release is reported and the same handle can retry it", () => {
    const dbPath = makeTempDb("restore-fail.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const deadLock = JSON.stringify(deadLockRecord(dbPath, { storeFiles: { database: { dev: "1", ino: "2" }, wal: null, shm: null } }));
    writeFileSync(lockPath, deadLock, "utf8");
    let diskFull = false;
    const ownership = acquireAdvisoryWriterLock({
      lockPath,
      databasePath: dbPath,
      maxAttempts: 1,
      admitDeadHolder() {},
      ops: {
        replace(path, payload) {
          if (diskFull) throw errnoError("ENOSPC");
          replaceFile(path, payload);
        }
      }
    });
    const held = readFileSync(lockPath, "utf8");
    diskFull = true;
    let caught: unknown;
    try {
      ownership.release();
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "runtime-writer-lock-release-failed", retryable: true, details: { lockPath } });
    expect((caught as Error).cause).toMatchObject({ code: "ENOSPC" });
    expect(readFileSync(lockPath, "utf8")).toBe(held);
    diskFull = false;
    ownership.release();
    expect(readFileSync(lockPath, "utf8")).toBe(deadLock);
  });

  test("link() errors of a filesystem without hard links name the requirement", () => {
    const dbPath = makeTempDb("no-links.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    // Node 24 on exFAT reports EISDIR (nodejs/node#65817).
    for (const code of ["EPERM", "ENOTSUP", "EISDIR"]) {
      let caught: unknown;
      try {
        publishLockFileExclusive(lockPath, "{}", () => { throw errnoError(code); });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "runtime-writer-lock-filesystem-unsupported", details: { lockPath } });
      expect(readdirSync(dirname(dbPath))).toEqual([]);
    }
  });

  test("a holder whose state cannot be proven is refused and its lock stays", () => {
    const dbPath = makeTempDb("unknown-holder.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const body = JSON.stringify(deadLockRecord(dbPath));
    writeFileSync(lockPath, body, "utf8");
    let caught: unknown;
    try {
      acquireAdvisoryWriterLock({
        lockPath,
        databasePath: dbPath,
        maxAttempts: 3,
        ops: { recordedProcessState: () => "unknown", sleepSync() {} }
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "runtime-writer-holder-unverified", retryable: true, details: { lockPath } });
    expect(readFileSync(lockPath, "utf8")).toBe(body);
    expect(readdirSync(dirname(dbPath))).toEqual(["unknown-holder.sqlite.cache.lock"]);
  });

  test("a delayed dead-guard cleanup and a third recovery leave exactly one owner", () => {
    const dbPath = makeTempDb("interleaved.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const guardPath = `${lockPath}.reap`;
    const deadGuard = JSON.stringify(deadLockRecord(dbPath, { token: "dead-guard" }));
    writeFileSync(lockPath, JSON.stringify(deadLockRecord(dbPath)), "utf8");
    writeFileSync(guardPath, deadGuard, "utf8");

    const outcomes: Record<string, unknown> = {};
    let interleaved = false;
    const acquire = (name: string, run: () => { release(): void }) => {
      try {
        outcomes[name] = run();
      } catch (error) {
        outcomes[name] = error;
      }
    };
    // B removes the dead guard, publishes its own and judges the lock dead. Then, before B takes over:
    acquire("B", () => acquireAdvisoryWriterLock({
      lockPath,
      databasePath: dbPath,
      maxAttempts: 3,
      ops: { sleepSync() {} },
      admitDeadHolder() {
        if (interleaved) return;
        interleaved = true;
        // X read the dead guard before B removed it, and only now removes "it".
        let staleReads = 0;
        acquire("X", () => acquireAdvisoryWriterLock({
          lockPath,
          databasePath: dbPath,
          maxAttempts: 1,
          ops: {
            readFileSync(path, encoding) {
              if (path === guardPath && staleReads < 2) {
                staleReads += 1;
                return deadGuard;
              }
              return readFileSync(path, encoding);
            },
            sleepSync() {}
          }
        }));
        // C finds no guard and takes over the dead lock.
        acquire("C", () => acquireAdvisoryWriterLock({ lockPath, databasePath: dbPath, maxAttempts: 1, admitDeadHolder() {} }));
      }
    }));

    expect(interleaved).toBe(true);
    expect(outcomes.X).toMatchObject({ reasonCode: "runtime-writer-owned" });
    expect(outcomes.C).not.toBeInstanceOf(Error);
    expect(outcomes.B).toMatchObject({ reasonCode: "runtime-writer-owned" });
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, storeFiles: null });
    // X moved B's live guard aside instead of unlinking it, and did not put it back.
    const asides = readdirSync(dirname(dbPath)).filter((entry) => entry.startsWith(`${basename(guardPath)}.`) && entry.endsWith(".stale"));
    expect(asides).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dirname(dbPath), asides[0]!), "utf8"))).toMatchObject({ pid: process.pid });
    (outcomes.C as { release(): void }).release();
    expect(existsSync(lockPath)).toBe(false);
  });

  test("no acquisition takes the lock while a live recovery guard exists", () => {
    const dbPath = makeTempDb("guarded.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const guardPath = `${lockPath}.reap`;
    // This process stands in for a live recovering holder.
    const guard = holderRecord(dbPath, { token: "guard" });
    writeFileSync(guardPath, JSON.stringify(guard), "utf8");
    let caught: unknown;
    try {
      acquireLocalStoreWriterOwnership(dbPath);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "runtime-writer-owned" });
    expect(existsSync(lockPath)).toBe(false);
    expect(JSON.parse(readFileSync(guardPath, "utf8"))).toEqual(guard);
    rmSync(guardPath);
    acquireLocalStoreWriterOwnership(dbPath).release();
  });

  test("removes only staging files that name a dead holder of this lock", () => {
    const dbPath = makeTempDb("staging.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const uuid = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const dead = `${lockPath}.99999999.${uuid}.tmp`;
    const deadGuard = `${lockPath}.reap.99999999.${uuid}.tmp`;
    const otherPid = `${lockPath}.12345.${uuid}.tmp`;
    const foreign = `${lockPath}.99999999.1${uuid.slice(1)}.tmp`;
    const unrelated = `${lockPath}.backup.tmp`;
    writeFileSync(dead, JSON.stringify(deadLockRecord(dbPath)));
    writeFileSync(deadGuard, JSON.stringify(deadLockRecord(dbPath)));
    writeFileSync(otherPid, JSON.stringify(deadLockRecord(dbPath)));
    writeFileSync(foreign, "not a record");
    writeFileSync(unrelated, JSON.stringify(deadLockRecord(dbPath)));
    acquireLocalStoreWriterOwnership(dbPath).release();
    expect(readdirSync(dirname(dbPath)).sort()).toEqual([otherPid, foreign, unrelated].map((path) => basename(path)).sort());
  });

  test("refuses a foreign WAL that preserves the v2 schema and leaves every file unchanged", async () => {
    // A copy of the same cache produces WAL frames that replay into a valid v2 store.
    const dbPath = makeTempDb("victim.sqlite");
    const seed = new SqliteLocalStore(dbPath);
    await seed.writeCacheEntry("ns", "own", { owner: "victim" });
    seed.close();
    const copyPath = makeTempDb("victim.sqlite");
    copyFileSync(dbPath, copyPath);
    crashWriter(copyPath, { own: { owner: "foreign" } });
    expect(statSync(`${copyPath}-wal`).size).toBeGreaterThan(0);

    // 1. Without a lock.
    copyFileSync(`${copyPath}-wal`, `${dbPath}-wal`);
    copyFileSync(`${copyPath}-shm`, `${dbPath}-shm`);
    await expectUnprovenRefusal(dbPath);
    rmSync(`${dbPath}-wal`);
    rmSync(`${dbPath}-shm`);

    // 2. Beside the dead lock of the store's own crashed writer: that lock recorded other files.
    crashWriter(dbPath, { own: { owner: "victim-crash" } });
    rmSync(`${dbPath}-wal`);
    copyFileSync(`${copyPath}-wal`, `${dbPath}-wal`);
    await expectUnprovenRefusal(dbPath);

    // 3. Beside a dead lock that names the copy.
    rmSync(localStoreWriterOwnershipPath(dbPath));
    copyFileSync(`${copyPath}.cache.lock`, localStoreWriterOwnershipPath(dbPath));
    const store = new SqliteLocalStore(dbPath);
    openStores.push(store);
    const before = storeFileBytes(dbPath);
    await expect(store.readCacheEntry("ns", "own")).rejects.toMatchObject({ reasonCode: "runtime-writer-lock-unrecognized" });
    store.close();
    expect(storeFileBytes(dbPath)).toEqual(before);
  });

  test("refuses orphan sidecars without a lock and a -journal beside a recovered writer", async () => {
    const dbPath = makeTempDb("orphan.sqlite");
    crashWriter(dbPath, { k: { v: 1 } });
    const lockBody = readFileSync(localStoreWriterOwnershipPath(dbPath));
    rmSync(localStoreWriterOwnershipPath(dbPath));
    await expectUnprovenRefusal(dbPath);

    writeFileSync(localStoreWriterOwnershipPath(dbPath), lockBody);
    writeFileSync(`${dbPath}-journal`, "residual", "utf8");
    await expectUnprovenRefusal(dbPath);
  });
});

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

/** Probe operations for one pid; every call is counted. */
function probeOps(platform: NodeJS.Platform, overrides: Partial<ProcessProbeOps>): ProcessProbeOps & { calls: { kill: number; spawn: number } } {
  const calls = { kill: 0, spawn: 0 };
  const base: ProcessProbeOps = {
    platform,
    kill() { calls.kill += 1; },
    readFile(path) {
      if (path === "/proc/sys/kernel/random/boot_id") return "boot\n";
      throw errnoError("ENOENT");
    },
    spawn() {
      calls.spawn += 1;
      return { pid: 1, output: [], stdout: "", stderr: "", status: 1, signal: null };
    },
    now: () => 0
  };
  return Object.assign({ ...base, ...overrides }, { calls });
}

/** A /proc/<pid>/stat line with the given state and start ticks (field 22). */
function procStat(state: string, startTicks: string): string {
  return `4242 (writer) ${state} ${Array.from({ length: 18 }, () => "0").join(" ")} ${startTicks} 0`;
}

describe("process identity of a recorded lock holder", () => {
  test("a live pid whose start time is hidden is unknown, never dead, on every platform", () => {
    const eperm = () => { throw errnoError("EPERM"); };
    // Linux with /proc mounted hidepid=2: another account's live process has no readable /proc entry.
    const hidepid = createProcessIdentity(probeOps("linux", { kill: eperm }), 1);
    expect(hidepid.recordedProcessState(4242, "linux:boot:100")).toBe("unknown");
    expect(() => hidepid.processStartIdentity(4242)).toThrow("cannot probe the start time of process 4242");
    for (const code of ["EACCES", "EPERM"]) {
      const denied = createProcessIdentity(probeOps("linux", { readFile() { throw errnoError(code); } }), 1);
      expect(denied.recordedProcessState(4242, "linux:boot:100")).toBe("unknown");
    }
    // ps that fails, and PowerShell that is denied or times out.
    expect(createProcessIdentity(probeOps("darwin", { kill: eperm }), 1).recordedProcessState(4242, "ps:x")).toBe("unknown");
    const timeout = { pid: 1, output: [], stdout: "", stderr: "", status: null, signal: "SIGTERM" as const, error: errnoError("ETIMEDOUT") };
    expect(createProcessIdentity(probeOps("win32", { spawn: () => timeout }), 1).recordedProcessState(4242, "win32:1")).toBe("unknown");
  });

  test("a holder is dead only after ESRCH or a readable record of another process", () => {
    const esrch = () => { throw errnoError("ESRCH"); };
    expect(createProcessIdentity(probeOps("linux", { kill: esrch }), 1).recordedProcessState(4242, "linux:boot:100")).toBe("dead");
    const stat = (text: string) => probeOps("linux", {
      readFile: (path) => path.endsWith("boot_id") ? "boot\n" : text
    });
    expect(createProcessIdentity(stat(procStat("S", "100")), 1).recordedProcessState(4242, "linux:boot:100")).toBe("live");
    expect(createProcessIdentity(stat(procStat("S", "200")), 1).recordedProcessState(4242, "linux:boot:100")).toBe("dead");
    expect(createProcessIdentity(stat(procStat("Z", "100")), 1).recordedProcessState(4242, "linux:boot:100")).toBe("dead");
    // The process exits between kill(pid, 0) and the /proc read: the second kill proves it.
    let kills = 0;
    const exits = probeOps("linux", { kill() { kills += 1; if (kills > 1) throw errnoError("ESRCH"); } });
    expect(createProcessIdentity(exits, 1).recordedProcessState(4242, "linux:boot:100")).toBe("dead");
  });

  test("the own start identity is cached once conclusive and probed again after an inconclusive pause", () => {
    let now = 0;
    let status = 1;
    const ops = probeOps("darwin", {
      now: () => now,
      spawn() {
        ops.calls.spawn += 1;
        return { pid: 1, output: [], stdout: status === 0 ? "Thu Dec 10 00:00:00 2026\n" : "", stderr: "", status, signal: null };
      }
    });
    const identity = createProcessIdentity(ops, 77);
    expect(() => identity.ownStartIdentity()).toThrow("cannot read its own process start time");
    now = OWN_PROBE_RETRY_MS - 1;
    expect(() => identity.ownStartIdentity()).toThrow();
    expect(ops.calls.spawn).toBe(1);
    status = 0;
    now = OWN_PROBE_RETRY_MS;
    expect(identity.ownStartIdentity()).toBe("ps:Thu Dec 10 00:00:00 2026");
    now = OWN_PROBE_RETRY_MS * 10;
    expect(identity.ownStartIdentity()).toBe("ps:Thu Dec 10 00:00:00 2026");
    expect(identity.recordedProcessState(77, "ps:Thu Dec 10 00:00:00 2026")).toBe("live");
    expect(ops.calls.spawn).toBe(2);
  });
});

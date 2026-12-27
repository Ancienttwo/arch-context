import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { digestJson, FailureError, type ArchitectureDebtReportV1 } from "@archcontext/contracts";
import { createLandscape } from "@archcontext/core/architecture-domain";
import { acquireLocalStoreWriterOwnership, localStoreResidualFiles, localStoreWriterOwnershipPath, SqliteLocalStore, type ArchitectureDebtBaseCacheKey } from "../src/index";
import { assertStoreFileAdmissible, ensureLockFile } from "../src/os-lock";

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
  expectKilled(spawnSync(process.execPath, ["-e", script], { encoding: "utf8" }));
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
}

/** Runs raw SQL on `dbPath` in WAL mode in a child that then dies by SIGKILL, leaving its WAL. */
function crashRawWriter(dbPath: string, sql: string): void {
  const script = `
    const { Database } = require("bun:sqlite");
    const db = new Database(${JSON.stringify(dbPath)});
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(${JSON.stringify(sql)});
    process.kill(process.pid, "SIGKILL");
  `;
  expectKilled(spawnSync(process.execPath, ["-e", script], { encoding: "utf8" }));
}

function expectKilled(result: ReturnType<typeof spawnSync>): void {
  // Windows has no signals: TerminateProcess ends the child with a non-zero exit code instead.
  if (process.platform === "win32") expect(result.status === null || result.status === 0).toBe(false);
  else expect(result.signal).toBe("SIGKILL");
}

const OS_LOCK_MODULE = join(import.meta.dir, "../src/os-lock.ts");

/** Tries the store's writer lock from another process: "owner" (taken and released) or the refusal reason. */
function acquireInChild(dbPath: string): string {
  const script = `
    const { acquireLocalStoreWriterOwnership } = await import(${JSON.stringify(STORE_MODULE)});
    try { acquireLocalStoreWriterOwnership(${JSON.stringify(dbPath)}).release(); console.log("owner"); }
    catch (error) { console.log(error.reasonCode ?? error.message); }
  `;
  return spawnSync(process.execPath, ["-e", script], { encoding: "utf8" }).stdout.trim();
}

/** Starts a child process that takes the store's writer lock and keeps it until it is killed. */
async function holdWriterLock(dbPath: string): Promise<ReturnType<typeof spawn>> {
  const ready = `${dbPath}.holding`;
  const script = `
    const { writeFileSync } = await import("node:fs");
    const { acquireLocalStoreWriterOwnership } = await import(${JSON.stringify(STORE_MODULE)});
    globalThis.held = acquireLocalStoreWriterOwnership(${JSON.stringify(dbPath)});
    writeFileSync(${JSON.stringify(ready)}, "");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
  const deadline = Date.now() + 20_000;
  while (!existsSync(ready)) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error("lock holder did not start");
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  rmSync(ready);
  return child;
}

function storeFileBytes(dbPath: string): Record<string, Buffer | undefined> {
  const out: Record<string, Buffer | undefined> = {};
  for (const suffix of ["", "-wal", "-shm", "-journal", ".writer.lockdb"]) {
    const path = `${dbPath}${suffix}`;
    out[suffix || "db"] = existsSync(path) ? readFileSync(path) : undefined;
  }
  return out;
}

/** The open is refused and the files stay as they were; the lock file is the only file it may add. */
async function expectUnprovenRefusal(dbPath: string): Promise<void> {
  const lockName = basename(localStoreWriterOwnershipPath(dbPath));
  const before = { ...storeFileBytes(dbPath), ".writer.lockdb": undefined };
  const entriesBefore = readdirSync(dirname(dbPath)).filter((name) => name !== lockName).sort();
  const store = new SqliteLocalStore(dbPath);
  openStores.push(store);
  await expect(store.readCacheEntry("ns", "any")).rejects.toMatchObject({
    code: "AC_PRECONDITION_FAILED",
    reasonCode: "local-store-unproven-file"
  });
  store.close();
  expect({ ...storeFileBytes(dbPath), ".writer.lockdb": undefined }).toEqual(before);
  expect(readdirSync(dirname(dbPath)).filter((name) => name !== lockName).sort()).toEqual(entriesBefore);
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
      const tables = raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all() as Array<{ name: string }>;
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
      expect(v2Check.query("SELECT type, name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all()).toEqual([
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
      // The writer lock comes first, so its lock file is the one file the refused open adds.
      expect(readdirSync(dirname(overlappingPath)).sort()).toEqual(["overlapping.sqlite", "overlapping.sqlite-shm", "overlapping.sqlite-wal", "overlapping.sqlite.writer.lockdb"]);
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
        name: "v2-sqlite-lookalike.sqlite",
        sql: `${v2BaseSql} PRAGMA application_id = 0x41435458; CREATE TABLE sqliteCache (id INTEGER);`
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
      expect(readdirSync(dirname(targetPath)).sort()).toEqual([testCase.name, `${testCase.name}.writer.lockdb`]);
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

  test("the writer lock is an OS lock: a second acquirer is refused, a release frees it, and the lock file stays", () => {
    const dbPath = makeTempDb("locked.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    // Files of earlier lock formats prove nothing and stay untouched.
    writeFileSync(`${dbPath}.writer.lock`, "", "utf8");
    writeFileSync(`${dbPath}.cache.lock`, JSON.stringify({ pid: process.pid }), "utf8");
    const first = acquireLocalStoreWriterOwnership(dbPath);
    expect(existsSync(lockPath)).toBe(true);
    // No descriptor of the held lock file is opened here: closing one would drop the lock.
    expect(() => acquireLocalStoreWriterOwnership(dbPath)).toThrow(expect.objectContaining({ reasonCode: "runtime-writer-owned" }));
    expect(acquireInChild(dbPath)).toBe("runtime-writer-owned");
    first.release();
    first.release();
    const lockBytes = readFileSync(lockPath);
    expect(acquireInChild(dbPath)).toBe("owner");
    const second = acquireLocalStoreWriterOwnership(dbPath);
    second.release();
    expect(readFileSync(lockPath)).toEqual(lockBytes);
    expect(readFileSync(`${dbPath}.cache.lock`, "utf8")).toBe(JSON.stringify({ pid: process.pid }));
    expect(readdirSync(dirname(dbPath)).sort()).toEqual(["locked.sqlite.cache.lock", "locked.sqlite.writer.lock", "locked.sqlite.writer.lockdb"]);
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

  test("refuses a lock file that is not an archctx lock database and leaves it in place", async () => {
    const dbPath = makeTempDb("foreign-lock.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const seed = new SqliteLocalStore(dbPath);
    await seed.writeCacheEntry("ns", "k", { v: 1 });
    seed.close();
    for (const body of [JSON.stringify({ pid: 99999999, token: "foreign" }), "not a lock"]) {
      writeFileSync(lockPath, body, "utf8");
      const before = storeFileBytes(dbPath);
      const store = new SqliteLocalStore(dbPath);
      openStores.push(store);
      await expect(store.readCacheEntry("ns", "k")).rejects.toMatchObject({
        code: "AC_PRECONDITION_FAILED",
        reasonCode: "runtime-writer-lock-unrecognized",
        details: { lockPath }
      });
      store.close();
      expect(storeFileBytes(dbPath)).toEqual(before);
      expect(localStoreResidualFiles.bind(undefined, dbPath)).toThrow(expect.objectContaining({ reasonCode: "runtime-writer-lock-unrecognized" }));
    }
    rmSync(lockPath);
    mkdirSync(lockPath);
    expect(() => acquireLocalStoreWriterOwnership(dbPath)).toThrow(expect.objectContaining({ reasonCode: "runtime-writer-lock-unrecognized" }));
    expect(statSync(lockPath).isDirectory()).toBe(true);
  });

  test("a holder in another process keeps the lock until SIGKILL, and then the next opener takes it", async () => {
    const dbPath = makeTempDb("killed-holder.sqlite");
    const holder = await holdWriterLock(dbPath);
    try {
      const contender = new SqliteLocalStore(dbPath);
      openStores.push(contender);
      await expect(contender.writeCacheEntry("ns", "k", { v: 1 })).rejects.toMatchObject({ reasonCode: "runtime-writer-owned" });
      expect(localStoreResidualFiles(dbPath)).toEqual([]);
      const exited = new Promise((resolveExit) => holder.once("exit", resolveExit));
      holder.kill("SIGKILL");
      await exited;
      await contender.writeCacheEntry("ns", "k", { v: 1 });
      expect(await contender.readCacheEntry("ns", "k")).toEqual({ v: 1 });
    } finally {
      holder.kill("SIGKILL");
    }
  });

  test("processes racing for a free lock leave exactly one owner", async () => {
    // A third connection holds RESERVED while both racers start, so both read the file (SHARED)
    // before either can lock it. A racer that set exclusive locking mode before BEGIN keeps its
    // SHARED lock while it waits; when both waits end together, both give up. That ordering left
    // no owner in about 1 of 12 rounds here, so 40 rounds miss it rarely.
    const waitFor = async (paths: string[]) => {
      const deadline = Date.now() + 15_000;
      while (!paths.every((path) => existsSync(path)) && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    };
    for (let round = 0; round < 40; round += 1) {
      const dir = mkdtempSync(join(tmpdir(), "archctx-lock-race-"));
      tempDirs.push(dir);
      const lockPath = join(dir, "race.lockdb");
      ensureLockFile(lockPath);
      const lockBytes = readFileSync(lockPath);
      const go = join(dir, "go");
      const done = join(dir, "done");
      const contenders = [0, 1].map((index) => ({ ready: join(dir, `ready-${index}`), result: join(dir, `result-${index}`) }));
      const children = contenders.map(({ ready, result }) => spawn(process.execPath, ["-e", `
        const { existsSync, renameSync, writeFileSync } = await import("node:fs");
        const { acquireOsLock } = await import(${JSON.stringify(OS_LOCK_MODULE)});
        writeFileSync(${JSON.stringify(ready)}, "");
        while (!existsSync(${JSON.stringify(go)})) {}
        const lock = acquireOsLock(${JSON.stringify(lockPath)});
        // The parent reads the result as soon as it exists: publish it whole, never mid-write.
        writeFileSync(${JSON.stringify(`${result}.tmp`)}, lock ? "owner" : "busy");
        renameSync(${JSON.stringify(`${result}.tmp`)}, ${JSON.stringify(result)});
        // The owner holds until both racers have reported, so a slow racer cannot take a released lock.
        if (lock) while (!existsSync(${JSON.stringify(done)})) await new Promise((resolveHold) => setTimeout(resolveHold, 10));
      `], { stdio: "ignore" }));
      await waitFor(contenders.map(({ ready }) => ready));
      const blocker = new Database(lockPath);
      blocker.exec("BEGIN IMMEDIATE");
      writeFileSync(go, "");
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      blocker.exec("ROLLBACK");
      blocker.close();
      await waitFor(contenders.map(({ result }) => result));
      const outcomes = contenders.map(({ result }) => existsSync(result) ? readFileSync(result, "utf8") : "no-result");
      writeFileSync(done, "");
      await Promise.all(children.map((child) => child.exitCode !== null ? undefined : new Promise((resolveExit) => child.once("exit", resolveExit))));
      expect(outcomes.sort()).toEqual(["busy", "owner"]);
      expect(readFileSync(lockPath)).toEqual(lockBytes);
    }
  }, 120_000);

  test("a store path that names a lock file is refused, and the held lock survives the attempt", async () => {
    const dbPath = makeTempDb("guarded.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    const holder = acquireLocalStoreWriterOwnership(dbPath);
    try {
      for (const target of [lockPath, `${dirname(dbPath)}/other.lockdb`]) {
        const store = new SqliteLocalStore(target);
        openStores.push(store);
        await expect(store.writeCacheEntry("ns", "k", { v: 1 })).rejects.toMatchObject({ reasonCode: "local-store-unproven-file" });
        store.close();
      }
      // The attempt opened no descriptor of the held lock file, so another process is still refused.
      expect(acquireInChild(dbPath)).toBe("runtime-writer-owned");
    } finally {
      holder.release();
    }
    const stateRoot = dirname(dbPath);
    expect(() => assertStoreFileAdmissible(join(stateRoot, "daemon", "archctxd.json"), { ARCHCONTEXT_STATE_DIR: stateRoot })).toThrow(
      expect.objectContaining({ reasonCode: "local-store-unproven-file" })
    );
    expect(() => assertStoreFileAdmissible(join(stateRoot, "store.sqlite"), { ARCHCONTEXT_STATE_DIR: stateRoot })).not.toThrow();
  });

  test("a SQLite database at the lock path that is not an archctx lock is refused, every file unchanged", () => {
    const listing = (dir: string) => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]));
    const cases: Array<[string, (lockPath: string) => void]> = [
      ["a WAL database with its residual WAL", (lockPath) => crashRawWriter(lockPath, "CREATE TABLE t(x); INSERT INTO t VALUES (1);")],
      ["a WAL database without sidecars", (lockPath) => {
        crashRawWriter(lockPath, "CREATE TABLE t(x); INSERT INTO t VALUES (1);");
        const seed = new Database(lockPath);
        seed.close();
        for (const suffix of ["-wal", "-shm"]) rmSync(`${lockPath}${suffix}`, { force: true });
      }],
      ["a rollback database without the lock marker", (lockPath) => {
        const seed = new Database(lockPath);
        seed.exec("CREATE TABLE t(x); PRAGMA user_version = 1;");
        seed.close();
      }],
      // SQLite would create -wal and -shm to open a WAL database, even read-only.
      ["a lock database switched to WAL mode", (lockPath) => {
        ensureLockFile(lockPath);
        const seed = new Database(lockPath);
        seed.exec("PRAGMA journal_mode = WAL");
        seed.close();
        for (const suffix of ["-wal", "-shm"]) rmSync(`${lockPath}${suffix}`, { force: true });
      }],
      // SQLite would roll back a hot journal, which writes the lock database.
      ["a lock database with a journal beside it", (lockPath) => {
        ensureLockFile(lockPath);
        writeFileSync(`${lockPath}-journal`, "residual", "utf8");
      }]
    ];
    for (const [name, plant] of cases) {
      const dbPath = makeTempDb(`foreign-${name.replace(/\W+/g, "-")}.sqlite`);
      const lockPath = localStoreWriterOwnershipPath(dbPath);
      plant(lockPath);
      const before = listing(dirname(dbPath));
      expect(() => acquireLocalStoreWriterOwnership(dbPath)).toThrow(expect.objectContaining({ reasonCode: "runtime-writer-lock-unrecognized", details: { lockPath } }));
      expect(listing(dirname(dbPath))).toEqual(before);
    }
  });

  test("a concurrent writer gets runtime-writer-owned and the holder keeps working", async () => {
    const dbPath = makeTempDb("concurrent.sqlite");
    const holder = new SqliteLocalStore(dbPath);
    openStores.push(holder);
    await holder.writeCacheEntry("ns", "holder", { ok: true });
    const lockBefore = statSync(localStoreWriterOwnershipPath(dbPath));
    const contender = new SqliteLocalStore(dbPath);
    openStores.push(contender);
    await expect(contender.writeCacheEntry("ns", "contender", { ok: false })).rejects.toMatchObject({
      code: "AC_PRECONDITION_FAILED",
      reasonCode: "runtime-writer-owned"
    });
    const lockAfter = statSync(localStoreWriterOwnershipPath(dbPath));
    expect([lockAfter.size, lockAfter.mtimeMs]).toEqual([lockBefore.size, lockBefore.mtimeMs]);
    expect(acquireInChild(dbPath)).toBe("runtime-writer-owned");
    expect(await holder.readCacheEntry("ns", "holder")).toEqual({ ok: true });
    expect(await holder.readCacheEntry("ns", "contender")).toBeUndefined();
  });

  test("a clean close leaves no -wal or -shm beside the store", async () => {
    const dbPath = makeTempDb("clean.sqlite");
    const store = new SqliteLocalStore(dbPath);
    openStores.push(store);
    await store.writeCacheEntry("ns", "k", { ok: true });
    expect(existsSync(`${dbPath}-wal`)).toBe(true);
    store.close();
    expect(readdirSync(dirname(dbPath)).sort()).toEqual(["clean.sqlite", "clean.sqlite.writer.lockdb"]);
    expect(localStoreResidualFiles(dbPath)).toEqual([]);
  });

  test("admits and replays the residual WAL of a writer that died holding the lock", async () => {
    const dbPath = makeTempDb("crashed.sqlite");
    crashWriter(dbPath, { first: { n: 1 }, second: { n: 2 } });
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
    expect(existsSync(`${dbPath}-shm`)).toBe(true);
    expect(localStoreResidualFiles(dbPath)).toEqual([`${dbPath}-wal`, `${dbPath}-shm`]);

    const store = new SqliteLocalStore(dbPath);
    openStores.push(store);
    expect(await store.readCacheEntry("ns", "first")).toEqual({ n: 1 });
    expect(await store.readCacheEntry("ns", "second")).toEqual({ n: 2 });
    store.close();
    expect(readdirSync(dirname(dbPath)).sort()).toEqual(["crashed.sqlite", "crashed.sqlite.writer.lockdb"]);
  });

  test("link() errors of a filesystem without hard links name the requirement", () => {
    const dbPath = makeTempDb("no-links.sqlite");
    const lockPath = localStoreWriterOwnershipPath(dbPath);
    // Node 24 on exFAT reports EISDIR (nodejs/node#65817).
    for (const code of ["EPERM", "ENOTSUP", "EISDIR"]) {
      let caught: unknown;
      try {
        ensureLockFile(lockPath, () => { throw errnoError(code); });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: "AC_PRECONDITION_FAILED", reasonCode: "runtime-writer-lock-filesystem-unsupported", details: { lockPath } });
      expect(readdirSync(dirname(dbPath))).toEqual([]);
    }
  });



  test("refuses a residual WAL whose replay is not a v2 cache and leaves every file unchanged", async () => {
    const dbPath = makeTempDb("victim.sqlite");
    const seed = new SqliteLocalStore(dbPath);
    await seed.writeCacheEntry("ns", "own", { owner: "victim" });
    seed.close();
    crashRawWriter(dbPath, "DROP TABLE external_docs_cache;");
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
    await expectUnprovenRefusal(dbPath);
  });

  test("refuses sidecars without a database, and a -journal beside one", async () => {
    const dbPath = makeTempDb("orphan.sqlite");
    crashWriter(dbPath, { k: { v: 1 } });
    const moved = `${dbPath}.moved`;
    renameSync(dbPath, moved);
    await expectUnprovenRefusal(dbPath);

    renameSync(moved, dbPath);
    writeFileSync(`${dbPath}-journal`, "residual", "utf8");
    await expectUnprovenRefusal(dbPath);
  });
});

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

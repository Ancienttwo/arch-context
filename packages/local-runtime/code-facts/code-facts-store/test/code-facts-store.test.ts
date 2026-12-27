import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODE_FACTS_DECLARATION_KINDS,
  CODE_FACTS_LANGUAGES,
  CODE_FACTS_OCCURRENCE_KINDS,
  CODE_FACTS_PROVIDERS,
  FailureError,
  validateJsonSchema,
  type ExtractedBlobFactsV1,
  type Json
} from "@archcontext/contracts";
import { readFileSync } from "node:fs";
import { publishedSchemaResolver } from "../../../../contracts/test/published-schemas";
import {
  ARCHCONTEXT_CODE_FACTS_APPLICATION_ID,
  CODE_FACTS_STORE_SCHEMA_VERSION,
  CodeFactsBlobStore,
  acquireCodeFactsWriterLock,
  codeFactsWriterLockPath,
  defaultCodeFactsStorePath,
  tokenizeIdentifierForFts
} from "../src/index";

function makeSampleBlob(overrides: Partial<ExtractedBlobFactsV1> = {}): ExtractedBlobFactsV1 {
  return {
    blobSha256: "a".repeat(64),
    language: "typescript",
    extractorVersion: 1,
    byteLength: 420,
    lineCount: 18,
    oversize: false,
    parseErrors: 0,
    declarations: [
      {
        declOrd: 0,
        parentDeclOrd: null,
        name: "McpSidecarServer",
        qualifiedName: "McpSidecarServer",
        kind: "class",
        startLine: 3,
        endLine: 16,
        startCol: 0,
        endCol: 1,
        isExported: true
      },
      {
        declOrd: 1,
        parentDeclOrd: 0,
        name: "createRepoHarnessSession",
        qualifiedName: "McpSidecarServer.createRepoHarnessSession",
        kind: "method",
        startLine: 5,
        endLine: 14,
        startCol: 2,
        endCol: 3,
        isExported: false
      }
    ],
    imports: [
      {
        impOrd: 0,
        specifier: "./transport",
        importedName: "openTransport",
        localName: "openTransport",
        isReexport: false,
        isNamespace: false,
        isTypeOnly: false,
        line: 1
      }
    ],
    occurrences: [
      {
        occOrd: 0,
        enclosingDeclOrd: 1,
        calleeName: "openTransport",
        receiverName: null,
        kind: "calls",
        line: 8,
        col: 11
      }
    ],
    ...overrides
  };
}

describe("ADR-0059 Slice S1 contracts & content-addressed SQLite store", () => {
  test("closed code-facts vocabularies are alphabetically sorted and accepted by runtime schemas", () => {
    for (const vocab of [
      CODE_FACTS_PROVIDERS,
      CODE_FACTS_LANGUAGES,
      CODE_FACTS_DECLARATION_KINDS,
      CODE_FACTS_OCCURRENCE_KINDS
    ]) {
      expect([...vocab]).toEqual([...new Set(vocab)].sort());
    }

    const repoRoot = join(import.meta.dir, "../../../../..");
    const scanSchema = JSON.parse(readFileSync(join(repoRoot, "schemas/runtime/runtime-refactor-scan.schema.json"), "utf8"));
    const showSchema = JSON.parse(readFileSync(join(repoRoot, "schemas/runtime/runtime-recommendation-show.schema.json"), "utf8"));
    const scanFixture = JSON.parse(readFileSync(join(repoRoot, "packages/contracts/fixtures/valid/runtime-refactor-scan.json"), "utf8"));
    expect(showSchema.$defs).toEqual(scanSchema.$defs);

    const builtinScan = {
      ...scanFixture,
      snapshot: {
        ...scanFixture.snapshot,
        codeFacts: {
          ...scanFixture.snapshot.codeFacts,
          provider: "builtin"
        }
      }
    };
    expect(validateJsonSchema(scanSchema, builtinScan as Json, { resolveSchema: publishedSchemaResolver() }).issues).toEqual([]);
    const invalidScan = {
      ...scanFixture,
      snapshot: {
        ...scanFixture.snapshot,
        codeFacts: {
          ...scanFixture.snapshot.codeFacts,
          provider: "unknown-provider"
        }
      }
    };
    expect(validateJsonSchema(scanSchema, invalidScan as Json, { resolveSchema: publishedSchemaResolver() }).issues.length).toBeGreaterThan(0);
  });

  test("primary checkout and linked worktrees share one repository-scoped code-facts.sqlite with zero worktree files", () => {
    const scratch = mkdtempSync(join(tmpdir(), "archctx-cf-paths-"));
    const primary = join(scratch, "primary");
    const linkedA = join(scratch, "linked-a");
    const linkedB = join(scratch, "linked-b");
    const stateDir = join(scratch, "state");
    try {
      mkdirSync(primary, { recursive: true });
      writeFileSync(join(primary, "index.ts"), "export const v = 1;\n");
      execFileSync("git", ["init", "-q"], { cwd: primary });
      execFileSync("git", ["add", "."], { cwd: primary });
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"], { cwd: primary });
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt-a", linkedA], { cwd: primary });
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt-b", linkedB], { cwd: primary });

      const env = { ARCHCONTEXT_STATE_DIR: stateDir };
      const primaryDb = defaultCodeFactsStorePath(primary, env);
      const linkedADb = defaultCodeFactsStorePath(linkedA, env);
      const linkedBDb = defaultCodeFactsStorePath(linkedB, env);

      expect(primaryDb).toBe(linkedADb);
      expect(primaryDb).toBe(linkedBDb);
      expect(primaryDb.startsWith(stateDir)).toBe(true);

      const store = CodeFactsBlobStore.openWritable(primaryDb);
      store.upsertBlobFactsBatch([makeSampleBlob()], 1_000);
      store.close();

      // Zero `.codegraph` or runtime artifacts inside any checkout directory.
      for (const wt of [primary, linkedA, linkedB]) {
        expect(readdirSync(wt).filter((name) => name !== ".git")).toEqual(["index.ts"]);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("deduplicates blobs across trees, maps git OIDs, searches via FTS5, and prunes expired/superseded blobs cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "archctx-cf-store-"));
    const dbPath = join(dir, "code-facts.sqlite");
    try {
      const store = CodeFactsBlobStore.openWritable(dbPath);
      try {
        expect(
          store.putGitOidMappings([
            { gitOid: "1".repeat(40), blobSha256: "a".repeat(64), byteLength: 420, utf8Valid: true },
            { gitOid: "2".repeat(40), blobSha256: "b".repeat(64), byteLength: 120, utf8Valid: true }
          ])
        ).toBe(2);
        const oidMap = store.lookupGitOids(["1".repeat(40), "missing"]);
        expect(oidMap.size).toBe(1);
        expect(oidMap.get("1".repeat(40))).toEqual({
          gitOid: "1".repeat(40),
          blobSha256: "a".repeat(64),
          byteLength: 420,
          utf8Valid: true
        });

        const blobA = makeSampleBlob({ blobSha256: "a".repeat(64) });
        const blobB = makeSampleBlob({
          blobSha256: "b".repeat(64),
          language: "go",
          declarations: [
            {
              declOrd: 0,
              parentDeclOrd: null,
              name: "ServeHTTP",
              qualifiedName: "Router.ServeHTTP",
              kind: "method",
              startLine: 10,
              endLine: 22,
              startCol: 0,
              endCol: 1,
              isExported: true
            }
          ],
          imports: [],
          occurrences: []
        });
        const oldVersionBlob = makeSampleBlob({ blobSha256: "c".repeat(64), extractorVersion: 0 });

        expect(
          store.missingBlobKeys([
            { blobSha256: blobA.blobSha256, language: "typescript", extractorVersion: 1 },
            { blobSha256: blobB.blobSha256, language: "go", extractorVersion: 1 }
          ])
        ).toHaveLength(2);

        const firstBatch = store.upsertBlobFactsBatch([blobA, blobB, oldVersionBlob], 10_000);
        expect(firstBatch).toEqual({ inserted: 3, touched: 0 });

        // Re-upserting an identical blob touches `last_seen_at` without duplicating rows.
        const secondBatch = store.upsertBlobFactsBatch([blobA], 25_000);
        expect(secondBatch).toEqual({ inserted: 0, touched: 1 });
        expect(
          store.missingBlobKeys([{ blobSha256: blobA.blobSha256, language: "typescript", extractorVersion: 1 }])
        ).toEqual([]);

        expect(store.readBlobFacts({ blobSha256: blobA.blobSha256, language: "typescript", extractorVersion: 1 })).toEqual(blobA);

        // Two paths in a tree pointing at the same blob project path-bound facts deterministically.
        const treeEntries = [
          { path: "src/z-copy.ts", blobSha256: blobA.blobSha256, language: "typescript" as const },
          { path: "src/a-main.ts", blobSha256: blobA.blobSha256, language: "typescript" as const },
          { path: "cmd/router.go", blobSha256: blobB.blobSha256, language: "go" as const }
        ];
        const treeDecls = store.readTreeDeclarations(treeEntries, 1);
        expect(treeDecls.map((d) => `${d.path}#${d.qualifiedName}`)).toEqual([
          "cmd/router.go#Router.ServeHTTP",
          "src/a-main.ts#McpSidecarServer",
          "src/a-main.ts#McpSidecarServer.createRepoHarnessSession",
          "src/z-copy.ts#McpSidecarServer",
          "src/z-copy.ts#McpSidecarServer.createRepoHarnessSession"
        ]);
        expect(store.readTreeImports(treeEntries, 1).map((i) => `${i.path}->${i.specifier}`)).toEqual([
          "src/a-main.ts->./transport",
          "src/z-copy.ts->./transport"
        ]);
        expect(store.readTreeOccurrences(treeEntries, 1).map((o) => `${o.path}:${o.calleeName}`)).toEqual([
          "src/a-main.ts:openTransport",
          "src/z-copy.ts:openTransport"
        ]);

        // CamelCase subtoken search via FTS5 (`harness session` matches `createRepoHarnessSession`).
        expect(tokenizeIdentifierForFts("createRepoHarnessSession")).toContain("harness");
        const hits = store.searchDeclarations("harness session", { extractorVersion: 1 });
        expect(hits.map((h) => h.qualifiedName)).toEqual(["McpSidecarServer.createRepoHarnessSession"]);
        const kindFiltered = store.searchDeclarations("McpSidecarServer", {
          extractorVersion: 1,
          kinds: ["class"]
        });
        expect(kindFiltered.map((h) => h.name)).toEqual(["McpSidecarServer"]);

        // Prune: removes `oldVersionBlob` (extractorVersion 0 != 1) and aged `blobB` (seen at 10_000),
        // keeping fresh `blobA` (seen at 25_000).
        const pruned = store.pruneExpiredBlobs({
          activeExtractorVersion: 1,
          maxAgeMs: 10_000,
          nowMs: 25_000
        });
        expect(pruned).toEqual({ deletedBlobs: 2 });
        expect(store.readBlobFacts({ blobSha256: blobB.blobSha256, language: "go", extractorVersion: 1 })).toBeUndefined();
        expect(store.searchDeclarations("ServeHTTP", { extractorVersion: 1 })).toEqual([]);
        expect(store.readBlobFacts({ blobSha256: blobA.blobSha256, language: "typescript", extractorVersion: 1 })).toEqual(blobA);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses foreign SQLite files and symlinks fail-closed, and reads concurrently from Node 22 node:sqlite without copying", () => {
    const dir = mkdtempSync(join(tmpdir(), "archctx-cf-safety-"));
    const dbPath = join(dir, "code-facts.sqlite");
    const foreignPath = join(dir, "foreign.sqlite");
    const linkPath = join(dir, "linked.sqlite");
    try {
      expect(CodeFactsBlobStore.openReadOnly(join(dir, "absent.sqlite"))).toBeUndefined();

      writeFileSync(foreignPath, "not-an-archctx-code-facts-db");
      expect(() => CodeFactsBlobStore.openWritable(foreignPath)).toThrow(FailureError);
      expect(readFileSync(foreignPath, "utf8")).toBe("not-an-archctx-code-facts-db");

      const writer = CodeFactsBlobStore.openWritable(dbPath);
      writer.upsertBlobFactsBatch([makeSampleBlob()], 5_000);
      writer.close();

      symlinkSync(dbPath, linkPath);
      expect(() => CodeFactsBlobStore.openReadOnly(linkPath)).toThrow(FailureError);

      // Verify in-process read-only open under Node 22 `node:sqlite` sees the exact headers and rows.
      const nodeOut = JSON.parse(
        execFileSync(
          "node",
          [
            "--no-warnings",
            "--input-type=module",
            "-e",
            `
              import { DatabaseSync } from "node:sqlite";
              const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
              const appId = Number(db.prepare("PRAGMA application_id").get().application_id);
              const userVersion = Number(db.prepare("PRAGMA user_version").get().user_version);
              const decls = db.prepare("SELECT qualified_name, kind, is_exported FROM blob_declarations ORDER BY decl_ord ASC").all();
              db.close();
              console.log(JSON.stringify({ appId, userVersion, decls }));
            `
          ],
          { encoding: "utf8" }
        )
      );
      expect(nodeOut).toEqual({
        appId: ARCHCONTEXT_CODE_FACTS_APPLICATION_ID,
        userVersion: CODE_FACTS_STORE_SCHEMA_VERSION,
        decls: [
          { qualified_name: "McpSidecarServer", kind: "class", is_exported: 1 },
          { qualified_name: "McpSidecarServer.createRepoHarnessSession", kind: "method", is_exported: 0 }
        ]
      });

      const ro = CodeFactsBlobStore.openReadOnly(dbPath)!;
      expect(ro.isReadOnly).toBe(true);
      expect(() => ro.putGitOidMappings([{ gitOid: "f".repeat(40), blobSha256: "a".repeat(64), byteLength: 1, utf8Valid: true }])).toThrow();
      ro.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each(["sqliteCache", "blob_decl_ftsCache", "blobXdecl_fts_data", "blob_declXfts_data", "blob_decl_fts_custom"])(
    "refuses a code-facts schema with an extra table named %s without changing its bytes",
    (name) => {
      const dir = mkdtempSync(join(tmpdir(), "archctx-cf-schema-"));
      const dbPath = join(dir, "code-facts.sqlite");
      try {
        CodeFactsBlobStore.openWritable(dbPath).close();
        const raw = new Database(dbPath);
        try {
          // Keep the entire fixture in the main file so a switch back to WAL would change its bytes.
          raw.exec(`PRAGMA journal_mode = DELETE; CREATE TABLE ${name} (id INTEGER);`);
        } finally {
          raw.close();
        }
        const before = readFileSync(dbPath);
        const refusal = expect.objectContaining({ code: "AC_PRECONDITION_FAILED", reasonCode: "local-store-unproven-file" });
        expect(() => CodeFactsBlobStore.openReadOnly(dbPath)?.close()).toThrow(refusal);
        expect(readFileSync(dbPath)).toEqual(before);
        expect(() => CodeFactsBlobStore.openWritable(dbPath).close()).toThrow(refusal);
        expect(readFileSync(dbPath)).toEqual(before);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test("preserves existing parent directory mode while tightening newly created directories (#660)", () => {
    if (process.platform === "win32") return;
    const scratch = mkdtempSync(join(tmpdir(), "archctx-cf-dirmode-"));
    try {
      const sharedDir = join(scratch, "shared");
      mkdirSync(sharedDir, { mode: 0o775 });
      chmodSync(sharedDir, 0o775);

      // 1. Creating a custom code-facts store in an existing 0775 directory preserves 0775.
      const customDbPath = join(sharedDir, "custom-code-facts.sqlite");
      const store = CodeFactsBlobStore.openWritable(customDbPath);
      store.upsertBlobFactsBatch([makeSampleBlob()], 1_000);
      store.close();
      expect(statSync(sharedDir).mode & 0o777).toBe(0o775);

      // 2. Rejecting an incompatible SQLite file in an existing 0775 directory preserves 0775.
      const refusedDir = join(scratch, "shared-refused");
      mkdirSync(refusedDir, { mode: 0o775 });
      chmodSync(refusedDir, 0o775);
      const foreignDbPath = join(refusedDir, "foreign.sqlite");
      const foreignDb = new Database(foreignDbPath);
      foreignDb.exec("CREATE TABLE other (id INTEGER PRIMARY KEY);");
      foreignDb.close();
      expect(() => CodeFactsBlobStore.openWritable(foreignDbPath)).toThrow(FailureError);
      expect(statSync(refusedDir).mode & 0o777).toBe(0o775);

      // 3. Newly created nested directories under a 0775 parent receive 0700 without altering the parent.
      const nestedLeaf = join(sharedDir, "created-root", "nested-leaf");
      const nestedStore = CodeFactsBlobStore.openWritable(join(nestedLeaf, "code-facts.sqlite"));
      nestedStore.close();
      expect(statSync(sharedDir).mode & 0o777).toBe(0o775);
      expect(statSync(join(sharedDir, "created-root")).mode & 0o777).toBe(0o700);
      expect(statSync(nestedLeaf).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("acquireCodeFactsWriterLock holds an OS lock and refuses an unrecognised lock path without removal (#661)", () => {
    const scratch = mkdtempSync(join(tmpdir(), "archctx-cf-lock-"));
    try {
      const dbPath = join(scratch, "code-facts.sqlite");
      const lockPath = codeFactsWriterLockPath(dbPath);
      // A lock file of the earlier JSON format names no holder and is not a lock database.
      writeFileSync(`${dbPath}.write.lock`, JSON.stringify({ pid: 99999999, token: "stale" }), "utf8");
      const held = acquireCodeFactsWriterLock(dbPath);
      expect(() => acquireCodeFactsWriterLock(dbPath)).toThrow(expect.objectContaining({ reasonCode: "runtime-writer-owned" }));
      held.release();
      const again = acquireCodeFactsWriterLock(dbPath);
      again.release();
      expect(existsSync(lockPath)).toBe(true);

      // A directory at lockPath, however old, is refused without any removal attempt.
      const blockedDbPath = join(scratch, "blocked.sqlite");
      const blockedLockPath = codeFactsWriterLockPath(blockedDbPath);
      mkdirSync(blockedLockPath);
      const sentinel = join(blockedLockPath, "keep.txt");
      writeFileSync(sentinel, "preserve", "utf8");
      const oldTime = new Date(Date.now() - 10_000);
      utimesSync(blockedLockPath, oldTime, oldTime);

      let caught: unknown;
      try {
        acquireCodeFactsWriterLock(blockedDbPath);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FailureError);
      expect(caught).toMatchObject({
        code: "AC_PRECONDITION_FAILED",
        reasonCode: "runtime-writer-lock-unrecognized",
        details: { lockPath: blockedLockPath }
      });
      expect(readFileSync(sentinel, "utf8")).toBe("preserve");
      expect(existsSync(`${blockedLockPath}.reap`)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("searchDeclarations orders by bm25 and filters allowedBlobs in SQL before the limit", () => {
    const scratch = mkdtempSync(join(tmpdir(), "archctx-cf-search-"));
    const dbPath = join(scratch, "code-facts.sqlite");
    try {
      const store = CodeFactsBlobStore.openWritable(dbPath);
      try {
        const batch: ExtractedBlobFactsV1[] = [];
        // Insert 90 exact-match declarations outside allowedBlobs so they outrank the
        // allowed declaration on bm25 and would fill the limit unless filtered in SQL.
        for (let i = 0; i < 90; i += 1) {
          const sha = i.toString(16).padStart(64, "0");
          batch.push(
            makeSampleBlob({
              blobSha256: sha,
              language: "typescript",
              declarations: [
                {
                  declOrd: 0,
                  parentDeclOrd: null,
                  name: "TargetHandler",
                  qualifiedName: "TargetHandler",
                  kind: "function",
                  startLine: 1,
                  endLine: 3,
                  startCol: 0,
                  endCol: 1,
                  isExported: true
                }
              ],
              imports: [],
              occurrences: []
            })
          );
        }

        // Insert the allowed blob (with a lower-bm25 longer qualified name) and a same-hash wrong-language sibling.
        const allowedSha = "f".repeat(64);
        batch.push(
          makeSampleBlob({
            blobSha256: allowedSha,
            language: "javascript",
            declarations: [
              {
                declOrd: 0,
                parentDeclOrd: null,
                name: "wrappedExtraContextTargetHandler",
                qualifiedName: "DeepModule.ExtraContextWordsAlphaBeta.wrappedExtraContextTargetHandler",
                kind: "function",
                startLine: 1,
                endLine: 4,
                startCol: 0,
                endCol: 1,
                isExported: true
              }
            ],
            imports: [],
            occurrences: []
          }),
          makeSampleBlob({
            blobSha256: allowedSha,
            language: "typescript",
            declarations: [
              {
                declOrd: 0,
                parentDeclOrd: null,
                name: "wrappedExtraContextTargetHandler",
                qualifiedName: "DeepModule.ExtraContextWordsAlphaBeta.wrappedExtraContextTargetHandler",
                kind: "function",
                startLine: 1,
                endLine: 4,
                startCol: 0,
                endCol: 1,
                isExported: true
              }
            ],
            imports: [],
            occurrences: []
          })
        );

        // Also insert 90 noisy declarations for a separate query BEFORE a concise exact match, so bm25 must
        // order the matches before the limit even without allowedBlobs.
        for (let i = 0; i < 90; i += 1) {
          const sha = (0x2000 + i).toString(16).padStart(64, "0");
          batch.push(
            makeSampleBlob({
              blobSha256: sha,
              language: "typescript",
              declarations: [
                {
                  declOrd: 0,
                  parentDeclOrd: null,
                  name: `noisyFillerOneTwoThreeFourFive${i}RankNeedle`,
                  qualifiedName: `NoisyPackage.ExtraWordsAlphaBetaGammaDelta.noisyFillerOneTwoThreeFourFive${i}RankNeedle`,
                  kind: "function",
                  startLine: 1,
                  endLine: 3,
                  startCol: 0,
                  endCol: 1,
                  isExported: true
                }
              ],
              imports: [],
              occurrences: []
            })
          );
        }
        const bestRankSha = "e".repeat(64);
        batch.push(
          makeSampleBlob({
            blobSha256: bestRankSha,
            language: "typescript",
            declarations: [
              {
                declOrd: 0,
                parentDeclOrd: null,
                name: "RankNeedle",
                qualifiedName: "RankNeedle",
                kind: "function",
                startLine: 1,
                endLine: 4,
                startCol: 0,
                endCol: 1,
                isExported: true
              }
            ],
            imports: [],
            occurrences: []
          })
        );

        store.upsertBlobFactsBatch(batch, 1_000);

        // 1. Allowed blob is still returned despite 90 higher-bm25 disallowed matches,
        //    and same-hash wrong-language sibling is excluded.
        const filtered = store.searchDeclarations("TargetHandler", {
          extractorVersion: 1,
          allowedBlobs: new Set([`${allowedSha}|typescript`]),
          limit: 5
        });
        expect(filtered.map((h) => `${h.blobSha256}|${h.language}#${h.name}`)).toEqual([
          `${allowedSha}|typescript#wrappedExtraContextTargetHandler`
        ]);

        // 2. Chunked IN (> SQL_IN_CHUNK_SIZE=150) returns the allowed match even in a later chunk.
        const largeAllowed = new Set<string>();
        for (let i = 0; i < 165; i += 1) {
          largeAllowed.add(`${(0x1000 + i).toString(16).padStart(64, "0")}|typescript`);
        }
        largeAllowed.add(`${allowedSha}|typescript`);
        const chunkedHits = store.searchDeclarations("TargetHandler", {
          extractorVersion: 1,
          allowedBlobs: largeAllowed,
          limit: 5
        });
        expect(chunkedHits.map((h) => `${h.blobSha256}|${h.language}#${h.name}`)).toEqual([
          `${allowedSha}|typescript#wrappedExtraContextTargetHandler`
        ]);

        // 3. Empty allowedBlobs set returns no hits.
        expect(
          store.searchDeclarations("TargetHandler", {
            extractorVersion: 1,
            allowedBlobs: new Set(),
            limit: 5
          })
        ).toEqual([]);

        // 4. Unrestricted search orders by bm25 before the limit so the concise match inserted last wins.
        const ranked = store.searchDeclarations("RankNeedle", {
          extractorVersion: 1,
          limit: 5
        });
        expect(ranked[0]).toMatchObject({
          blobSha256: bestRankSha,
          language: "typescript",
          name: "RankNeedle"
        });
      } finally {
        store.close();
      }

      // 5. Read-only handle runs the same SQL-filtered and ranked search without write permissions.
      const ro = CodeFactsBlobStore.openReadOnly(dbPath)!;
      try {
        const roHits = ro.searchDeclarations("TargetHandler", {
          extractorVersion: 1,
          allowedBlobs: new Set([`${"f".repeat(64)}|typescript`]),
          limit: 5
        });
        expect(roHits).toHaveLength(1);
        expect(roHits[0]?.name).toBe("wrappedExtraContextTargetHandler");
        expect(roHits[0]?.language).toBe("typescript");
      } finally {
        ro.close();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("searchDeclarations keeps Unicode identifiers, marks and camel-case parts intact", () => {
    const store = CodeFactsBlobStore.openWritable(":memory:");
    try {
      const blob = makeSampleBlob({ imports: [], occurrences: [] });
      const names = ["計算總額", "parseÜbersicht", "cafe\u0301Prix", "गणित२", "गणित३", "HTTPÜberblick", "οδος"];
      store.upsertBlobFactsBatch([{
        ...blob,
        declarations: names.map((name, declOrd) => ({ ...blob.declarations[0]!, declOrd, name, qualifiedName: name }))
      }]);
      const search = (query: string) =>
        store.searchDeclarations(query, { extractorVersion: blob.extractorVersion }).map((hit) => hit.name);
      for (const name of names) expect(search(name)).toEqual([name]);
      expect(search("parseüber")).toEqual(["parseÜbersicht"]);
      expect(search("übersicht")).toEqual(["parseÜbersicht"]);
      expect(search("überblick")).toEqual(["HTTPÜberblick"]);
      expect(search("prix")).toEqual(["cafe\u0301Prix"]);
      expect(search("bersicht")).toEqual([]);
      expect(search("ubersicht")).toEqual(["parseÜbersicht"]);
      expect(search("οδοσ")).toEqual(["οδος"]);
      expect(tokenizeIdentifierForFts("गणित२")).toBe("गणित२");
      expect(tokenizeIdentifierForFts("cafe\u0301Prix")).toContain("cafe\u0301prix");
    } finally {
      store.close();
    }
  });

  test("searchDeclarations tells apart Unicode names that differ only in combining marks", () => {
    const store = CodeFactsBlobStore.openWritable(":memory:");
    try {
      const blob = makeSampleBlob({ imports: [], occurrences: [] });
      // More mark-only variants than the limit: they must not take the place of the real match.
      const names = [...Array.from({ length: 80 }, () => "गणात"), "मेरा.गणित"];
      store.upsertBlobFactsBatch([{
        ...blob,
        declarations: names.map((qualifiedName, declOrd) => ({
          ...blob.declarations[0]!, declOrd, name: qualifiedName.split(".").at(-1)!, qualifiedName
        }))
      }]);
      const search = (query: string) =>
        store.searchDeclarations(query, { extractorVersion: blob.extractorVersion, limit: 5 }).map((hit) => hit.name);
      expect(search("गणित")).toEqual(["गणित"]);
      expect(search("गणि")).toEqual(["गणित"]);
      expect(search("गणात")).toEqual(Array(5).fill("गणात"));
    } finally {
      store.close();
    }
  });

  test("searchDeclarations ranks an exact Unicode name ahead of more than 64 prefix matches", () => {
    const store = CodeFactsBlobStore.openWritable(":memory:");
    try {
      const blob = makeSampleBlob({ imports: [], occurrences: [] });
      const target = "ÉtatCompte";
      const declarations = Array.from({ length: 81 }, (_, declOrd) => {
        const name = declOrd === 0 ? target : "ÉtatCompteExtra";
        const qualifiedName = declOrd === 0 ? `DeepModule.ManyExtraWordsHere.${target}` : name;
        return { ...blob.declarations[0]!, declOrd, name, qualifiedName };
      });
      store.upsertBlobFactsBatch([{ ...blob, declarations }]);
      for (const query of [target, "étatcompte", "ÉTATCOMPTE"]) {
        const hits = store.searchDeclarations(query, { extractorVersion: blob.extractorVersion, limit: 5 });
        expect(hits[0]?.name).toBe(target);
      }
    } finally {
      store.close();
    }
  });

  test("searchDeclarations keeps an exact-name match whose long qualified name ranks low on bm25", () => {
    const scratch = mkdtempSync(join(tmpdir(), "archctx-cf-search-exact-"));
    const dbPath = join(scratch, "code-facts.sqlite");
    try {
      const store = CodeFactsBlobStore.openWritable(dbPath);
      try {
        const decl = (name: string, qualifiedName: string) => ({
          declOrd: 0, parentDeclOrd: null, name, qualifiedName, kind: "function" as const,
          startLine: 1, endLine: 2, startCol: 0, endCol: 1, isExported: true
        });
        const batch: ExtractedBlobFactsV1[] = [
          makeSampleBlob({ blobSha256: "e".repeat(64), language: "typescript", declarations: [decl("TargetHandler", "DeepModule.ManyExtraWordsHere.TargetHandler")], imports: [], occurrences: [] })
        ];
        for (let i = 0; i < 80; i += 1) {
          batch.push(makeSampleBlob({ blobSha256: i.toString(16).padStart(64, "0"), language: "typescript", declarations: [decl("TargetHandlerExtra", "TargetHandlerExtra")], imports: [], occurrences: [] }));
        }
        store.upsertBlobFactsBatch(batch, 1_000);
        const hits = store.searchDeclarations("TargetHandler", { extractorVersion: 1, limit: 5 });
        expect(hits[0]?.name).toBe("TargetHandler");
        expect(hits[0]?.blobSha256).toBe("e".repeat(64));
      } finally {
        store.close();
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

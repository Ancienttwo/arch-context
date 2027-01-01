import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FailureError, type WorkspaceRef } from "@archcontext/contracts";
import { exportNativeContext, readRefImpact } from "../../../storage/model-store-yaml/src/index";
import { commitFixture, createNativeFixture, writeFixtureFile } from "../../../storage/model-store-yaml/test/fixtures/native-context/fixture";
import { createStartedProductionDaemon } from "../../../host/runtime-daemon/src/index";
import { CodeFactsBlobStore } from "../../code-facts-store/src/index";
import {
  ARCHCONTEXT_EXTRACTOR_ENGINE_ENV,
  isNativeKernelAvailable
} from "../../code-facts-extractor/src/index";
import {
  ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV,
  BUILTIN_CODE_FACTS_VERSION,
  BuiltinCodeFactsAdapter,
  CODEGRAPH_IMPORT_NODE_READ_LIMIT,
  builtinRepositoryImportPairs,
  loadBuiltinCapabilityProjectionInputs,
  openBuiltinSymbolReader,
  preloadCodeFactsGrammars,
  readBuiltinRefImpactFactsSync,
  readBuiltinRepositoryStructuralFacts,
  retiredCodeFactsProviderWarnings,
  syncBuiltinTreeFacts,
  verifyBuiltinSymbolKillList
} from "../src/index";

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" }
  ).trim();
}

describe("ADR-0059 Slice S3 builtin code-facts overlay, L2 graph & CodeFactsPort adapter", () => {
  test("shares git_oid_map and blob_facts across primary and linked worktrees with zero worktree files", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "archctx-s3-wt-"));
    const primary = join(scratch, "primary");
    const linkedA = join(scratch, "linked-a");
    const linkedB = join(scratch, "linked-b");
    const stateDir = join(scratch, "state");
    const prevState = process.env.ARCHCONTEXT_STATE_DIR;
    process.env.ARCHCONTEXT_STATE_DIR = stateDir;

    try {
      writeFiles(primary, {
        "src/db.ts": "export function openConnection(): string { return 'ok'; }\n",
        "src/service.ts": "import { openConnection } from './db.js';\nexport class RepoService { run(): string { return openConnection(); } }\n"
      });
      git(primary, "init", "-q");
      git(primary, "add", ".");
      git(primary, "commit", "-q", "-m", "initial");
      git(primary, "worktree", "add", "-q", "-b", "seat-a", linkedA);
      git(primary, "worktree", "add", "-q", "-b", "seat-b", linkedB);

      const firstSync = await syncBuiltinTreeFacts(primary);
      expect(firstSync.insertedBlobs).toBe(2);
      expect(firstSync.mappedGitOids).toBe(2);

      // Linked worktree on identical commit hits git_oid_map + blob_facts with zero new parses and identical digest.
      const linkedASync = await syncBuiltinTreeFacts(linkedA);
      expect(linkedASync.databasePath).toBe(firstSync.databasePath);
      expect(linkedASync.insertedBlobs).toBe(0);
      expect(linkedASync.touchedBlobs).toBe(2);
      expect(linkedASync.mappedGitOids).toBe(0);
      expect(linkedASync.manifest.treeFactsDigest).toBe(firstSync.manifest.treeFactsDigest);

      // Dirty worktree overlay in linkedB parses only modified/untracked files without contaminating primary/linkedA.
      writeFiles(linkedB, {
        "src/service.ts": "import { openConnection } from './db.js';\nexport class RepoService { runV2(): string { return openConnection(); } }\n",
        "scripts/helper.py": "def build_digest(seed: str) -> str:\n    return seed\n"
      });
      const linkedBSync = await syncBuiltinTreeFacts(linkedB);
      expect(linkedBSync.insertedBlobs).toBe(2);
      expect(linkedBSync.touchedBlobs).toBe(1);
      expect(linkedBSync.manifest.treeFactsDigest).not.toBe(firstSync.manifest.treeFactsDigest);

      // Zero `.codegraph` or sidecar artifacts inside any checkout directory.
      expect(readdirSync(primary).filter((n) => n !== ".git")).toEqual(["src"]);
      expect(readdirSync(linkedA).filter((n) => n !== ".git")).toEqual(["src"]);
      expect(readdirSync(linkedB).filter((n) => n !== ".git").sort()).toEqual(["scripts", "src"]);
    } finally {
      if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
      else process.env.ARCHCONTEXT_STATE_DIR = prevState;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("resolves multi-language L2 imports, workspace packages, wildcard re-exports, calls, and fail-closed ambiguities", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "archctx-s3-l2-"));
    const repo = join(scratch, "repo");
    const dbPath = join(scratch, "state", "code-facts.sqlite");

    try {
      writeFiles(repo, {
        "package.json": JSON.stringify({
          name: "polyglot-monorepo",
          private: true,
          workspaces: ["packages/*"]
        }),
        "packages/core/package.json": JSON.stringify({
          name: "@demo/core",
          exports: {
            ".": "./src/index.ts"
          }
        }),
        "packages/core/src/math.ts": "export function computeHash(input: string): string { return input; }\n",
        "packages/core/src/collide-a.ts": "export function ambiguousHelper(): number { return 1; }\n",
        "packages/core/src/collide-b.ts": "export function ambiguousHelper(): number { return 2; }\n",
        "packages/core/src/index.ts": [
          "export * from './math.js';",
          "export * from './collide-a';",
          "export * from './collide-b';",
          ""
        ].join("\n"),
        "packages/app/package.json": JSON.stringify({
          name: "@demo/app",
          exports: { ".": "./src/app.ts" }
        }),
        "packages/app/src/app.ts": [
          "import { computeHash, ambiguousHelper } from '@demo/core';",
          "function formatResult(v: string): string { return v; }",
          "export function runApp(): string {",
          "  ambiguousHelper();",
          "  return formatResult(computeHash('seed'));",
          "}",
          ""
        ].join("\n"),
        "py_pkg/__init__.py": "__all__ = [' exported_entry ']\n",
        "py_pkg/util.py": "def normalize_token(raw: str) -> str:\n    return raw.strip()\n",
        "py_pkg/runner.py": "from .util import normalize_token\n\ndef execute_job(text: str) -> str:\n    return normalize_token(text)\n",
        "go.mod": "module example.com/polyglot\n\ngo 1.22\n",
        "internal/store/store.go": "package store\n\nfunc OpenLedger() string { return \"ok\" }\n",
        "cmd/server/helpers.go": "package server\n\nfunc localHelper() string { return \"h\" }\n",
        "cmd/server/main.go": [
          "package server",
          "import \"example.com/polyglot/internal/store\"",
          "func BootServer() string {",
          "  _ = localHelper()",
          "  return store.OpenLedger()",
          "}",
          ""
        ].join("\n"),
        "Cargo.toml": "[package]\nname = \"demo_crate\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
        "src/lib.rs": "pub mod engine;\npub use crate::engine::eval_rule;\n\npub fn run_crate() -> bool {\n    engine::eval_rule()\n}\n",
        "src/engine.rs": "pub fn eval_rule() -> bool { true }\n",
        "broken/syntax.ts": "export function broken( { return 1;\n"
      });

      git(repo, "init", "-q");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "polyglot fixture");

      await preloadCodeFactsGrammars();
      await syncBuiltinTreeFacts(repo, { databasePath: dbPath });

      const trackedPaths = [
        "packages/core/src/math.ts",
        "packages/core/src/collide-a.ts",
        "packages/core/src/collide-b.ts",
        "packages/core/src/index.ts",
        "packages/app/src/app.ts",
        "py_pkg/util.py",
        "py_pkg/runner.py",
        "internal/store/store.go",
        "cmd/server/helpers.go",
        "cmd/server/main.go",
        "src/lib.rs",
        "src/engine.rs",
        "broken/syntax.ts"
      ];

      const structural = readBuiltinRepositoryStructuralFacts(repo, trackedPaths, { databasePath: dbPath });
      expect(structural.coverage).toBe("complete");

      const edgeStrings = structural.callEdges.map(
        (e) => `${e.fromPath}#${e.fromSymbol}->${e.toPath}#${e.toSymbol}:${e.kind}`
      );
      // TS workspace + barrel re-export resolved:
      expect(edgeStrings).toContain("packages/app/src/app.ts#runApp->packages/core/src/math.ts#computeHash:calls");
      // Colliding wildcard re-export (`ambiguousHelper` in collide-a & collide-b) MUST fail closed:
      expect(edgeStrings.some((s) => s.includes("ambiguousHelper"))).toBe(false);
      // Python relative import call resolved:
      expect(edgeStrings).toContain("py_pkg/runner.py#execute_job->py_pkg/util.py#normalize_token:calls");
      // Go module package call + intra-package sibling file call resolved:
      expect(edgeStrings).toContain("cmd/server/main.go#BootServer->internal/store/store.go#OpenLedger:calls");
      expect(edgeStrings).toContain("cmd/server/main.go#BootServer->cmd/server/helpers.go#localHelper:calls");
      // Rust crate mod call resolved:
      expect(edgeStrings).toContain("src/lib.rs#run_crate->src/engine.rs#eval_rule:calls");

      // Intra-file connectivity inside packages/app/src/app.ts (`formatResult` <-> `runApp`):
      const appStruct = structural.fileStructures.find((f) => f.path === "packages/app/src/app.ts");
      expect(appStruct?.intraFileEdges).toEqual([{ from: "formatResult", to: "runApp" }]);

      // Symbol kill-list 3-state fail-closed checks:
      const killChecks = verifyBuiltinSymbolKillList(
        repo,
        [
          "packages/core/src/math.ts#computeHash",
          "packages/core/src/math.ts#deletedSymbol",
          "broken/syntax.ts#broken",
          "nonexistent/file.ts#ghost",
          "bareAmbiguousTarget"
        ],
        { codeFactsReady: true, trackedFiles: new Set(trackedPaths), databasePath: dbPath }
      );
      expect(killChecks).toEqual([
        { target: "packages/core/src/math.ts#computeHash", status: "present" },
        { target: "packages/core/src/math.ts#deletedSymbol", status: "absent" },
        { target: "broken/syntax.ts#broken", status: "unknown", reasonCode: "code-facts-parse-errors" },
        { target: "nonexistent/file.ts#ghost", status: "absent" },
        { target: "bareAmbiguousTarget", status: "unknown", reasonCode: "kill-list-symbol-ambiguous" }
      ]);

      // Symbol reader stateless + indexed lookups:
      const opened = openBuiltinSymbolReader(repo, { databasePath: dbPath });
      expect(opened.availability).toBe("ready");
      if (opened.availability === "ready") {
        try {
          expect(opened.reader.supportsPath("packages/app/src/app.ts")).toBe(true);
          expect(opened.reader.supportsPath("README.md")).toBe(false);
          const inlineDecls = opened.reader.declarationsInSource(
            "inline.ts",
            "export class InlineWidget { render() {} }\n"
          );
          expect(inlineDecls?.map((d) => d.qualifiedName)).toEqual(["InlineWidget", "InlineWidget.render"]);
          expect(opened.reader.declarationsNamed("computeHash")).toHaveLength(1);
        } finally {
          opened.reader.close();
        }
      }

      // Import pairs & capability projection inputs:
      const importPop = builtinRepositoryImportPairs(repo, 50, "sha256:test", trackedPaths, {
        databasePath: dbPath
      });
      expect(importPop.availability).toBe("ready");
      expect(importPop.pairs.find((p) => p.from === "py_pkg/runner.py")).toEqual({
        from: "py_pkg/runner.py",
        specifier: ".util",
        to: "py_pkg/util.py",
        line: 1
      });

      const projInputs = loadBuiltinCapabilityProjectionInputs(
        repo,
        {
          nodes: [
            {
              schemaVersion: "archcontext.node/v2",
              id: "capability.demo.app",
              kind: "capability",
              name: "Demo App",
              status: "active",
              summary: "Demo",
              source: {
                include: ["packages/app/src/**"],
                entrypoints: [
                  {
                    id: "entrypoint.demo.run",
                    path: "packages/app/src/app.ts",
                    symbols: [
                      {
                        name: "runApp",
                        sinks: [
                          {
                            id: "sink.demo.hash",
                            path: "packages/core/src/math.ts",
                            symbol: "computeHash"
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            }
          ],
          relations: [],
          constraints: [],
          flows: [],
          interventions: [],
          compatibilityContracts: [],
          practices: [],
          practiceProfiles: [],
          practiceSources: [],
          practicePolicies: [],
          practiceWaivers: []
        } as unknown as Parameters<typeof loadBuiltinCapabilityProjectionInputs>[1],
        { sourceFiles: trackedPaths, databasePath: dbPath }
      );
      expect(projInputs.selectorEvidence).toEqual([
        {
          nodeId: "capability.demo.app",
          entrypointId: "entrypoint.demo.run",
          sourcePath: "packages/app/src/app.ts",
          sourceSymbol: "runApp",
          sinkId: "sink.demo.hash",
          sinkPath: "packages/core/src/math.ts",
          sinkSymbol: "computeHash",
          matched: true,
          ambiguous: false,
          truncated: false,
          callSites: [{ path: "packages/app/src/app.ts", line: 5 }]
        }
      ]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("resolves historical --ref flow-step impact checkout-free even when HEAD no longer contains the files (#409)", async () => {
    const fixture = createNativeFixture();
    const scratchState = mkdtempSync(join(tmpdir(), "archctx-s3-impact-state-"));
    const prevState = process.env.ARCHCONTEXT_STATE_DIR;
    const prevProvider = process.env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV];
    process.env.ARCHCONTEXT_STATE_DIR = scratchState;
    process.env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV] = "builtin";

    try {
      // Commit c1 defines `run` in src/worker.ts and `finish` in src/done.ts matching fixtureModel's SELECTOR
      writeFixtureFile(
        fixture.root,
        "src/worker.ts",
        [
          "import { finish } from './done';",
          "export function run(jobId: string): boolean {",
          "  return finish(jobId);",
          "}",
          ""
        ].join("\n")
      );
      writeFixtureFile(
        fixture.root,
        "src/done.ts",
        [
          "export function finish(jobId: string): boolean {",
          "  return jobId.length > 0;",
          "}",
          ""
        ].join("\n")
      );
      const c1 = commitFixture(fixture.root, "c1 selector base");
      // Index c1 only, so the base side reads cached blobs and the changed head blob is read from Git.
      await syncBuiltinTreeFacts(fixture.root);

      // Commit c2 modifies `finish` body inside src/done.ts
      writeFixtureFile(
        fixture.root,
        "src/done.ts",
        [
          "export function finish(jobId: string): boolean {",
          "  if (!jobId) return false;",
          "  return jobId.trim().length > 0;",
          "}",
          ""
        ].join("\n")
      );
      const c2 = commitFixture(fixture.root, "c2 modify sink body");

      // Commit c3 deletes `src/worker.ts` and `src/done.ts` from HEAD completely so checkout-bound CodeGraph would fail
      rmSync(join(fixture.root, "src/worker.ts"), { force: true });
      rmSync(join(fixture.root, "src/done.ts"), { force: true });
      commitFixture(fixture.root, "c3 delete worker and done from HEAD");

      await preloadCodeFactsGrammars();
      const baseExport = exportNativeContext(fixture.root, { source: "ref", ref: c1 });
      const headExport = exportNativeContext(fixture.root, { source: "ref", ref: c2 });

      const directFacts = readBuiltinRefImpactFactsSync(fixture.root, baseExport, headExport);
      expect(directFacts.baseFacts?.selectors).toEqual([
        {
          entrypointId: "entrypoint.demo.worker",
          sourceSymbol: "run",
          sinkId: "sink.demo.done",
          status: "resolved",
          ranges: [
            { path: "src/worker.ts", startLine: 2, endLine: 4 },
            { path: "src/done.ts", startLine: 1, endLine: 3 }
          ]
        }
      ]);

      // Synchronous `readRefImpact` wired via `ARCHCONTEXT_CODE_FACTS_PROVIDER=builtin` achieves `known` flow-step coverage with zero `.codegraph`!
      const impact = readRefImpact(fixture.root, { base: c1, head: c2 });
      expect(impact.touchedFlowSteps.status).toBe("known");
      expect(impact.touchedFlowSteps.reasonCodes).toEqual([]);
      expect(impact.touchedFlowSteps.items?.some((item) => item.flowId === "flow.demo.primary" && item.reasonCodes.includes("head-lines-changed"))).toBe(true);
    } finally {
      if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
      else process.env.ARCHCONTEXT_STATE_DIR = prevState;
      if (prevProvider === undefined) delete process.env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV];
      else process.env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV] = prevProvider;
      fixture.cleanup();
      rmSync(scratchState, { recursive: true, force: true });
    }
  });

  test("BuiltinCodeFactsAdapter fulfills CodeFactsPort and wires into ArchctxDaemon via ARCHCONTEXT_CODE_FACTS_PROVIDER=builtin", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "archctx-s3-port-"));
    const repo = join(scratch, "repo");
    const stateDir = join(scratch, "state");
    const prevState = process.env.ARCHCONTEXT_STATE_DIR;
    const prevProvider = process.env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV];
    process.env.ARCHCONTEXT_STATE_DIR = stateDir;

    try {
      writeFiles(repo, {
        "src/ledger.ts": "export class PaymentLedger {\n  recordEntry(amount: number): number { return amount; }\n}\n",
        "src/handler.ts": "import { PaymentLedger } from './ledger';\nexport function handleCheckout(): number {\n  return new PaymentLedger().recordEntry(42);\n}\n"
      });
      git(repo, "init", "-q");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      const headSha = git(repo, "rev-parse", "HEAD");

      const ws: WorkspaceRef = {
        root: repo,
        repositoryId: "repo.builtin.port",
        headSha
      };

      const adapter = new BuiltinCodeFactsAdapter();
      await expect(adapter.findSymbols({ query: "PaymentLedger" }, ws)).rejects.toThrow(FailureError);
      await expect(adapter.ensureReady(ws)).rejects.toThrow(FailureError);

      const synced = await adapter.sync({ workspace: ws, changedPaths: ["src/handler.ts"] });
      expect(synced.provider).toBe("builtin");
      expect(synced.version).toBe(BUILTIN_CODE_FACTS_VERSION);

      // Read-only ensureReady on a fresh adapter instance succeeds without re-syncing
      const readOnlyAdapter = new BuiltinCodeFactsAdapter();
      const verified = await readOnlyAdapter.ensureReady(ws);
      expect(verified.workspaceDigest).toBe(synced.workspaceDigest);

      const symbols = await readOnlyAdapter.findSymbols({ query: "record entry", kinds: ["method"] }, ws);
      expect(symbols).toHaveLength(1);
      expect(symbols[0]?.name).toBe("recordEntry");
      expect(symbols[0]?.path).toBe("src/ledger.ts");

      const ctx = await readOnlyAdapter.buildTaskContext({
        workspace: ws,
        task: "更新支付账本 PaymentLedger checkout",
        maxSymbols: 6,
        includeSource: false,
        changedPaths: ["src/handler.ts"]
      });
      expect(ctx.symbols.length).toBeGreaterThanOrEqual(2);
      expect(ctx.edges).toContainEqual({
        source: "file:src/handler.ts",
        target: "file:src/ledger.ts",
        kind: "imports",
        confidence: "high"
      });

      const resolvedEv = await readOnlyAdapter.resolveEvidence(
        [{ path: "src/ledger.ts", symbolId: "PaymentLedger" }],
        ws
      );
      expect(resolvedEv[0]?.selector.startLine).toBe(1);
      expect(resolvedEv[0]?.selector.endLine).toBe(3);

      // Opt-in runtime-daemon composition check
      process.env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV] = "builtin";
      const daemon = await createStartedProductionDaemon({ root: repo });
      try {
        expect(daemon.compositionReport().adapters.codeFacts).toBe("builtin");
        expect(daemon.compositionReport().productionSafe).toBe(true);
      } finally {
        await daemon.stop();
      }
    } finally {
      if (prevState === undefined) delete process.env.ARCHCONTEXT_STATE_DIR;
      else process.env.ARCHCONTEXT_STATE_DIR = prevState;
      if (prevProvider === undefined) delete process.env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV];
      else process.env[ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV] = prevProvider;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("a long-lived adapter does not reuse a cached snapshot after HEAD moves", async () => {
    await preloadCodeFactsGrammars();
    const scratch = mkdtempSync(join(tmpdir(), "builtin-stale-snapshot-"));
    const repo = join(scratch, "repo");
    const dbPath = join(scratch, "code-facts.sqlite");
    try {
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      writeFiles(repo, { "src/ledger.ts": "export function recordEntry(): number { return 1; }\n" });
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "a");
      const shaA = git(repo, "rev-parse", "HEAD");
      writeFiles(repo, { "src/ledger.ts": "// moved\n\n\nexport function recordEntry(): number { return 1; }\n" });
      git(repo, "commit", "-q", "-am", "b");
      const shaB = git(repo, "rev-parse", "HEAD");
      const selector = [{ path: "src/ledger.ts", symbolId: "recordEntry" }];
      const adapter = new BuiltinCodeFactsAdapter({ databasePath: dbPath });

      git(repo, "checkout", "-q", shaA);
      const wsA: WorkspaceRef = { root: repo, repositoryId: "repo.stale", headSha: shaA };
      await adapter.sync({ workspace: wsA });
      expect((await adapter.resolveEvidence(selector, wsA))[0]).toMatchObject({ selector: { startLine: 1 }, snapshot: { headSha: shaA } });

      // B's blob is not in the store yet: the cached A snapshot must not answer for B.
      git(repo, "checkout", "-q", shaB);
      const wsB: WorkspaceRef = { root: repo, repositoryId: "repo.stale", headSha: shaB };
      await expect(adapter.ensureReady(wsB)).rejects.toThrow(FailureError);
      await adapter.sync({ workspace: wsB });
      expect((await adapter.resolveEvidence(selector, wsB))[0]).toMatchObject({ selector: { startLine: 4 }, snapshot: { headSha: shaB } });

      // Back on A, whose facts the store already holds: ensureReady re-reads instead of reusing B.
      git(repo, "checkout", "-q", shaA);
      await adapter.ensureReady(wsA);
      expect((await adapter.resolveEvidence(selector, wsA))[0]).toMatchObject({ selector: { startLine: 1 }, snapshot: { headSha: shaA } });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("a CRLF checkout of a clean file (core.autocrlf) still reads its indexed declarations", async () => {
    await preloadCodeFactsGrammars();
    const scratch = mkdtempSync(join(tmpdir(), "builtin-crlf-"));
    const repo = join(scratch, "repo");
    const dbPath = join(scratch, "code-facts.sqlite");
    try {
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "core.autocrlf", "false");
      writeFiles(repo, { "src/ledger.ts": "export function recordEntry(): number {\n  return 1;\n}\n" });
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      git(repo, "config", "core.autocrlf", "true");
      rmSync(join(repo, "src/ledger.ts"));
      git(repo, "checkout", "--", "src/ledger.ts");
      const bytes = readFileSync(join(repo, "src/ledger.ts"));
      expect(bytes.includes(0x0d)).toBe(true);
      expect(git(repo, "status", "--porcelain")).toBe("");
      await syncBuiltinTreeFacts(repo, { databasePath: dbPath });
      const opened = openBuiltinSymbolReader(repo, { databasePath: dbPath });
      if (opened.availability !== "ready") throw new Error(`reader unavailable: ${opened.reasonCode}`);
      expect(opened.reader.indexedDeclarations("src/ledger.ts", bytes)?.map((d) => [d.name, d.startLine, d.endLine])).toEqual([["recordEntry", 1, 3]]);
      expect(opened.reader.indexedDeclarations("src/ledger.ts", Buffer.from("export const other = 2;\r\n"))).toBeUndefined();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("each linked worktree reads the symbols of its own last sync from the shared store", async () => {
    await preloadCodeFactsGrammars();
    const scratch = mkdtempSync(join(tmpdir(), "builtin-wt-manifest-"));
    const primary = join(scratch, "primary");
    const linked = join(scratch, "linked");
    const dbPath = join(scratch, "code-facts.sqlite");
    try {
      mkdirSync(primary);
      git(primary, "init", "-q", "-b", "main");
      writeFiles(primary, { "src/a.ts": "export function alphaOnlyInMain(): number { return 1; }\n" });
      git(primary, "add", ".");
      git(primary, "commit", "-q", "-m", "init");
      git(primary, "worktree", "add", "-q", "-b", "side", linked);
      writeFiles(linked, { "src/a.ts": "export function betaOnlyInLinked(): number { return 2; }\n" });
      git(linked, "commit", "-q", "-am", "side");

      await syncBuiltinTreeFacts(primary, { databasePath: dbPath });
      await syncBuiltinTreeFacts(linked, { databasePath: dbPath });

      const fromPrimary = openBuiltinSymbolReader(primary, { databasePath: dbPath });
      const fromLinked = openBuiltinSymbolReader(linked, { databasePath: dbPath });
      if (fromPrimary.availability !== "ready" || fromLinked.availability !== "ready") throw new Error("reader unavailable");
      expect(fromPrimary.reader.declarationsNamed("alphaOnlyInMain").map((d) => d.name)).toEqual(["alphaOnlyInMain"]);
      expect(fromPrimary.reader.declarationsNamed("betaOnlyInLinked")).toEqual([]);
      expect(fromLinked.reader.declarationsNamed("betaOnlyInLinked").map((d) => d.name)).toEqual(["betaOnlyInLinked"]);
      expect(fromLinked.reader.declarationsNamed("alphaOnlyInMain")).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("a root reached through a symlink reads the last sync of the worktree, not its unsynced edits", async () => {
    await preloadCodeFactsGrammars();
    const scratch = mkdtempSync(join(realpathSync(tmpdir()), "builtin-symlink-root-"));
    const repo = join(scratch, "repo");
    const alias = join(scratch, "alias");
    const dbPath = join(scratch, "code-facts.sqlite");
    try {
      mkdirSync(repo);
      git(repo, "init", "-q", "-b", "main");
      writeFiles(repo, { "src/a.ts": "export function synced(): number { return 1; }\n" });
      symlinkSync(repo, alias, "junction");
      await syncBuiltinTreeFacts(repo, { databasePath: dbPath });
      writeFiles(repo, { "src/a.ts": "export function edited(): number { return 2; }\n" });

      const opened = openBuiltinSymbolReader(alias, { databasePath: dbPath });
      if (opened.availability !== "ready") throw new Error(`reader unavailable: ${opened.reasonCode}`);
      expect(opened.reader.declarationsNamed("synced").map((d) => d.name)).toEqual(["synced"]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("doctor warns that retired CodeGraph provider settings are ignored", () => {
    const root = mkdtempSync(join(tmpdir(), "builtin-retired-provider-"));
    try {
      expect(retiredCodeFactsProviderWarnings(root, {})).toEqual([]);
      writeFiles(root, { ".archcontext/manifest.yaml": "codeFacts:\n  provider: codegraph\n" });
      const warnings = retiredCodeFactsProviderWarnings(root, { [ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV]: "CodeGraph" });
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain(`${ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV}=codegraph is ignored`);
      expect(warnings[1]).toContain("codeFacts.provider: codegraph is ignored");
      writeFiles(root, { ".archcontext/manifest.yaml": "codeFacts:\n  provider: builtin\n" });
      expect(retiredCodeFactsProviderWarnings(root, { [ARCHCONTEXT_CODE_FACTS_PROVIDER_ENV]: "builtin" })).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("deduplicates multi-binding import statements before enforcing CODEGRAPH_IMPORT_NODE_READ_LIMIT", async () => {
    expect(CODEGRAPH_IMPORT_NODE_READ_LIMIT).toBe(64_000);
    await preloadCodeFactsGrammars();
    const scratch = mkdtempSync(join(tmpdir(), "builtin-import-dedup-"));
    const repo = join(scratch, "repo");
    const dbPath = join(scratch, "code-facts.sqlite");
    try {
      writeFiles(repo, {
        "src/dep.ts": "export const a = 1; export const b = 2; export const c = 3; export const d = 4;\n",
        "src/app.ts": 'import { a, b, c, d } from "./dep";\nexport const sum = a + b + c + d;\n'
      });
      git(repo, "init", "-q");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      await syncBuiltinTreeFacts(repo, { databasePath: dbPath });

      const pop = builtinRepositoryImportPairs(repo, 2, "sha256:test", ["src/dep.ts", "src/app.ts"], {
        databasePath: dbPath
      });
      expect(pop.availability).toBe("ready");
      expect(pop.importNodeCount).toBe(1);
      expect(pop.importNodeLimitExceeded).toBe(false);
      expect(pop.pairs).toEqual([{ from: "src/app.ts", specifier: "./dep", to: "src/dep.ts", line: 1 }]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("resolves nested closures, object-literal arrow methods, factory descendants, and typed/constructed receivers", async () => {
    await preloadCodeFactsGrammars();
    const scratch = mkdtempSync(join(tmpdir(), "builtin-l2-0191-"));
    const repo = join(scratch, "repo");
    const dbPath = join(scratch, "code-facts.sqlite");
    try {
      writeFiles(repo, {
        "src/sink.ts": [
          "export function appendLog(): void {}",
          "export function prepareInbox(): void {}",
          "export function parseReq(): void {}"
        ].join("\n") + "\n",
        "src/model-reader.ts": "export class ModelReader { list(): string[] { return []; } }\n",
        "src/runner-port.ts": [
          "export interface ReviewerRunner {",
          "  settleCompanion(): string;",
          "  recoverCompanions(): void;",
          "}"
        ].join("\n") + "\n",
        "src/loop.ts": [
          "export function startLoop() {",
          "  const gap = () => 1;",
          "  const settle = () => 2;",
          "  const cycle = () => {",
          "    const current = () => true;",
          "    return current() ? gap() + settle() : 0;",
          "  };",
          "  return cycle;",
          "}"
        ].join("\n") + "\n",
        "src/server.ts": [
          'import { parseReq } from "./sink";',
          "export function startServer() {",
          "  const handleRequest = () => parseReq();",
          "  return handleRequest;",
          "}"
        ].join("\n") + "\n",
        "src/runner.ts": [
          'import { prepareInbox } from "./sink";',
          "export const taskRunner = {",
          "  send: () => prepareInbox()",
          "};"
        ].join("\n") + "\n",
        "src/telemetry.ts": [
          'import { appendLog } from "./sink";',
          "export function createTelemetry() {",
          "  return {",
          "    finalize() {",
          "      appendLog();",
          "    }",
          "  };",
          "}"
        ].join("\n") + "\n",
        "src/review.ts": [
          'import { ModelReader } from "./model-reader";',
          'import type { ReviewerRunner } from "./runner-port";',
          "const defaults = { tag: () => 1 };",
          "export type ReviewEffects = ReviewerRunner & Partial<typeof defaults>;",
          "export function readModel() {",
          "  const reader = new ModelReader();",
          "  return reader.list();",
          "}",
          "export function runRound(effects: ReviewEffects) {",
          "  const client = { ...defaults, ...effects };",
          "  client.recoverCompanions();",
          "  const commitInbox = () => client.settleCompanion();",
          "  return commitInbox();",
          "}"
        ].join("\n") + "\n"
      });
      git(repo, "init", "-q");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "init");
      await syncBuiltinTreeFacts(repo, { databasePath: dbPath });

      // 1. Nested sibling calls (`startLoop.cycle` -> `gap`, `settle`; `current` is contained inside `cycle`)
      const opened = openBuiltinSymbolReader(repo, { databasePath: dbPath });
      expect(opened.availability).toBe("ready");
      if (opened.availability === "ready") {
        try {
          const decls = opened.reader.indexedDeclarations("src/loop.ts", readFileSync(join(repo, "src/loop.ts"))) ?? [];
          const cycle = decls.find((d) => d.qualifiedName === "startLoop.cycle")!;
          expect(cycle).toBeDefined();
          const contained = opened.reader.contained([cycle.id]).get(cycle.id)!;
          const bodyIds = [cycle.id, ...contained];
          const callees = [...new Set(
            bodyIds.flatMap((id) => (opened.reader.callees([id]).get(id) ?? []).map((c) => c.qualifiedName))
          )].filter((q) => q !== "startLoop.cycle.current").sort();
          expect(callees).toEqual(["startLoop.gap", "startLoop.settle"]);
        } finally {
          opened.reader.close();
        }
      }

      // 2. All 5 flow selector patterns prove cleanly
      const projInputs = loadBuiltinCapabilityProjectionInputs(
        repo,
        {
          nodes: [
            {
              schemaVersion: "archcontext.node/v2",
              id: "capability.demo",
              kind: "capability",
              name: "Demo",
              status: "active",
              summary: "Verify all 0.19.1 selector patterns",
              source: {
                entrypoints: [
                  {
                    id: "ep.server",
                    path: "src/server.ts",
                    symbols: [{ name: "handleRequest", sinks: [{ id: "s.parse", path: "src/sink.ts", symbol: "parseReq" }] }]
                  },
                  {
                    id: "ep.runner",
                    path: "src/runner.ts",
                    symbols: [{ name: "send", sinks: [{ id: "s.inbox", path: "src/sink.ts", symbol: "prepareInbox" }] }]
                  },
                  {
                    id: "ep.telemetry",
                    path: "src/telemetry.ts",
                    symbols: [{ name: "createTelemetry", sinks: [{ id: "s.log", path: "src/sink.ts", symbol: "appendLog" }] }]
                  },
                  {
                    id: "ep.review",
                    path: "src/review.ts",
                    symbols: [
                      { name: "readModel", sinks: [{ id: "s.list", path: "src/model-reader.ts", symbol: "list" }] },
                      { name: "runRound", sinks: [{ id: "s.recover", path: "src/runner-port.ts", symbol: "recoverCompanions" }] },
                      { name: "commitInbox", sinks: [{ id: "s.settle", path: "src/runner-port.ts", symbol: "settleCompanion" }] }
                    ]
                  }
                ]
              }
            }
          ],
          relations: []
        },
        { importGraphs: false, databasePath: dbPath }
      );
      expect(projInputs.selectorEvidence).toHaveLength(6);
      for (const ev of projInputs.selectorEvidence) {
        expect(ev.matched, `${ev.sourcePath}#${ev.sourceSymbol} -> ${ev.sinkPath}#${ev.sinkSymbol}`).toBe(true);
        expect(ev.ambiguous, `${ev.sourcePath}#${ev.sourceSymbol}`).toBe(false);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("native Rust kernel matches WASM on BOM, shared Git OID backfill, Unicode FTS, # filenames, and non-BMP UTF-16 order", async () => {
    const prevEngine = process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV];
    const scratch = mkdtempSync(join(tmpdir(), "archctx-native-edge-parity-"));
    try {
      delete process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV];
      if (!isNativeKernelAvailable()) return;

      const repo = join(scratch, "repo");
      const nativeDb = join(scratch, "native.sqlite");
      const wasmDb = join(scratch, "wasm.sqlite");
      mkdirSync(repo, { recursive: true });
      git(repo, "init");

      // Shared Git OID across .ts and .js, UTF-8 BOM, Unicode titlecase & non-Western combining marks,
      // legal Git filename with `#`, and non-BMP (U+1F9ED) vs BMP (U+E000) paths/symbols.
      const sharedBody = "export function sharedRun() { return 42; }\n";
      const unicodeFile = [
        "export function fooǅbar() { return 1; }",
        "export function HTMLǅParser() { return fooǅbar(); }",
        "export function café\u0303Value() { return 2; }",
        "export function काम\u093EValue() { return 3; }",
        ""
      ].join("\n");
      const hashDep = "export function depTarget() { return 7; }\n";
      const hashEntry = [
        'import { depTarget } from "./dep";',
        "function localHelper() { return depTarget(); }",
        "export function hashEntry() { return localHelper() + depTarget(); }",
        ""
      ].join("\n");
      const nonBmpFile = [
        "export function alpha\u{1F9ED}() { return alpha\uE000(); }",
        "export function alpha\uE000() { return 1; }",
        ""
      ].join("\n");
      const bmpFile = [
        'import { alpha\u{1F9ED} } from "./order_\u{1F9ED}";',
        "export function callBoth() { return alpha\u{1F9ED}(); }",
        ""
      ].join("\n");

      writeFiles(repo, {
        "src/shared.ts": sharedBody,
        "src/shared.js": sharedBody,
        "src/unicode.ts": unicodeFile,
        "src/c#app/dep.ts": hashDep,
        "src/c#app/index.ts": hashEntry,
        "src/order_\u{1F9ED}.ts": nonBmpFile,
        "src/order_\uE000.ts": bmpFile
      });
      // Write raw UTF-8 BOM file and a tracked >1 MiB oversize file on disk.
      writeFileSync(
        join(repo, "src/bom.ts"),
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("export function bomFn() { return 9; }\n", "utf8")])
      );
      const oversizeTrackedPayload = `// ${"x".repeat(1024 * 1024 + 64)}\nexport const bigTracked = 1;\n`;
      writeFileSync(join(repo, "src/oversize-tracked.ts"), oversizeTrackedPayload, "utf8");
      git(repo, "add", ".");
      git(repo, "commit", "-m", "edge parity fixture");

      // Also write an untracked/modified >1 MiB oversize file on disk (diskRecords oversize path).
      const oversizeDiskPayload = `// ${"y".repeat(1024 * 1024 + 128)}\nexport const bigDisk = 2;\n`;
      writeFileSync(join(repo, "src/oversize-disk.ts"), oversizeDiskPayload, "utf8");

      // Sync with WASM into wasmDb and with native into nativeDb.
      process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "wasm";
      await syncBuiltinTreeFacts(repo, { databasePath: wasmDb });

      process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "native";
      await syncBuiltinTreeFacts(repo, { databasePath: nativeDb });

      // Simulate shared Git OID backfill: prune blob_facts while keeping git_oid_map, then re-sync native.
      {
        const store = CodeFactsBlobStore.openWritable(nativeDb);
        try {
          store.pruneExpiredBlobs({ activeExtractorVersion: 999, nowMs: Date.now() + 10_000 });
        } finally {
          store.close();
        }
      }
      process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "native";
      await syncBuiltinTreeFacts(repo, { databasePath: nativeDb });

      // Compare every persisted SQLite table (blob_facts, blob_declarations, blob_imports, blob_occurrences, blob_decl_fts).
      const { DatabaseSync } = await import("node:sqlite");
      const dumpTables = (dbPath: string) => {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          return {
            blob_facts: db
              .prepare(
                "SELECT blob_sha256, language, extractor_version, byte_length, line_count, oversize, parse_errors FROM blob_facts ORDER BY blob_sha256, language, extractor_version"
              )
              .all(),
            blob_declarations: db
              .prepare(
                "SELECT blob_sha256, language, extractor_version, decl_ord, parent_decl_ord, name, qualified_name, kind, start_line, end_line, start_col, end_col, is_exported FROM blob_declarations ORDER BY blob_sha256, language, extractor_version, decl_ord"
              )
              .all(),
            blob_imports: db
              .prepare(
                "SELECT blob_sha256, language, extractor_version, imp_ord, specifier, imported_name, local_name, is_reexport, is_namespace, is_type_only, line FROM blob_imports ORDER BY blob_sha256, language, extractor_version, imp_ord"
              )
              .all(),
            blob_occurrences: db
              .prepare(
                "SELECT blob_sha256, language, extractor_version, occ_ord, enclosing_decl_ord, callee_name, receiver_name, kind, line, col FROM blob_occurrences ORDER BY blob_sha256, language, extractor_version, occ_ord"
              )
              .all(),
            blob_decl_fts: db
              .prepare(
                "SELECT blob_sha256, language, extractor_version, decl_ord, name_tokens, qualified_tokens FROM blob_decl_fts ORDER BY blob_sha256, language, extractor_version, CAST(decl_ord AS INTEGER)"
              )
              .all()
          };
        } finally {
          db.close();
        }
      };

      const nativeDump = dumpTables(nativeDb);
      const wasmDump = dumpTables(wasmDb);
      expect(nativeDump.blob_facts.length).toBeGreaterThanOrEqual(10);
      expect(nativeDump.blob_facts.filter((r) => Number(r.oversize) === 1).map((r) => r.blob_sha256)).toEqual([
        `oversize:${Buffer.byteLength(oversizeTrackedPayload, "utf8")}`,
        `oversize:${Buffer.byteLength(oversizeDiskPayload, "utf8")}`
      ]);
      expect(nativeDump).toEqual(wasmDump);

      // Verify FTS declaration search parity on titlecase and combining-mark identifiers.
      const nativeStore = CodeFactsBlobStore.openReadOnly(nativeDb)!;
      const wasmStore = CodeFactsBlobStore.openReadOnly(wasmDb)!;
      try {
        for (const query of ["foo", "parser", "value", "bomFn"]) {
          expect(nativeStore.searchDeclarations(query, { extractorVersion: 5, limit: 20 })).toEqual(
            wasmStore.searchDeclarations(query, { extractorVersion: 5, limit: 20 })
          );
        }
      } finally {
        nativeStore.close();
        wasmStore.close();
      }

      // Verify L2 structural facts (UTF-16 ordering on non-BMP vs BMP paths/symbols) & callees on `#` filename.
      const allPaths = [
        "src/shared.ts",
        "src/shared.js",
        "src/unicode.ts",
        "src/c#app/dep.ts",
        "src/c#app/index.ts",
        "src/order_\u{1F9ED}.ts",
        "src/order_\uE000.ts",
        "src/bom.ts"
      ];
      process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "native";
      const nativeStructural = readBuiltinRepositoryStructuralFacts(repo, allPaths, { databasePath: nativeDb });
      const nativeReaderRes = openBuiltinSymbolReader(repo, { databasePath: nativeDb });
      expect(nativeReaderRes.availability).toBe("ready");
      if (nativeReaderRes.availability !== "ready") throw new Error("native reader unavailable");
      let hashEntryId = "";
      let nativeCallees: ReturnType<typeof nativeReaderRes.reader.callees>;
      try {
        const hashEntryNode = nativeReaderRes.reader
          .indexedDeclarations("src/c#app/index.ts", readFileSync(join(repo, "src/c#app/index.ts")))
          ?.find((n) => n.name === "hashEntry")!;
        expect(hashEntryNode).toBeTruthy();
        hashEntryId = hashEntryNode.id;
        nativeCallees = nativeReaderRes.reader.callees([hashEntryId]);
      } finally {
        nativeReaderRes.reader.close();
      }

      process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = "wasm";
      const wasmStructural = readBuiltinRepositoryStructuralFacts(repo, allPaths, { databasePath: wasmDb });
      const wasmReaderRes = openBuiltinSymbolReader(repo, { databasePath: wasmDb });
      expect(wasmReaderRes.availability).toBe("ready");
      if (wasmReaderRes.availability !== "ready") throw new Error("wasm reader unavailable");
      let wasmCallees: ReturnType<typeof wasmReaderRes.reader.callees>;
      try {
        wasmCallees = wasmReaderRes.reader.callees([hashEntryId]);
      } finally {
        wasmReaderRes.reader.close();
      }

      expect(nativeStructural).toEqual(wasmStructural);
      expect(nativeCallees).toEqual(wasmCallees);
      expect(nativeCallees.get(hashEntryId)?.map((c) => c.name).sort()).toEqual(["depTarget", "localHelper"]);
      // Verify mixed-engine warm reuse (WASM querying native-indexed DB).
      const crossStructural = readBuiltinRepositoryStructuralFacts(repo, allPaths, { databasePath: nativeDb });
      expect(crossStructural).toEqual(nativeStructural);
    } finally {
      if (prevEngine === undefined) delete process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV];
      else process.env[ARCHCONTEXT_EXTRACTOR_ENGINE_ENV] = prevEngine;
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
